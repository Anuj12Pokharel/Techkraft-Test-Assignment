# Concert Ticket Booking

React + TypeScript frontend, Node.js + TypeScript (Fastify) backend, PostgreSQL. Tickets cannot be double-booked, even across several API instances.

Tiers: VIP $100 (50 tickets), Front Row $50 (100), General Admission $10 (500).

## Run it

Requires Node.js 22+ and Docker.

```bash
npm install
npm run db:up     # PostgreSQL on localhost:5440
npm run dev       # API :3001, web http://localhost:5173
npm test          # concurrency tests against real PostgreSQL
```

Also: `npm run build`, `npm run db:reset`, `npm run db:down`, and `npm run load -- 100 3000` (start the API with `RATE_LIMIT_WRITES=0`). Settings are in [config.ts](apps/api/src/config.ts).

## How it works

Reserve (5-minute hold), then pay or cancel. Payment is simulated. `apps/web` is the UI, `apps/api` the backend, `packages/shared` the types both use.

| Method | Path |
|---|---|
| GET | `/api/events/:id`, `/api/events/:id/tickets` |
| POST | `/api/orders` (reserve), `/api/orders/:id/pay` |
| GET, DELETE | `/api/orders/:id` |

## No double-booking

- Each ticket is one row. A hold claims rows with `SELECT ... FOR UPDATE SKIP LOCKED` in one transaction, so two buyers never get the same ticket ([orders.ts](apps/api/src/services/orders.ts)). Orders are all-or-nothing.
- Pay, cancel and expiry lock the order row and check its status first. No transaction is open during payment ([lifecycle.ts](apps/api/src/services/lifecycle.ts)).
- Reserve and pay require an `Idempotency-Key`, so retries never book or charge twice.
- Tested: 500 concurrent requests for 100 tickets give exactly 100 holds. Without the lock, the test fails.

## Trade-offs

| Decision | Cost |
|---|---|
| One row per ticket, not a counter | More rows; counts are aggregates |
| `SKIP LOCKED` | May briefly refuse a sale that would fit; never oversells |
| Hold, then pay | Needs expiry handling; held tickets look sold |
| Quantity per tier, not a seat map | Buyers cannot pick seats |
| PostgreSQL only, no Redis or queue | The database is the throughput ceiling |
| Polling, not push | Counts can be a few seconds stale |
| Rate limit per IP (30 bookings, 600 reads a minute) | Shared networks share a budget; counted per instance |

Global users: prices in USD, times stored in UTC and shown in local time, safe retries on poor networks.

## Performance (p95 < 500 ms)

Reserve p95 on one laptop running database, API and load generator: **187–347 ms** at 50 concurrent users, **342–628 ms** at 100, **800–884 ms** at 200. So the target is not yet met at 200; the database side is the limit. Next steps: fewer round trips (one SQL function), connection pooling, production hardware, and a waiting room that caps the booking rate.

## Scale (1M daily users, 50k concurrent), design only

- Reads dominate: serve them from a CDN and read replicas.
- Stateless API instances scale horizontally; rate-limit counters move to Redis or the gateway.
- A virtual waiting room absorbs on-sale spikes.
- One write primary per event, sharded by event when needed.

## Availability (99.99%), design only

99.99% is about 4.4 minutes of downtime a month.

- Three availability zones behind a load balancer, rolling deploys, Multi-AZ PostgreSQL with automatic failover.
- Cached catalog stays readable during short database outages.
- Warm standby region with rehearsed failover. Asynchronous replication can lose recent bookings, so pause sales and reconcile with payment records before reopening.
- Each dependency must itself beat 99.99%, so this is an intent, not a guarantee.

## Limitations

- No authentication; `X-User-Id` is a mock.
- No cap on open holds per user.
- Abandoned payments and late-charge refunds are not reconciled with a provider.
- No UI tests or CI.
