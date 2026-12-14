import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import type { Db } from "../src/db/pool";
import { hold, reseed, testPool, ticketCounts } from "./helpers";

let db: Db;
let app: FastifyInstance;

beforeAll(async () => {
  db = await testPool();
});
beforeEach(async () => {
  await reseed(db);
  app = buildApp({ db, rateLimit: { readsPerMinute: 5, writesPerMinute: 3 } });
});
afterEach(() => app.close());
afterAll(() => db.end());

const oneTicket = [{ tier: "GA" as const, quantity: 1 }];

describe("rate limiting", () => {
  it("refuses excess bookings even with a new user ID each time, and holds nothing for them", async () => {
    const responses = [];
    for (let i = 0; i < 5; i++) responses.push(await hold(app, oneTicket, { userId: randomUUID() }));

    expect(responses.map((r) => r.statusCode)).toEqual([201, 201, 201, 429, 429]);
    expect(responses[3]!.json().error.code).toBe("RATE_LIMITED");
    expect(Number(responses[3]!.headers["retry-after"])).toBeGreaterThan(0);
    expect(await ticketCounts(db)).toMatchObject({ held: 3 });
  });

  it("ignores a forged X-Forwarded-For when no proxy is trusted", async () => {
    const statuses = [];
    for (let i = 0; i < 4; i++) {
      const response = await app.inject({
        method: "POST",
        url: "/api/orders",
        headers: { "x-user-id": randomUUID(), "idempotency-key": randomUUID(), "x-forwarded-for": `10.0.0.${i}` },
        payload: { eventId: 1, items: oneTicket },
      });
      statuses.push(response.statusCode);
    }
    expect(statuses).toEqual([201, 201, 201, 429]);
  });

  it("limits each client address separately", async () => {
    const from = (remoteAddress: string) => app.inject({ url: "/api/events/1", remoteAddress });
    for (let i = 0; i < 5; i++) await from("203.0.113.1");
    expect((await from("203.0.113.1")).statusCode).toBe(429);
    expect((await from("203.0.113.2")).statusCode).toBe(200);
  });

  it("never limits health checks", async () => {
    for (let i = 0; i < 20; i++) expect((await app.inject("/healthz")).statusCode).toBe(200);
  });
});
