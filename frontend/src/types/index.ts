export type OrderStatusValue = 'PENDING' | 'CONFIRMED' | 'PAID' | 'FAILED';

// Matches backend BaseEvent shape — all events on /events/stream and most on /orders/:id/stream
export interface SSEEvent {
  type: string;
  timestamp: string;
  correlationId: string;
  data: Record<string, unknown>;
}

export interface Order {
  id: string;
  customerEmail: string;
  items: Array<{ productId: string; quantity: number; price: number }>;
  totalAmount: number;
  status: OrderStatusValue;
  createdAt: string;
}
