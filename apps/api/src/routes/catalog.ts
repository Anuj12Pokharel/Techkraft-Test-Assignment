import { TIER_CODES } from "@tickets/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "../db/pool";
import type { RouteLimit } from "../rate-limit";
import { getEvent, listAvailableTickets } from "../services/catalog";

const params = z.object({ eventId: z.coerce.number().int().positive().max(2_147_483_647) });
const ticketQuery = z.object({
  tier: z.enum(TIER_CODES).optional(),
  cursor: z.coerce.number().int().min(0).max(2_147_483_647).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

export function catalogRoutes(app: FastifyInstance, db: Db, { limit }: { limit: RouteLimit }): void {
  app.get("/api/events/:eventId", limit, async (request, reply) => {
    const { eventId } = params.parse(request.params);
    // A very short shared cache absorbs polling from many clients. Stale counts
    // are harmless: the booking transaction is what decides availability.
    reply.header("cache-control", "public, max-age=1");
    return getEvent(db, eventId);
  });

  app.get("/api/events/:eventId/tickets", limit, async (request, reply) => {
    const { eventId } = params.parse(request.params);
    reply.header("cache-control", "public, max-age=1");
    return listAvailableTickets(db, eventId, ticketQuery.parse(request.query));
  });
}
