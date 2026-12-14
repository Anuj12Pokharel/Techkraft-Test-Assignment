/** API contract shared by the backend and the frontend. */
import { z } from "zod";

export const MAX_TICKETS_PER_ORDER = 10;

export const TIER_CODES = ["VIP", "FRONT_ROW", "GA"] as const;
export type TierCode = (typeof TIER_CODES)[number];

export const createOrderSchema = z
  .object({
    eventId: z.number().int().positive(),
    items: z
      .array(
        z.object({
          tier: z.enum(TIER_CODES),
          quantity: z.number().int().min(1).max(MAX_TICKETS_PER_ORDER),
        }),
      )
      .min(1)
      .refine((items) => new Set(items.map((i) => i.tier)).size === items.length, "Each tier may appear only once"),
  })
  .refine(
    (order) => order.items.reduce((sum, i) => sum + i.quantity, 0) <= MAX_TICKETS_PER_ORDER,
    `An order is limited to ${MAX_TICKETS_PER_ORDER} tickets`,
  );
export type CreateOrderRequest = z.infer<typeof createOrderSchema>;

export const PAYMENT_TOKENS = ["tok_success", "tok_decline"] as const;
export const payOrderSchema = z.object({ paymentToken: z.enum(PAYMENT_TOKENS) });
export type PayOrderRequest = z.infer<typeof payOrderSchema>;

export interface TierView {
  code: TierCode;
  name: string;
  /** Money is always integer US cents. */
  priceCents: number;
  available: number;
  total: number;
}

export interface EventView {
  id: number;
  name: string;
  venue: string;
  /** ISO 8601, UTC. */
  startsAt: string;
  tiers: TierView[];
}

export interface TicketView {
  id: number;
  label: string;
  tier: TierCode;
}

export interface TicketPage {
  tickets: TicketView[];
  nextCursor: number | null;
}

export type OrderStatus = "held" | "paying" | "confirmed" | "cancelled" | "expired";

export interface OrderView {
  id: string;
  eventId: number;
  status: OrderStatus;
  totalCents: number;
  items: { tier: TierCode; quantity: number; unitPriceCents: number }[];
  tickets: TicketView[];
  expiresAt: string;
  /** Server clock, so the client countdown does not depend on the device clock. */
  serverNow: string;
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}
