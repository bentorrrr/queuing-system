import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useSSE } from '../hooks/useSSE';
import type { SSEEvent, OrderStatusValue } from '../types';
import PageHeader from './ui/PageHeader';
import ConnectionStatus from './ui/ConnectionStatus';
import AlertBanner from './ui/AlertBanner';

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

const STEP_LABELS: Record<OrderStatusValue, string> = {
  PENDING: 'pending',
  CONFIRMED: 'confirmed',
  PAID: 'paid',
  FAILED: 'failed',
};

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
      <div className="max-w-2xl mx-auto mt-14">
        <PageHeader eyebrow="404" title="Order not found" />
        <p className="font-mono text-sm text-ink-dim">
          No order exists with ID <span className="font-mono text-ink">{id}</span>.
        </p>
        <Link to="/" className="mt-4 inline-block text-accent text-sm font-mono hover:underline">
          Place a new order
        </Link>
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
    <div className="max-w-2xl mx-auto mt-14">
      <PageHeader eyebrow={`GET /orders/${id}/stream`} title="Order Tracker" />
      <p className="font-mono text-xs text-ink-muted mb-8 -mt-4">{id}</p>

      <div className="mb-8">
        <ConnectionStatus status={status} error={error} />
      </div>

      {/* Step progress bar */}
      <div className="flex items-start gap-0 mb-8">
        {STEPS.map((step, idx) => {
          const done = !isFailed && idx <= currentStepIndex;
          const isActive = !isFailed && idx === currentStepIndex + 1;
          const ts = stepTimestamps.get(step);

          const nodeClass = done
            ? 'w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold border-2 shrink-0 bg-success/15 border-success text-success'
            : isActive
              ? 'w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold border-2 shrink-0 bg-accent/10 border-accent text-accent animate-accent-glow'
              : 'w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold border-2 shrink-0 bg-raised border-border text-ink-muted';

          const labelClass = done
            ? 'font-mono text-xs uppercase tracking-wide mt-2 text-success'
            : isActive
              ? 'font-mono text-xs uppercase tracking-wide mt-2 text-accent'
              : 'font-mono text-xs uppercase tracking-wide mt-2 text-ink-muted';

          const leftConnectorDone = idx > 0 && !isFailed && idx <= currentStepIndex;
          const rightConnectorDone = idx < STEPS.length - 1 && !isFailed && idx < currentStepIndex;

          return (
            <div key={step} className="flex-1 flex flex-col items-center">
              <div className="flex items-center w-full">
                <div className={`h-0.5 flex-1 ${idx === 0 ? 'invisible' : leftConnectorDone ? 'bg-success' : 'bg-border'}`} />
                <div className={nodeClass}>
                  {done ? '✓' : idx + 1}
                </div>
                <div className={`h-0.5 flex-1 ${idx === STEPS.length - 1 ? 'invisible' : rightConnectorDone ? 'bg-success' : 'bg-border'}`} />
              </div>

              <p className={labelClass}>{STEP_LABELS[step]}</p>

              {ts && (
                <p className="font-mono text-xs text-ink-muted mt-0.5">
                  {new Date(ts).toLocaleTimeString()}
                </p>
              )}
            </div>
          );
        })}
      </div>

      {/* FAILED state */}
      {isFailed && (
        <AlertBanner variant="danger">
          Order failed{failureReason && ` — ${failureReason}`}
          {stepTimestamps.get('FAILED') && (
            <span className="block text-xs mt-1 opacity-70">
              at {new Date(stepTimestamps.get('FAILED')!).toLocaleString()}
            </span>
          )}
        </AlertBanner>
      )}

      {/* No events yet */}
      {events.length === 0 && status === 'open' && (
        <p className="font-mono text-sm text-ink-dim text-center py-16">
          Waiting for order updates…
        </p>
      )}

      {/* Event log */}
      {events.length > 0 && (
        <div className="mt-10">
          <h2 className="font-mono text-xs uppercase tracking-widest text-ink-muted mb-3">Event log</h2>
          <ul className="space-y-1.5">
            {events.map((ev, i) => (
              <li key={`${ev.correlationId}-${i}`} className="flex gap-4 font-mono text-xs animate-event-in">
                <span className="text-ink-muted shrink-0">
                  {ev.timestamp ? new Date(ev.timestamp).toLocaleTimeString() : '—'}
                </span>
                <span className="text-ink">{ev.type}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
