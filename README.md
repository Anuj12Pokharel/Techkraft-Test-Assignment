# Concert Ticket Booking

A concert ticket booking app: React + TypeScript frontend, Node.js + TypeScript backend, PostgreSQL. Tickets cannot be double-booked, including across several API instances.

| Tier | Price | Seeded tickets |
|---|---|---|
| VIP | $100 | 50 |
| Front Row | $50 | 100 |
| General Admission | $10 | 500 |

## Run it

Requires Node.js 22+ and Docker.

```bash
npm install
npm run db:up     # PostgreSQL on localhost:5440
npm run dev       # API on :3001, web on :5173
```

Open <http://localhost:5173>. The API creates its schema and seed data on start.

| Command | What it does |
|---|---|
| `npm test` | Integration and concurrency tests against real PostgreSQL (uses a separate `tickets_test` database) |
| `npm run build` | Type-check everything and build the web app |
| `npm run load -- 100 3000` | Booking latency: 100 concurrent users, 3000 holds (start the API with `RATE_LIMIT_WRITES=0`) |
| `npm run db:reset` | Drop and reseed the data |
| `npm run db:down` | Stop PostgreSQL |

Optional environment variables for the API: `DATABASE_URL`, `PORT`, `HOLD_SECONDS` (300), `PAYMENT_DELAY_MS` (400), `PAYMENT_TIMEOUT_SECONDS` (60), `SWEEP_INTERVAL_MS` (5000), `RATE_LIMIT_READS` (600), `RATE_LIMIT_WRITES` (30), `TRUSTED_PROXIES` (none).

## How booking works

Choose a quantity per tier, **reserve** (tickets are held for 5 minutes), then **pay** or cancel. Payment is simulated: the UI has a successful and a declined option.

```mermaid
stateDiagram-v2
    [*] --> held: reserve
    held --> paying: pay
    paying --> confirmed: charge succeeded
    paying --> held: declined
    held --> cancelled: cancel
    held --> expired: 5 minutes pass
    paying --> expired: payment abandoned
```

```
apps/web         React, Vite, TanStack Query
apps/api         Fastify, pg (hand-written SQL), Zod
  src/services   orders.ts (hold), lifecycle.ts (pay, cancel, expire), idempotency.ts
  src/db         schema.sql, pool, seed
packages/shared  request schemas and response types used by both sides
```

## No double-booking

Each ticket is one row. A hold claims rows in a single transaction ([orders.ts](apps/api/src/services/orders.ts)):

```sql
WITH picked AS (
  SELECT id FROM tickets
   WHERE tier_id = $1 AND status = 'available'
   ORDER BY id LIMIT $2
   FOR UPDATE SKIP LOCKED
)
UPDATE tickets t SET status = 'held', order_id = $3
  FROM picked WHERE t.id = picked.id;
```

- `FOR UPDATE` locks each chosen row until commit, so no other transaction can take it.
- `SKIP LOCKED` makes concurrent buyers take different rows instead of queueing for the same ones.
- If a row was committed as taken mid-statement, PostgreSQL [re-checks the `WHERE` clause](https://www.postgresql.org/docs/current/transaction-iso.html) before locking it.
- Fewer rows than requested rolls back the whole order, so multi-tier orders are all-or-nothing.
- Constraints back this up: a ticket has one `order_id` column, and `CHECK ((status = 'available') = (order_id IS NULL))`.

**Later state changes** ([lifecycle.ts](apps/api/src/services/lifecycle.ts)) lock the order row and check its status first. So two tabs cannot charge twice, and cancel, expiry and payment cannot each act on the same order. No transaction is open while the payment provider is called. Expiry is judged by the database clock.

**Retries** need an `Idempotency-Key` header on reserve and pay. For a reservation, the key is inserted in the same transaction as the booking: a concurrent duplicate waits and then receives the original response, and a failed attempt leaves nothing behind. For payments, each attempt is recorded by key. Reusing a key with a different body returns `422`.

**Proof.** The tests race two API instances with separate connection pools: 500 requests for 100 tickets produce exactly 100 holds and 400 refusals. With `FOR UPDATE SKIP LOCKED` removed, all 500 "succeed" and the test fails.

## API

| Method | Path | Notes |
|---|---|---|
| GET | `/api/events/:id` | Tiers, prices, available counts |
| GET | `/api/events/:id/tickets?tier=&cursor=&limit=` | Available tickets, paginated |
| POST | `/api/orders` | `{ "eventId": 1, "items": [{ "tier": "VIP", "quantity": 2 }] }` |
| GET | `/api/orders/:id` | |
| POST | `/api/orders/:id/pay` | `{ "paymentToken": "tok_success" }` or `"tok_decline"` |
| DELETE | `/api/orders/:id` | Cancel a hold |
| GET | `/healthz`, `/readyz` | Liveness; readiness including the database |

Order routes need `X-User-Id` (8 to 128 letters, digits, `-` or `_`). Errors look like `{ "error": { "code", "message" } }`: `402` declined, `409` not enough tickets or wrong state, `410` hold expired, `422` invalid input, `429` rate limited (with `Retry-After`).

## Rate limiting

Limits are per client IP address, per minute: 600 requests for each read route and 30 for each of reserve, pay and cancel. Health checks are exempt. The key is the IP because `X-User-Id` is chosen by the client.

- Users behind one shared address (office, mobile carrier) share a budget.
- Counters are in memory, so each API instance counts separately. At scale, use Redis or limit at the gateway.
- Behind a load balancer, set `TRUSTED_PROXIES` to its address or range (for example `10.0.0.0/8`); otherwise every user appears to have the balancer's address.
- This slows abuse but does not stop it: someone with many addresses, or enough time, can still hold a lot of tickets.

## Decisions and trade-offs

| Decision | Benefit | Cost |
|---|---|---|
| One row per ticket, not a counter per tier | Tickets have identity; no single hot row | More rows; counts are aggregates |
| `SKIP LOCKED` | No queueing between buyers, no retry loops | A buyer can be refused while another transaction holds rows it later rolls back. It never oversells |
| Hold, then pay | No locks held during payment | More states, an expiry sweeper, and held tickets look sold |
| Quantity per tier, not a seat map | Simple UI, few conflicts | Buyers cannot choose seats |
| PostgreSQL only, no Redis or queue | One source of truth | The database is the throughput ceiling |
| Hand-written SQL | Locking is visible in review | No ORM conveniences or migration tool |
| Polling (5 s), not push | Simple, cacheable | Counts can be a few seconds stale; the server still decides |
| Waiting on a duplicate request instead of an immediate `409` | The client gets the real result | Differs from the [IETF draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/) suggestion |

**Global users.** Prices are in USD, times are stored in UTC and shown in the visitor's time zone, the countdown follows the server clock, and retries are safe on unreliable networks. The UI text is English only.

## Performance (p95 < 500 ms)

Measured with `npm run load` (rate limiting off) on one laptop (Ryzen 5, 7 GB RAM, Windows, PostgreSQL in Docker) running the database, one API instance and the load generator together:

| Concurrent users | p95 of reserve |
|---|---|
| 50 | 187 to 347 ms |
| 100 | 342 to 628 ms |
| 200 | 800 to 884 ms |

Throughput levelled off at roughly 130 to 200 reservations per second (each followed by a cancel). So the target holds at modest concurrency on this machine and **not at 200**. Adding a second API instance did not raise throughput, while PostgreSQL used about 4.5 cores, which points to the database side as the limit. Individual statements averaged under 1 ms, so most latency at high concurrency is waiting for a turn. These numbers say nothing certain about production hardware.

To meet the target at peak:

1. Put the API beside the database: each reservation makes about nine database round trips (1.4 ms each here).
2. Reduce round trips by moving the reservation into one SQL function.
3. Load-test on production-sized hardware and tune pool size, using PgBouncer across instances.
4. Admit users through a waiting room at a rate below the measured limit.

Already in place: a partial index on available tickets, no external calls inside transactions, and lock and statement timeouts.

## Scale (1M daily users, 50k concurrent): design, not implemented

- **Reads dominate.** 50,000 clients polling every 5 s is about 10,000 requests per second. The catalog already sends `Cache-Control: max-age=1`, so a CDN can answer most of it. Read replicas can serve ticket lists.
- **On-sale spikes** go through a virtual waiting room ([example](https://aws.amazon.com/blogs/architecture/build-a-virtual-waiting-room-with-amazon-dynamodb-and-aws-lambda-at-seatgeek/)), with per-user rate limits.
- **API instances** are stateless and scale horizontally. The sweeper is safe to run on all of them.
- **Writes** go to one primary per event. Shard by `event_id` when one primary is not enough.
- **Counts** over ticket rows would move to a cached or incrementally maintained summary for very large venues.

## Availability (99.99%): design, not implemented

99.99% allows about 52 minutes of downtime a year, or 4.4 a month.

- At least three availability zones, a load balancer using `/readyz`, rolling deploys (the API drains requests on `SIGTERM`).
- Multi-AZ PostgreSQL with automatic failover. Idempotency keys make client retries safe across it.
- CDN serves the catalog, so browsing survives a short database outage.
- Warm standby region with rehearsed failover, backward-compatible migrations, alerts on error rate, latency and stuck `paying` orders.

**Two caveats.** Availability of serial dependencies multiplies, so each must beat 99.99%; [Aurora's Multi-AZ SLA](https://aws.amazon.com/rds/aurora/sla/), for instance, only pays credits below that figure, leaving no margin. And asynchronous cross-region replication can lose the newest bookings, so a promoted standby could sell them again. I would pause sales for affected events, reconcile with the payment provider, then reopen: for booking, consistency matters more than availability. Synchronous replication avoids the gap at the cost of write latency.

## Known limitations

- No authentication. `X-User-Id` is a mock and can be forged.
- No cap on open holds per person, so a patient or distributed client could still tie up much of the inventory.
- Abandoned payments are released after a timeout without asking the provider. A real integration needs provider-side idempotency, webhooks and reconciliation first.
- Refunds for late charges are only logged. A crash at the wrong moment would lose one; this needs a durable outbox.
- A replayed reservation returns the original response; read the order for its current state.
- One seeded event; the schema supports more.
- No automated UI tests or CI. UI flows were checked with a one-off browser script that is not part of the repository.
