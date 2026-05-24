import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ServerResponse } from 'node:http';

const mockRes = () => ({ write: vi.fn(), end: vi.fn() } as unknown as ServerResponse);

// Each test gets a fresh module import to avoid module-level Map/Set state leaking
async function freshSse() {
  vi.resetModules();
  return import('../sse.js');
}

describe('SSE module', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  describe('pushToOrder', () => {
    it('writes the correctly formatted SSE frame to a registered client', async () => {
      const { addOrderClient, pushToOrder } = await freshSse();
      const res = mockRes();
      addOrderClient('order-1', res);
      pushToOrder('order-1', { type: 'payment.completed', data: { orderId: 'order-1' } });
      expect(res.write).toHaveBeenCalledOnce();
      const frame = (res.write as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
      expect(frame).toContain('event: payment.completed\n');
      expect(frame).toContain('data: ');
      expect(frame).toMatch(/\n\n$/);
    });

    it('does nothing for an unregistered orderId', async () => {
      const { pushToOrder } = await freshSse();
      const res = mockRes();
      // res is never registered — push should be a no-op
      pushToOrder('unknown-order', { type: 'payment.completed', data: {} });
      expect(res.write).not.toHaveBeenCalled();
    });

    it('uses event.type when present in the SSE frame', async () => {
      const { addOrderClient, pushToOrder } = await freshSse();
      const res = mockRes();
      addOrderClient('order-2', res);
      pushToOrder('order-2', { type: 'inventory.reserved', data: { orderId: 'order-2' } });
      const frame = (res.write as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
      expect(frame).toContain('event: inventory.reserved\n');
    });

    it('falls back to status_update when type is absent', async () => {
      const { addOrderClient, pushToOrder } = await freshSse();
      const res = mockRes();
      addOrderClient('order-3', res);
      pushToOrder('order-3', { data: { orderId: 'order-3' } });
      const frame = (res.write as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string;
      expect(frame).toContain('event: status_update\n');
    });

    it('writes to all multiple clients for the same orderId', async () => {
      const { addOrderClient, pushToOrder } = await freshSse();
      const res1 = mockRes();
      const res2 = mockRes();
      addOrderClient('order-multi', res1);
      addOrderClient('order-multi', res2);
      pushToOrder('order-multi', { type: 'payment.completed', data: {} });
      expect(res1.write).toHaveBeenCalledOnce();
      expect(res2.write).toHaveBeenCalledOnce();
    });
  });

  describe('pushToAll', () => {
    it('writes to all global clients', async () => {
      const { addGlobalClient, pushToAll } = await freshSse();
      const res1 = mockRes();
      const res2 = mockRes();
      addGlobalClient(res1);
      addGlobalClient(res2);
      pushToAll({ type: 'order.created', data: {} });
      expect(res1.write).toHaveBeenCalledOnce();
      expect(res2.write).toHaveBeenCalledOnce();
    });

    it('does nothing when no global clients are registered', async () => {
      const { pushToAll } = await freshSse();
      // Should not throw with no clients
      expect(() => pushToAll({ type: 'order.created', data: {} })).not.toThrow();
    });
  });

  describe('addOrderClient / removeOrderClient', () => {
    it('maintains the Map: adding and removing clients', async () => {
      const { addOrderClient, removeOrderClient, pushToOrder } = await freshSse();
      const res = mockRes();
      addOrderClient('order-4', res);
      // Should write after adding
      pushToOrder('order-4', { type: 'payment.completed', data: {} });
      expect(res.write).toHaveBeenCalledOnce();

      removeOrderClient('order-4', res);
      // After removal, push should be a no-op
      pushToOrder('order-4', { type: 'payment.completed', data: {} });
      expect(res.write).toHaveBeenCalledOnce(); // still only 1 call
    });

    it('removes the Map key when the last client disconnects', async () => {
      const { addOrderClient, removeOrderClient, pushToOrder } = await freshSse();
      const res = mockRes();
      addOrderClient('order-5', res);
      removeOrderClient('order-5', res);
      // Map entry should be gone — push is no-op
      pushToOrder('order-5', { type: 'payment.completed', data: {} });
      expect(res.write).not.toHaveBeenCalled();
    });

    it('removeOrderClient is a no-op for unknown orderId', async () => {
      const { removeOrderClient } = await freshSse();
      const res = mockRes();
      expect(() => removeOrderClient('ghost-order', res)).not.toThrow();
    });
  });

  describe('addGlobalClient / removeGlobalClient', () => {
    it('maintains the Set: adding and removing global clients', async () => {
      const { addGlobalClient, removeGlobalClient, pushToAll } = await freshSse();
      const res = mockRes();
      addGlobalClient(res);
      pushToAll({ type: 'order.created', data: {} });
      expect(res.write).toHaveBeenCalledOnce();

      removeGlobalClient(res);
      pushToAll({ type: 'order.created', data: {} });
      expect(res.write).toHaveBeenCalledOnce(); // still only 1 call
    });
  });
});
