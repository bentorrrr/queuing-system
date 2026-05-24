import type { FastifyPluginAsync } from 'fastify';
import {
  addOrderClient,
  removeOrderClient,
  addGlobalClient,
  removeGlobalClient,
} from '../sse.js';
import { db } from '../db.js';
import '@fastify/swagger';

export function eventsPlugin(): FastifyPluginAsync {
  return async function (app) {
    app.get<{ Params: { id: string } }>('/orders/:id/stream', {
      schema: {
        tags: ['Events'],
        summary: 'Stream real-time status updates for a single order (SSE)',
        description:
          'Returns `Content-Type: text/event-stream`. ' +
          'Events: `data: {"type":"order.created"|"payment.completed"|..., "orderId":"<id>", ...}`. ' +
          'Heartbeats: `:heartbeat` comment every 30 s. Connect with `new EventSource("/orders/<id>/stream")`.',
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', description: 'Order UUID' } },
        },
      },
    }, async (request, reply) => {
      const { id } = request.params;

      const order = await db.order.findUnique({ where: { id } });
      if (!order) {
        return reply.code(404).send({ error: 'Order not found' });
      }

      const res = reply.raw;

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      res.write(':ok\n\n');

      // Write current status directly to the new connection before registering it
      const statusEvent = {
        type: 'status_update',
        orderId: order.id,
        status: order.status,
        timestamp: order.updatedAt.toISOString(),
      };
      res.write(`event: status_update\ndata: ${JSON.stringify(statusEvent)}\n\n`);

      addOrderClient(id, res);

      const heartbeat = setInterval(() => {
        res.write(':heartbeat\n\n');
      }, 30_000);

      request.raw.on('close', () => {
        clearInterval(heartbeat);
        removeOrderClient(id, res);
        request.log.info({ orderId: id }, 'SSE client disconnected');
      });
    });

    app.get('/events/stream', {
      schema: {
        tags: ['Events'],
        summary: 'Stream all system events across all orders (SSE)',
        description:
          'Returns `Content-Type: text/event-stream`. ' +
          'Events: all routing-key events from the RabbitMQ topic exchange in real-time. ' +
          'Connect with `new EventSource("/events/stream")`.',
      },
    }, async (request, reply) => {
      const res = reply.raw;

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      res.write(':ok\n\n');

      addGlobalClient(res);

      const heartbeat = setInterval(() => {
        res.write(':heartbeat\n\n');
      }, 30_000);

      request.raw.on('close', () => {
        clearInterval(heartbeat);
        removeGlobalClient(res);
      });
    });
  };
}
