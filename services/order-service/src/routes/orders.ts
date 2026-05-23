import type { FastifyPluginAsync } from 'fastify';
import type { Channel } from 'amqplib';
import { OrderStatus } from '../generated/prisma/index.js';
import { createEvent, publishEvent, ROUTING_KEYS } from '@queuing/shared';
import type { OrderCreatedEvent } from '@queuing/shared';
import { db } from '../db.js';
import { pushToOrder } from '../sse.js';
import '@fastify/swagger';

interface OrderBody {
  customerEmail: string;
  items: Array<{ productId: string; quantity: number; price: number }>;
  totalAmount: number;
}

interface StatusBody {
  status: OrderStatus;
}

interface PaginationQuery {
  page?: number;
  limit?: number;
}

const orderShape = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    customerEmail: { type: 'string' },
    items: { type: 'array' },
    totalAmount: { type: 'number' },
    status: { type: 'string', enum: ['PENDING', 'CONFIRMED', 'PAID', 'SHIPPED', 'FAILED'] },
    correlationId: { type: 'string' },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
} as const;

const errorShape = {
  type: 'object',
  properties: { error: { type: 'string' } },
} as const;

export function ordersPlugin(channel: Channel): FastifyPluginAsync {
  return async function (app) {
    app.post<{ Body: OrderBody }>('/orders', {
      schema: {
        tags: ['Orders'],
        summary: 'Create a new order',
        body: {
          type: 'object',
          required: ['customerEmail', 'items', 'totalAmount'],
          properties: {
            customerEmail: { type: 'string', format: 'email' },
            items: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                required: ['productId', 'quantity', 'price'],
                properties: {
                  productId: { type: 'string' },
                  quantity: { type: 'integer', minimum: 1 },
                  price: { type: 'number', minimum: 0 },
                },
              },
            },
            totalAmount: { type: 'number', minimum: 0 },
          },
        },
        response: {
          201: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              status: { type: 'string' },
              correlationId: { type: 'string' },
              createdAt: { type: 'string', format: 'date-time' },
            },
          },
          400: errorShape,
        },
      },
    }, async (request, reply) => {
      const { customerEmail, items, totalAmount } = request.body ?? {};

      if (!items || items.length === 0 || !totalAmount || totalAmount <= 0) {
        return reply.code(400).send({ error: 'items must be non-empty and totalAmount must be positive' });
      }

      // Generate the correlationId first, then create the DB record so we can
      // include the real orderId in the published event without a second DB call.
      const correlationId = crypto.randomUUID();

      const order = await db.order.create({
        data: {
          customerEmail,
          items,
          totalAmount,
          status: 'PENDING',
          correlationId,
        },
      });

      const fullEvent = createEvent<OrderCreatedEvent>(
        'order.created',
        {
          orderId: order.id,
          customerEmail,
          items,
          totalAmount,
        },
        correlationId,
      );

      publishEvent(channel, ROUTING_KEYS.ORDER_CREATED, fullEvent);

      request.log.info({ correlationId: order.correlationId, orderId: order.id }, 'order created');

      return reply.code(201).send({
        id: order.id,
        status: order.status,
        correlationId: order.correlationId,
        createdAt: order.createdAt,
      });
    });

    app.get<{ Querystring: PaginationQuery }>('/orders', {
      schema: {
        tags: ['Orders'],
        summary: 'List all orders (paginated)',
        querystring: {
          type: 'object',
          properties: {
            page: { type: 'integer', minimum: 1, default: 1 },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              data: { type: 'array', items: orderShape },
              total: { type: 'integer' },
              page: { type: 'integer' },
              limit: { type: 'integer' },
            },
          },
        },
      },
    }, async (request, reply) => {
      const page = Math.max(1, Number(request.query.page ?? 1));
      const limit = Math.min(100, Math.max(1, Number(request.query.limit ?? 20)));
      const skip = (page - 1) * limit;

      const [data, total] = await Promise.all([
        db.order.findMany({ skip, take: limit, orderBy: { createdAt: 'desc' } }),
        db.order.count(),
      ]);

      return reply.send({ data, total, page, limit });
    });

    app.get<{ Params: { id: string } }>('/orders/:id', {
      schema: {
        tags: ['Orders'],
        summary: 'Get a single order by ID',
        params: {
          type: 'object',
          properties: { id: { type: 'string', description: 'Order UUID' } },
          required: ['id'],
        },
        response: { 200: orderShape, 404: errorShape },
      },
    }, async (request, reply) => {
      const order = await db.order.findUnique({ where: { id: request.params.id } });
      if (!order) {
        return reply.code(404).send({ error: 'Order not found' });
      }
      return reply.send(order);
    });

    app.patch<{ Params: { id: string }; Body: StatusBody }>('/orders/:id/status', {
      schema: {
        tags: ['Orders'],
        summary: 'Update order status',
        params: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
        body: {
          type: 'object',
          required: ['status'],
          properties: {
            status: { type: 'string', enum: ['PENDING', 'CONFIRMED', 'PAID', 'SHIPPED', 'FAILED'] },
          },
        },
        response: { 200: orderShape, 404: errorShape },
      },
    }, async (request, reply) => {
      const { status } = request.body ?? {};
      const { id } = request.params;

      const existing = await db.order.findUnique({ where: { id } });
      if (!existing) {
        return reply.code(404).send({ error: 'Order not found' });
      }

      const updated = await db.order.update({
        where: { id },
        data: { status },
      });

      pushToOrder(id, { type: 'status_update', orderId: id, status });

      return reply.send(updated);
    });
  };
}
