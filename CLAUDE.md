# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

An **event-driven microservices Order Processing System** built for CV/portfolio purposes. 4 independent backend services communicate via RabbitMQ, with a React frontend showing real-time order status via Server-Sent Events (SSE). See `DESIGN.md` for architecture overview and `docs/superpowers/specs/` for phase design specs.

## Architecture

```
Frontend (React + Vite) → port 5173 dev / 80 Docker
  └── REST POST → Order Service (3000) → publishes to RabbitMQ topic exchange (order-events)
                                                ├── Payment Service (3001)   — consumes order.created
                                                ├── Inventory Service (3002) — consumes order.created / payment.*
                                                └── Notification Service (3003) — consumes all events
                  Order Service ← subscribes to status update events → pushes to frontend via SSE
```

## Tech Stack

**Backend services:** Node.js + TypeScript, Fastify, Prisma + PostgreSQL, amqplib (RabbitMQ), Pino (structured JSON logging)

**Shared package (`@queuing/shared`):** Event type definitions, RabbitMQ connect/publish/consume helpers, Zod schema validation. `consumeEvent` handles DLQ routing + 3-attempt retry with Discord alerting.

**Frontend:** React + Vite + TypeScript, Tailwind CSS v4, React Router, native `EventSource` API

**Infrastructure:** Docker Compose — `rabbitmq:3-management` (5672 + 15672), `postgres:16` (5433), Grafana (3030), Loki (3100), Promtail

**Testing:** Vitest (unit), Testcontainers (integration) — Phase 6, not yet implemented

**Monorepo:** npm workspaces

## Key Patterns

- **Topic exchange routing** — single `order-events` exchange; events routed by key pattern (`order.*`, `payment.*`, `inventory.*`)
- **DLQ with retry** — `consumeEvent` tracks delivery count via `x-retry-count` header; 3rd failure fires Discord webhook + dead-letters to `${queue}.dlq`; hybrid topology: single `dlq` direct exchange with per-queue DLQ queues
- **Manual ack + idempotency** — consumers check DB before processing; ack only after success
- **SSE bridge** — Order Service maintains `Map<orderId, Set<SSEClient>>`; consumes RabbitMQ status events; pushes to frontend in real time with 30s heartbeat
- **Correlation IDs** — passed through all events for distributed tracing
- **Graceful shutdown** — each service handles SIGTERM: stops consuming, closes channel, closes app, disconnects DB
- **Structured logging** — Pino writes JSON to stdout; Docker captures → Promtail ships → Loki stores → Grafana queries

## Running locally

```bash
# Start infra only
docker compose up rabbitmq postgres -d

# Start individual services (separate terminals)
npm run dev -w @queuing/order-service
npm run dev -w @queuing/payment-service
npm run dev -w @queuing/inventory-service
npm run dev -w @queuing/notification-service
npm run dev -w frontend

# Start the full stack via Docker (builds all images)
export GIT_SHA=$(git rev-parse --short HEAD)
docker compose up --build
```

## Key endpoints (Order Service — port 3000)

| Method | Route | Description |
|--------|-------|-------------|
| POST | `/orders` | Create order + publish `order.created` event |
| GET | `/orders` | List orders (paginated) |
| GET | `/orders/:id` | Single order |
| PATCH | `/orders/:id/status` | Update status |
| GET | `/orders/:id/stream` | SSE stream for one order |
| GET | `/events/stream` | SSE stream for all events |
| GET | `/admin/dlq` | DLQ queue message counts |
| POST | `/admin/dlq/retry` | Retry one message from a DLQ queue |
| GET | `/health` | Deep health: db + rabbitmq + version |
| GET | `/docs` | Swagger/OpenAPI UI |

## Observability

Grafana at http://localhost:3030 (admin/admin). Loki datasource auto-provisioned on first boot.

```logql
# Trace one order across all services
{service_name=~".+"} | json | correlationId="<id>"

# All errors
{service_name=~".+"} | json | level="error"
```

## Phase Status

| Phase | Description | Status |
|-------|-------------|--------|
| 1 | Foundation — shared package, Docker Compose, RabbitMQ helpers | Done |
| 2 | Order Service — REST API + event publishing | Done |
| 3 | Consumer services — Payment, Inventory, Notification | Done |
| 4 | DLQ, Dockerfiles, health checks, Swagger | Planned — see `docs/superpowers/plans/` |
| 4.5 | Observability — Grafana + Loki + Promtail | Planned — same plan as Phase 4 |
| 5 | Frontend dashboard — order form, tracker, event timeline | Partial |
| 6 | Testing — Vitest unit + Testcontainers integration | Planned |

---

## Behavioral Guidelines

*Derived from [Andrej Karpathy's observations](https://x.com/karpathy/status/2015883857489522876) on LLM coding pitfalls.*

**Tradeoff:** These guidelines bias toward caution over speed. For trivial tasks, use judgment.

### 1. Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:
- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them — don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

### 2. Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

### 3. Surgical Changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:
- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it — don't delete it.

When your changes create orphans:
- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: Every changed line should trace directly to the user's request.

### 4. Goal-Driven Execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:
- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

For multi-step tasks, state a brief plan:
```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.
