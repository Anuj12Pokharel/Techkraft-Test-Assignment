# Ticket Booking System: Implementation Plan

## 1. Core decisions

| Area | Choice | Why | Rejected alternative |
|---|---|---|---|
| Inventory | One row per ticket | "The same ticket" is a real row that can be locked and constrained | A counter per tier: less code, but one hot row serialises all buyers and tickets have no identity |
| Claiming | `SELECT … FOR UPDATE SKIP LOCKED` | Concurrent buyers take different rows without queueing on each other | Optimistic version column (many retries under contention); Redis locks (second source of truth) |
| Booking flow | Hold (5 min), then pay | No DB transaction stays open during payment | One-step book-and-charge |
| Selection | Quantity per tier, server assigns tickets | Matches "1+ quantity per tier" | Seat picking: more UI, more conflicts |
| Database | PostgreSQL, READ COMMITTED | Row locks and constraints are enough here | SERIALIZABLE: needs retry loops |
| Data access | `pg` with hand-written SQL | Locking stays visible to the reviewer | An ORM that hides it |
| Backend | Node.js, TypeScript, Fastify, Zod | Small, typed, validated at the edge | Go: allowed, but shared types favour TS |
| Frontend | React, TypeScript, Vite, TanStack Query | Polling, retries and cache handling built in | Hand-rolled fetch state |

Layout: npm workspaces with `apps/api`, `apps/web`, `packages/shared` (Zod schemas and types), and `docker-compose.yml` for Postgres.

## 2. Data model

- `events(id, name, venue, starts_at timestamptz)`
- `tiers(id, event_id, code, name, price_cents)`: VIP 10000, FRONT_ROW 5000, GA 1000
- `tickets(id, tier_id, label, status, order_id)`
  - `status`: `available | held | sold`
  - `CHECK ((status = 'available') = (order_id IS NULL))`
  - `UNIQUE (tier_id, label)`, partial index on `(tier_id, id) WHERE status = 'available'`
- `orders(id, user_id, event_id, status, total_cents, expires_at, created_at)`
  - `status`: `held | paying | confirmed | cancelled | expired`
- `order_items(order_id, tier_id, quantity, unit_price_cents)`
- `idempotency_keys(user_id, key, request_hash, status_code, response)`, primary key `(user_id, key)`
- `payment_attempts(order_id, idempotency_key, outcome)`, unique `(order_id, idempotency_key)`

Seed: one concert with 50 VIP, 100 Front Row and 500 GA tickets.

## 3. Concurrency design

### 3.1 Hold

One transaction:

```sql
BEGIN;
-- 1. Claim the idempotency key (see 3.3).
-- 2. Insert the order (status 'held', expires_at = now() + interval '5 minutes').
-- 3. For each tier, in a fixed order:
WITH picked AS (
  SELECT id FROM tickets
   WHERE tier_id = $1 AND status = 'available'
   ORDER BY id
   LIMIT $2
   FOR UPDATE SKIP LOCKED
)
UPDATE tickets t SET status = 'held', order_id = $3
  FROM picked WHERE t.id = picked.id
RETURNING t.id;
-- 4. Fewer rows than requested for any tier: ROLLBACK, return 409.
COMMIT;
```

- Orders are all-or-nothing across tiers.
- Known limit: `SKIP LOCKED` can report "not enough tickets" while another transaction holds rows it later rolls back. This errs toward refusing, never overselling. The client can retry.

### 3.2 Pay, cancel, expire

Every state change is a conditional update that checks the current state. Zero rows updated means another request got there first.

1. **Start payment:** move the order from `held` to `paying` only if `expires_at > now()`. Only one request can win, so two tabs cannot charge twice.
2. **Charge:** call the simulated provider outside any transaction.
3. **Finish:** on success, order becomes `confirmed` and tickets `sold`, in one transaction. On failure, order returns to `held` until it expires.
4. **Cancel:** allowed from `held` only; releases the tickets.
5. **Expire:** a sweeper picks expired `held` orders with `FOR UPDATE SKIP LOCKED` and releases them. Safe to run on every API instance.

- All expiry checks use the database clock.
- Correctness does not depend on the sweeper running on time; it only affects how soon tickets reappear.
- An order stuck in `paying` (process crash) needs reconciliation. The simulation releases it after a timeout; a real system must ask the provider for the outcome first.

### 3.3 Idempotency

`Idempotency-Key` header, required on hold and pay.

- The key is inserted in the **same transaction** as the booking, with `ON CONFLICT DO NOTHING`. A concurrent duplicate waits for the first to commit, then replays the stored response. A rollback removes the key, so there is no stale "in progress" record.
- Same key with a different body: `422`. Missing key: `400`. Waiting past `lock_timeout`: `409`. These follow the IETF draft, which is not yet an RFC. The draft suggests an immediate `409` for concurrent duplicates; waiting and replaying is our deliberate difference.
- Only successful holds are stored. A retry after "sold out" is evaluated again.
- Payments record each attempt by key, so a network retry of a declined payment does not charge again.

## 4. API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/events/:id` | Event, tiers, prices, available counts |
| GET | `/api/events/:id/tickets?tier=&cursor=` | List available tickets |
| POST | `/api/orders` | Hold tickets |
| GET | `/api/orders/:id` | Order status |
| POST | `/api/orders/:id/pay` | Simulated payment (`tok_success`, `tok_decline`) |
| DELETE | `/api/orders/:id` | Cancel a hold |
| GET | `/healthz`, `/readyz` | Liveness, and readiness including the DB |

- Errors use one JSON shape with a stable `code`: `409` not enough tickets or wrong state, `410` hold expired, `402` declined, `422` invalid input.
- Users are mocked with a generated ID in `localStorage`, sent as `X-User-Id`. This is not security.
- Assumption: at most 10 tickets per order.

## 5. UI

1. **Catalog:** three tier cards with price, remaining count and quantity stepper; an expandable list of available tickets; counts refresh every few seconds.
2. **Checkout:** assigned tickets, total in USD, countdown, buttons for successful payment, declined payment and cancel.
3. **Result:** confirmation, or a clear sold-out, expired or declined message with a next step.

For global users: store UTC, display in the browser's time zone, and compute the countdown against server time so a wrong device clock does not matter. Disable buttons while a request is in flight, and reuse the idempotency key on retry. Keep the active order ID so a refresh returns to checkout.

## 6. Testing

Run against real Postgres with Vitest. Mocks cannot show locking behaviour.

1. 500 concurrent holds against 100 tickets: exactly 100 held, no ticket in two orders.
2. 20 concurrent requests with one idempotency key: one order.
3. Two concurrent payments for one order: one charge.
4. Payment racing expiry: ends either confirmed and sold, or expired and available.
5. Multi-tier order with one tier short: nothing held.

Add a small load script (autocannon or k6) and report the measured p95 in the README, labelled as a local result.

## 7. Scale, availability, performance (README discussion)

**Availability.** 99.99% allows about 52.6 minutes of downtime a year, or 4.4 a month.

- Stateless API instances in at least three availability zones behind a load balancer.
- Multi-AZ Postgres with automatic failover; clients retry safely thanks to idempotency.
- Catalog served from a CDN, so browsing survives a short database outage.
- Warm standby in a second region, rehearsed failover, health-checked rolling deploys, backward-compatible migrations.
- Caveat to state openly: serial dependencies multiply, so each must beat 99.99%. Aurora's Multi-AZ SLA only starts paying credits below 99.99%, so it leaves no margin by itself. This is a design intent, not a guarantee.

**The failover risk.** Asynchronous cross-region replication can lose the latest bookings, and a promoted standby could then sell those tickets again. Mitigation: pause sales for the event, reconcile with payment records, then reopen. The alternative is synchronous or consensus-based replication, at a write latency cost. Consistency wins over availability for the booking path.

**Scale.** 1M DAU and 50k concurrent users are mostly reads.

- 50k clients polling every 5 s is about 10k requests/s. A 1 to 2 s CDN cache keeps that away from the database.
- On-sale spikes go through a virtual waiting room that admits users at a rate the database has been load-tested for.
- Per-user rate limits, connection pooling (PgBouncer), read replicas for browsing.
- One writer region per event; shard by `event_id` if a single primary is not enough.

**Performance (booking p95 < 500 ms).** Short transaction, partial index, no external calls while locks are held, `lock_timeout` and `statement_timeout`, app next to the database, TLS terminated at the edge. Distant users pay one long round trip per booking, so budget roughly 200 to 300 ms for network and under 100 ms for the server. These are targets to measure, not results.

Redis holds and a queue-based booking pipeline are possible later steps. Neither is needed until load tests show Postgres is the limit.

## 8. Schedule and commits

| Day | Work | Commits |
|---|---|---|
| 1 | Workspaces, Docker Postgres, schema, seed, catalog API | `chore: scaffold`, `feat(db): schema and seed`, `feat(api): catalog` |
| 2 | Hold, idempotency, concurrency tests | `feat(api): hold with row locking`, `feat(api): idempotency`, `test: concurrency` |
| 3 | Payment, cancel, sweeper, race tests | `feat(api): payment and expiry` |
| 4 | UI | `feat(web): catalog`, `feat(web): checkout` |
| 5 | Load script, README, clean-clone check | `docs: readme` |

README contents: run steps, architecture diagram, concurrency explanation, trade-offs, scale and availability, assumptions, what I would do with more time.

## 9. Assumptions to confirm

1. Quantity per tier is enough; no seat map.
2. One concert is enough for the demo (the schema supports more).
3. A hold-then-pay flow is acceptable.

None of these blocks day 1.

## References

- [PostgreSQL: transaction isolation](https://www.postgresql.org/docs/current/transaction-iso.html): under Read Committed, `WHERE` is re-checked after a concurrent update.
- [IETF Idempotency-Key header draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)
- [Stripe: idempotent requests](https://docs.stripe.com/api/idempotent_requests)
- [Amazon Aurora SLA](https://aws.amazon.com/rds/aurora/sla/)
- [SeatGeek virtual waiting room](https://aws.amazon.com/blogs/architecture/build-a-virtual-waiting-room-with-amazon-dynamodb-and-aws-lambda-at-seatgeek/)
