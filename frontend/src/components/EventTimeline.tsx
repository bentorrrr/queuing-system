import { useSSE } from '../hooks/useSSE';
import { Link } from 'react-router-dom';
import type { SSEEvent } from '../types';
import PageHeader from './ui/PageHeader';
import ConnectionStatus from './ui/ConnectionStatus';
import AlertBanner from './ui/AlertBanner';

const MAX_EVENTS = 50;

function deriveService(type: string): string {
  if (type.startsWith('order.')) return 'order-service';
  if (type.startsWith('payment.')) return 'payment-service';
  if (type.startsWith('inventory.')) return 'inventory-service';
  return 'unknown';
}

const SERVICE_COLOURS: Record<string, string> = {
  'order-service':     'text-svc-order     border-svc-order/30     bg-svc-order/8',
  'payment-service':   'text-svc-payment   border-svc-payment/30   bg-svc-payment/8',
  'inventory-service': 'text-svc-inventory border-svc-inventory/30 bg-svc-inventory/8',
};

const SERVICE_DOT: Record<string, string> = {
  'order-service':     'bg-svc-order',
  'payment-service':   'bg-svc-payment',
  'inventory-service': 'bg-svc-inventory',
};

export default function EventTimeline() {
  const { events, status, error } = useSSE<SSEEvent>('/events/stream');
  const visible = events.slice(0, MAX_EVENTS);

  return (
    <div className="max-w-2xl mx-auto mt-14">
      <PageHeader
        eyebrow="GET /events/stream"
        title="Event Log"
        right={<ConnectionStatus status={status} />}
      />

      {error && <AlertBanner variant="danger">{error.message}</AlertBanner>}

      {visible.length === 0 && status === 'open' && (
        <p className="font-mono text-sm text-ink-dim text-center py-16">
          No events yet — waiting for system activity…
        </p>
      )}

      <ul className="space-y-2">
        {visible.map((ev, i) => {
          const service = deriveService(ev.type);
          const orderId = ev.data?.orderId as string | undefined;

          return (
            <li
              key={`${ev.correlationId}-${i}`}
              className="flex items-start gap-3 bg-surface border border-border rounded-lg px-4 py-3 animate-event-in"
            >
              <span className={`mt-1.5 shrink-0 w-2 h-2 rounded-full ${SERVICE_DOT[service] ?? 'bg-ink-muted'}`} />

              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-mono text-sm text-ink font-medium">{ev.type}</span>
                  <span className={`font-mono text-xs px-2 py-0.5 rounded border ${SERVICE_COLOURS[service] ?? 'text-ink-dim border-border bg-raised'}`}>
                    {service}
                  </span>
                </div>

                {orderId && (
                  <Link
                    to={`/orders/${orderId}`}
                    className="text-xs text-accent font-mono mt-1 block hover:underline truncate"
                  >
                    order: {orderId}
                  </Link>
                )}

                {Object.keys(ev.data ?? {}).filter((k) => k !== 'orderId').length > 0 && (
                  <p className="text-xs text-ink-muted mt-0.5 truncate font-mono">
                    {JSON.stringify(
                      Object.fromEntries(
                        Object.entries(ev.data ?? {}).filter(([k]) => k !== 'orderId'),
                      ),
                    )}
                  </p>
                )}
              </div>

              <time className="shrink-0 text-xs text-ink-muted font-mono">
                {new Date(ev.timestamp).toLocaleTimeString()}
              </time>
            </li>
          );
        })}
      </ul>

      {events.length > MAX_EVENTS && (
        <p className="font-mono text-xs text-ink-muted text-center mt-4">
          Showing latest {MAX_EVENTS} of {events.length} events
        </p>
      )}
    </div>
  );
}
