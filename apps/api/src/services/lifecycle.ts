/**
 * Order state changes after the hold: pay, cancel and expire.
 *
 * Every change first locks the order row, then checks its current status, so
 * two requests (two tabs, a retry, the sweeper) cannot both act on it.
 * Lock order is always order row first, then its tickets.
 */
import type { OrderStatus, OrderView, PayOrderRequest } from "@tickets/shared";
import { type Db, type Tx, withTransaction } from "../db/pool";
import { AppError } from "../errors";
import type { PaymentProvider } from "./charge";
import { readOrder } from "./orders";

interface LockedOrder {
  status: OrderStatus;
  total_cents: number;
  is_past_deadline: boolean;
}

async function lockOrder(tx: Tx, orderId: string, userId: string): Promise<LockedOrder> {
  // The database clock decides expiry, so API servers with skewed clocks agree.
  const { rows } = await tx.query<LockedOrder>(
    `SELECT status, total_cents, expires_at <= now() AS is_past_deadline
       FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE`,
    [orderId, userId],
  );
  if (!rows[0]) throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  return rows[0];
}

async function releaseTickets(tx: Tx, orderIds: string[]): Promise<void> {
  await tx.query(
    "UPDATE tickets SET status = 'available', order_id = NULL WHERE order_id = ANY($1::uuid[]) AND status = 'held'",
    [orderIds],
  );
}

const declined = () => new AppError(402, "PAYMENT_DECLINED", "Payment was declined. Your tickets are still held.");
const holdExpired = () => new AppError(410, "HOLD_EXPIRED", "Your hold expired and the tickets were released.");

/**
 * Pays for a held order in three steps, so no database transaction or row lock
 * stays open while we wait for the payment provider:
 *   1. held -> paying (only one request can win this)
 *   2. charge
 *   3. paying -> confirmed, or back to held if declined
 */
export async function payOrder(
  db: Db,
  provider: PaymentProvider,
  orderId: string,
  userId: string,
  idempotencyKey: string,
  { paymentToken }: PayOrderRequest,
): Promise<OrderView> {
  const start = await withTransaction(db, async (tx) => {
    const order = await lockOrder(tx, orderId, userId);

    // A retry of an earlier attempt returns that attempt's result and never charges again.
    const { rows } = await tx.query<{ payment_token: string; outcome: string | null }>(
      "SELECT payment_token, outcome FROM payment_attempts WHERE order_id = $1 AND idempotency_key = $2",
      [orderId, idempotencyKey],
    );
    const attempt = rows[0];
    if (attempt) {
      if (attempt.payment_token !== paymentToken) {
        throw new AppError(422, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was used for a different request.");
      }
      if (attempt.outcome === "succeeded") return { replay: await readOrder(tx, orderId, userId) };
      if (attempt.outcome === "declined") throw declined();
      // No outcome and no longer 'paying': the attempt was abandoned (e.g. a crash mid-charge).
      if (attempt.outcome === "refunded" || order.status !== "paying") throw holdExpired();
      throw new AppError(409, "PAYMENT_IN_PROGRESS", "This payment is still being processed.");
    }

    if (order.status === "paying") {
      throw new AppError(409, "PAYMENT_IN_PROGRESS", "A payment for this order is already being processed.");
    }
    if (order.status === "expired" || (order.status === "held" && order.is_past_deadline)) throw holdExpired();
    if (order.status !== "held") {
      throw new AppError(409, "ORDER_NOT_PAYABLE", `This order is already ${order.status}.`);
    }

    await tx.query("UPDATE orders SET status = 'paying', payment_started_at = now() WHERE id = $1", [orderId]);
    await tx.query("INSERT INTO payment_attempts (order_id, idempotency_key, payment_token) VALUES ($1, $2, $3)", [
      orderId,
      idempotencyKey,
      paymentToken,
    ]);
    return { amountCents: order.total_cents };
  });
  if ("replay" in start) return start.replay!;

  // If this throws we do not know whether money moved. The order stays 'paying'
  // until the sweeper times it out; a real system would first ask the provider.
  const outcome = await provider.charge({ orderId, amountCents: start.amountCents!, paymentToken });

  const result = await withTransaction(db, async (tx) => {
    const order = await lockOrder(tx, orderId, userId);
    const record = (value: string) =>
      tx.query("UPDATE payment_attempts SET outcome = $3 WHERE order_id = $1 AND idempotency_key = $2", [
        orderId,
        idempotencyKey,
        value,
      ]);

    // The sweeper gave up on us and released the tickets; they may be resold already.
    if (order.status !== "paying") {
      await record(outcome === "succeeded" ? "refunded" : "declined");
      return "too-late" as const;
    }
    if (outcome === "declined") {
      await tx.query("UPDATE orders SET status = 'held' WHERE id = $1", [orderId]);
      await record("declined");
      return "declined" as const;
    }
    await tx.query("UPDATE orders SET status = 'confirmed' WHERE id = $1", [orderId]);
    await tx.query("UPDATE tickets SET status = 'sold' WHERE order_id = $1", [orderId]);
    await record("succeeded");
    return readOrder(tx, orderId, userId);
  });

  if (result === "declined") throw declined();
  if (result === "too-late") {
    if (outcome === "succeeded") await provider.refund(orderId, start.amountCents!);
    throw holdExpired();
  }
  return result;
}

/** Releases a hold. Cancelling an already cancelled order succeeds, so retries are safe. */
export async function cancelOrder(db: Db, orderId: string, userId: string): Promise<OrderView> {
  return withTransaction(db, async (tx) => {
    const { status } = await lockOrder(tx, orderId, userId);
    if (status === "held") {
      await releaseTickets(tx, [orderId]);
      await tx.query("UPDATE orders SET status = 'cancelled' WHERE id = $1", [orderId]);
    } else if (status !== "cancelled") {
      throw new AppError(409, "ORDER_NOT_CANCELLABLE", `An order that is ${status} cannot be cancelled.`);
    }
    return readOrder(tx, orderId, userId);
  });
}

/**
 * Returns tickets from lapsed holds and abandoned payments to sale. Safe to run
 * on every instance at once: SKIP LOCKED hands each order to only one sweeper.
 */
export async function sweepExpired(db: Db, paymentTimeoutSeconds: number): Promise<number> {
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `WITH due AS (
         SELECT id FROM orders
          WHERE (status = 'held' AND expires_at <= now())
             OR (status = 'paying' AND payment_started_at <= now() - make_interval(secs => $1))
          ORDER BY expires_at
          LIMIT 100
          FOR UPDATE SKIP LOCKED
       )
       UPDATE orders o SET status = 'expired' FROM due WHERE o.id = due.id RETURNING o.id`,
      [paymentTimeoutSeconds],
    );
    if (rows.length > 0) await releaseTickets(tx, rows.map((r) => r.id));
    await tx.query("DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours'");
    return rows.length;
  });
}
