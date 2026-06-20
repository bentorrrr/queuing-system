import Fastify from 'fastify';
import {
  connectRabbitMQ,
  consumeEvent,
  EXCHANGE,
  ROUTING_KEYS,
  orderCreatedEventSchema,
} from '@queuing/shared';
import type { OrderCreatedEvent } from '@queuing/shared';
import { db } from './db.js';
import { createPaymentHandler } from './handlers.js';

const RABBITMQ_URL = process.env['RABBITMQ_URL'] ?? 'amqp://localhost';

async function main() {
  const app = Fastify({
    logger: {
      level: 'info',
      formatters: { bindings: () => ({ service: 'payment-service' }) },
    },
  });

  const { connection, channel } = await connectRabbitMQ(RABBITMQ_URL);

  connection.on('error', (err) => {
    app.log.error({ err }, 'RabbitMQ connection error — restarting');
    process.exit(1);
  });
  connection.on('close', () => {
    app.log.error('RabbitMQ connection closed unexpectedly — restarting');
    process.exit(1);
  });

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

  const paymentHandler = createPaymentHandler({ channel, db, log: app.log });
  await consumeEvent<OrderCreatedEvent>(
    channel,
    'payment-queue',
    EXCHANGE,
    [ROUTING_KEYS.ORDER_CREATED],
    paymentHandler,
    orderCreatedEventSchema,
  );

  await app.listen({ port: 3001, host: '0.0.0.0' });

  const shutdown = async () => {
    app.log.info('shutting down payment-service');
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
