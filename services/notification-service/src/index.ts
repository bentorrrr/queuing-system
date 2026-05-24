import Fastify from 'fastify';
import { connectRabbitMQ, consumeEvent, EXCHANGE, ROUTING_KEYS, baseEventSchema } from '@queuing/shared';
import type { BaseEvent } from '@queuing/shared';

const RABBITMQ_URL = process.env['RABBITMQ_URL'] ?? 'amqp://localhost';

const MESSAGES: Record<string, (event: BaseEvent) => string> = {
  [ROUTING_KEYS.ORDER_CREATED]: (e) =>
    `Order confirmation email sent to ${(e.data as { customerEmail: string }).customerEmail}`,
  [ROUTING_KEYS.PAYMENT_COMPLETED]: (e) =>
    `Payment receipt sent for order ${(e.data as { orderId: string }).orderId}`,
  [ROUTING_KEYS.PAYMENT_FAILED]: (e) =>
    `Payment failure notification sent for order ${(e.data as { orderId: string }).orderId}`,
  [ROUTING_KEYS.INVENTORY_RESERVED]: (e) =>
    `Stock reservation confirmation for order ${(e.data as { orderId: string }).orderId}`,
  [ROUTING_KEYS.INVENTORY_RELEASED]: (e) =>
    `Stock release notification for order ${(e.data as { orderId: string }).orderId}`,
  [ROUTING_KEYS.INVENTORY_FAILED]: (e) =>
    `Stock reservation failed for order ${(e.data as { orderId: string }).orderId}`,
};

async function main() {
  const app = Fastify({
    logger: {
      level: 'info',
      formatters: { bindings: () => ({ service: 'notification-service' }) },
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

  await consumeEvent<BaseEvent>(
    channel,
    'notification-queue',
    EXCHANGE,
    [
      ROUTING_KEYS.ORDER_CREATED,
      ROUTING_KEYS.PAYMENT_COMPLETED,
      ROUTING_KEYS.PAYMENT_FAILED,
      ROUTING_KEYS.INVENTORY_RESERVED,
      ROUTING_KEYS.INVENTORY_RELEASED,
      ROUTING_KEYS.INVENTORY_FAILED,
    ],
    async (event, ack) => {
      try {
        const message =
          MESSAGES[event.type]?.(event) ?? `Notification for ${event.type}`;
        app.log.info(
          {
            correlationId: event.correlationId,
            orderId: (event.data as { orderId?: string }).orderId,
            eventType: event.type,
          },
          message,
        );
        ack();
      } catch (err) {
        app.log.error({ err, correlationId: event.correlationId }, 'notification error');
        throw err;
      }
    },
    baseEventSchema,
  );

  await app.listen({ port: 3003, host: '0.0.0.0' });

  const shutdown = async () => {
    app.log.info('shutting down notification-service');
    await channel.close();
    await connection.close();
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
