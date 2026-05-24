import { useEffect, useRef, useState } from 'react';

type SSEStatus = 'connecting' | 'open' | 'closed';

interface SSEResult<T> {
  events: T[];
  status: SSEStatus;
  error: Error | null;
}

// All named event types the backend emits on its SSE streams
const SSE_EVENT_TYPES = [
  'order.created',
  'payment.completed',
  'payment.failed',
  'inventory.reserved',
  'inventory.released',
  'inventory.failed',
  'status_update',
] as const;

export function useSSE<T>(url: string): SSEResult<T> {
  const [events, setEvents] = useState<T[]>([]);
  const [status, setStatus] = useState<SSEStatus>('connecting');
  const [error, setError] = useState<Error | null>(null);
  const eventsRef = useRef<T[]>([]);

  useEffect(() => {
    const source = new EventSource(url);

    source.onopen = () => {
      setStatus('open');
      setError(null);
    };

    const handleMessage = (e: MessageEvent) => {
      try {
        const parsed = JSON.parse(e.data as string) as T;
        const next = [parsed, ...eventsRef.current];
        eventsRef.current = next;
        setEvents(next);
      } catch {
        // ignore unparseable frames
      }
    };

    // Register a listener for every named event type the backend emits.
    // EventSource.onmessage only fires for unnamed frames (no `event:` field);
    // named frames require explicit addEventListener per type.
    for (const type of SSE_EVENT_TYPES) {
      source.addEventListener(type, handleMessage);
    }

    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) {
        setStatus('closed');
        setError(new Error('SSE connection closed'));
      } else {
        // readyState === CONNECTING — browser is already retrying natively
        setStatus('connecting');
        setError(null);
      }
    };

    return () => {
      source.close();
      setStatus('closed');
    };
  }, [url]);

  return { events, status, error };
}
