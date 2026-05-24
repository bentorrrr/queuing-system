# System Design — Order Processing System

An event-driven microservices Order Processing Pipeline built with Node.js, RabbitMQ, PostgreSQL, and React.

---

## Architecture

```
Frontend (React + Vite)
  └── REST POST → Order Service → publishes to RabbitMQ topic exchange (order-events)
                                        ├── Payment Service    (consumes order.created)
                                        ├── Inventory Service  (consumes order.created / payment.*)
                                        └── Notification Service (consumes all events)
                  Order Service ← subscribes to status update events → pushes to frontend via SSE
```

## Services

| Service | Port | Role |
|---------|------|------|
| Order Service | 3000 | REST API, event publisher, SSE bridge |
| Payment Service | 3001 | Simulates payment, publishes result |
| Inventory Service | 3002 | Reserves/releases stock |
| Notification Service | 3003 | Logs notifications for all events |
| Frontend | 5173 (dev) | React dashboard — order form, tracker, event timeline |

## Infrastructure

| Component | Port | Purpose |
|-----------|------|---------|
| RabbitMQ | 5672 / 15672 | Message broker + management UI |
| PostgreSQL | 5433 | Persistent storage (3 databases: orders_db, payments_db, inventory_db) |
| Grafana | 3030 | Log dashboard |
| Loki | 3100 | Log aggregation |

## Event Flow

| Routing Key | Published by | Consumed by |
|-------------|-------------|-------------|
| `order.created` | Order Service | Payment, Inventory, Notification |
| `payment.completed` | Payment Service | Inventory, Notification, Order Service |
| `payment.failed` | Payment Service | Inventory, Notification, Order Service |
| `inventory.reserved` | Inventory Service | Notification, Order Service |
| `inventory.released` | Inventory Service | Notification, Order Service |

## Key Patterns

- **Topic exchange routing** — single `order-events` exchange, events routed by key pattern
- **Manual ack + idempotency** — consumers use `orderId` as idempotency key; ack only after successful processing
- **Dead Letter Queue (DLQ)** — messages that fail 3 times route to per-service DLQ queues via a shared `dlq` exchange; Discord alert fires at count == 3
- **SSE bridge** — Order Service maintains `Map<orderId, Set<SSEClient>>`, consumes RabbitMQ status events, pushes to frontend in real-time
- **Correlation IDs** — passed through all events for distributed tracing across services
- **Graceful shutdown** — each service handles SIGTERM: stops consuming, finishes in-flight, exits

## Phase History

| Phase | Description | Status |
|-------|-------------|--------|
| 1 | Foundation — shared package, Docker Compose, RabbitMQ helpers | Done |
| 2 | Order Service — REST API + event publishing | Done |
| 3 | Consumer services — Payment, Inventory, Notification | Done |
| 4 | Production features — DLQ, Dockerfiles, health checks, Swagger | In progress |
| 4.5 | Observability — Grafana + Loki + Promtail | In progress |
| 5 | Frontend dashboard — order form, tracker, event timeline | Partial |
| 6 | Testing — Vitest unit + Testcontainers integration | Planned |

## Phase 4 + 4.5 Design Spec

Full design decisions, trade-offs, and implementation notes:
[`docs/superpowers/specs/2026-05-19-phase4-production-features-design.md`](docs/superpowers/specs/2026-05-19-phase4-production-features-design.md)
