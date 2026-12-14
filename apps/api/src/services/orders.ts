import { type CreateOrderRequest, type OrderView, TIER_CODES } from "@tickets/shared";
import { type Db, type Tx, withTransaction } from "../db/pool";
import { AppError } from "../errors";
import { claimKey, hashRequest, storeResponse } from "./idempotency";

/** Reads an order owned by `userId`. A hold past its deadline reads as expired even before the sweeper runs. */
export async function readOrder(q: Db | Tx, orderId: string, userId: string): Promise<OrderView> {
  // One statement, so status and tickets come from the same snapshot.
  const { rows } = await q.query<{
    id: string;
    event_id: number;
    status: OrderView["status"];
    total_cents: number;
    expires_at: Date;
    server_now: Date;
    items: OrderView["items"];
    tickets: OrderView["tickets"];
  }>(
    `SELECT o.id, o.event_id, o.total_cents, o.expires_at, clock_timestamp() AS server_now,
            CASE WHEN o.status = 'held' AND o.expires_at <= now() THEN 'expired' ELSE o.status END AS status,
            (SELECT coalesce(json_agg(json_build_object(
                      'tier', tr.code, 'quantity', i.quantity, 'unitPriceCents', i.unit_price_cents)
                      ORDER BY i.unit_price_cents DESC), '[]')
               FROM order_items i JOIN tiers tr ON tr.id = i.tier_id
              WHERE i.order_id = o.id) AS items,
            (SELECT coalesce(json_agg(json_build_object('id', t.id, 'label', t.label, 'tier', tr.code)
                      ORDER BY t.id), '[]')
               FROM tickets t JOIN tiers tr ON tr.id = t.tier_id
              WHERE t.order_id = o.id) AS tickets
       FROM orders o
      WHERE o.id = $1 AND o.user_id = $2`,
    [orderId, userId],
  );
  const row = rows[0];
  if (!row) throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  return {
    id: row.id,
    eventId: row.event_id,
    status: row.status,
    totalCents: row.total_cents,
    items: row.items,
    tickets: row.tickets,
    expiresAt: row.expires_at.toISOString(),
    serverNow: row.server_now.toISOString(),
  };
}

/**
 * Holds tickets for a user. All tiers succeed or none do.
 *
 * NO DOUBLE BOOKING: each ticket is its own row, and the statement below locks
 * the rows it picks (FOR UPDATE) while skipping rows other buyers have already
 * locked (SKIP LOCKED). Two concurrent transactions therefore can never select
 * the same ticket, and they do not queue behind each other either. If a row was
 * committed as taken after this statement started, Postgres re-checks
 * `status = 'available'` on the latest version before locking it.
 *
 * The known trade-off: a ticket locked by a transaction that later rolls back
 * is skipped, so we may briefly report "not enough tickets". We can refuse a
 * sale that would have fit, but never oversell.
 */
export async function createHold(
  db: Db,
  userId: string,
  idempotencyKey: string,
  request: CreateOrderRequest,
  holdSeconds: number,
): Promise<{ order: OrderView; replayed: boolean }> {
  // Canonical order, so the same cart always hashes the same.
  const items = [...request.items].sort((a, b) => TIER_CODES.indexOf(a.tier) - TIER_CODES.indexOf(b.tier));
  const requestHash = hashRequest({ eventId: request.eventId, items });

  return withTransaction(db, async (tx) => {
    const previous = await claimKey<OrderView>(tx, userId, idempotencyKey, requestHash);
    if (previous) return { order: previous, replayed: true };

    const tiers = await tx.query<{ id: number; code: string; price_cents: number }>(
      "SELECT id, code, price_cents FROM tiers WHERE event_id = $1",
      [request.eventId],
    );
    if (tiers.rows.length === 0) throw new AppError(404, "EVENT_NOT_FOUND", "Event not found");

    // Prices come from the database, never from the client.
    const lines = items.map((item) => {
      const tier = tiers.rows.find((t) => t.code === item.tier);
      if (!tier) throw new AppError(422, "INVALID_INPUT", `This event has no ${item.tier} tier`);
      return { ...item, tierId: tier.id, priceCents: tier.price_cents };
    });
    const totalCents = lines.reduce((sum, line) => sum + line.priceCents * line.quantity, 0);

    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO orders (user_id, event_id, status, total_cents, expires_at)
       VALUES ($1, $2, 'held', $3, now() + make_interval(secs => $4)) RETURNING id`,
      [userId, request.eventId, totalCents, holdSeconds],
    );
    const orderId = inserted.rows[0]!.id;

    for (const line of lines) {
      const taken = await tx.query(
        `WITH picked AS (
           SELECT id FROM tickets
            WHERE tier_id = $1 AND status = 'available'
            ORDER BY id
            LIMIT $2
            FOR UPDATE SKIP LOCKED
         )
         UPDATE tickets t SET status = 'held', order_id = $3
           FROM picked WHERE t.id = picked.id`,
        [line.tierId, line.quantity, orderId],
      );
      if (taken.rowCount !== line.quantity) {
        // Throwing rolls back the order, the key and every ticket picked so far.
        throw new AppError(409, "NOT_ENOUGH_TICKETS", `Not enough ${line.tier.replace("_", " ")} tickets left.`, {
          tier: line.tier,
          requested: line.quantity,
        });
      }

      await tx.query(
        "INSERT INTO order_items (order_id, tier_id, quantity, unit_price_cents) VALUES ($1, $2, $3, $4)",
        [orderId, line.tierId, line.quantity, line.priceCents],
      );
    }

    const order = await readOrder(tx, orderId, userId);
    await storeResponse(tx, userId, idempotencyKey, order);
    return { order, replayed: false };
  });
}
