import { randomUUID } from "node:crypto";
import type { CreateOrderRequest } from "@tickets/shared";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { createPool, type Db } from "../src/db/pool";
import { dropSchema, type Inventory, setupDatabase } from "../src/db/setup";

const TEST_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5440/tickets_test";

/** Creates the test database on first use. Tests run against real Postgres: mocks cannot show locking. */
export async function testPool(): Promise<Db> {
  const url = new URL(TEST_URL);
  const name = url.pathname.slice(1);
  // Guard against wiping a real database by mistake.
  if (!name.endsWith("_test")) throw new Error("TEST_DATABASE_URL must name a database ending in _test");
  url.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  const found = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
  if (found.rowCount === 0) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();
  return createPool(TEST_URL);
}

export async function reseed(db: Db, inventory: Inventory = { VIP: 5, FRONT_ROW: 5, GA: 100 }): Promise<void> {
  await dropSchema(db);
  await setupDatabase(db, inventory);
}

export function hold(
  app: FastifyInstance,
  items: CreateOrderRequest["items"],
  { userId = randomUUID(), key = randomUUID() }: { userId?: string; key?: string } = {},
) {
  return app.inject({
    method: "POST",
    url: "/api/orders",
    headers: { "x-user-id": userId, "idempotency-key": key },
    payload: { eventId: 1, items },
  });
}

export async function ticketCounts(db: Db): Promise<Record<string, number>> {
  const { rows } = await db.query<{ status: string; n: number }>(
    "SELECT status, count(*)::int AS n FROM tickets GROUP BY status",
  );
  return { available: 0, held: 0, sold: 0, ...Object.fromEntries(rows.map((r) => [r.status, r.n])) };
}
