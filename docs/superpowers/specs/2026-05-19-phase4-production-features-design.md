# Phase 4 + 4.5 — Production Features Design

## Overview

Adds production-readiness to the event-driven microservices system: Dead Letter Queue with Discord alerting, multi-stage Dockerfiles, deep health checks with commit hash, Swagger docs on the Order Service, and a Grafana + Loki + Promtail observability stack.

---

## 1. Dead Letter Queue (DLQ)

### Topology — Hybrid approach

A single `dlq` direct exchange acts as the dead letter exchange for all consumer queues. Each consumer queue routes its dead letters to its own named DLQ queue via a dedicated routing key. This gives per-service observability while keeping exchange config simple.

```
payment-queue              → x-dead-letter-exchange: dlq
                             x-dead-letter-routing-key: payment-queue.dlq
                                        │
                               [dlq direct exchange]
                                        │
             ┌──────────────────────────┼──────────────────────────┐
             ▼                          ▼                          ▼
  payment-queue.dlq    inventory-order-queue.dlq    inventory-payment-queue.dlq
  notification-queue.dlq    order-service-status-queue.dlq
```

### Retry logic

The shared `consumeEvent` helper checks the `x-delivery-count` header on every delivery:
- `count < 3` — handler error → `nack(requeue: true)`
- `count >= 3` — fire Discord alert → `nack(requeue: false)` → RabbitMQ routes to DLQ

No per-service consumer code changes required.

### Discord alert at count == 3

Fires inside `consumeEvent` before the final nack. Reads `process.env.DISCORD_WEBHOOK_URL` — if unset, skips silently. Uses native `fetch` (no extra packages).

Alert payload includes: queue name, routing key, orderId, correlationId, reason.

```
🚨 Dead Letter Alert
Queue:       payment-queue
Routing Key: order.created
Order ID:    abc-123
Correlation: xyz-789
Reason:      failed after 3 attempts
```

### Admin endpoints (Order Service)

Internal routes, `/admin` prefix, no auth required for local CV project.

| Method | Route | Description |
|--------|-------|-------------|
| `GET` | `/admin/dlq` | Lists all 5 DLQ queues with message counts. Response: `[{ queue: string, messages: number }]` |
| `POST` | `/admin/dlq/retry` | Body: `{ "queue": "payment-queue.dlq" }`. Pulls one message, reads `x-death` headers, republishes to original exchange + routing key, acks. Response: `{ retried: true, routingKey: string }` or `{ retried: false }` if queue is empty |

Retry mechanics: reads `x-death[0].exchange` and `x-death[0]['routing-keys'][0]` from message headers to republish. Message re-enters the original queue with a fresh delivery count (3 new attempts). If the root cause is unfixed, it will dead-letter again.

---

## 2. Dockerfiles — Multi-Stage Builds

One `Dockerfile` per service. Two stages inside each: builder (compiles) and runner (executes). Builder is discarded after build — only the runner image is used.

### Backend services (order, payment, inventory, notification)

```
Stage 1 — builder (node:20-alpine)
  ├── Copy workspace package.json files
  ├── npm ci (full dep tree)
  ├── Copy source files
  ├── Build packages/shared → dist/
  ├── prisma generate (Prisma services only)
  └── Build service → dist/

Stage 2 — runner (node:20-alpine)
  ├── Copy node_modules from builder
  ├── Copy packages/shared/dist + package.json
  ├── Copy services/<name>/dist + package.json
  ├── Copy Prisma generated client (Prisma services only)
  ├── Copy prisma/ directory — schema + migration files (Prisma services only)
  ├── ARG GIT_SHA → ENV GIT_SHA (baked in at build time)
  ├── EXPOSE <port>
  └── CMD: run `prisma migrate deploy` then `node services/<name>/dist/index.js` (Prisma services)
        plain `node services/<name>/dist/index.js` (notification-service)
```

**Why migrations in the runner:** `prisma migrate deploy` applies any pending SQL migrations against the live database at startup. Without it, the schema doesn't exist and the service crashes immediately. The `prisma/` directory (schema + migration files) must be present in the runner image for this to work.

### Frontend

```
Stage 1 — builder (node:20-alpine)
  ├── npm ci
  ├── ARG VITE_API_URL (backend URL for production builds)
  └── npm run build → dist/

Stage 2 — runner (nginx:alpine)
  ├── Copy dist/ → /usr/share/nginx/html
  └── nginx.conf (SPA fallback: all unknown routes → index.html)
```

### docker-compose.yml updates

Each service gets a `build` block:
```yaml
build:
  context: .
  dockerfile: services/<name>/Dockerfile
  args:
    GIT_SHA: ${GIT_SHA:-unknown}
```

`GIT_SHA` is set in the shell before running `docker compose up --build`:
```bash
export GIT_SHA=$(git rev-parse --short HEAD)
docker compose up --build
```

Falls back to `"unknown"` if the env var is not set.

Each service also gets:
- `depends_on` with `condition: service_healthy` for RabbitMQ and PostgreSQL
- `environment: DISCORD_WEBHOOK_URL: ${DISCORD_WEBHOOK_URL:-}` so the Discord alert env var reaches containers
- A `healthcheck:` block hitting `GET /health` so `docker compose ps` reports all services as `Up (healthy)`:

```yaml
healthcheck:
  test: ["CMD", "wget", "-qO-", "http://localhost:<port>/health"]
  interval: 10s
  timeout: 5s
  retries: 5
  start_period: 15s
```

`wget` is used instead of `curl` because `node:20-alpine` includes it by default.

---

## 3. Health Checks

**Response shape** (HTTP 200 on healthy, 503 on any failure):
```json
{ "status": "ok", "db": "ok", "rabbitmq": "ok", "version": "a3f92c1" }
```

Notification service omits `db` field (no database).

**DB check:** `db.$queryRaw\`SELECT 1\`` — real round-trip, catches connection drops.

**RabbitMQ check:** `channel.checkExchange('order-events')` — passive assertion, verifies channel and connection are alive without modifying anything.

**Version:** `process.env.GIT_SHA` — baked in at Docker build time via `ARG GIT_SHA`.

Both checks run in parallel via `Promise.allSettled`. Either failing sets status to `"error"` and returns HTTP 503.

---

## 4. Swagger / OpenAPI (Order Service only)

**Packages:** `@fastify/swagger` + `@fastify/swagger-ui`. Docs at `GET /docs`.

Payment, inventory, and notification services expose only `/health` — not worth a full Swagger setup. Their API surface is event-driven, documented in the Order Service's Events section.

**Documented routes:**

| Route | Notes |
|-------|-------|
| `POST /orders` | Request body + 201/400 responses |
| `GET /orders` | Pagination query params + response shape |
| `GET /orders/:id` | 200/404 responses |
| `PATCH /orders/:id/status` | Status enum + 200/404 |
| `GET /health` | Status + db + rabbitmq + version fields |
| `GET /orders/:id/stream` | SSE — content-type + event format in description |
| `GET /events/stream` | SSE — content-type + event format in description |
| `GET /admin/dlq` | DLQ queue list response |
| `POST /admin/dlq/retry` | Retry request body + response |

**Event contracts section:** A dedicated tag in the Swagger spec documents the async event interface — routing keys, payload shapes, and which service handles each event. Gives readers a full picture of the system in one place.

**Approach:** Inline JSON schemas on Fastify route definitions (`schema:` option). No separate spec file — Fastify generates the OpenAPI spec automatically from route schemas.

---

## 5. Phase 4.5 — Observability Stack

Zero code changes to services. Pino writes JSON to stdout → Docker captures it → Promtail ships to Loki → Grafana queries and displays.

### New docker-compose.yml services

| Service | Image | Port | Purpose |
|---------|-------|------|---------|
| `loki` | `grafana/loki:latest` | 3100 | Log aggregation store |
| `promtail` | `grafana/promtail:latest` | — | Reads Docker container logs, ships to Loki |
| `grafana` | `grafana/grafana:latest` | 3030 | Dashboard + query UI (3030 avoids conflict with inventory-service on 3002) |

### New config files

**`observability/promtail-config.yml`** — Docker socket auto-discovery. Labels each log line with the Compose service name (`service_name` label).

**`observability/grafana/provisioning/datasources/loki.yml`** — auto-wires Loki as default data source on first boot. No manual Grafana setup needed after `docker compose up`.

### Key LogQL queries

```logql
# All logs from one service
{service_name="payment-service"}

# Trace one order across ALL services by correlationId
{service_name=~".+"} | json | correlationId="abc-123"

# All errors across the system
{service_name=~".+"} | json | level="error"

# Payment failures only
{service_name="payment-service"} | json | level="error"
```

---

## Out of Scope

- Auth on admin endpoints (local CV project, not needed)
- Automatic DLQ retry scheduler (anti-pattern for persistent failures — Discord alert + manual retry is the correct approach)
- Swagger on payment/inventory/notification services (only expose `/health`)
- RabbitMQ delayed message exchange plugin (not needed for this retry approach)
