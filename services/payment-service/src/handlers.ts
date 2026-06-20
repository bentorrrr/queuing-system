import type { Channel } from 'amqplib';
import type { FastifyBaseLogger } from 'fastify';
import { db as defaultDb } from './db.js';
import type { PrismaClient } from './generated/prisma/index.js';
import { publishEvent, createEvent, ROUTING_KEYS } from '@queuing/shared';
import type { OrderCreatedEvent, PaymentCompletedEvent, PaymentFailedEvent } from '@queuing/shared';

export function createPaymentHandler(deps: {
  channel: Channel;
  db?: PrismaClient;
  log: FastifyBaseLogger;
  successRate?: number;
}) {
  const { channel, db = defaultDb, log } = deps;
  const successRate = deps.successRate ?? parseFloat(process.env['PAYMENT_SUCCESS_RATE'] ?? '0.8');
  return async (event: OrderCreatedEvent, ack: () => void): Promise<void> => {
    const childLog = log.child({ correlationId: event.correlationId, orderId: event.data.orderId });
    try {
      // Idempotency check
      const existing = await db.payment.findUnique({ where: { orderId: event.data.orderId } });
      if (existing) {
        childLog.info('payment already processed, skipping');
        ack();
        return;
      }

      childLog.info('processing payment');

      // Simulate payment processing (800ms)
      await new Promise((resolve) => setTimeout(resolve, 800));

      const success = Math.random() < successRate;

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
        childLog.info({ amount: event.data.totalAmount }, 'payment completed');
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
        childLog.info({ reason }, 'payment failed');
      }

      ack();
    } catch (err) {
      childLog.error({ err }, 'payment processing error');
      throw err;
    }
  };
}
