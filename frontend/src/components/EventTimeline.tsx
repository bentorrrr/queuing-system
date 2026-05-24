import { useSSE } from '../hooks/useSSE';
import type { SSEEvent } from '../types';

const MAX_EVENTS = 50;

// Derive which service published each event from its routing key prefix
function deriveService(type: string): string {
  if (type.startsWith('order.')) return 'order-service';
  if (type.startsWith('payment.')) return 'payment-service';
  if (type.startsWith('inventory.')) return 'inventory-service';
  return 'unknown';
}

const SERVICE_COLOURS: Record<string, string> = {
  'order-service': 'bg-purple-100 text-purple-800 border-purple-200',
  'payment-service': 'bg-blue-100 text-blue-800 border-blue-200',
  'inventory-service': 'bg-green-100 text-green-800 border-green-200',
};

const SERVICE_DOT: Record<string, string> = {
  'order-service': 'bg-purple-500',
  'payment-service': 'bg-blue-500',
  'inventory-service': 'bg-green-500',
};

export default function EventTimeline() {
  const { events, status, error } = useSSE<SSEEvent>('/events/stream');

  const visible = events.slice(0, MAX_EVENTS);

  return (
    <div className="max-w-2xl mx-auto mt-12 p-6">
      <div className="flex items-center justify-between mb-6">
        <h1 className="text-2xl font-semibold text-gray-800">Event Timeline</h1>

        <div className="flex items-center gap-2">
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
        </div>
      </div>

      {error && <p className="text-sm text-red-500 mb-4">{error.message}</p>}

      {visible.length === 0 && status === 'open' && (
        <p className="text-sm text-gray-400 text-center py-12">
          No events yet — waiting for system activity…
        </p>
      )}

      <ul className="space-y-3">
        {visible.map((ev, i) => {
          const service = deriveService(ev.type);
          const orderId = ev.data?.orderId as string | undefined;

          return (
            <li
              key={`${ev.correlationId}-${i}`}
              className="flex items-start gap-3 bg-white border border-gray-100 rounded-lg p-4 shadow-sm"
            >
              <span
                className={`mt-1 shrink-0 w-2.5 h-2.5 rounded-full ${SERVICE_DOT[service] ?? 'bg-gray-400'}`}
              />

              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-medium text-gray-800">{ev.type}</span>
                  <span
                    className={`text-xs px-2 py-0.5 rounded border font-mono ${SERVICE_COLOURS[service] ?? 'bg-gray-100 text-gray-700 border-gray-200'}`}
                  >
                    {service}
                  </span>
                </div>

                {orderId && (
                  <p className="text-xs text-gray-500 mt-1 font-mono truncate">
                    order: {orderId}
                  </p>
                )}

                {Object.keys(ev.data ?? {}).filter((k) => k !== 'orderId').length > 0 && (
                  <p className="text-xs text-gray-400 mt-0.5 truncate font-mono">
                    {JSON.stringify(
                      Object.fromEntries(
                        Object.entries(ev.data ?? {}).filter(([k]) => k !== 'orderId'),
                      ),
                    )}
                  </p>
                )}
              </div>

              <time className="shrink-0 text-xs text-gray-400">
                {new Date(ev.timestamp).toLocaleTimeString()}
              </time>
            </li>
          );
        })}
      </ul>

      {events.length > MAX_EVENTS && (
        <p className="text-xs text-gray-400 text-center mt-4">
          Showing latest {MAX_EVENTS} of {events.length} events
        </p>
      )}
    </div>
  );
}
