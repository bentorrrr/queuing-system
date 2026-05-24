# Phase 4 + 4.5 — Production Features Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add production-readiness to the event-driven microservices system: Dead Letter Queue with Discord alerting, deep health checks, Swagger docs, multi-stage Dockerfiles, and a Grafana + Loki + Promtail observability stack.

**Architecture:** A single `dlq` direct exchange receives dead-lettered messages from all consumer queues; each consumer queue routes to its own `${queue}.dlq` queue. Retry logic (3 attempts) lives in `consumeEvent` via a custom `x-retry-count` header; no per-service code changes needed. Docker images use multi-stage builder→runner builds with Prisma migrations run at container startup.

**Tech Stack:** amqplib (RabbitMQ), native `fetch` (Discord webhook), `@fastify/swagger` + `@fastify/swagger-ui`, `node:20-alpine` + `nginx:alpine` (Docker), `grafana/loki`, `grafana/promtail`, `grafana/grafana`

---

## File Map

| File | Action | Responsibility |
|------|--------|----------------|
| `packages/shared/src/rabbitmq.ts` | Modify | DLQ topology assertion + retry/Discord logic inside `consumeEvent` |
| `services/order-service/src/routes/admin.ts` | Create | `GET /admin/dlq` + `POST /admin/dlq/retry` |
| `services/order-service/src/index.ts` | Modify | Register Swagger, register adminPlugin, deep health check |
| `services/order-service/src/routes/orders.ts` | Modify | Add inline Swagger schemas to all 4 order routes |
| `services/order-service/src/routes/events.ts` | Modify | Add inline Swagger schemas to both SSE routes |
| `services/payment-service/src/index.ts` | Modify | Deep health check (db + rabbitmq + version) |
| `services/inventory-service/src/index.ts` | Modify | Deep health check (db + rabbitmq + version) |
| `services/notification-service/src/index.ts` | Modify | Deep health check (rabbitmq + version, no db) |
| `services/order-service/Dockerfile` | Create | Multi-stage build; Prisma migrate deploy in CMD |
| `services/payment-service/Dockerfile` | Create | Multi-stage build; Prisma migrate deploy in CMD |
| `services/inventory-service/Dockerfile` | Create | Multi-stage build; Prisma migrate deploy in CMD |
| `services/notification-service/Dockerfile` | Create | Multi-stage build; no Prisma |
| `frontend/Dockerfile` | Create | Multi-stage build; nginx runner |
| `frontend/nginx.conf` | Create | SPA fallback routing for React Router |
| `docker-compose.yml` | Modify | Add build blocks, service healthchecks, Loki/Promtail/Grafana services |
| `observability/promtail-config.yml` | Create | Docker socket auto-discovery; labels logs with Compose service name |
| `observability/grafana/provisioning/datasources/loki.yml` | Create | Auto-wires Loki as Grafana default datasource on first boot |
| `CLAUDE.md` | Modify | Reflect current project state (Phase 4 + 4.5) |

---

## Task 1: DLQ topology + retry logic in `consumeEvent`

**Files:**
- Modify: `packages/shared/src/rabbitmq.ts`

**Context:** `consumeEvent` currently asserts queues without DLQ routing. The updated version must:
1. Assert a `dlq` direct exchange (idempotent; called per consumer setup)
2. Assert `${queue}.dlq` queue and bind it to the `dlq` exchange
3. Assert the consumer queue with `x-dead-letter-exchange` and `x-dead-letter-routing-key` arguments
4. Track delivery attempts via a custom `x-retry-count` header (0 = first attempt, 1 = second, 2 = third)
5. On attempt 2 (third delivery, `retryCount + 1 >= 3`): fire Discord alert + nack(false) → message dead-letters to `.dlq` queue
6. On earlier attempts: ack + republish to the same exchange/routing-key with incremented count

**⚠️ Before running:** If services have run before, the existing queues (e.g. `payment-queue`) were declared WITHOUT DLQ arguments. RabbitMQ will reject the updated `assertQueue` call. Delete all consumer queues from the RabbitMQ management UI (http://localhost:15672, Queues tab → delete each queue). They will be recreated correctly on next service startup.

- [ ] **Step 1: Replace `packages/shared/src/rabbitmq.ts` with the DLQ-aware version**

```typescript
import amqplib, { type Channel, type ChannelModel } from 'amqplib';
import { EXCHANGE } from './events.js';

const DLQ_EXCHANGE = 'dlq';
const MAX_RETRIES = 3;

export async function connectRabbitMQ(
  url: string,
  opts: { retries?: number; delayMs?: number } = {},
): Promise<{ connection: ChannelModel; channel: Channel }> {
  const { retries = 5, delayMs = 2000 } = opts;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const connection = await amqplib.connect(url);
      const channel = await connection.createChannel();
      await channel.assertExchange(EXCHANGE, 'topic', { durable: true });
      return { connection, channel };
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error('Failed to connect to RabbitMQ');
}

export function publishEvent(channel: Channel, routingKey: string, payload: unknown): void {
  const buffer = Buffer.from(JSON.stringify(payload));
  channel.publish(EXCHANGE, routingKey, buffer, { persistent: true });
}

async function sendDiscordAlert(
  queue: string,
  routingKey: string,
  orderId: string,
  correlationId: string,
): Promise<void> {
  const webhookUrl = process.env['DISCORD_WEBHOOK_URL'];
  if (!webhookUrl) return;
  const content = [
    '🚨 Dead Letter Alert',
    `Queue:       ${queue}`,
    `Routing Key: ${routingKey}`,
    `Order ID:    ${orderId}`,
    `Correlation: ${correlationId}`,
    `Reason:      failed after ${MAX_RETRIES} attempts`,
  ].join('\n');
  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
  } catch {
    // Never let a Discord failure break message handling
  }
}

export async function consumeEvent<T>(
  channel: Channel,
  queue: string,
  exchange: string,
  routingKeys: string[],
  handler: (payload: T, ack: () => void, nack: (requeue: boolean) => void) => Promise<void>,
): Promise<void> {
  // Assert DLQ infrastructure (idempotent — safe to call per consumer)
  await channel.assertExchange(DLQ_EXCHANGE, 'direct', { durable: true });
  const dlqQueue = `${queue}.dlq`;
  await channel.assertQueue(dlqQueue, { durable: true });
  await channel.bindQueue(dlqQueue, DLQ_EXCHANGE, dlqQueue);

  // Assert consumer queue with DLQ routing
  await channel.assertQueue(queue, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': DLQ_EXCHANGE,
      'x-dead-letter-routing-key': dlqQueue,
    },
  });

  for (const key of routingKeys) {
    await channel.bindQueue(queue, exchange, key);
  }
  channel.prefetch(1);

  await channel.consume(
    queue,
    async (msg) => {
      if (!msg) return;
      const ack = () => channel.ack(msg);
      const nack = (requeue: boolean) => channel.nack(msg, false, requeue);

      try {
        const payload = JSON.parse(msg.content.toString()) as T;
        await handler(payload, ack, nack);
      } catch {
        const retryCount = (msg.properties.headers?.['x-retry-count'] as number) ?? 0;

        if (retryCount + 1 >= MAX_RETRIES) {
          // Third attempt exhausted — send Discord alert and dead-letter
          const raw = JSON.parse(msg.content.toString()) as Record<string, unknown>;
          const orderId = String((raw?.['data'] as Record<string, unknown>)?.['orderId'] ?? 'unknown');
          const correlationId = String(raw?.['correlationId'] ?? 'unknown');
          await sendDiscordAlert(queue, msg.fields.routingKey, orderId, correlationId);
          nack(false); // x-dead-letter-exchange routes this to dlqQueue
        } else {
          // Retry: ack + republish with incremented count
          channel.publish(exchange, msg.fields.routingKey, msg.content, {
            persistent: true,
            headers: {
              ...msg.properties.headers,
              'x-retry-count': retryCount + 1,
            },
          });
          ack();
        }
      }
    },
    { noAck: false },
  );
}
```

- [ ] **Step 2: Build `@queuing/shared` to confirm it compiles**

```bash
npm run build -w @queuing/shared
```

Expected: exits 0, no TypeScript errors.

- [ ] **Step 3: Verify DLQ setup manually**

Start infra only: `docker compose up rabbitmq postgres -d`

Start order-service: `npm run dev -w @queuing/order-service`

Open RabbitMQ UI at http://localhost:15672 (guest/guest) → Queues tab.

Expected: `order-service-status-queue` appears with `x-dead-letter-exchange: dlq` in its arguments, and `order-service-status-queue.dlq` also appears.

- [ ] **Step 4: Commit**

```bash
git add packages/shared/src/rabbitmq.ts
git commit -m "feat(shared): DLQ topology + retry logic with Discord alert in consumeEvent"
```

---

## Task 2: Admin endpoints — `GET /admin/dlq` + `POST /admin/dlq/retry`

**Files:**
- Create: `services/order-service/src/routes/admin.ts`
- Modify: `services/order-service/src/index.ts` (register `adminPlugin`)

**Context:** `GET /admin/dlq` returns message counts for all 5 DLQ queues using `channel.checkQueue()` (passive declare — returns `{ queue, messageCount, consumerCount }`). `POST /admin/dlq/retry` pulls one message with `channel.get()`, reads `x-death` headers to find the original exchange + routing key, republishes with `x-retry-count: 0` (fresh 3 attempts), and acks. No auth — internal CV project.

- [ ] **Step 5: Create `services/order-service/src/routes/admin.ts`**

```typescript
import type { FastifyPluginAsync } from 'fastify';
import type { Channel } from 'amqplib';
import { EXCHANGE } from '@queuing/shared';

const DLQ_QUEUES = [
  'payment-queue.dlq',
  'inventory-order-queue.dlq',
  'inventory-payment-queue.dlq',
  'notification-queue.dlq',
  'order-service-status-queue.dlq',
] as const;

interface RetryBody {
  queue: string;
}

export function adminPlugin(channel: Channel): FastifyPluginAsync {
  return async function (app) {
    app.get('/admin/dlq', async (_request, reply) => {
      const results = await Promise.all(
        DLQ_QUEUES.map(async (name) => {
          try {
            const info = await channel.checkQueue(name);
            return { queue: name, messages: info.messageCount };
          } catch {
            // Queue doesn't exist yet (no messages have ever dead-lettered there)
            return { queue: name, messages: 0 };
          }
        }),
      );
      return reply.send(results);
    });

    app.post<{ Body: RetryBody }>('/admin/dlq/retry', async (request, reply) => {
      const { queue } = request.body;

      const msg = await channel.get(queue, { noAck: false });
      if (!msg) {
        return reply.send({ retried: false });
      }

      const xDeath = (
        msg.properties.headers?.['x-death'] as Array<Record<string, unknown>> | undefined
      )?.[0];
      const originalExchange = String(xDeath?.['exchange'] ?? EXCHANGE);
      const originalRoutingKey = String(
        (xDeath?.['routing-keys'] as string[] | undefined)?.[0] ?? msg.fields.routingKey,
      );

      // Republish with clean retry count — gives the message 3 fresh attempts
      channel.publish(originalExchange, originalRoutingKey, msg.content, {
        persistent: true,
        headers: {
          ...msg.properties.headers,
          'x-retry-count': 0,
        },
      });
      channel.ack(msg);

      return reply.send({ retried: true, routingKey: originalRoutingKey });
    });
  };
}
```

- [ ] **Step 6: Register `adminPlugin` in `services/order-service/src/index.ts`**

Add the import at the top with the other route imports:
```typescript
import { adminPlugin } from './routes/admin.js';
```

Add registration after the existing `app.register(eventsPlugin())` line:
```typescript
app.register(adminPlugin(channel));
```

- [ ] **Step 7: Verify admin routes**

Start order-service (`npm run dev -w @queuing/order-service`) and run:

```bash
curl -s http://localhost:3000/admin/dlq | npx -y prettier --parser json
```

Expected response:
```json
[
  { "queue": "payment-queue.dlq", "messages": 0 },
  { "queue": "inventory-order-queue.dlq", "messages": 0 },
  { "queue": "inventory-payment-queue.dlq", "messages": 0 },
  { "queue": "notification-queue.dlq", "messages": 0 },
  { "queue": "order-service-status-queue.dlq", "messages": 0 }
]
```

- [ ] **Step 8: Commit**

```bash
git add services/order-service/src/routes/admin.ts services/order-service/src/index.ts
git commit -m "feat(order-service): admin endpoints for DLQ inspection and message retry"
```

---

## Task 3: Deep health checks on all 4 services

**Files:**
- Modify: `services/order-service/src/index.ts`
- Modify: `services/payment-service/src/index.ts`
- Modify: `services/inventory-service/src/index.ts`
- Modify: `services/notification-service/src/index.ts`

**Context:** Replace the trivial `{ status: 'ok', service: '...' }` health responses with:
- **DB check:** `db.$queryRaw\`SELECT 1\`` — real round-trip, catches connection drops
- **RabbitMQ check:** `channel.checkExchange('order-events')` — passive assert, verifies channel is alive
- Both run in parallel via `Promise.allSettled`
- Response: `{ status: 'ok'|'error', db: 'ok'|'error', rabbitmq: 'ok'|'error', version: string }`
- Notification service omits `db` field (has no database)
- HTTP 200 when all ok, HTTP 503 when any field is `'error'`
- `version` reads from `process.env['GIT_SHA']` — baked in at Docker build time; falls back to `'unknown'`

**Important:** The health route must be registered AFTER `const { channel } = await connectRabbitMQ(...)` so the `channel` variable is in scope. In payment-service and inventory-service, the current `/health` route is registered BEFORE the channel is created — move it after.

- [ ] **Step 9: Update the health route in `services/order-service/src/index.ts`**

Replace the existing health route (line 33):
```typescript
app.get('/health', async () => ({ status: 'ok', service: 'order-service' }));
```

With (place it after `const { channel } = await connectRabbitMQ(RABBITMQ_URL)`):
```typescript
app.get('/health', async (_, reply) => {
  const [dbResult, mqResult] = await Promise.allSettled([
    db.$queryRaw`SELECT 1`,
    channel.checkExchange(EXCHANGE),
  ]);
  const db_status = dbResult.status === 'fulfilled' ? 'ok' : 'error';
  const rabbitmq = mqResult.status === 'fulfilled' ? 'ok' : 'error';
  const version = process.env['GIT_SHA'] ?? 'unknown';
  const ok = db_status === 'ok' && rabbitmq === 'ok';
  return reply.code(ok ? 200 : 503).send({
    status: ok ? 'ok' : 'error',
    db: db_status,
    rabbitmq,
    version,
  });
});
```

Also add `EXCHANGE` to the import from `@queuing/shared` on line 3 (it is already imported — confirm it's in the import list; if not, add it).

- [ ] **Step 10: Update the health route in `services/payment-service/src/index.ts`**

Remove the current health route (line 23):
```typescript
app.get('/health', async () => ({ status: 'ok', service: 'payment-service' }));
```

After `const { channel } = await connectRabbitMQ(RABBITMQ_URL)` (currently line 25), add:
```typescript
app.get('/health', async (_, reply) => {
  const [dbResult, mqResult] = await Promise.allSettled([
    db.$queryRaw`SELECT 1`,
    channel.checkExchange(EXCHANGE),
  ]);
  const db_status = dbResult.status === 'fulfilled' ? 'ok' : 'error';
  const rabbitmq = mqResult.status === 'fulfilled' ? 'ok' : 'error';
  const version = process.env['GIT_SHA'] ?? 'unknown';
  const ok = db_status === 'ok' && rabbitmq === 'ok';
  return reply.code(ok ? 200 : 503).send({
    status: ok ? 'ok' : 'error',
    db: db_status,
    rabbitmq,
    version,
  });
});
```

Add `EXCHANGE` to the import from `@queuing/shared` if not already present.

- [ ] **Step 11: Update the health route in `services/inventory-service/src/index.ts`**

Remove the current health route (line 29):
```typescript
app.get('/health', async () => ({ status: 'ok', service: 'inventory-service' }));
```

After `const { channel } = await connectRabbitMQ(RABBITMQ_URL)` (currently line 21), add:
```typescript
app.get('/health', async (_, reply) => {
  const [dbResult, mqResult] = await Promise.allSettled([
    db.$queryRaw`SELECT 1`,
    channel.checkExchange(EXCHANGE),
  ]);
  const db_status = dbResult.status === 'fulfilled' ? 'ok' : 'error';
  const rabbitmq = mqResult.status === 'fulfilled' ? 'ok' : 'error';
  const version = process.env['GIT_SHA'] ?? 'unknown';
  const ok = db_status === 'ok' && rabbitmq === 'ok';
  return reply.code(ok ? 200 : 503).send({
    status: ok ? 'ok' : 'error',
    db: db_status,
    rabbitmq,
    version,
  });
});
```

Add `EXCHANGE` to the import from `@queuing/shared` if not already present.

- [ ] **Step 12: Update the health route in `services/notification-service/src/index.ts`**

Remove the current health route (line 28):
```typescript
app.get('/health', async () => ({ status: 'ok', service: 'notification-service' }));
```

After `const { channel } = await connectRabbitMQ(RABBITMQ_URL)` (currently line 31), add (no `db` field — notification-service has no database):
```typescript
app.get('/health', async (_, reply) => {
  const [mqResult] = await Promise.allSettled([
    channel.checkExchange(EXCHANGE),
  ]);
  const rabbitmq = mqResult.status === 'fulfilled' ? 'ok' : 'error';
  const version = process.env['GIT_SHA'] ?? 'unknown';
  const ok = rabbitmq === 'ok';
  return reply.code(ok ? 200 : 503).send({
    status: ok ? 'ok' : 'error',
    rabbitmq,
    version,
  });
});
```

Add `EXCHANGE` to the import from `@queuing/shared` if not already present.

- [ ] **Step 13: Verify health checks**

Start all services (with infra running) and curl each:

```bash
curl -s http://localhost:3000/health
# Expected: {"status":"ok","db":"ok","rabbitmq":"ok","version":"unknown"}

curl -s http://localhost:3001/health
# Expected: {"status":"ok","db":"ok","rabbitmq":"ok","version":"unknown"}

curl -s http://localhost:3002/health
# Expected: {"status":"ok","db":"ok","rabbitmq":"ok","version":"unknown"}

curl -s http://localhost:3003/health
# Expected: {"status":"ok","rabbitmq":"ok","version":"unknown"}
```

- [ ] **Step 14: Commit**

```bash
git add services/order-service/src/index.ts \
        services/payment-service/src/index.ts \
        services/inventory-service/src/index.ts \
        services/notification-service/src/index.ts
git commit -m "feat: deep health checks (db + rabbitmq + version) on all services"
```

---

## Task 4: Swagger / OpenAPI on Order Service

**Files:**
- Modify: `services/order-service/src/index.ts` (register swagger before routes)
- Modify: `services/order-service/src/routes/orders.ts` (add `schema:` to all 4 routes)
- Modify: `services/order-service/src/routes/events.ts` (add `schema:` to both SSE routes)
- Modify: `services/order-service/src/routes/admin.ts` (add `schema:` to both admin routes)

**Context:** `@fastify/swagger` and `@fastify/swagger-ui` are already in `package.json`. Register swagger BEFORE route plugins (plugins run in registration order). Docs served at `GET /docs`. Inline JSON schemas on each route definition — Fastify generates the OpenAPI spec automatically.

- [ ] **Step 15: Register Swagger in `services/order-service/src/index.ts`**

Add imports after the existing imports at the top of the file:
```typescript
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
```

After `await app.register(cors, { origin: true })` and BEFORE `const { channel } = await connectRabbitMQ(...)`, add:
```typescript
await app.register(swagger, {
  openapi: {
    openapi: '3.0.0',
    info: {
      title: 'Order Service API',
      version: '1.0.0',
      description:
        'REST API for the event-driven Order Processing System. ' +
        'Backend services communicate via RabbitMQ — see the Events tag for async contracts.',
    },
    tags: [
      { name: 'Orders', description: 'Order CRUD and status management' },
      { name: 'Events', description: 'Server-Sent Event streams (SSE)' },
      { name: 'Admin', description: 'Dead Letter Queue inspection and retry' },
      { name: 'Health', description: 'Service health and version' },
      {
        name: 'Async Events',
        description:
          '**Event contracts (async, via RabbitMQ):**\n\n' +
          '| Routing Key | Published by | Consumed by |\n' +
          '|-------------|-------------|-------------|\n' +
          '| `order.created` | Order Service | Payment, Inventory, Notification |\n' +
          '| `payment.completed` | Payment Service | Inventory, Notification, Order Service |\n' +
          '| `payment.failed` | Payment Service | Inventory, Notification, Order Service |\n' +
          '| `inventory.reserved` | Inventory Service | Notification, Order Service |\n' +
          '| `inventory.released` | Inventory Service | Notification, Order Service |',
      },
    ],
  },
});

await app.register(swaggerUi, {
  routePrefix: '/docs',
  uiConfig: { docExpansion: 'list' },
});
```

- [ ] **Step 16: Add schemas to `services/order-service/src/routes/orders.ts`**

Replace the full file content with the schema-annotated version:

```typescript
import type { FastifyPluginAsync } from 'fastify';
import type { Channel } from 'amqplib';
import { OrderStatus } from '../generated/prisma/index.js';
import { createEvent, publishEvent, ROUTING_KEYS } from '@queuing/shared';
import type { OrderCreatedEvent } from '@queuing/shared';
import { db } from '../db.js';
import { pushToOrder } from '../sse.js';

interface OrderBody {
  customerEmail: string;
  items: Array<{ productId: string; quantity: number; price: number }>;
  totalAmount: number;
}

interface StatusBody {
  status: OrderStatus;
}

interface PaginationQuery {
  page?: number;
  limit?: number;
}

const orderShape = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    customerEmail: { type: 'string' },
    items: { type: 'array' },
    totalAmount: { type: 'number' },
    status: { type: 'string', enum: ['PENDING', 'CONFIRMED', 'PAID', 'SHIPPED', 'FAILED'] },
    correlationId: { type: 'string' },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
} as const;

const errorShape = {
  type: 'object',
  properties: { error: { type: 'string' } },
} as const;

export function ordersPlugin(channel: Channel): FastifyPluginAsync {
  return async function (app) {
    app.post<{ Body: OrderBody }>('/orders', {
      schema: {
        tags: ['Orders'],
        summary: 'Create a new order',
        body: {
          type: 'object',
          required: ['customerEmail', 'items', 'totalAmount'],
          properties: {
            customerEmail: { type: 'string', format: 'email' },
            items: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                required: ['productId', 'quantity', 'price'],
                properties: {
                  productId: { type: 'string' },
                  quantity: { type: 'integer', minimum: 1 },
                  price: { type: 'number', minimum: 0 },
                },
              },
            },
            totalAmount: { type: 'number', minimum: 0 },
          },
        },
        response: {
          201: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              status: { type: 'string' },
              correlationId: { type: 'string' },
              createdAt: { type: 'string', format: 'date-time' },
            },
          },
          400: errorShape,
        },
      },
    }, async (request, reply) => {
      const { customerEmail, items, totalAmount } = request.body ?? {};

      if (!items || items.length === 0 || !totalAmount || totalAmount <= 0) {
        return reply.code(400).send({ error: 'items must be non-empty and totalAmount must be positive' });
      }

      const correlationId = crypto.randomUUID();
      const order = await db.order.create({
        data: { customerEmail, items, totalAmount, status: 'PENDING', correlationId },
      });

      const fullEvent = createEvent<OrderCreatedEvent>(
        'order.created',
        { orderId: order.id, customerEmail, items, totalAmount },
        correlationId,
      );
      publishEvent(channel, ROUTING_KEYS.ORDER_CREATED, fullEvent);

      request.log.info({ correlationId: order.correlationId, orderId: order.id }, 'order created');
      return reply.code(201).send({
        id: order.id,
        status: order.status,
        correlationId: order.correlationId,
        createdAt: order.createdAt,
      });
    });

    app.get<{ Querystring: PaginationQuery }>('/orders', {
      schema: {
        tags: ['Orders'],
        summary: 'List all orders (paginated)',
        querystring: {
          type: 'object',
          properties: {
            page: { type: 'integer', minimum: 1, default: 1 },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              data: { type: 'array', items: orderShape },
              total: { type: 'integer' },
              page: { type: 'integer' },
              limit: { type: 'integer' },
            },
          },
        },
      },
    }, async (request, reply) => {
      const page = Math.max(1, Number(request.query.page ?? 1));
      const limit = Math.min(100, Math.max(1, Number(request.query.limit ?? 20)));
      const skip = (page - 1) * limit;
      const [data, total] = await Promise.all([
        db.order.findMany({ skip, take: limit, orderBy: { createdAt: 'desc' } }),
        db.order.count(),
      ]);
      return reply.send({ data, total, page, limit });
    });

    app.get<{ Params: { id: string } }>('/orders/:id', {
      schema: {
        tags: ['Orders'],
        summary: 'Get a single order by ID',
        params: {
          type: 'object',
          properties: { id: { type: 'string', description: 'Order UUID' } },
          required: ['id'],
        },
        response: { 200: orderShape, 404: errorShape },
      },
    }, async (request, reply) => {
      const order = await db.order.findUnique({ where: { id: request.params.id } });
      if (!order) return reply.code(404).send({ error: 'Order not found' });
      return reply.send(order);
    });

    app.patch<{ Params: { id: string }; Body: StatusBody }>('/orders/:id/status', {
      schema: {
        tags: ['Orders'],
        summary: 'Update order status',
        params: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
        body: {
          type: 'object',
          required: ['status'],
          properties: {
            status: { type: 'string', enum: ['PENDING', 'CONFIRMED', 'PAID', 'SHIPPED', 'FAILED'] },
          },
        },
        response: { 200: orderShape, 404: errorShape },
      },
    }, async (request, reply) => {
      const { status } = request.body ?? {};
      const { id } = request.params;
      const existing = await db.order.findUnique({ where: { id } });
      if (!existing) return reply.code(404).send({ error: 'Order not found' });
      const updated = await db.order.update({ where: { id }, data: { status } });
      pushToOrder(id, { type: 'status_update', orderId: id, status });
      return reply.send(updated);
    });
  };
}
```

- [ ] **Step 17: Add schemas to `services/order-service/src/routes/events.ts`**

Replace the full file content:

```typescript
import type { FastifyPluginAsync } from 'fastify';
import {
  addOrderClient,
  removeOrderClient,
  addGlobalClient,
  removeGlobalClient,
} from '../sse.js';

export function eventsPlugin(): FastifyPluginAsync {
  return async function (app) {
    app.get<{ Params: { id: string } }>('/orders/:id/stream', {
      schema: {
        tags: ['Events'],
        summary: 'Stream real-time status updates for a single order (SSE)',
        description:
          'Returns `Content-Type: text/event-stream`. ' +
          'Events: `data: {"type":"order.created"|"payment.completed"|..., "orderId":"<id>", ...}`. ' +
          'Heartbeats: `:heartbeat` comment every 30 s. Connect with `new EventSource("/orders/<id>/stream")`.',
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', description: 'Order UUID' } },
        },
      },
    }, async (request, reply) => {
      const { id } = request.params;
      const res = reply.raw;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      res.write(':ok\n\n');
      addOrderClient(id, res);
      const heartbeat = setInterval(() => { res.write(':heartbeat\n\n'); }, 30_000);
      request.raw.on('close', () => {
        clearInterval(heartbeat);
        removeOrderClient(id, res);
      });
    });

    app.get('/events/stream', {
      schema: {
        tags: ['Events'],
        summary: 'Stream all system events across all orders (SSE)',
        description:
          'Returns `Content-Type: text/event-stream`. ' +
          'Events: all routing-key events from the RabbitMQ topic exchange in real-time. ' +
          'Connect with `new EventSource("/events/stream")`.',
      },
    }, async (request, reply) => {
      const res = reply.raw;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      res.write(':ok\n\n');
      addGlobalClient(res);
      const heartbeat = setInterval(() => { res.write(':heartbeat\n\n'); }, 30_000);
      request.raw.on('close', () => {
        clearInterval(heartbeat);
        removeGlobalClient(res);
      });
    });
  };
}
```

- [ ] **Step 18: Add schemas to `services/order-service/src/routes/admin.ts`**

In `admin.ts`, add `schema:` blocks to both routes. Replace the two route definitions (keep everything else the same):

```typescript
// Replace the GET /admin/dlq route definition:
app.get('/admin/dlq', {
  schema: {
    tags: ['Admin'],
    summary: 'List all DLQ queues with message counts',
    response: {
      200: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            queue: { type: 'string' },
            messages: { type: 'integer' },
          },
        },
      },
    },
  },
}, async (_request, reply) => {
  // ... existing handler body unchanged
});

// Replace the POST /admin/dlq/retry route definition:
app.post<{ Body: RetryBody }>('/admin/dlq/retry', {
  schema: {
    tags: ['Admin'],
    summary: 'Retry one message from a DLQ queue',
    description: 'Pulls one message from the specified DLQ, republishes it to the original queue with a fresh retry count (3 new attempts), and acks it.',
    body: {
      type: 'object',
      required: ['queue'],
      properties: {
        queue: {
          type: 'string',
          enum: [
            'payment-queue.dlq',
            'inventory-order-queue.dlq',
            'inventory-payment-queue.dlq',
            'notification-queue.dlq',
            'order-service-status-queue.dlq',
          ],
        },
      },
    },
    response: {
      200: {
        oneOf: [
          { type: 'object', properties: { retried: { type: 'boolean', enum: [true] }, routingKey: { type: 'string' } } },
          { type: 'object', properties: { retried: { type: 'boolean', enum: [false] } } },
        ],
      },
    },
  },
}, async (request, reply) => {
  // ... existing handler body unchanged
});
```

Also add the health route schema in `services/order-service/src/index.ts`:

```typescript
// Replace the health route registration with:
app.get('/health', {
  schema: {
    tags: ['Health'],
    summary: 'Service health check',
    response: {
      200: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['ok', 'error'] },
          db: { type: 'string', enum: ['ok', 'error'] },
          rabbitmq: { type: 'string', enum: ['ok', 'error'] },
          version: { type: 'string' },
        },
      },
      503: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['error'] },
          db: { type: 'string' },
          rabbitmq: { type: 'string' },
          version: { type: 'string' },
        },
      },
    },
  },
}, async (_, reply) => {
  // ... existing handler body from Task 3
});
```

- [ ] **Step 19: Verify Swagger UI**

Start order-service: `npm run dev -w @queuing/order-service`

Open http://localhost:3000/docs in a browser.

Expected: Swagger UI loads with 5 tag groups (Orders, Events, Admin, Health, Async Events). All 9 routes are visible. The Events routes show `text/event-stream` description. The Admin section shows DLQ queue names in the enum.

- [ ] **Step 20: Commit**

```bash
git add services/order-service/src/index.ts \
        services/order-service/src/routes/orders.ts \
        services/order-service/src/routes/events.ts \
        services/order-service/src/routes/admin.ts
git commit -m "feat(order-service): Swagger/OpenAPI docs on all routes via @fastify/swagger"
```

---

## Task 5: Multi-stage Dockerfiles for all 5 services

**Files:**
- Create: `services/order-service/Dockerfile`
- Create: `services/payment-service/Dockerfile`
- Create: `services/inventory-service/Dockerfile`
- Create: `services/notification-service/Dockerfile`
- Create: `frontend/Dockerfile`
- Create: `frontend/nginx.conf`

**Context:** Two-stage builds: `builder` compiles everything; `runner` has only what's needed to execute. Prisma services run `prisma migrate deploy` before the server starts — this requires copying the `prisma/` directory (schema + migrations) into the runner. Prisma generates its client to `src/generated/prisma/` but `tsc` does not copy `.js` files from there to `dist/` — the runner stage must explicitly copy `src/generated/prisma/` → `dist/generated/prisma/` to match the compiled import path. Use `npm ci --ignore-scripts` to avoid the `postinstall: prisma generate` running before source files are present; run `prisma generate` manually after copying source.

- [ ] **Step 21: Create `services/order-service/Dockerfile`**

```dockerfile
FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY services/order-service/package.json ./services/order-service/
RUN npm ci --ignore-scripts

COPY packages/shared/ ./packages/shared/
COPY services/order-service/ ./services/order-service/
RUN npm run build -w @queuing/shared
RUN npm run build -w @queuing/order-service
RUN npx prisma generate --schema=services/order-service/prisma/schema.prisma

FROM node:20-alpine AS runner
WORKDIR /app

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder /app/services/order-service/dist ./services/order-service/dist
COPY --from=builder /app/services/order-service/package.json ./services/order-service/package.json
COPY --from=builder /app/services/order-service/src/generated ./services/order-service/dist/generated
COPY --from=builder /app/services/order-service/prisma ./services/order-service/prisma

ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
EXPOSE 3000

CMD ["sh", "-c", "npx prisma migrate deploy --schema=/app/services/order-service/prisma/schema.prisma && node /app/services/order-service/dist/index.js"]
```

- [ ] **Step 22: Create `services/payment-service/Dockerfile`**

```dockerfile
FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY services/payment-service/package.json ./services/payment-service/
RUN npm ci --ignore-scripts

COPY packages/shared/ ./packages/shared/
COPY services/payment-service/ ./services/payment-service/
RUN npm run build -w @queuing/shared
RUN npm run build -w @queuing/payment-service
RUN npx prisma generate --schema=services/payment-service/prisma/schema.prisma

FROM node:20-alpine AS runner
WORKDIR /app

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder /app/services/payment-service/dist ./services/payment-service/dist
COPY --from=builder /app/services/payment-service/package.json ./services/payment-service/package.json
COPY --from=builder /app/services/payment-service/src/generated ./services/payment-service/dist/generated
COPY --from=builder /app/services/payment-service/prisma ./services/payment-service/prisma

ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
EXPOSE 3001

CMD ["sh", "-c", "npx prisma migrate deploy --schema=/app/services/payment-service/prisma/schema.prisma && node /app/services/payment-service/dist/index.js"]
```

- [ ] **Step 23: Create `services/inventory-service/Dockerfile`**

```dockerfile
FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY services/inventory-service/package.json ./services/inventory-service/
RUN npm ci --ignore-scripts

COPY packages/shared/ ./packages/shared/
COPY services/inventory-service/ ./services/inventory-service/
RUN npm run build -w @queuing/shared
RUN npm run build -w @queuing/inventory-service
RUN npx prisma generate --schema=services/inventory-service/prisma/schema.prisma

FROM node:20-alpine AS runner
WORKDIR /app

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder /app/services/inventory-service/dist ./services/inventory-service/dist
COPY --from=builder /app/services/inventory-service/package.json ./services/inventory-service/package.json
COPY --from=builder /app/services/inventory-service/src/generated ./services/inventory-service/dist/generated
COPY --from=builder /app/services/inventory-service/prisma ./services/inventory-service/prisma

ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
EXPOSE 3002

CMD ["sh", "-c", "npx prisma migrate deploy --schema=/app/services/inventory-service/prisma/schema.prisma && node /app/services/inventory-service/dist/index.js"]
```

- [ ] **Step 24: Create `services/notification-service/Dockerfile`**

```dockerfile
FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/
COPY services/notification-service/package.json ./services/notification-service/
RUN npm ci --ignore-scripts

COPY packages/shared/ ./packages/shared/
COPY services/notification-service/ ./services/notification-service/
RUN npm run build -w @queuing/shared
RUN npm run build -w @queuing/notification-service

FROM node:20-alpine AS runner
WORKDIR /app

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder /app/services/notification-service/dist ./services/notification-service/dist
COPY --from=builder /app/services/notification-service/package.json ./services/notification-service/package.json

ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
EXPOSE 3003

CMD ["node", "/app/services/notification-service/dist/index.js"]
```

- [ ] **Step 25: Create `frontend/nginx.conf`**

```nginx
server {
    listen 80;
    root /usr/share/nginx/html;
    index index.html;

    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

- [ ] **Step 26: Create `frontend/Dockerfile`**

```dockerfile
FROM node:20-alpine AS builder
WORKDIR /app

COPY frontend/package.json frontend/package-lock.json* ./
RUN npm ci

COPY frontend/ ./
ARG VITE_API_URL=http://localhost:3000
ENV VITE_API_URL=$VITE_API_URL
RUN npm run build

FROM nginx:alpine AS runner
COPY --from=builder /app/dist /usr/share/nginx/html
COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
```

**Note:** The frontend Dockerfile is context-agnostic — its `build context` in docker-compose must be `./frontend` (not `.`), unlike the backend services which use the monorepo root as context.

- [ ] **Step 27: Verify order-service Dockerfile builds**

Run from the repo root:
```bash
docker build -f services/order-service/Dockerfile -t order-service-test .
```

Expected: Build completes without errors. Both stages succeed. The runner image is ~200-300MB.

- [ ] **Step 28: Commit**

```bash
git add services/order-service/Dockerfile \
        services/payment-service/Dockerfile \
        services/inventory-service/Dockerfile \
        services/notification-service/Dockerfile \
        frontend/Dockerfile \
        frontend/nginx.conf
git commit -m "feat: multi-stage Dockerfiles for all services and frontend"
```

---

## Task 6: Update `docker-compose.yml`

**Files:**
- Modify: `docker-compose.yml`

**Context:** Add to each backend service: `build:` block (context = repo root, dockerfile path, GIT_SHA arg), `DISCORD_WEBHOOK_URL` env var, `healthcheck:` (wget-based — wget is built into node:20-alpine), `depends_on:` with `condition: service_healthy` for rabbitmq and postgres. Add Loki, Promtail, and Grafana services. Add `grafana-data` volume.

- [ ] **Step 29: Replace `docker-compose.yml` with the full updated version**

```yaml
services:
  rabbitmq:
    image: rabbitmq:3-management
    container_name: queuing-rabbitmq
    ports:
      - "5672:5672"
      - "15672:15672"
    environment:
      RABBITMQ_DEFAULT_USER: guest
      RABBITMQ_DEFAULT_PASS: guest
    volumes:
      - rabbitmq-data:/var/lib/rabbitmq
    healthcheck:
      test: ["CMD", "rabbitmq-diagnostics", "ping"]
      interval: 10s
      timeout: 5s
      retries: 10
      start_period: 20s
    networks:
      - queuing-network

  postgres:
    image: postgres:16
    container_name: queuing-postgres
    ports:
      - "5433:5432"
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: postgres
      POSTGRES_DB: postgres
    volumes:
      - postgres-data:/var/lib/postgresql/data
      - ./postgres-init:/docker-entrypoint-initdb.d:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 5s
      timeout: 5s
      retries: 10
      start_period: 10s
    networks:
      - queuing-network

  order-service:
    build:
      context: .
      dockerfile: services/order-service/Dockerfile
      args:
        GIT_SHA: ${GIT_SHA:-unknown}
    container_name: queuing-order-service
    ports:
      - "3000:3000"
    environment:
      DATABASE_URL: postgresql://postgres:postgres@postgres:5432/orders_db
      RABBITMQ_URL: amqp://guest:guest@rabbitmq:5672
      DISCORD_WEBHOOK_URL: ${DISCORD_WEBHOOK_URL:-}
    depends_on:
      rabbitmq:
        condition: service_healthy
      postgres:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost:3000/health"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 15s
    networks:
      - queuing-network

  payment-service:
    build:
      context: .
      dockerfile: services/payment-service/Dockerfile
      args:
        GIT_SHA: ${GIT_SHA:-unknown}
    container_name: queuing-payment-service
    ports:
      - "3001:3001"
    environment:
      DATABASE_URL: postgresql://postgres:postgres@postgres:5432/payments_db
      RABBITMQ_URL: amqp://guest:guest@rabbitmq:5672
      DISCORD_WEBHOOK_URL: ${DISCORD_WEBHOOK_URL:-}
    depends_on:
      rabbitmq:
        condition: service_healthy
      postgres:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost:3001/health"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 15s
    networks:
      - queuing-network

  inventory-service:
    build:
      context: .
      dockerfile: services/inventory-service/Dockerfile
      args:
        GIT_SHA: ${GIT_SHA:-unknown}
    container_name: queuing-inventory-service
    ports:
      - "3002:3002"
    environment:
      DATABASE_URL: postgresql://postgres:postgres@postgres:5432/inventory_db
      RABBITMQ_URL: amqp://guest:guest@rabbitmq:5672
      DISCORD_WEBHOOK_URL: ${DISCORD_WEBHOOK_URL:-}
    depends_on:
      rabbitmq:
        condition: service_healthy
      postgres:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost:3002/health"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 15s
    networks:
      - queuing-network

  notification-service:
    build:
      context: .
      dockerfile: services/notification-service/Dockerfile
      args:
        GIT_SHA: ${GIT_SHA:-unknown}
    container_name: queuing-notification-service
    ports:
      - "3003:3003"
    environment:
      RABBITMQ_URL: amqp://guest:guest@rabbitmq:5672
      DISCORD_WEBHOOK_URL: ${DISCORD_WEBHOOK_URL:-}
    depends_on:
      rabbitmq:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost:3003/health"]
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 15s
    networks:
      - queuing-network

  frontend:
    build:
      context: ./frontend
      dockerfile: Dockerfile
      args:
        VITE_API_URL: http://localhost:3000
    container_name: queuing-frontend
    ports:
      - "80:80"
    depends_on:
      order-service:
        condition: service_healthy
    networks:
      - queuing-network

  loki:
    image: grafana/loki:latest
    container_name: queuing-loki
    ports:
      - "3100:3100"
    command: -config.file=/etc/loki/local-config.yaml
    networks:
      - queuing-network

  promtail:
    image: grafana/promtail:latest
    container_name: queuing-promtail
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - ./observability/promtail-config.yml:/etc/promtail/config.yml:ro
    command: -config.file=/etc/promtail/config.yml
    depends_on:
      - loki
    networks:
      - queuing-network

  grafana:
    image: grafana/grafana:latest
    container_name: queuing-grafana
    ports:
      - "3030:3000"
    environment:
      GF_SECURITY_ADMIN_PASSWORD: admin
    volumes:
      - grafana-data:/var/lib/grafana
      - ./observability/grafana/provisioning:/etc/grafana/provisioning:ro
    depends_on:
      - loki
    networks:
      - queuing-network

volumes:
  rabbitmq-data:
  postgres-data:
  grafana-data:

networks:
  queuing-network:
    driver: bridge
```

- [ ] **Step 30: Validate docker-compose syntax**

```bash
docker compose config --quiet
```

Expected: exits 0 with no errors.

- [ ] **Step 31: Commit**

```bash
git add docker-compose.yml
git commit -m "feat: add build blocks, service healthchecks, and observability stack to docker-compose"
```

---

## Task 7: Observability configs (Promtail + Grafana)

**Files:**
- Create: `observability/promtail-config.yml`
- Create: `observability/grafana/provisioning/datasources/loki.yml`

**Context:** Promtail uses Docker socket auto-discovery — it reads container logs directly from the Docker socket and labels each log line with the Compose service name. Grafana provisioning auto-wires Loki as the default datasource on first boot; no manual Grafana setup needed.

- [ ] **Step 32: Create `observability/promtail-config.yml`**

```bash
mkdir -p observability/grafana/provisioning/datasources
```

```yaml
server:
  http_listen_port: 9080
  grpc_listen_port: 0

positions:
  filename: /tmp/positions.yaml

clients:
  - url: http://loki:3100/loki/api/v1/push

scrape_configs:
  - job_name: docker
    docker_sd_configs:
      - host: unix:///var/run/docker.sock
        refresh_interval: 5s
    relabel_configs:
      - source_labels: ['__meta_docker_container_label_com_docker_compose_service']
        target_label: service_name
      - source_labels: ['__meta_docker_container_name']
        target_label: container_name
      - source_labels: ['__meta_docker_container_label_com_docker_compose_service']
        regex: '.+'
        action: keep
```

- [ ] **Step 33: Create `observability/grafana/provisioning/datasources/loki.yml`**

```yaml
apiVersion: 1

datasources:
  - name: Loki
    type: loki
    access: proxy
    url: http://loki:3100
    isDefault: true
    version: 1
    editable: false
```

- [ ] **Step 34: Verify the full stack boots**

```bash
export GIT_SHA=$(git rev-parse --short HEAD)
docker compose up --build -d
```

Wait ~60 seconds for all services to pass their health checks, then:

```bash
docker compose ps
```

Expected: All services show `Up (healthy)`. Then:

```bash
curl -s http://localhost:3000/health
# Expected: {"status":"ok","db":"ok","rabbitmq":"ok","version":"<7-char-sha>"}
```

Open http://localhost:3030 in a browser (Grafana, admin/admin). Go to Explore → select Loki datasource → run:

```logql
{service_name=~".+"}
```

Expected: logs from all services appear.

- [ ] **Step 35: Commit**

```bash
git add observability/
git commit -m "feat: Promtail + Grafana provisioning for log observability via Loki"
```

---

## Task 8: Update `CLAUDE.md`

**Files:**
- Modify: `CLAUDE.md`

**Context:** The current CLAUDE.md is thin — it doesn't reflect Phase 4 features (DLQ, admin routes, health checks, Swagger, Docker, observability), nor the observability stack. Update it so future sessions have an accurate mental model.

- [ ] **Step 36: Replace the CLAUDE.md content with an up-to-date version**

```markdown
# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

An **event-driven microservices Order Processing System** built for CV/portfolio purposes. 4 independent backend services communicate via RabbitMQ, with a React frontend showing real-time order status via Server-Sent Events (SSE). See `DESIGN.md` for architecture and `docs/superpowers/specs/` for phase design specs.

## Architecture

```
Frontend (React + Vite) → port 5173 dev / 80 Docker
  └── REST POST → Order Service (3000) → publishes to RabbitMQ topic exchange (order-events)
                                                ├── Payment Service (3001)   — consumes order.created
                                                ├── Inventory Service (3002) — consumes order.created / payment.*
                                                └── Notification Service (3003) — consumes all events
                  Order Service ← subscribes to status update events → pushes to frontend via SSE
```

## Tech Stack

**Backend services:** Node.js + TypeScript, Fastify, Prisma + PostgreSQL, amqplib (RabbitMQ), Pino (structured JSON logging)

**Shared package (`@queuing/shared`):** Event type definitions, RabbitMQ connect/publish/consume helpers, Zod schema validation. `consumeEvent` handles DLQ routing + 3-attempt retry with Discord alerting.

**Frontend:** React + Vite + TypeScript, Tailwind CSS v4, React Router, native `EventSource` API

**Infrastructure:** Docker Compose — `rabbitmq:3-management` (5672 + 15672), `postgres:16` (5433), Grafana (3030), Loki (3100), Promtail

**Testing:** Vitest (unit), Testcontainers (integration) — Phase 6, not yet implemented

**Monorepo:** npm workspaces

## Key Patterns

- **Topic exchange routing** — single `order-events` exchange; events routed by key pattern (`order.*`, `payment.*`, `inventory.*`)
- **DLQ with retry** — `consumeEvent` tracks delivery count via `x-retry-count` header; 3rd failure fires Discord webhook + dead-letters to `${queue}.dlq`; hybrid DLQ topology: single `dlq` direct exchange with per-queue DLQ queues
- **Manual ack + idempotency** — consumers check DB before processing; ack only after success
- **SSE bridge** — Order Service maintains `Map<orderId, Set<SSEClient>>`; consumes RabbitMQ status events; pushes to frontend in real time
- **Correlation IDs** — passed through all events for distributed tracing
- **Graceful shutdown** — each service handles SIGTERM: stops consuming, closes channel, closes app, disconnects DB
- **Structured logging** — Pino writes JSON to stdout; Docker captures it; Promtail ships to Loki; Grafana queries

## Running locally

```bash
# Start infra only
docker compose up rabbitmq postgres -d

# Start individual services (separate terminals)
npm run dev -w @queuing/order-service
npm run dev -w @queuing/payment-service
npm run dev -w @queuing/inventory-service
npm run dev -w @queuing/notification-service
npm run dev -w frontend

# Start the full stack with Docker (builds all images)
export GIT_SHA=$(git rev-parse --short HEAD)
docker compose up --build
```

## Key endpoints (Order Service — port 3000)

| Method | Route | Description |
|--------|-------|-------------|
| POST | `/orders` | Create order + publish `order.created` event |
| GET | `/orders` | List orders (paginated) |
| GET | `/orders/:id` | Single order |
| PATCH | `/orders/:id/status` | Update status |
| GET | `/orders/:id/stream` | SSE stream for one order |
| GET | `/events/stream` | SSE stream for all events |
| GET | `/admin/dlq` | DLQ queue message counts |
| POST | `/admin/dlq/retry` | Retry one message from a DLQ queue |
| GET | `/health` | Deep health: db + rabbitmq + version |
| GET | `/docs` | Swagger/OpenAPI UI |

## Observability

Grafana at http://localhost:3030 (admin/admin). Loki datasource auto-provisioned.

Useful LogQL queries:
```logql
# All logs from one service
{service_name="payment-service"}

# Trace one order across all services
{service_name=~".+"} | json | correlationId="<id>"

# All errors
{service_name=~".+"} | json | level="error"
```

## Behavioral Guidelines

*Derived from Andrej Karpathy's observations on LLM coding pitfalls.*

**Tradeoff:** These guidelines bias toward caution over speed. For trivial tasks, use judgment.

### 1. Think Before Coding
**Don't assume. Don't hide confusion. Surface tradeoffs.**
- State assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them.
- If something is unclear, stop and ask.

### 2. Simplicity First
**Minimum code that solves the problem. Nothing speculative.**
- No features beyond what was asked.
- No abstractions for single-use code.
- If you write 200 lines and it could be 50, rewrite it.

### 3. Surgical Changes
**Touch only what you must.**
- Don't refactor adjacent code that isn't broken.
- Match existing style.
- Every changed line should trace directly to the user's request.

### 4. Goal-Driven Execution
**Define success criteria. Loop until verified.**
- Transform tasks into verifiable goals.
- For multi-step tasks, state a brief plan with verification steps.
```

- [ ] **Step 37: Commit**

```bash
git add CLAUDE.md
git commit -m "docs: update CLAUDE.md to reflect Phase 4 + 4.5 production features"
```

---

## Self-Review

### Spec coverage check

| Spec requirement | Task |
|-----------------|------|
| DLQ hybrid topology (single dlq exchange + per-queue DLQ queues) | Task 1 |
| x-delivery-count → 3 attempts before DLQ | Task 1 (via x-retry-count) |
| Discord alert at count == 3, event-driven (not polling) | Task 1 |
| Admin GET /admin/dlq with message counts | Task 2 |
| Admin POST /admin/dlq/retry with x-death republish | Task 2 |
| Deep health check: db + rabbitmq + version on all 4 services | Task 3 |
| HTTP 503 on health failure | Task 3 |
| Swagger on Order Service only (9 routes + event contracts) | Task 4 |
| Multi-stage Dockerfiles for all 5 services | Task 5 |
| Prisma migrate deploy in runner CMD | Tasks 5 (steps 21-23) |
| GIT_SHA baked in via Docker ARG | Tasks 5-6 |
| nginx.conf SPA fallback for React Router | Task 5 (step 25) |
| docker-compose build blocks | Task 6 |
| Service healthchecks using wget | Task 6 |
| depends_on condition: service_healthy | Task 6 |
| DISCORD_WEBHOOK_URL env in all services | Task 6 |
| Loki + Promtail + Grafana in docker-compose | Task 6 |
| Promtail Docker socket auto-discovery + service_name label | Task 7 |
| Grafana Loki datasource auto-provisioned | Task 7 |
| CLAUDE.md updated | Task 8 |

All spec requirements covered. No gaps found.

### Known limitation

The spec says "x-delivery-count header" for retry tracking. This header is only automatically populated by RabbitMQ for Quorum Queues (not Classic Queues, which we use). Task 1 implements the equivalent behavior via a custom `x-retry-count` header with ack+republish, which achieves identical semantics on Classic Queues.
