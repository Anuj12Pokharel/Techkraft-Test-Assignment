import { randomUUID } from "node:crypto";
import type { OrderView } from "@tickets/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import type { Db } from "../src/db/pool";
import { hold, reseed, testPool, ticketCounts } from "./helpers";

// Two app instances with separate pools, as behind a load balancer. Correctness
// must come from the database, not from anything held in one process.
let db: Db;
let otherDb: Db;
let apps: ReturnType<typeof buildApp>[];
const app = () => apps[0]!;

beforeAll(async () => {
  db = await testPool();
  otherDb = await testPool();
  apps = [buildApp({ db }), buildApp({ db: otherDb })];
});
beforeEach(() => reseed(db));
afterAll(async () => {
  await Promise.all(apps.map((a) => a.close()));
  await Promise.all([db.end(), otherDb.end()]);
});

describe("concurrent booking", () => {
  it("sells exactly the inventory when 500 buyers race for 100 tickets", async () => {
    const responses = await Promise.all(
      Array.from({ length: 500 }, (_, i) => hold(apps[i % 2]!, [{ tier: "GA", quantity: 1 }])),
    );

    const winners = responses.filter((r) => r.statusCode === 201);
    expect(winners).toHaveLength(100);
    expect(responses.filter((r) => r.statusCode === 409)).toHaveLength(400);

    const ticketIds = winners.flatMap((r) => r.json<OrderView>().tickets.map((t) => t.id));
    expect(new Set(ticketIds).size).toBe(100);
    expect(await ticketCounts(db)).toMatchObject({ held: 100 });
  });

  it("never splits or overlaps multi-ticket orders", async () => {
    const responses = await Promise.all(
      Array.from({ length: 80 }, (_, i) => hold(apps[i % 2]!, [{ tier: "GA", quantity: 3 }])),
    );

    const orders = responses.filter((r) => r.statusCode === 201).map((r) => r.json<OrderView>());
    expect(orders.every((o) => o.tickets.length === 3)).toBe(true);
    const ticketIds = orders.flatMap((o) => o.tickets.map((t) => t.id));
    expect(new Set(ticketIds).size).toBe(ticketIds.length);
    expect((await ticketCounts(db)).held).toBe(ticketIds.length);
    expect(ticketIds.length).toBeLessThanOrEqual(100);
  });

  it("holds nothing when one tier in the order is short", async () => {
    const response = await hold(app(), [
      { tier: "GA", quantity: 2 },
      { tier: "VIP", quantity: 6 },
    ]);
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe("NOT_ENOUGH_TICKETS");
    expect(await ticketCounts(db)).toMatchObject({ held: 0 });
  });

  it("prices a mixed order in cents", async () => {
    const response = await hold(app(), [
      { tier: "VIP", quantity: 1 },
      { tier: "FRONT_ROW", quantity: 2 },
      { tier: "GA", quantity: 3 },
    ]);
    expect(response.json<OrderView>().totalCents).toBe(10_000 + 2 * 5_000 + 3 * 1_000);
  });
});

describe("idempotency", () => {
  it("creates one order for 20 concurrent copies of a request", async () => {
    const identity = { userId: randomUUID(), key: randomUUID() };
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) => hold(apps[i % 2]!, [{ tier: "GA", quantity: 2 }], identity)),
    );

    expect(responses.map((r) => r.statusCode)).toEqual(Array(20).fill(201));
    expect(new Set(responses.map((r) => r.json<OrderView>().id)).size).toBe(1);
    expect(await ticketCounts(db)).toMatchObject({ held: 2 });
  });

  it("rejects a key reused for a different request", async () => {
    const identity = { userId: randomUUID(), key: randomUUID() };
    await hold(app(), [{ tier: "GA", quantity: 1 }], identity);
    const response = await hold(app(), [{ tier: "GA", quantity: 2 }], identity);
    expect(response.statusCode).toBe(422);
    expect(response.json().error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("evaluates a failed request again on retry", async () => {
    const identity = { userId: randomUUID(), key: randomUUID() };
    expect((await hold(app(), [{ tier: "VIP", quantity: 6 }], identity)).statusCode).toBe(409);
    expect((await db.query("SELECT 1 FROM idempotency_keys")).rowCount).toBe(0);
  });
});

describe("input validation", () => {
  it("rejects more than 10 tickets and duplicate tiers", async () => {
    expect((await hold(app(), [{ tier: "GA", quantity: 11 }])).statusCode).toBe(422);
    const duplicated = await hold(app(), [
      { tier: "GA", quantity: 1 },
      { tier: "GA", quantity: 1 },
    ]);
    expect(duplicated.statusCode).toBe(422);
  });

  it("requires the user and idempotency headers", async () => {
    const response = await app().inject({ method: "POST", url: "/api/orders", payload: {} });
    expect(response.statusCode).toBe(400);
  });

  it("hides another user's order", async () => {
    const order = (await hold(app(), [{ tier: "GA", quantity: 1 }])).json<OrderView>();
    const response = await app().inject({ url: `/api/orders/${order.id}`, headers: { "x-user-id": randomUUID() } });
    expect(response.statusCode).toBe(404);
  });
});
