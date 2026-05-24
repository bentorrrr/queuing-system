import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Order } from '../types';
import PageHeader from './ui/PageHeader';
import StatusBadge from './ui/StatusBadge';
import AlertBanner from './ui/AlertBanner';

export default function OrderList() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const limit = 20;

  useEffect(() => {
    setLoading(true);
    fetch(`/orders?page=${page}&limit=${limit}`)
      .then((res) => res.json())
      .then((body: { data: Order[]; total: number }) => {
        setOrders(body.data);
        setTotal(body.total);
        setLoading(false);
      })
      .catch(() => {
        setError('Failed to load orders');
        setLoading(false);
      });
  }, [page]);

  const totalPages = Math.ceil(total / limit);

  return (
    <div className="max-w-3xl mx-auto mt-14">
      <PageHeader
        eyebrow="GET /orders"
        title="Orders"
        right={
          <Link
            to="/"
            className="font-mono text-xs text-accent border border-accent/30 bg-accent/8 rounded px-3 py-1.5 hover:bg-accent/15 transition-colors"
          >
            + new_order
          </Link>
        }
      />

      {error && <AlertBanner variant="danger">{error}</AlertBanner>}

      {loading ? (
        <div className="space-y-2">
          {[...Array(5)].map((_, i) => (
            <div key={i} className="h-16 bg-surface border border-border rounded animate-pulse" />
          ))}
        </div>
      ) : orders.length === 0 ? (
        <div className="border border-border rounded-lg bg-surface flex flex-col items-center justify-center py-20 text-center">
          <p className="font-mono text-ink-dim text-sm mb-1">no orders yet</p>
          <Link to="/" className="text-accent text-sm font-mono hover:underline mt-2">
            place the first order →
          </Link>
        </div>
      ) : (
        <>
          <div className="border border-border rounded-lg overflow-hidden">
            {/* Table header */}
            <div className="grid grid-cols-[1fr_auto_auto_auto] gap-4 px-4 py-2 border-b border-border bg-raised">
              <span className="font-mono text-xs uppercase tracking-widest text-ink-muted">Order ID</span>
              <span className="font-mono text-xs uppercase tracking-widest text-ink-muted">Amount</span>
              <span className="font-mono text-xs uppercase tracking-widest text-ink-muted">Status</span>
              <span className="font-mono text-xs uppercase tracking-widest text-ink-muted">Created</span>
            </div>

            {orders.map((order, i) => (
                <Link
                  key={order.id}
                  to={`/orders/${order.id}`}
                  className={`grid grid-cols-[1fr_auto_auto_auto] gap-4 px-4 py-3.5 items-center hover:bg-raised transition-colors ${
                    i < orders.length - 1 ? 'border-b border-border' : ''
                  }`}
                >
                  <div className="min-w-0">
                    <p className="font-mono text-xs text-ink truncate">{order.id}</p>
                    <p className="font-sans text-xs text-ink-dim mt-0.5">{order.customerEmail}</p>
                  </div>

                  <span className="font-mono text-sm text-ink font-medium tabular-nums">
                    £{order.totalAmount.toFixed(2)}
                  </span>

                  <StatusBadge status={order.status} />

                  <span className="font-mono text-xs text-ink-muted whitespace-nowrap">
                    {new Date(order.createdAt).toLocaleString('en-GB', {
                      day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
                    })}
                  </span>
                </Link>
            ))}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between mt-4 px-1">
              <span className="font-mono text-xs text-ink-muted">
                {total} order{total !== 1 ? 's' : ''} · page {page}/{totalPages}
              </span>
              <div className="flex gap-2">
                <button
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={page === 1}
                  className="font-mono text-xs px-3 py-1.5 rounded border border-border text-ink-dim hover:text-ink hover:border-border-bright disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                >
                  ← prev
                </button>
                <button
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  disabled={page === totalPages}
                  className="font-mono text-xs px-3 py-1.5 rounded border border-border text-ink-dim hover:text-ink hover:border-border-bright disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                >
                  next →
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
