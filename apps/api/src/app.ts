import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { ZodError } from "zod";
import type { Db } from "./db/pool";
import { AppError } from "./errors";
import { catalogRoutes } from "./routes/catalog";
import { orderRoutes } from "./routes/orders";
import { type PaymentProvider, simulatedProvider } from "./services/charge";

export interface AppDeps {
  db: Db;
  logger?: boolean;
  holdSeconds?: number;
  provider?: PaymentProvider;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const { db, logger = false, holdSeconds = 300, provider = simulatedProvider(400) } = deps;
  const app = Fastify({ logger, bodyLimit: 16 * 1024 });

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

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_request, reply) => {
    try {
      await db.query("SELECT 1");
      return { status: "ready" };
    } catch {
      return reply.status(503).send({ status: "database unavailable" });
    }
  });

  catalogRoutes(app, db);
  orderRoutes(app, db, { holdSeconds, provider });
  return app;
}
