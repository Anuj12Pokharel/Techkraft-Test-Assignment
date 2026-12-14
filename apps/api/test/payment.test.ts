import { randomUUID } from "node:crypto";
import type { OrderView, PayOrderRequest } from "@tickets/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import type { Db } from "../src/db/pool";
import { type PaymentProvider, simulatedProvider } from "../src/services/charge";
import { sweepExpired } from "../src/services/lifecycle";
import { hold, reseed, testPool, ticketCounts } from "./helpers";

let db: Db;
let app: ReturnType<typeof buildApp>;
const simulated = simulatedProvider(50);
const provider = {
  charge: vi.fn<PaymentProvider["charge"]>(),
  refund: vi.fn<PaymentProvider["refund"]>(),
};

beforeAll(async () => {
  db = await testPool();
  app = buildApp({ db, provider });
});
beforeEach(async () => {
  await reseed(db);
  provider.charge.mockReset().mockImplementation(simulated.charge);
  provider.refund.mockReset().mockResolvedValue();
});
afterAll(async () => {
  await app.close();
  await db.end();
});

async function newOrder(quantity = 2) {
  const userId = randomUUID();
  const order = (await hold(app, [{ tier: "VIP", quantity }], { userId })).json<OrderView>();
  return { userId, order };
}

function pay(
  orderId: string,
  userId: string,
  paymentToken: PayOrderRequest["paymentToken"] = "tok_success",
  key: string = randomUUID(),
) {
  return app.inject({
    method: "POST",
    url: `/api/orders/${orderId}/pay`,
    headers: { "x-user-id": userId, "idempotency-key": key },
    payload: { paymentToken },
  });
}

const cancel = (orderId: string, userId: string) =>
  app.inject({ method: "DELETE", url: `/api/orders/${orderId}`, headers: { "x-user-id": userId } });

const lapse = (orderId: string) =>
  db.query("UPDATE orders SET expires_at = now() - interval '1 second' WHERE id = $1", [orderId]);

describe("payment", () => {
  it("confirms the order and marks its tickets sold", async () => {
    const { userId, order } = await newOrder();
    const response = await pay(order.id, userId);
    expect(response.json<OrderView>().status).toBe("confirmed");
    expect(await ticketCounts(db)).toMatchObject({ sold: 2, held: 0 });
  });

  it("charges once when two tabs pay at the same time", async () => {
    const { userId, order } = await newOrder();
    const responses = await Promise.all([pay(order.id, userId), pay(order.id, userId)]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(provider.charge).toHaveBeenCalledTimes(1);
  });

  it("replays a retried payment without charging again", async () => {
    const { userId, order } = await newOrder();
    const key = randomUUID();
    await pay(order.id, userId, "tok_success", key);
    const retry = await pay(order.id, userId, "tok_success", key);
    expect(retry.json<OrderView>().status).toBe("confirmed");
    expect(provider.charge).toHaveBeenCalledTimes(1);
  });

  it("keeps the hold after a decline and allows a new attempt", async () => {
    const { userId, order } = await newOrder();
    const key = randomUUID();
    expect((await pay(order.id, userId, "tok_decline", key)).statusCode).toBe(402);
    expect((await pay(order.id, userId, "tok_decline", key)).statusCode).toBe(402);
    expect(provider.charge).toHaveBeenCalledTimes(1);
    expect(await ticketCounts(db)).toMatchObject({ held: 2 });
    expect((await pay(order.id, userId)).statusCode).toBe(200);
  });
});

describe("cancel and expiry", () => {
  it("releases tickets on cancel, and tolerates a repeat", async () => {
    const { userId, order } = await newOrder();
    expect((await cancel(order.id, userId)).statusCode).toBe(200);
    expect((await cancel(order.id, userId)).statusCode).toBe(200);
    expect(await ticketCounts(db)).toMatchObject({ held: 0, sold: 0 });
  });

  it("refuses to pay a lapsed hold even before the sweeper runs", async () => {
    const { userId, order } = await newOrder();
    await lapse(order.id);
    expect((await pay(order.id, userId)).statusCode).toBe(410);
    expect(provider.charge).not.toHaveBeenCalled();
  });

  it("returns lapsed holds to sale exactly once with concurrent sweepers", async () => {
    const { order } = await newOrder(5);
    await lapse(order.id);
    const swept = await Promise.all([sweepExpired(db, 60), sweepExpired(db, 60), sweepExpired(db, 60)]);
    expect(swept.reduce((a, b) => a + b)).toBe(1);
    expect((await hold(app, [{ tier: "VIP", quantity: 5 }])).statusCode).toBe(201);
  });

  it("never ends half-done when payment races cancel and the sweeper", async () => {
    for (let round = 0; round < 10; round++) {
      await reseed(db);
      const { userId, order } = await newOrder();
      await Promise.all([pay(order.id, userId), cancel(order.id, userId), sweepExpired(db, 60)]);

      const counts = await ticketCounts(db);
      const { rows } = await db.query("SELECT status FROM orders WHERE id = $1", [order.id]);
      if (rows[0].status === "confirmed") expect(counts).toMatchObject({ sold: 2, held: 0 });
      else {
        expect(rows[0].status).toBe("cancelled");
        expect(counts).toMatchObject({ sold: 0, held: 0 });
      }
    }
  });

  it("does not report an abandoned payment as in progress forever", async () => {
    const { userId, order } = await newOrder();
    const key = randomUUID();
    provider.charge.mockRejectedValueOnce(new Error("provider connection lost"));
    expect((await pay(order.id, userId, "tok_success", key)).statusCode).toBe(500);
    expect((await pay(order.id, userId, "tok_success", key)).statusCode).toBe(409);
    await sweepExpired(db, 0);
    expect((await pay(order.id, userId, "tok_success", key)).statusCode).toBe(410);
  });

  it("refunds a charge that finishes after the payment was abandoned", async () => {
    const { userId, order } = await newOrder();
    provider.charge.mockImplementation(async () => {
      // While the provider is slow, the payment times out and the sweeper releases the tickets.
      await sweepExpired(db, 0);
      return "succeeded";
    });
    expect((await pay(order.id, userId)).statusCode).toBe(410);
    expect(provider.refund).toHaveBeenCalledWith(order.id, 20_000);
    expect(await ticketCounts(db)).toMatchObject({ sold: 0, held: 0 });
  });
});
