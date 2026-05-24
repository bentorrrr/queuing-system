import type { FastifyBaseLogger } from 'fastify';
import { ROUTING_KEYS } from '@queuing/shared';
import type { BaseEvent } from '@queuing/shared';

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

export function createNotificationHandler(deps: { log: FastifyBaseLogger }) {
  const { log } = deps;
  return async (event: BaseEvent, ack: () => void): Promise<void> => {
    try {
      const message = MESSAGES[event.type]?.(event) ?? `Notification for ${event.type}`;
      log.info(
        {
          correlationId: event.correlationId,
          orderId: (event.data as { orderId?: string }).orderId,
          eventType: event.type,
        },
        message,
      );
      ack();
    } catch (err) {
      log.error({ err, correlationId: event.correlationId }, 'notification error');
      throw err;
    }
  };
}
