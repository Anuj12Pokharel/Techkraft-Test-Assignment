import type { EventView, TicketPage, TierCode, TierView } from "@tickets/shared";
import type { Db } from "../db/pool";
import { AppError } from "../errors";

export async function getEvent(db: Db, eventId: number): Promise<EventView> {
  const event = await db.query<{ id: number; name: string; venue: string; starts_at: Date }>(
    "SELECT id, name, venue, starts_at FROM events WHERE id = $1",
    [eventId],
  );
  const row = event.rows[0];
  if (!row) throw new AppError(404, "EVENT_NOT_FOUND", "Event not found");

  // Plain reads take no row locks, so browsing never blocks booking.
  const tiers = await db.query<TierView>(
    `SELECT tr.code, tr.name, tr.price_cents AS "priceCents",
            count(t.id) FILTER (WHERE t.status = 'available')::int AS available,
            count(t.id)::int AS total
       FROM tiers tr LEFT JOIN tickets t ON t.tier_id = tr.id
      WHERE tr.event_id = $1
      GROUP BY tr.id
      ORDER BY tr.price_cents DESC`,
    [eventId],
  );
  return {
    id: row.id,
    name: row.name,
    venue: row.venue,
    startsAt: row.starts_at.toISOString(),
    tiers: tiers.rows,
  };
}

export async function listAvailableTickets(
  db: Db,
  eventId: number,
  options: { tier?: TierCode; cursor: number; limit: number },
): Promise<TicketPage> {
  // Keyset pagination: stays fast however far the client pages.
  const { rows } = await db.query<TicketPage["tickets"][number]>(
    `SELECT t.id, t.label, tr.code AS tier
       FROM tickets t JOIN tiers tr ON tr.id = t.tier_id
      WHERE tr.event_id = $1 AND t.status = 'available' AND t.id > $2
        AND ($3::text IS NULL OR tr.code = $3)
      ORDER BY t.id
      LIMIT $4`,
    [eventId, options.cursor, options.tier ?? null, options.limit + 1],
  );
  const tickets = rows.slice(0, options.limit);
  return { tickets, nextCursor: rows.length > options.limit ? tickets[tickets.length - 1]!.id : null };
}
