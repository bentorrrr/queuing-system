import type { FastifyPluginAsync } from 'fastify';
import type { Channel } from 'amqplib';
import { EXCHANGE } from '@queuing/shared';
import '@fastify/swagger';

const DLQ_QUEUES = [
  'payment-queue.dlq',
  'inventory-order-queue.dlq',
  'inventory-payment-queue.dlq',
  'notification-queue.dlq',
  'order-service-status-queue.dlq',
] as const;

interface RetryBody {
  queue: string;
}

export function adminPlugin(channel: Channel): FastifyPluginAsync {
  return async function (app) {
    app.get('/admin/dlq', {
      schema: {
        tags: ['Admin'],
        summary: 'List all DLQ queues with message counts',
        response: {
          200: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                queue: { type: 'string' },
                messages: { type: 'integer' },
              },
            },
          },
        },
      },
    }, async (_request, reply) => {
      const results = await Promise.all(
        DLQ_QUEUES.map(async (name) => {
          try {
            const info = await channel.checkQueue(name);
            return { queue: name, messages: info.messageCount };
          } catch {
            return { queue: name, messages: 0 };
          }
        }),
      );
      return reply.send(results);
    });

    app.post<{ Body: RetryBody }>('/admin/dlq/retry', {
      schema: {
        tags: ['Admin'],
        summary: 'Retry one message from a DLQ queue',
        description:
          'Pulls one message from the specified DLQ, republishes it to the original queue with a fresh retry count (3 new attempts), and acks it.',
        body: {
          type: 'object',
          required: ['queue'],
          properties: {
            queue: {
              type: 'string',
              enum: [
                'payment-queue.dlq',
                'inventory-order-queue.dlq',
                'inventory-payment-queue.dlq',
                'notification-queue.dlq',
                'order-service-status-queue.dlq',
              ],
            },
          },
        },
        response: {
          200: {
            oneOf: [
              {
                type: 'object',
                properties: {
                  retried: { type: 'boolean', enum: [true] },
                  routingKey: { type: 'string' },
                },
              },
              {
                type: 'object',
                properties: { retried: { type: 'boolean', enum: [false] } },
              },
            ],
          },
        },
      },
    }, async (request, reply) => {
      const { queue } = request.body;

      let msg: Awaited<ReturnType<typeof channel.get>>;
      try {
        msg = await channel.get(queue, { noAck: false });
      } catch {
        // Queue doesn't exist yet (no messages have ever dead-lettered there)
        return reply.send({ retried: false });
      }

      if (!msg) {
        return reply.send({ retried: false });
      }

      const xDeath = (
        msg.properties.headers?.['x-death'] as Array<Record<string, unknown>> | undefined
      )?.[0];
      const originalExchange = String(xDeath?.['exchange'] ?? EXCHANGE);
      const originalRoutingKey = String(
        (xDeath?.['routing-keys'] as string[] | undefined)?.[0] ?? msg.fields.routingKey,
      );

      channel.publish(originalExchange, originalRoutingKey, msg.content, {
        persistent: true,
        headers: {
          ...msg.properties.headers,
          'x-retry-count': 0,
        },
      });
      channel.ack(msg);

      return reply.send({ retried: true, routingKey: originalRoutingKey });
    });
  };
}
