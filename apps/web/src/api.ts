import type {
  ApiErrorBody,
  CreateOrderRequest,
  EventView,
  OrderView,
  PayOrderRequest,
  TicketPage,
  TierCode,
} from "@tickets/shared";
import { userId } from "./storage";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Failures where the outcome is unknown or temporary: safe to retry with the SAME idempotency key. */
export const isTransient = (error: unknown): boolean =>
  !(error instanceof ApiError) || error.status >= 500 || error.code === "BUSY";

export const errorText = (error: unknown): string =>
  error instanceof ApiError ? error.message : "Could not reach the server. Check your connection and try again.";

export const retryTransient = (failures: number, error: Error): boolean => failures < 2 && isTransient(error);

async function request<T>(path: string, init: RequestInit & { idempotencyKey?: string } = {}): Promise<T> {
  const headers: Record<string, string> = { "x-user-id": userId() };
  if (init.body) headers["content-type"] = "application/json";
  if (init.idempotencyKey) headers["idempotency-key"] = init.idempotencyKey;

  const response = await fetch(`/api${path}`, { ...init, headers, signal: AbortSignal.timeout(10_000) });
  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as ApiErrorBody | undefined;
    throw new ApiError(
      response.status,
      body?.error.code ?? "UNKNOWN",
      body?.error.message ?? "The service is unavailable. Please try again.",
    );
  }
  return (await response.json()) as T;
}

export const api = {
  event: (id: number) => request<EventView>(`/events/${id}`),
  tickets: (eventId: number, tier: TierCode, cursor: number) =>
    request<TicketPage>(`/events/${eventId}/tickets?tier=${tier}&cursor=${cursor}`),
  createOrder: (body: CreateOrderRequest, idempotencyKey: string) =>
    request<OrderView>("/orders", { method: "POST", body: JSON.stringify(body), idempotencyKey }),
  order: (id: string) => request<OrderView>(`/orders/${id}`),
  pay: (id: string, body: PayOrderRequest, idempotencyKey: string) =>
    request<OrderView>(`/orders/${id}/pay`, { method: "POST", body: JSON.stringify(body), idempotencyKey }),
  cancel: (id: string) => request<OrderView>(`/orders/${id}`, { method: "DELETE" }),
};
