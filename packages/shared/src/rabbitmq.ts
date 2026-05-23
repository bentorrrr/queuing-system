import amqplib, { type Channel, type ChannelModel } from 'amqplib';
import { EXCHANGE } from './events.js';

const DLQ_EXCHANGE = 'dlq';
const MAX_RETRIES = 3;

export async function connectRabbitMQ(
  url: string,
  opts: { retries?: number; delayMs?: number } = {},
): Promise<{ connection: ChannelModel; channel: Channel }> {
  const { retries = 5, delayMs = 2000 } = opts;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const connection = await amqplib.connect(url);
      const channel = await connection.createChannel();
      await channel.assertExchange(EXCHANGE, 'topic', { durable: true });
      return { connection, channel };
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  // Unreachable — satisfies TypeScript exhaustiveness
  throw new Error('Failed to connect to RabbitMQ');
}

export function publishEvent(channel: Channel, routingKey: string, payload: unknown): void {
  const buffer = Buffer.from(JSON.stringify(payload));
  channel.publish(EXCHANGE, routingKey, buffer, { persistent: true });
}

async function sendDiscordAlert(
  queue: string,
  routingKey: string,
  orderId: string,
  correlationId: string,
): Promise<void> {
  const webhookUrl = process.env['DISCORD_WEBHOOK_URL'];
  if (!webhookUrl) return;
  const content = [
    '🚨 Dead Letter Alert',
    `Queue:       ${queue}`,
    `Routing Key: ${routingKey}`,
    `Order ID:    ${orderId}`,
    `Correlation: ${correlationId}`,
    `Reason:      failed after ${MAX_RETRIES} attempts`,
  ].join('\n');
  try {
    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    });
  } catch {
    // Never let a Discord failure break message handling
  }
}

export async function consumeEvent<T>(
  channel: Channel,
  queue: string,
  exchange: string,
  routingKeys: string[],
  handler: (payload: T, ack: () => void, nack: (requeue: boolean) => void) => Promise<void>,
): Promise<void> {
  // Assert DLQ infrastructure (idempotent — safe to call per consumer)
  await channel.assertExchange(DLQ_EXCHANGE, 'direct', { durable: true });
  const dlqQueue = `${queue}.dlq`;
  await channel.assertQueue(dlqQueue, { durable: true });
  await channel.bindQueue(dlqQueue, DLQ_EXCHANGE, dlqQueue);

  // Assert consumer queue with DLQ routing
  await channel.assertQueue(queue, {
    durable: true,
    arguments: {
      'x-dead-letter-exchange': DLQ_EXCHANGE,
      'x-dead-letter-routing-key': dlqQueue,
    },
  });

  for (const key of routingKeys) {
    await channel.bindQueue(queue, exchange, key);
  }
  channel.prefetch(1);

  await channel.consume(
    queue,
    async (msg) => {
      if (!msg) return;
      const ack = () => channel.ack(msg);
      const nack = (requeue: boolean) => channel.nack(msg, false, requeue);

      try {
        const payload = JSON.parse(msg.content.toString()) as T;
        await handler(payload, ack, nack);
      } catch {
        const retryCount = (msg.properties.headers?.['x-retry-count'] as number) ?? 0;

        if (retryCount + 1 >= MAX_RETRIES) {
          // Third attempt exhausted — send Discord alert and dead-letter
          const raw = JSON.parse(msg.content.toString()) as Record<string, unknown>;
          const orderId = String((raw?.['data'] as Record<string, unknown>)?.['orderId'] ?? 'unknown');
          const correlationId = String(raw?.['correlationId'] ?? 'unknown');
          await sendDiscordAlert(queue, msg.fields.routingKey, orderId, correlationId);
          nack(false); // x-dead-letter-exchange routes this to dlqQueue
        } else {
          // Retry: ack + republish with incremented count
          channel.publish(exchange, msg.fields.routingKey, msg.content, {
            persistent: true,
            headers: {
              ...msg.properties.headers,
              'x-retry-count': retryCount + 1,
            },
          });
          ack();
        }
      }
    },
    { noAck: false },
  );
}
