import Fastify from 'fastify';
import {
  connectRabbitMQ,
  consumeEvent,
  publishEvent,
  createEvent,
  EXCHANGE,
  ROUTING_KEYS,
  orderCreatedEventSchema,
} from '@queuing/shared';
import type { OrderCreatedEvent, PaymentCompletedEvent, PaymentFailedEvent } from '@queuing/shared';
import { db } from './db.js';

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

  await consumeEvent<OrderCreatedEvent>(
    channel,
    'payment-queue',
    EXCHANGE,
    [ROUTING_KEYS.ORDER_CREATED],
    async (event, ack) => {
      const log = app.log.child({ correlationId: event.correlationId, orderId: event.data.orderId });
      try {
        // Idempotency check
        const existing = await db.payment.findUnique({ where: { orderId: event.data.orderId } });
        if (existing) {
          log.info('payment already processed, skipping');
          ack();
          return;
        }

        log.info('processing payment');

        // Simulate payment processing (800ms)
        await new Promise((resolve) => setTimeout(resolve, 800));

        // 80% success rate
        const success = Math.random() < 0.8;

        if (success) {
          await db.payment.create({
            data: {
              orderId: event.data.orderId,
              amount: event.data.totalAmount,
              status: 'COMPLETED',
            },
          });
          publishEvent(
            channel,
            ROUTING_KEYS.PAYMENT_COMPLETED,
            createEvent<PaymentCompletedEvent>(
              'payment.completed',
              { orderId: event.data.orderId, amount: event.data.totalAmount },
              event.correlationId,
            ),
          );
          log.info({ amount: event.data.totalAmount }, 'payment completed');
        } else {
          const reason = 'Insufficient funds';
          await db.payment.create({
            data: {
              orderId: event.data.orderId,
              amount: event.data.totalAmount,
              status: 'FAILED',
              reason,
            },
          });
          publishEvent(
            channel,
            ROUTING_KEYS.PAYMENT_FAILED,
            createEvent<PaymentFailedEvent>(
              'payment.failed',
              { orderId: event.data.orderId, reason },
              event.correlationId,
            ),
          );
          log.info({ reason }, 'payment failed');
        }

        ack();
      } catch (err) {
        log.error({ err }, 'payment processing error');
        throw err;
      }
    },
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
