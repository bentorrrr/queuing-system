import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { startRabbitMQ } from '../../packages/shared/src/__tests__/helpers/containers.js';
import {
  connectRabbitMQ,
  consumeEvent,
  EXCHANGE,
  ROUTING_KEYS,
  orderCreatedEventSchema,
} from '@queuing/shared';
import type { OrderCreatedEvent } from '@queuing/shared';

/**
 * DLQ test: consumeEvent tracks x-retry-count header.
 * When retryCount + 1 >= MAX_RETRIES (3), the message is nacked without requeue → dead-lettered.
 *
 * With x-retry-count: 2 in the published message header, the first handler throw triggers DLQ routing.
 * The handler unconditionally throws to test the error path.
 */
describe('DLQ routing', () => {
  let rabbitContainer: Awaited<ReturnType<typeof startRabbitMQ>>['container'];
  let channel: Awaited<ReturnType<typeof connectRabbitMQ>>['channel'];
  let connection: Awaited<ReturnType<typeof connectRabbitMQ>>['connection'];

  beforeAll(async () => {
    const rabbit = await startRabbitMQ();
    rabbitContainer = rabbit.container;

    const rmq = await connectRabbitMQ(rabbit.url, { retries: 10, delayMs: 500 });
    channel = rmq.channel;
    connection = rmq.connection;

    // Register a handler that always throws — simulates a service crash mid-processing
    // consumeEvent sets up DLQ exchange + payment-queue.dlq queue automatically
    await consumeEvent<OrderCreatedEvent>(
      channel,
      'payment-queue',
      EXCHANGE,
      [ROUTING_KEYS.ORDER_CREATED],
      async (_event, _ack): Promise<void> => {
        throw new Error('simulated crash');
      },
      orderCreatedEventSchema,
    );
  }, 120000);

  afterAll(async () => {
    await channel?.close();
    await connection?.close();
    await rabbitContainer?.stop();
  });

  it('message with x-retry-count:2 lands in DLQ after handler throws', async () => {
    const orderId = crypto.randomUUID();
    const correlationId = crypto.randomUUID();

    const payload: OrderCreatedEvent = {
      type: 'order.created',
      timestamp: new Date().toISOString(),
      correlationId,
      data: {
        orderId,
        customerEmail: 'dlq@example.com',
        items: [{ productId: 'PROD-001', quantity: 1, price: 10.0 }],
        totalAmount: 10.0,
      },
    };

    // Publish with x-retry-count: 2 header
    // consumeEvent reads retryCount=2; retryCount+1=3 >= MAX_RETRIES(3) → nack(requeue=false) → DLQ
    channel.publish(EXCHANGE, ROUTING_KEYS.ORDER_CREATED, Buffer.from(JSON.stringify(payload)), {
      persistent: true,
      headers: { 'x-retry-count': 2 },
    });

    // Wait for the message to be dead-lettered to payment-queue.dlq
    const dlqQueue = 'payment-queue.dlq';
    const deadline = Date.now() + 15000;
    let messageCount = 0;
    while (Date.now() < deadline) {
      const queueInfo = await channel.checkQueue(dlqQueue).catch(() => null);
      if (queueInfo && queueInfo.messageCount >= 1) {
        messageCount = queueInfo.messageCount;
        break;
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    expect(messageCount).toBe(1);
  });
});
