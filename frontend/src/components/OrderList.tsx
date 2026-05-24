import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Order, OrderStatusValue } from '../types';

const STATUS_COLOURS: Record<OrderStatusValue, string> = {
  PENDING: 'bg-yellow-100 text-yellow-800',
  CONFIRMED: 'bg-blue-100 text-blue-800',
  PAID: 'bg-green-100 text-green-800',
  FAILED: 'bg-red-100 text-red-800',
};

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

  if (error) return <p className="text-center mt-12 text-red-500">{error}</p>;

  return (
    <div className="max-w-2xl mx-auto mt-12 p-6">
      <div className="flex items-center justify-between mb-6">
        <h1 className="text-2xl font-semibold text-gray-800">Orders</h1>
        <Link to="/" className="text-sm text-blue-600 hover:underline">+ New order</Link>
      </div>

      {loading ? (
        <p className="text-sm text-gray-400 text-center py-12">Loading...</p>
      ) : orders.length === 0 ? (
        <p className="text-sm text-gray-400 text-center py-12">No orders yet.</p>
      ) : (
        <>
          <ul className="space-y-3">
            {orders.map((order) => (
              <li key={order.id}>
                <Link
                  to={`/orders/${order.id}`}
                  className="flex items-center justify-between bg-white border border-gray-100 rounded-lg p-4 shadow-sm hover:border-blue-200 transition-colors"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-mono text-gray-500 truncate">{order.id}</p>
                    <p className="text-sm text-gray-700 mt-0.5">{order.customerEmail}</p>
                  </div>
                  <div className="flex items-center gap-3 shrink-0 ml-4">
                    <span className={`text-xs px-2 py-0.5 rounded font-medium ${STATUS_COLOURS[order.status] ?? 'bg-gray-100 text-gray-700'}`}>
                      {order.status}
                    </span>
                    <span className="text-xs text-gray-400">
                      {new Date(order.createdAt).toLocaleString()}
                    </span>
                  </div>
                </Link>
              </li>
            ))}
          </ul>

          {totalPages > 1 && (
            <div className="flex justify-center gap-2 mt-6">
              <button
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page === 1}
                className="px-3 py-1 text-sm rounded border border-gray-200 disabled:opacity-40 hover:bg-gray-50"
              >
                Previous
              </button>
              <span className="px-3 py-1 text-sm text-gray-500">
                {page} / {totalPages}
              </span>
              <button
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={page === totalPages}
                className="px-3 py-1 text-sm rounded border border-gray-200 disabled:opacity-40 hover:bg-gray-50"
              >
                Next
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
