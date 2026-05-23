import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock amqplib before the module under test is imported.
vi.mock('amqplib', () => ({
  default: {
    connect: vi.fn(),
  },
}));

import amqplib from 'amqplib';
import { connectRabbitMQ, consumeEvent } from '../rabbitmq';
import { orderCreatedEventSchema } from '../schemas';

const mockConnect = vi.mocked(amqplib.connect);

const fakeChannel = {
  assertExchange: vi.fn().mockResolvedValue(undefined),
  assertQueue: vi.fn().mockResolvedValue(undefined),
  bindQueue: vi.fn().mockResolvedValue(undefined),
  prefetch: vi.fn(),
  consume: vi.fn().mockResolvedValue(undefined),
  ack: vi.fn(),
  nack: vi.fn(),
  publish: vi.fn(),
} as any;

const fakeConnection = {
  createChannel: vi.fn().mockResolvedValue(fakeChannel),
} as any;

describe('connectRabbitMQ retry logic', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fakeConnection.createChannel.mockResolvedValue(fakeChannel);
    fakeChannel.assertExchange.mockResolvedValue(undefined);
  });

  it('resolves immediately when the first connection attempt succeeds', async () => {
    mockConnect.mockResolvedValueOnce(fakeConnection);

    const result = await connectRabbitMQ('amqp://localhost');

    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(result.connection).toBe(fakeConnection);
    expect(result.channel).toBe(fakeChannel);
  });

  it('retries after a failure and resolves on the third attempt', async () => {
    mockConnect
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce(fakeConnection);

    const result = await connectRabbitMQ('amqp://localhost', { retries: 5, delayMs: 0 });

    expect(mockConnect).toHaveBeenCalledTimes(3);
    expect(result.connection).toBe(fakeConnection);
  });

  it('throws after exhausting all retries', async () => {
    mockConnect.mockRejectedValue(new Error('ECONNREFUSED'));

    // retries:2 → 1 initial + 1 retry = 2 total calls
    await expect(
      connectRabbitMQ('amqp://localhost', { retries: 2, delayMs: 0 })
    ).rejects.toThrow('ECONNREFUSED');

    expect(mockConnect).toHaveBeenCalledTimes(2);
  });

  it('passes the url to amqplib.connect on every attempt', async () => {
    const url = 'amqp://user:pass@rabbitmq:5672';
    mockConnect
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce(fakeConnection);

    await connectRabbitMQ(url, { retries: 3, delayMs: 0 });

    expect(mockConnect).toHaveBeenCalledWith(url);
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeFakeMsg(overrides: {
  content?: object;
  routingKey?: string;
  retryCount?: number;
}) {
  const content = overrides.content ?? {
    type: 'order.created',
    correlationId: 'cor-1',
    data: { orderId: 'ord-1' },
  };
  return {
    content: Buffer.from(JSON.stringify(content)),
    fields: { routingKey: overrides.routingKey ?? 'order.created' },
    properties: {
      headers:
        overrides.retryCount !== undefined
          ? { 'x-retry-count': overrides.retryCount }
          : {},
    },
  };
}

async function getConsumeCallback(channel: typeof fakeChannel) {
  // consume() is the last call made by consumeEvent; grab its message callback
  return channel.consume.mock.calls[channel.consume.mock.calls.length - 1][1] as (
    msg: ReturnType<typeof makeFakeMsg>,
  ) => Promise<void>;
}

// ---------------------------------------------------------------------------
// consumeEvent tests
// ---------------------------------------------------------------------------

describe('consumeEvent', () => {
  const QUEUE = 'payment-queue';
  const EXCHANGE = 'order-events';
  const ROUTING_KEYS = ['order.created'];

  beforeEach(() => {
    vi.clearAllMocks();
    fakeChannel.consume.mockResolvedValue(undefined);
    fakeChannel.assertExchange.mockResolvedValue(undefined);
    fakeChannel.assertQueue.mockResolvedValue(undefined);
    fakeChannel.bindQueue.mockResolvedValue(undefined);
    vi.stubEnv('DISCORD_WEBHOOK_URL', '');
    // Reset global fetch mock
    vi.unstubAllGlobals();
  });

  describe('DLQ infrastructure setup', () => {
    it('asserts the dlq direct exchange', async () => {
      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, vi.fn().mockResolvedValue(undefined));

      const dlqExchangeCall = fakeChannel.assertExchange.mock.calls.find(
        (call: unknown[]) => call[0] === 'dlq' && call[1] === 'direct',
      );
      expect(dlqExchangeCall).toBeDefined();
    });

    it('asserts the per-queue DLQ queue', async () => {
      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, vi.fn().mockResolvedValue(undefined));

      const dlqQueueCall = fakeChannel.assertQueue.mock.calls.find(
        (call: unknown[]) => call[0] === `${QUEUE}.dlq`,
      );
      expect(dlqQueueCall).toBeDefined();
    });

    it('binds the DLQ queue to the dlq exchange with the queue name as routing key', async () => {
      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, vi.fn().mockResolvedValue(undefined));

      expect(fakeChannel.bindQueue).toHaveBeenCalledWith(`${QUEUE}.dlq`, 'dlq', `${QUEUE}.dlq`);
    });

    it('asserts the consumer queue with x-dead-letter-exchange pointing to dlq', async () => {
      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, vi.fn().mockResolvedValue(undefined));

      const consumerQueueCall = fakeChannel.assertQueue.mock.calls.find(
        (call: unknown[]) => call[0] === QUEUE,
      );
      expect(consumerQueueCall).toBeDefined();
      expect(consumerQueueCall[1]).toMatchObject({
        durable: true,
        arguments: {
          'x-dead-letter-exchange': 'dlq',
          'x-dead-letter-routing-key': `${QUEUE}.dlq`,
        },
      });
    });
  });

  describe('happy path', () => {
    it('calls the handler with the parsed payload and acks the message', async () => {
      const handler = vi.fn().mockImplementation(async (_payload, ack) => {
        ack();
      });

      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, handler);
      const callback = await getConsumeCallback(fakeChannel);

      const fakeMsg = makeFakeMsg({});
      await callback(fakeMsg);

      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler.mock.calls[0][0]).toMatchObject({ type: 'order.created', data: { orderId: 'ord-1' } });
      expect(fakeChannel.ack).toHaveBeenCalledWith(fakeMsg);
      expect(fakeChannel.nack).not.toHaveBeenCalled();
    });

    it('does nothing when msg is null (consumer cancelled)', async () => {
      const handler = vi.fn();
      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, handler);
      const callback = await getConsumeCallback(fakeChannel);

      await callback(null as any);

      expect(handler).not.toHaveBeenCalled();
      expect(fakeChannel.ack).not.toHaveBeenCalled();
    });
  });

  describe('retry logic', () => {
    it('first failure (retryCount=0): republishes with x-retry-count:1 and acks the original', async () => {
      const handler = vi.fn().mockRejectedValue(new Error('transient error'));

      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, handler);
      const callback = await getConsumeCallback(fakeChannel);

      const fakeMsg = makeFakeMsg({ retryCount: 0 });
      await callback(fakeMsg);

      expect(fakeChannel.publish).toHaveBeenCalledTimes(1);
      const publishArgs = fakeChannel.publish.mock.calls[0];
      expect(publishArgs[0]).toBe(EXCHANGE);
      expect(publishArgs[1]).toBe('order.created');
      expect(publishArgs[3]).toMatchObject({ headers: { 'x-retry-count': 1 } });

      expect(fakeChannel.ack).toHaveBeenCalledWith(fakeMsg);
      expect(fakeChannel.nack).not.toHaveBeenCalled();
    });

    it('second failure (retryCount=1): republishes with x-retry-count:2 and acks the original', async () => {
      const handler = vi.fn().mockRejectedValue(new Error('transient error'));

      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, handler);
      const callback = await getConsumeCallback(fakeChannel);

      const fakeMsg = makeFakeMsg({ retryCount: 1 });
      await callback(fakeMsg);

      expect(fakeChannel.publish).toHaveBeenCalledTimes(1);
      const publishArgs = fakeChannel.publish.mock.calls[0];
      expect(publishArgs[3]).toMatchObject({ headers: { 'x-retry-count': 2 } });

      expect(fakeChannel.ack).toHaveBeenCalledWith(fakeMsg);
      expect(fakeChannel.nack).not.toHaveBeenCalled();
    });

    it('third failure (retryCount=2): nacks(false) to DLQ and does NOT republish', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
      vi.stubEnv('DISCORD_WEBHOOK_URL', 'https://discord.example.com/webhook');

      const handler = vi.fn().mockRejectedValue(new Error('permanent error'));

      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, handler);
      const callback = await getConsumeCallback(fakeChannel);

      const fakeMsg = makeFakeMsg({ retryCount: 2 });
      await callback(fakeMsg);

      expect(fakeChannel.nack).toHaveBeenCalledWith(fakeMsg, false, false);
      expect(fakeChannel.publish).not.toHaveBeenCalled();
      expect(fakeChannel.ack).not.toHaveBeenCalled();
    });
  });

  describe('Phase 1 — parse + validate', () => {
    it('nacks(false) immediately for invalid JSON without calling handler', async () => {
      const handler = vi.fn();
      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, handler);
      const callback = await getConsumeCallback(fakeChannel);

      const badMsg = {
        content: Buffer.from('not-valid-json'),
        fields: { routingKey: 'order.created' },
        properties: { headers: {} },
      };
      await callback(badMsg as any);

      expect(fakeChannel.nack).toHaveBeenCalledWith(badMsg, false, false);
      expect(handler).not.toHaveBeenCalled();
      expect(fakeChannel.ack).not.toHaveBeenCalled();
      expect(fakeChannel.publish).not.toHaveBeenCalled();
    });

    it('nacks(false) immediately on schema validation failure without calling handler or retrying', async () => {
      const handler = vi.fn();
      // Default makeFakeMsg content is missing timestamp, customerEmail, items, totalAmount
      // — all required by orderCreatedEventSchema — so it will fail validation.
      const badMsg = makeFakeMsg({});

      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, handler, orderCreatedEventSchema);
      const callback = await getConsumeCallback(fakeChannel);

      await callback(badMsg);

      expect(fakeChannel.nack).toHaveBeenCalledWith(badMsg, false, false);
      expect(handler).not.toHaveBeenCalled();
      expect(fakeChannel.ack).not.toHaveBeenCalled();
      expect(fakeChannel.publish).not.toHaveBeenCalled();
    });

    it('fires Discord alert on schema validation failure when DISCORD_WEBHOOK_URL is set', async () => {
      const mockFetch = vi.fn().mockResolvedValue({ ok: true });
      vi.stubGlobal('fetch', mockFetch);
      vi.stubEnv('DISCORD_WEBHOOK_URL', 'https://discord.example.com/webhook');

      const handler = vi.fn();
      const badMsg = makeFakeMsg({});

      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, handler, orderCreatedEventSchema);
      const callback = await getConsumeCallback(fakeChannel);

      await callback(badMsg);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toBe('https://discord.example.com/webhook');
      expect(fakeChannel.nack).toHaveBeenCalledWith(badMsg, false, false);
      expect(handler).not.toHaveBeenCalled();
    });

    it('calls handler when schema validation passes', async () => {
      const handler = vi.fn().mockImplementation(async (_payload, ack) => { ack(); });

      const validMsg = makeFakeMsg({
        content: {
          type: 'order.created',
          timestamp: new Date().toISOString(),
          correlationId: 'cor-1',
          data: {
            orderId: 'ord-1',
            customerEmail: 'buyer@example.com',
            items: [{ productId: 'prod-1', quantity: 1, price: 10 }],
            totalAmount: 10,
          },
        },
      });

      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, handler, orderCreatedEventSchema);
      const callback = await getConsumeCallback(fakeChannel);

      await callback(validMsg);

      expect(handler).toHaveBeenCalledTimes(1);
      expect(fakeChannel.ack).toHaveBeenCalledWith(validMsg);
      expect(fakeChannel.nack).not.toHaveBeenCalled();
    });
  });

  describe('Discord alert', () => {
    it('fires Discord webhook on third failure when DISCORD_WEBHOOK_URL is set', async () => {
      const mockFetch = vi.fn().mockResolvedValue({ ok: true });
      vi.stubGlobal('fetch', mockFetch);
      vi.stubEnv('DISCORD_WEBHOOK_URL', 'https://discord.example.com/webhook');

      const handler = vi.fn().mockRejectedValue(new Error('permanent error'));

      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, handler);
      const callback = await getConsumeCallback(fakeChannel);

      await callback(makeFakeMsg({ retryCount: 2 }));

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0][0]).toBe('https://discord.example.com/webhook');
      const body = JSON.parse(mockFetch.mock.calls[0][1].body as string);
      expect(body.content).toContain('ord-1');
      expect(body.content).toContain('cor-1');
      expect(body.content).toContain(QUEUE);
    });

    it('skips Discord alert when DISCORD_WEBHOOK_URL is not set', async () => {
      const mockFetch = vi.fn();
      vi.stubGlobal('fetch', mockFetch);
      // Ensure env var is absent
      delete process.env['DISCORD_WEBHOOK_URL'];

      const handler = vi.fn().mockRejectedValue(new Error('permanent error'));

      await consumeEvent(fakeChannel, QUEUE, EXCHANGE, ROUTING_KEYS, handler);
      const callback = await getConsumeCallback(fakeChannel);

      await callback(makeFakeMsg({ retryCount: 2 }));

      expect(mockFetch).not.toHaveBeenCalled();
      // Still nacks to DLQ
      expect(fakeChannel.nack).toHaveBeenCalledWith(expect.anything(), false, false);
    });
  });
});
