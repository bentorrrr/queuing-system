import type { Channel } from 'amqplib';
import type { FastifyBaseLogger } from 'fastify';
import { db as defaultDb } from './db.js';
import type { PrismaClient } from './generated/prisma/index.js';
import { publishEvent, createEvent, ROUTING_KEYS } from '@queuing/shared';
import type {
  OrderCreatedEvent,
  PaymentCompletedEvent,
  PaymentFailedEvent,
  InventoryReservedEvent,
  InventoryReleasedEvent,
  InventoryFailedEvent,
} from '@queuing/shared';

export function createInventoryOrderHandler(deps: {
  channel: Channel;
  db?: PrismaClient;
  log: FastifyBaseLogger;
}) {
  const { channel, db = defaultDb, log } = deps;
  return async (event: OrderCreatedEvent, ack: () => void): Promise<void> => {
    const childLog = log.child({ correlationId: event.correlationId, orderId: event.data.orderId });
    try {
      const existing = await db.stockReservation.findUnique({
        where: { orderId: event.data.orderId },
      });
      if (existing) {
        childLog.info('reservation already exists, skipping');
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
        childLog.warn({ productId: insufficientItem.productId }, 'insufficient stock — published inventory.failed');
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

      childLog.info({ items: event.data.items.length }, 'stock reserved');
      ack();
    } catch (err) {
      childLog.error({ err }, 'reservation error');
      throw err;
    }
  };
}

export function createInventoryPaymentHandler(deps: {
  channel: Channel;
  db?: PrismaClient;
  log: FastifyBaseLogger;
}) {
  const { channel, db = defaultDb, log } = deps;
  return async (event: PaymentCompletedEvent | PaymentFailedEvent, ack: () => void): Promise<void> => {
    const childLog = log.child({ correlationId: event.correlationId, orderId: event.data.orderId });
    try {
      const reservation = await db.stockReservation.findUnique({
        where: { orderId: event.data.orderId },
      });

      if (!reservation || reservation.status !== 'RESERVED') {
        childLog.info('no active reservation to update, skipping');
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
        childLog.info('stock confirmed after payment');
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
        childLog.info('stock released after payment failure');
      }

      ack();
    } catch (err) {
      childLog.error({ err }, 'inventory payment handler error');
      throw err;
    }
  };
}
