import Fastify from 'fastify';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { connectRabbitMQ, consumeEvent, EXCHANGE, ROUTING_KEYS, baseEventSchema } from '@queuing/shared';
import type { BaseEvent } from '@queuing/shared';
import { db } from './db.js';
import { ordersPlugin } from './routes/orders.js';
import { eventsPlugin } from './routes/events.js';
import { adminPlugin } from './routes/admin.js';
import { pushToOrder, pushToAll } from './sse.js';

const PORT = parseInt(process.env['PORT'] ?? '3000', 10);
const RABBITMQ_URL = process.env['RABBITMQ_URL'] ?? 'amqp://localhost';

async function main() {
  const app = Fastify({
    logger: {
      level: 'info',
      formatters: {
        bindings: () => ({ service: 'order-service' }),
      },
    },
  });

  await app.register(cors, { origin: true });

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

  // Connect RabbitMQ
  const { connection, channel } = await connectRabbitMQ(RABBITMQ_URL);

  connection.on('error', (err) => {
    app.log.error({ err }, 'RabbitMQ connection error — restarting');
    process.exit(1);
  });
  connection.on('close', () => {
    app.log.error('RabbitMQ connection closed unexpectedly — restarting');
    process.exit(1);
  });

  // Register routes
  await app.register(ordersPlugin(channel));
  await app.register(eventsPlugin());
  await app.register(adminPlugin(channel));

  // Health check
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

  // Consume status events from other services → update order status + push SSE
  const STATUS_MAP: Partial<Record<string, import('./generated/prisma/index.js').OrderStatus>> = {
    [ROUTING_KEYS.INVENTORY_RESERVED]: 'CONFIRMED',
    [ROUTING_KEYS.PAYMENT_COMPLETED]: 'PAID',
    [ROUTING_KEYS.PAYMENT_FAILED]: 'FAILED',
    [ROUTING_KEYS.INVENTORY_RELEASED]: 'FAILED',
    [ROUTING_KEYS.INVENTORY_FAILED]: 'FAILED',
  };

  await consumeEvent<BaseEvent>(
    channel,
    'order-service-status-queue',
    EXCHANGE,
    [
      ROUTING_KEYS.PAYMENT_COMPLETED,
      ROUTING_KEYS.PAYMENT_FAILED,
      ROUTING_KEYS.INVENTORY_RESERVED,
      ROUTING_KEYS.INVENTORY_RELEASED,
      ROUTING_KEYS.INVENTORY_FAILED,
    ],
    async (event, ack) => {
      try {
        const orderId = (event.data as { orderId: string }).orderId;
        const newStatus = STATUS_MAP[event.type];

        if (newStatus) {
          await db.order.update({
            where: { id: orderId },
            data: { status: newStatus },
          });
        }

        pushToOrder(orderId, event);
        pushToAll(event);
        ack();
      } catch (err) {
        app.log.error({ err, correlationId: event.correlationId }, 'status update error');
        throw err;
      }
    },
    baseEventSchema,
  );

  await app.listen({ port: PORT, host: '0.0.0.0' });
  app.log.info({ port: PORT }, 'order-service started');

  // Graceful shutdown
  const shutdown = async () => {
    app.log.info('shutting down order-service');
    await channel.close();
    await connection.close();
    await app.close();
    await db.$disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
