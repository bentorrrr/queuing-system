import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startRabbitMQ, startPostgres } from '../../packages/shared/src/__tests__/helpers/containers.js';
import {
  connectRabbitMQ,
  consumeEvent,
  publishEvent,
  createEvent,
  EXCHANGE,
  ROUTING_KEYS,
  orderCreatedEventSchema,
  paymentEventSchema,
  baseEventSchema,
} from '@queuing/shared';
import type { OrderCreatedEvent, PaymentCompletedEvent, PaymentFailedEvent, BaseEvent } from '@queuing/shared';
import { createPaymentHandler } from '../../services/payment-service/src/handlers.js';
import { createInventoryOrderHandler, createInventoryPaymentHandler } from '../../services/inventory-service/src/handlers.js';
import { createOrderStatusHandler } from '../../services/order-service/src/handlers.js';
import { PrismaClient as OrdersPrismaClient } from '../../services/order-service/src/generated/prisma/index.js';
import { PrismaClient as PaymentsPrismaClient } from '../../services/payment-service/src/generated/prisma/index.js';
import { PrismaClient as InventoryPrismaClient } from '../../services/inventory-service/src/generated/prisma/index.js';

import pino from 'pino';
const log = pino({ level: 'silent' });

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Poll until condition is true or timeout ms elapses */
async function poll<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 15000,
  intervalMs = 200,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result != null) return result;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`poll timed out after ${timeoutMs}ms`);
}

function runMigrations(serviceDir: string, dbUrl: string): void {
  execSync('npx prisma migrate deploy', {
    cwd: serviceDir,
    env: { ...process.env, DATABASE_URL: dbUrl },
    stdio: 'pipe',
  });
}

// ---------------------------------------------------------------------------
// Happy-path describe: payment succeeds (successRate=1)
// ---------------------------------------------------------------------------
describe('pipeline integration — happy path', () => {
  let rabbitContainer: Awaited<ReturnType<typeof startRabbitMQ>>['container'];
  let ordersDbContainer: Awaited<ReturnType<typeof startPostgres>>['container'];
  let paymentsDbContainer: Awaited<ReturnType<typeof startPostgres>>['container'];
  let inventoryDbContainer: Awaited<ReturnType<typeof startPostgres>>['container'];

  let ordersClient: OrdersPrismaClient;
  let paymentsClient: PaymentsPrismaClient;
  let inventoryClient: InventoryPrismaClient;

  let channel: Awaited<ReturnType<typeof connectRabbitMQ>>['channel'];
  let connection: Awaited<ReturnType<typeof connectRabbitMQ>>['connection'];

  beforeAll(async () => {
    const [rabbit, ordersDb, paymentsDb, inventoryDb] = await Promise.all([
      startRabbitMQ(),
      startPostgres('ordersdb'),
      startPostgres('paymentsdb'),
      startPostgres('inventorydb'),
    ]);

    rabbitContainer = rabbit.container;
    ordersDbContainer = ordersDb.container;
    paymentsDbContainer = paymentsDb.container;
    inventoryDbContainer = inventoryDb.container;

    runMigrations(`${ROOT}/services/order-service`, ordersDb.url);
    runMigrations(`${ROOT}/services/payment-service`, paymentsDb.url);
    runMigrations(`${ROOT}/services/inventory-service`, inventoryDb.url);

    ordersClient = new OrdersPrismaClient({ datasources: { db: { url: ordersDb.url } } });
    paymentsClient = new PaymentsPrismaClient({ datasources: { db: { url: paymentsDb.url } } });
    inventoryClient = new InventoryPrismaClient({ datasources: { db: { url: inventoryDb.url } } });

    await inventoryClient.product.create({
      data: { sku: 'PROD-001', name: 'Wireless Headphones', availableStock: 50, reservedStock: 0 },
    });

    const rmq = await connectRabbitMQ(rabbit.url, { retries: 10, delayMs: 500 });
    channel = rmq.channel;
    connection = rmq.connection;

    const paymentHandler = createPaymentHandler({ channel, db: paymentsClient, log, successRate: 1.0 });
    await consumeEvent<OrderCreatedEvent>(channel, 'payment-queue', EXCHANGE, [ROUTING_KEYS.ORDER_CREATED], paymentHandler, orderCreatedEventSchema);

    const inventoryOrderHandler = createInventoryOrderHandler({ channel, db: inventoryClient, log });
    await consumeEvent<OrderCreatedEvent>(channel, 'inventory-order-queue', EXCHANGE, [ROUTING_KEYS.ORDER_CREATED], inventoryOrderHandler, orderCreatedEventSchema);

    const inventoryPaymentHandler = createInventoryPaymentHandler({ channel, db: inventoryClient, log });
    await consumeEvent<PaymentCompletedEvent | PaymentFailedEvent>(channel, 'inventory-payment-queue', EXCHANGE, [ROUTING_KEYS.PAYMENT_COMPLETED, ROUTING_KEYS.PAYMENT_FAILED], inventoryPaymentHandler, paymentEventSchema);

    const orderStatusHandler = createOrderStatusHandler({ db: ordersClient, log, pushToOrder: () => {}, pushToAll: () => {} });
    await consumeEvent<BaseEvent>(channel, 'order-service-status-queue', EXCHANGE, [ROUTING_KEYS.PAYMENT_COMPLETED, ROUTING_KEYS.PAYMENT_FAILED, ROUTING_KEYS.INVENTORY_RESERVED, ROUTING_KEYS.INVENTORY_RELEASED, ROUTING_KEYS.INVENTORY_FAILED], orderStatusHandler, baseEventSchema);
  }, 120000);

  afterAll(async () => {
    await channel?.close();
    await connection?.close();
    await ordersClient?.$disconnect();
    await paymentsClient?.$disconnect();
    await inventoryClient?.$disconnect();
    await Promise.all([
      rabbitContainer?.stop(),
      ordersDbContainer?.stop(),
      paymentsDbContainer?.stop(),
      inventoryDbContainer?.stop(),
    ]);
  });

  it('happy path: order ends PAID after payment.completed', async () => {
    const orderId = crypto.randomUUID();
    const correlationId = crypto.randomUUID();

    await ordersClient.order.create({
      data: {
        id: orderId,
        customerEmail: 'test@example.com',
        items: [{ productId: 'PROD-001', quantity: 1, price: 99.99 }],
        totalAmount: 99.99,
        status: 'PENDING',
        correlationId,
      },
    });

    publishEvent(
      channel,
      ROUTING_KEYS.ORDER_CREATED,
      createEvent<OrderCreatedEvent>(
        'order.created',
        {
          orderId,
          customerEmail: 'test@example.com',
          items: [{ productId: 'PROD-001', quantity: 1, price: 99.99 }],
          totalAmount: 99.99,
        },
        correlationId,
      ),
    );

    const order = await poll(() =>
      ordersClient.order.findUnique({ where: { id: orderId } }).then((o) => (o?.status === 'PAID' ? o : null)),
    );
    expect(order.status).toBe('PAID');

    const payment = await paymentsClient.payment.findUnique({ where: { orderId } });
    expect(payment).not.toBeNull();
    expect(payment!.status).toBe('COMPLETED');

    const reservation = await inventoryClient.stockReservation.findUnique({ where: { orderId } });
    expect(reservation).not.toBeNull();
    expect(reservation!.status).toBe('CONFIRMED');
  });

  it('idempotency: duplicate order.created produces only one payment record', async () => {
    const orderId = crypto.randomUUID();
    const correlationId = crypto.randomUUID();

    await ordersClient.order.create({
      data: {
        id: orderId,
        customerEmail: 'idempotent@example.com',
        items: [{ productId: 'PROD-001', quantity: 1, price: 10.0 }],
        totalAmount: 10.0,
        status: 'PENDING',
        correlationId,
      },
    });

    const event = createEvent<OrderCreatedEvent>(
      'order.created',
      {
        orderId,
        customerEmail: 'idempotent@example.com',
        items: [{ productId: 'PROD-001', quantity: 1, price: 10.0 }],
        totalAmount: 10.0,
      },
      correlationId,
    );

    publishEvent(channel, ROUTING_KEYS.ORDER_CREATED, event);
    publishEvent(channel, ROUTING_KEYS.ORDER_CREATED, event);

    // Wait for first payment to be processed
    await poll(() => paymentsClient.payment.findUnique({ where: { orderId } }));

    // Pause to let duplicate process if it were going to
    await new Promise((r) => setTimeout(r, 2000));

    const payments = await paymentsClient.payment.findMany({ where: { orderId } });
    expect(payments).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Failure-path describe: payment always fails (successRate=0)
// ---------------------------------------------------------------------------
describe('pipeline integration — failure path', () => {
  let rabbitContainer: Awaited<ReturnType<typeof startRabbitMQ>>['container'];
  let ordersDbContainer: Awaited<ReturnType<typeof startPostgres>>['container'];
  let paymentsDbContainer: Awaited<ReturnType<typeof startPostgres>>['container'];
  let inventoryDbContainer: Awaited<ReturnType<typeof startPostgres>>['container'];

  let ordersClient: OrdersPrismaClient;
  let paymentsClient: PaymentsPrismaClient;
  let inventoryClient: InventoryPrismaClient;

  let channel: Awaited<ReturnType<typeof connectRabbitMQ>>['channel'];
  let connection: Awaited<ReturnType<typeof connectRabbitMQ>>['connection'];

  beforeAll(async () => {
    const [rabbit, ordersDb, paymentsDb, inventoryDb] = await Promise.all([
      startRabbitMQ(),
      startPostgres('ordersdb2'),
      startPostgres('paymentsdb2'),
      startPostgres('inventorydb2'),
    ]);

    rabbitContainer = rabbit.container;
    ordersDbContainer = ordersDb.container;
    paymentsDbContainer = paymentsDb.container;
    inventoryDbContainer = inventoryDb.container;

    runMigrations(`${ROOT}/services/order-service`, ordersDb.url);
    runMigrations(`${ROOT}/services/payment-service`, paymentsDb.url);
    runMigrations(`${ROOT}/services/inventory-service`, inventoryDb.url);

    ordersClient = new OrdersPrismaClient({ datasources: { db: { url: ordersDb.url } } });
    paymentsClient = new PaymentsPrismaClient({ datasources: { db: { url: paymentsDb.url } } });
    inventoryClient = new InventoryPrismaClient({ datasources: { db: { url: inventoryDb.url } } });

    await inventoryClient.product.create({
      data: { sku: 'PROD-001', name: 'Wireless Headphones', availableStock: 50, reservedStock: 0 },
    });

    const rmq = await connectRabbitMQ(rabbit.url, { retries: 10, delayMs: 500 });
    channel = rmq.channel;
    connection = rmq.connection;

    // Payment handler with successRate=0 — always fails
    const paymentHandler = createPaymentHandler({ channel, db: paymentsClient, log, successRate: 0 });
    await consumeEvent<OrderCreatedEvent>(channel, 'payment-queue', EXCHANGE, [ROUTING_KEYS.ORDER_CREATED], paymentHandler, orderCreatedEventSchema);

    const inventoryOrderHandler = createInventoryOrderHandler({ channel, db: inventoryClient, log });
    await consumeEvent<OrderCreatedEvent>(channel, 'inventory-order-queue', EXCHANGE, [ROUTING_KEYS.ORDER_CREATED], inventoryOrderHandler, orderCreatedEventSchema);

    const inventoryPaymentHandler = createInventoryPaymentHandler({ channel, db: inventoryClient, log });
    await consumeEvent<PaymentCompletedEvent | PaymentFailedEvent>(channel, 'inventory-payment-queue', EXCHANGE, [ROUTING_KEYS.PAYMENT_COMPLETED, ROUTING_KEYS.PAYMENT_FAILED], inventoryPaymentHandler, paymentEventSchema);

    const orderStatusHandler = createOrderStatusHandler({ db: ordersClient, log, pushToOrder: () => {}, pushToAll: () => {} });
    await consumeEvent<BaseEvent>(channel, 'order-service-status-queue', EXCHANGE, [ROUTING_KEYS.PAYMENT_COMPLETED, ROUTING_KEYS.PAYMENT_FAILED, ROUTING_KEYS.INVENTORY_RESERVED, ROUTING_KEYS.INVENTORY_RELEASED, ROUTING_KEYS.INVENTORY_FAILED], orderStatusHandler, baseEventSchema);
  }, 120000);

  afterAll(async () => {
    await channel?.close();
    await connection?.close();
    await ordersClient?.$disconnect();
    await paymentsClient?.$disconnect();
    await inventoryClient?.$disconnect();
    await Promise.all([
      rabbitContainer?.stop(),
      ordersDbContainer?.stop(),
      paymentsDbContainer?.stop(),
      inventoryDbContainer?.stop(),
    ]);
  });

  it('failure path: order ends FAILED after payment.failed', async () => {
    const orderId = crypto.randomUUID();
    const correlationId = crypto.randomUUID();

    await ordersClient.order.create({
      data: {
        id: orderId,
        customerEmail: 'fail@example.com',
        items: [{ productId: 'PROD-001', quantity: 1, price: 50.0 }],
        totalAmount: 50.0,
        status: 'PENDING',
        correlationId,
      },
    });

    publishEvent(
      channel,
      ROUTING_KEYS.ORDER_CREATED,
      createEvent<OrderCreatedEvent>(
        'order.created',
        {
          orderId,
          customerEmail: 'fail@example.com',
          items: [{ productId: 'PROD-001', quantity: 1, price: 50.0 }],
          totalAmount: 50.0,
        },
        correlationId,
      ),
    );

    const order = await poll(() =>
      ordersClient.order.findUnique({ where: { id: orderId } }).then((o) => (o?.status === 'FAILED' ? o : null)),
    );
    expect(order.status).toBe('FAILED');

    const payment = await paymentsClient.payment.findUnique({ where: { orderId } });
    expect(payment).not.toBeNull();
    expect(payment!.status).toBe('FAILED');

    const reservation = await inventoryClient.stockReservation.findUnique({ where: { orderId } });
    expect(reservation).not.toBeNull();
    expect(reservation!.status).toBe('RELEASED');
  });
});
