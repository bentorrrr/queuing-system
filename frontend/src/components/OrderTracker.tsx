import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useSSE } from '../hooks/useSSE';
import type { SSEEvent, OrderStatusValue } from '../types';

// Maps backend event types to order statuses — mirrors STATUS_MAP in order-service/src/index.ts
const EVENT_TO_STATUS: Record<string, OrderStatusValue> = {
  'order.created': 'PENDING',
  'inventory.reserved': 'CONFIRMED',
  'payment.completed': 'PAID',
  'payment.failed': 'FAILED',
  'inventory.released': 'FAILED',
  'inventory.failed': 'FAILED',
};

// The three steps in the happy path (FAILED is handled separately)
const STEPS: OrderStatusValue[] = ['PENDING', 'CONFIRMED', 'PAID'];

function stepLabel(step: OrderStatusValue): string {
  const labels: Record<OrderStatusValue, string> = {
    PENDING: 'Pending',
    CONFIRMED: 'Confirmed',
    PAID: 'Paid',
    FAILED: 'Failed',
  };
  return labels[step];
}

function deriveStatus(event: SSEEvent): OrderStatusValue | null {
  // status_update events from PATCH /orders/:id/status carry a .status field directly
  if (event.type === 'status_update') {
    return ((event as unknown as { status: OrderStatusValue }).status) ?? null;
  }
  return EVENT_TO_STATUS[event.type] ?? null;
}

export default function OrderTracker() {
  const { id } = useParams<{ id: string }>();
  const [notFound, setNotFound] = useState(false);

  // Check order exists before opening SSE (Rules of Hooks: call useSSE unconditionally)
  useEffect(() => {
    fetch(`/orders/${id}`)
      .then((res) => {
        if (res.status === 404) setNotFound(true);
      })
      .catch(() => {}); // network errors handled by SSE error state
  }, [id]);

  const { events, status, error } = useSSE<SSEEvent>(`/orders/${id}/stream`);

  if (notFound) {
    return (
      <div className="max-w-2xl mx-auto mt-12 p-6">
        <h1 className="text-2xl font-semibold text-gray-800 mb-4">Order not found</h1>
        <p className="text-sm text-gray-500">No order exists with ID <span className="font-mono">{id}</span>.</p>
        <a href="/" className="mt-4 inline-block text-blue-600 text-sm hover:underline">Place a new order</a>
      </div>
    );
  }

  // Process events chronologically (useSSE prepends, so reverse = oldest first)
  const chronological = [...events].reverse();

  // Derive the latest status, per-step timestamps, and failure reason
  let currentStatus: OrderStatusValue | null = null;
  let failureReason: string | null = null;
  const stepTimestamps = new Map<OrderStatusValue, string>();

  for (const event of chronological) {
    const s = deriveStatus(event);
    if (s) {
      currentStatus = s;
      if (!stepTimestamps.has(s)) {
        stepTimestamps.set(s, event.timestamp ?? new Date().toISOString());
      }
      if (s === 'FAILED' && event.data?.reason) {
        failureReason = String(event.data.reason);
      }
    }
  }

  const isFailed = currentStatus === 'FAILED';
  const currentStepIndex = currentStatus ? STEPS.indexOf(currentStatus) : -1;

  return (
    <div className="max-w-2xl mx-auto mt-12 p-6">
      <h1 className="text-2xl font-semibold text-gray-800 mb-1">Order Tracker</h1>
      <p className="text-sm text-gray-500 mb-8 font-mono">{id}</p>

      {/* Connection status badge */}
      <div className="flex items-center gap-2 mb-8">
        <span
          className={`inline-block w-2 h-2 rounded-full ${
            status === 'open'
              ? 'bg-green-500'
              : status === 'connecting'
                ? 'bg-yellow-400'
                : 'bg-gray-400'
          }`}
        />
        <span className="text-xs text-gray-500 capitalize">{status}</span>
        {error && <span className="text-xs text-red-500 ml-2">{error.message}</span>}
      </div>

      {/* Step progress bar */}
      <div className="flex items-start gap-0">
        {STEPS.map((step, idx) => {
          const done = !isFailed && idx <= currentStepIndex;
          const ts = stepTimestamps.get(step);

          return (
            <div key={step} className="flex-1 flex flex-col items-center">
              <div className="flex items-center w-full">
                <div
                  className={`h-0.5 flex-1 ${idx === 0 ? 'invisible' : done ? 'bg-green-500' : 'bg-gray-200'}`}
                />
                <div
                  className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold border-2 shrink-0 ${
                    done
                      ? 'bg-green-500 border-green-500 text-white'
                      : 'bg-white border-gray-300 text-gray-400'
                  }`}
                >
                  {done ? '✓' : idx + 1}
                </div>
                <div
                  className={`h-0.5 flex-1 ${idx === STEPS.length - 1 ? 'invisible' : done && idx < currentStepIndex ? 'bg-green-500' : 'bg-gray-200'}`}
                />
              </div>

              <p className={`mt-2 text-xs font-medium ${done ? 'text-green-700' : 'text-gray-400'}`}>
                {stepLabel(step)}
              </p>

              {ts && (
                <p className="text-xs text-gray-400 mt-0.5">
                  {new Date(ts).toLocaleTimeString()}
                </p>
              )}
            </div>
          );
        })}
      </div>

      {/* FAILED state */}
      {isFailed && (
        <div className="mt-8 p-4 bg-red-50 border border-red-200 rounded text-sm text-red-700">
          <strong>Order failed</strong>
          {failureReason && <span> — {failureReason}</span>}
          {stepTimestamps.get('FAILED') && (
            <span className="block text-xs mt-1 text-red-500">
              at {new Date(stepTimestamps.get('FAILED')!).toLocaleString()}
            </span>
          )}
        </div>
      )}

      {/* No events yet */}
      {events.length === 0 && status === 'open' && (
        <p className="mt-8 text-sm text-gray-400 text-center">
          Waiting for order updates…
        </p>
      )}

      {/* Raw event log */}
      {events.length > 0 && (
        <div className="mt-10">
          <h2 className="text-sm font-medium text-gray-600 mb-3">Event log</h2>
          <ul className="space-y-2">
            {events.map((ev, i) => (
              <li key={`${ev.correlationId}-${i}`} className="text-xs font-mono text-gray-500 flex gap-3">
                <span className="text-gray-300 shrink-0">
                  {ev.timestamp ? new Date(ev.timestamp).toLocaleTimeString() : '—'}
                </span>
                <span>{ev.type}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
