# System Overview

**What this system does:** A customer places an order online. The system automatically handles payment, reserves stock, and sends notifications — all happening in parallel behind the scenes, in real time.

---

## The Full Flow

```
CUSTOMER
   │
   │  POST /orders
   │  { email, items, totalAmount }
   ▼
┌─────────────────────────────────────────────────────┐
│                   ORDER SERVICE :3000               │
│                                                     │
│  1. Validate request                                │
│  2. Save order to DB  ──────────────────────────►  orders_db
│     status = PENDING                                │
│  3. Generate correlationId                          │
│  4. Publish event ──────────────────────────────►  RabbitMQ
│                                                     │
│  5. Return 201 to customer immediately              │
└─────────────────────────────────────────────────────┘
        │
        │  order.created event fans out to 3 queues simultaneously
        │
        ├──────────────────┬──────────────────┐
        ▼                  ▼                  ▼
┌──────────────┐  ┌──────────────────┐  ┌──────────────────┐
│   PAYMENT    │  │   INVENTORY      │  │  NOTIFICATION    │
│  SERVICE     │  │   SERVICE        │  │  SERVICE         │
│   :3001      │  │    :3002         │  │   :3003          │
│              │  │                  │  │                  │
│ • Check if   │  │ • Check if       │  │ • Log "Order     │
│   already    │  │   already        │  │   confirmation   │
│   processed  │  │   reserved       │  │   email sent"    │
│   (idempotency)  │   (idempotency) │  │                  │
│              │  │                  │  └──────────────────┘
│ • Wait 800ms │  │ • Move stock:    │
│   (simulate) │  │   available →    │
│              │  │   reserved       │
│ • 80% pass   │  │                  │
│   20% fail   │  │ • Publish        │
│              │  │   inventory      │
│              │  │   .reserved      │
└──────┬───────┘  └────────┬─────────┘
       │                   │
  ┌────┴────┐         ┌────┴──────────────────────┐
  │         │         │                           │
 PASS      FAIL   order-service             order-service
  │         │     receives it              receives it
  ▼         ▼          │                           │
payment.  payment.  status → CONFIRMED         (no change)
completed  failed
  │         │
  │         └──► inventory-service
  │               releases stock back
  │               publishes inventory.released
  │
  └──► inventory-service
        confirms stock deduction
        (removes from reserved permanently)
```

---

## What Happens to the Order Status

```
Customer POSTs order
        │
        ▼
    PENDING  ◄── saved immediately, customer gets response
        │
        │  inventory.reserved arrives
        ▼
   CONFIRMED  ◄── stock is set aside
        │
        ├─────────────────────────┐
        │                         │
   payment succeeds          payment fails
        │                         │
        ▼                         ▼
      PAID                     FAILED
   (stock confirmed)        (stock released back)
        │
        ▼
    SHIPPED  ◄── (Phase 4, not built yet)
```

---

## The SSE Real-Time Bridge

```
Browser opens:
GET /orders/abc-123/stream
        │
        │  connection stays open (never closes)
        │
        ▼
┌───────────────────────────────────────┐
│           ORDER SERVICE               │
│                                       │
│  SSE Map:                             │
│  "abc-123" → [browserConn1, conn2]   │
│  "xyz-789" → [browserConn3]          │
│                                       │
│  When RabbitMQ delivers               │
│  payment.completed for "abc-123":     │
│                                       │
│  1. Update DB status → PAID           │
│  2. pushToOrder("abc-123", event)     │
│     → writes to browserConn1, conn2  │
│  3. pushToAll(event)                  │
│     → writes to timeline browsers    │
└───────────────────────────────────────┘
        │
        │  event: status_update
        │  data: { type: "payment.completed", ... }
        │
        ▼
   Browser receives it instantly
   React state updates
   UI shows PAID ✓
```

---

## Business Requirements

| # | Requirement | How we implement it |
|---|---|---|
| 1 | Customer places an order and gets a response immediately | `POST /orders` returns 201 before payment or inventory is processed |
| 2 | Payment must not be charged twice if a message is delivered twice | `Payment.orderId` is unique in DB — duplicate events are detected and skipped |
| 3 | Stock must not be over-reserved if a message is delivered twice | `StockReservation.orderId` is unique — same protection |
| 4 | If payment fails, reserved stock must be released | `payment.failed` triggers inventory-service to move stock back |
| 5 | Customer sees order status update in real time | SSE stream pushes every status change to the browser without polling |
| 6 | A failed message must not be lost | Manual ack — RabbitMQ only removes the message after the handler succeeds |
| 7 | Any event can be traced across all 4 services | `correlationId` is generated once and forwarded through every event |
| 8 | Services must handle being restarted mid-processing | Idempotency keys mean replayed messages produce the same result |

---

## Services at a Glance

```
┌─────────────────┬──────┬──────────────┬───────────────────────────────┐
│ Service         │ Port │ Database     │ Responsibility                │
├─────────────────┼──────┼──────────────┼───────────────────────────────┤
│ order-service   │ 3000 │ orders_db    │ Entry point, SSE bridge       │
│ payment-service │ 3001 │ payments_db  │ Charge the customer           │
│ inventory-svc   │ 3002 │ inventory_db │ Reserve / release stock       │
│ notification    │ 3003 │ none         │ Log notifications             │
└─────────────────┴──────┴──────────────┴───────────────────────────────┘

Shared infrastructure:
  RabbitMQ :5672   — message bus (topic exchange: "order-events")
  RabbitMQ :15672  — management UI (guest/guest)
  PostgreSQL :5433  — all 3 databases on one instance
```

---

## Correlation ID

A `correlationId` is a unique ID generated when an order is created and forwarded through every event in that order's journey.

**Without it:**
```
order-service:        "order created"           ← which order?
payment-service:      "payment failed"          ← for which order?
inventory-service:    "stock released"          ← impossible to link
notification-service: "failure email sent"      ← to the above
```

**With it:**
```
order-service:        { correlationId: "bea2ae91", msg: "order created" }
payment-service:      { correlationId: "bea2ae91", msg: "payment failed" }
inventory-service:    { correlationId: "bea2ae91", msg: "stock released" }
notification-service: { correlationId: "bea2ae91", msg: "failure email sent" }
```

Search logs for one ID → see the complete story of that order across all 4 services.
Cou;d 