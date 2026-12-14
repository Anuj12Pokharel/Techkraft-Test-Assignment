import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import type { Db } from "./db/pool";
import { AppError } from "./errors";
import { perMinute } from "./rate-limit";
import { catalogRoutes } from "./routes/catalog";
import { orderRoutes } from "./routes/orders";
import { type PaymentProvider, simulatedProvider } from "./services/charge";

export interface AppDeps {
  db: Db;
  logger?: boolean;
  holdSeconds?: number;
  provider?: PaymentProvider;
  /** Per client IP. Off when omitted; a value of 0 turns that limit off. */
  rateLimit?: { readsPerMinute: number; writesPerMinute: number };
  /** Addresses or CIDR ranges of the proxies in front of the API, so the real client IP is used. */
  trustedProxies?: string[];
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const { db, logger = false, holdSeconds = 300, provider = simulatedProvider(400) } = deps;
  const app = Fastify({
    logger,
    bodyLimit: 16 * 1024,
    // Trusting X-Forwarded-For without a proxy would let clients pick their own rate-limit bucket.
    trustProxy: deps.trustedProxies?.length ? deps.trustedProxies : false,
  });
  const { readsPerMinute = 0, writesPerMinute = 0 } = deps.rateLimit ?? {};

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const send = (status: number, code: string, message: string, details?: unknown) =>
      reply.status(status).send({ error: { code, message, details } });

    if (error instanceof AppError) return send(error.status, error.code, error.message, error.details);
    if (error instanceof ZodError) {
      return send(422, "INVALID_INPUT", error.issues[0]?.message ?? "Invalid input", error.issues);
    }
    // 55P03 is lock_timeout: another request holds what we need. Safe to retry.
    if ((error as { code?: string }).code === "55P03") {
      return send(409, "BUSY", "Another request is in progress. Please retry.");
    }
    if (error.statusCode && error.statusCode < 500) return send(error.statusCode, "BAD_REQUEST", error.message);

    request.log.error(error);
    return send(500, "INTERNAL", "Something went wrong. Please retry.");
  });

  // Counters live in this process, so N instances allow up to N times the limit.
  // Production would share them (Redis) or limit at the gateway.
  app.register(rateLimit, {
    global: false,
    errorResponseBuilder: (_request, context) =>
      new AppError(429, "RATE_LIMITED", `Too many requests. Please try again in ${context.after}.`),
  });

  // Routes go in their own plugin so they load after the rate limiter.
  app.register(async (routes) => {
    routes.get("/healthz", async () => ({ status: "ok" }));
    routes.get("/readyz", async (_request, reply) => {
      try {
        await db.query("SELECT 1");
        return { status: "ready" };
      } catch {
        return reply.status(503).send({ status: "database unavailable" });
      }
    });

    catalogRoutes(routes, db, { limit: perMinute(readsPerMinute) });
    orderRoutes(routes, db, {
      holdSeconds,
      provider,
      readLimit: perMinute(readsPerMinute),
      writeLimit: perMinute(writesPerMinute),
    });
  });

  return app;
}
