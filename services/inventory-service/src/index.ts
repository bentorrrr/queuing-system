import Fastify from 'fastify';
import {
  connectRabbitMQ,
  consumeEvent,
  publishEvent,
  createEvent,
  EXCHANGE,
  ROUTING_KEYS,
  orderCreatedEventSchema,
  paymentEventSchema,
} from '@queuing/shared';
import type {
  OrderCreatedEvent,
  PaymentCompletedEvent,
  PaymentFailedEvent,
  InventoryReservedEvent,
  InventoryReleasedEvent,
  InventoryFailedEvent,
} from '@queuing/shared';
import { db } from './db.js';

const RABBITMQ_URL = process.env['RABBITMQ_URL'] ?? 'amqp://localhost';

async function main() {
  const app = Fastify({
    logger: {
      level: 'info',
      formatters: { bindings: () => ({ service: 'inventory-service' }) },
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

  // Handle order.created → reserve stock
  await consumeEvent<OrderCreatedEvent>(
    channel,
    'inventory-order-queue',
    EXCHANGE,
    [ROUTING_KEYS.ORDER_CREATED],
    async (event, ack) => {
      const log = app.log.child({ correlationId: event.correlationId, orderId: event.data.orderId });
      try {
        const existing = await db.stockReservation.findUnique({
          where: { orderId: event.data.orderId },
        });
        if (existing) {
          log.info('reservation already exists, skipping');
          ack();
          return;
        }

        // Pre-check: all items must have sufficient stock before touching any
        const stockChecks = await Promise.all(
          event.data.items.map((item) =>
            db.product.findFirst({
              where: { sku: item.productId, availableStock: { gte: item.quantity } },
            }),
          ),
        );
        const insufficientItem = event.data.items.find((_, i) => !stockChecks[i]);
        if (insufficientItem) {
          publishEvent(
            channel,
            ROUTING_KEYS.INVENTORY_FAILED,
            createEvent<InventoryFailedEvent>(
              'inventory.failed',
              {
                orderId: event.data.orderId,
                reason: `Insufficient stock for product ${insufficientItem.productId}`,
              },
              event.correlationId,
            ),
          );
          log.warn({ productId: insufficientItem.productId }, 'insufficient stock — published inventory.failed');
          ack();
          return;
        }

        for (const item of event.data.items) {
          await db.product.updateMany({
            where: { sku: item.productId, availableStock: { gte: item.quantity } },
            data: {
              availableStock: { decrement: item.quantity },
              reservedStock: { increment: item.quantity },
            },
          });
        }

        await db.stockReservation.create({
          data: { orderId: event.data.orderId, items: event.data.items, status: 'RESERVED' },
        });

        publishEvent(
          channel,
          ROUTING_KEYS.INVENTORY_RESERVED,
          createEvent<InventoryReservedEvent>(
            'inventory.reserved',
            {
              orderId: event.data.orderId,
              items: event.data.items.map((i) => ({ productId: i.productId, quantity: i.quantity })),
            },
            event.correlationId,
          ),
        );

        log.info({ items: event.data.items.length }, 'stock reserved');
        ack();
      } catch (err) {
        log.error({ err }, 'reservation error');
        throw err;
      }
    },
    orderCreatedEventSchema,
  );

  // Handle payment.completed and payment.failed → confirm or release reservation
  await consumeEvent<PaymentCompletedEvent | PaymentFailedEvent>(
    channel,
    'inventory-payment-queue',
    EXCHANGE,
    [ROUTING_KEYS.PAYMENT_COMPLETED, ROUTING_KEYS.PAYMENT_FAILED],
    async (event, ack) => {
      const log = app.log.child({ correlationId: event.correlationId, orderId: event.data.orderId });
      try {
        const reservation = await db.stockReservation.findUnique({
          where: { orderId: event.data.orderId },
        });

        if (!reservation || reservation.status !== 'RESERVED') {
          log.info('no active reservation to update, skipping');
          ack();
          return;
        }

        const items = reservation.items as Array<{ productId: string; quantity: number }>;

        if (event.type === 'payment.completed') {
          // Confirm: permanently deduct reserved stock
          for (const item of items) {
            await db.product.updateMany({
              where: { sku: item.productId },
              data: { reservedStock: { decrement: item.quantity } },
            });
          }
          await db.stockReservation.update({
            where: { orderId: event.data.orderId },
            data: { status: 'CONFIRMED' },
          });
          log.info('stock confirmed after payment');
        } else {
          // Release: move reserved stock back to available
          for (const item of items) {
            await db.product.updateMany({
              where: { sku: item.productId },
              data: {
                reservedStock: { decrement: item.quantity },
                availableStock: { increment: item.quantity },
              },
            });
          }
          await db.stockReservation.update({
            where: { orderId: event.data.orderId },
            data: { status: 'RELEASED' },
          });
          publishEvent(
            channel,
            ROUTING_KEYS.INVENTORY_RELEASED,
            createEvent<InventoryReleasedEvent>(
              'inventory.released',
              { orderId: event.data.orderId, items },
              event.correlationId,
            ),
          );
          log.info('stock released after payment failure');
        }

        ack();
      } catch (err) {
        log.error({ err }, 'inventory payment handler error');
        throw err;
      }
    },
    paymentEventSchema,
  );

  await app.listen({ port: 3002, host: '0.0.0.0' });

  const shutdown = async () => {
    app.log.info('shutting down inventory-service');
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
