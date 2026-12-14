import { createOrderSchema, payOrderSchema } from "@tickets/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Db } from "../db/pool";
import { AppError } from "../errors";
import type { PaymentProvider } from "../services/charge";
import { cancelOrder, payOrder } from "../services/lifecycle";
import { createHold, readOrder } from "../services/orders";

const token = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);
const orderParams = z.object({ orderId: z.uuid() });

/** Users are mocked: the client picks its own ID. This is identification, not security. */
export function requireUser(request: FastifyRequest): string {
  const parsed = token.safeParse(request.headers["x-user-id"]);
  if (!parsed.success) throw new AppError(400, "MISSING_USER", "A valid X-User-Id header is required.");
  return parsed.data;
}

export function requireIdempotencyKey(request: FastifyRequest): string {
  const parsed = token.safeParse(request.headers["idempotency-key"]);
  if (!parsed.success) {
    throw new AppError(400, "MISSING_IDEMPOTENCY_KEY", "A valid Idempotency-Key header is required.");
  }
  return parsed.data;
}

export function orderId(request: FastifyRequest): string {
  const parsed = orderParams.safeParse(request.params);
  if (!parsed.success) throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  return parsed.data.orderId;
}

export function orderRoutes(app: FastifyInstance, db: Db, options: { holdSeconds: number; provider: PaymentProvider }): void {
  app.post("/api/orders", async (request, reply) => {
    const userId = requireUser(request);
    const key = requireIdempotencyKey(request);
    const body = createOrderSchema.parse(request.body);
    const { order, replayed } = await createHold(db, userId, key, body, options.holdSeconds);
    if (replayed) reply.header("idempotent-replayed", "true");
    return reply.status(201).send(order);
  });

  app.get("/api/orders/:orderId", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return readOrder(db, orderId(request), requireUser(request));
  });

  app.post("/api/orders/:orderId/pay", async (request) => {
    const userId = requireUser(request);
    const key = requireIdempotencyKey(request);
    const body = payOrderSchema.parse(request.body);
    return payOrder(db, options.provider, orderId(request), userId, key, body);
  });

  app.delete("/api/orders/:orderId", async (request) => cancelOrder(db, orderId(request), requireUser(request)));
}
