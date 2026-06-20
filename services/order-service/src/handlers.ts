import type { FastifyBaseLogger } from 'fastify';
import { db as defaultDb } from './db.js';
import type { PrismaClient } from './generated/prisma/index.js';
import type { BaseEvent } from '@queuing/shared';
import { ROUTING_KEYS } from '@queuing/shared';
import type { OrderStatus } from './generated/prisma/index.js';

const STATUS_MAP: Partial<Record<string, OrderStatus>> = {
  [ROUTING_KEYS.INVENTORY_RESERVED]: 'CONFIRMED',
  [ROUTING_KEYS.PAYMENT_COMPLETED]: 'PAID',
  [ROUTING_KEYS.PAYMENT_FAILED]: 'FAILED',
  [ROUTING_KEYS.INVENTORY_RELEASED]: 'FAILED',
  [ROUTING_KEYS.INVENTORY_FAILED]: 'FAILED',
};

export function createOrderStatusHandler(deps: {
  db?: PrismaClient;
  log: FastifyBaseLogger;
  pushToOrder: (orderId: string, event: unknown) => void;
  pushToAll: (event: unknown) => void;
}) {
  const { db = defaultDb, log, pushToOrder, pushToAll } = deps;
  return async (event: BaseEvent, ack: () => void): Promise<void> => {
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
      log.error({ err, correlationId: event.correlationId }, 'status update error');
      throw err;
    }
  };
}
