import { readFile } from "node:fs/promises";
import type { TierCode } from "@tickets/shared";
import { type Db, withTransaction } from "./pool";

export const EVENT_ID = 1;

export type Inventory = Record<TierCode, number>;
const DEFAULT_INVENTORY: Inventory = { VIP: 50, FRONT_ROW: 100, GA: 500 };

const TIERS: { code: TierCode; name: string; priceCents: number }[] = [
  { code: "VIP", name: "VIP", priceCents: 10_000 },
  { code: "FRONT_ROW", name: "Front Row", priceCents: 5_000 },
  { code: "GA", name: "General Admission", priceCents: 1_000 },
];

/** Creates the schema and seeds the demo concert. Safe to run repeatedly and concurrently. */
export async function setupDatabase(db: Db, inventory: Inventory = DEFAULT_INVENTORY): Promise<void> {
  const schema = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
  await withTransaction(db, async (tx) => {
    // Several API instances may start at once; only one migrates at a time.
    await tx.query("SELECT pg_advisory_xact_lock(727274)");
    await tx.query(schema);

    const created = await tx.query(
      `INSERT INTO events (id, name, venue, starts_at)
       VALUES ($1, 'Midnight Frequencies Live', 'Harbour Arena', '2027-03-20T19:00:00Z')
       ON CONFLICT (id) DO NOTHING`,
      [EVENT_ID],
    );
    if (created.rowCount === 0) return;

    for (const tier of TIERS) {
      const { rows } = await tx.query<{ id: number }>(
        "INSERT INTO tiers (event_id, code, name, price_cents) VALUES ($1, $2, $3, $4) RETURNING id",
        [EVENT_ID, tier.code, tier.name, tier.priceCents],
      );
      await tx.query(
        `INSERT INTO tickets (tier_id, label)
         SELECT $1, $2 || '-' || lpad(n::text, 3, '0') FROM generate_series(1, $3::int) AS n`,
        [rows[0]!.id, tier.code, inventory[tier.code]],
      );
    }
  });
}

export async function dropSchema(db: Db): Promise<void> {
  await db.query(
    "DROP TABLE IF EXISTS payment_attempts, idempotency_keys, order_items, tickets, orders, tiers, events CASCADE",
  );
}
