import { createHash } from "node:crypto";
import type { Tx } from "../db/pool";
import { AppError } from "../errors";

export const hashRequest = (body: unknown): string => createHash("sha256").update(JSON.stringify(body)).digest("hex");

/**
 * Claims an idempotency key inside the caller's transaction.
 *
 * Returns undefined if the caller is the first and should do the work, or the
 * stored response if this request already succeeded.
 *
 * Because the key is inserted in the same transaction as the booking:
 *  - a concurrent duplicate blocks on the primary key until the first commits,
 *    then sees the stored response;
 *  - if the first rolls back (e.g. sold out), the key disappears with it, so
 *    there is never a stale "in progress" record to clean up.
 */
export async function claimKey<T>(tx: Tx, userId: string, key: string, requestHash: string): Promise<T | undefined> {
  const claimed = await tx.query(
    `INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, key) DO NOTHING`,
    [userId, key, requestHash],
  );
  if (claimed.rowCount === 1) return undefined;

  // A new statement gets a new snapshot under READ COMMITTED, so it sees the winner's row.
  const { rows } = await tx.query<{ request_hash: string; response: T }>(
    "SELECT request_hash, response FROM idempotency_keys WHERE user_id = $1 AND key = $2",
    [userId, key],
  );
  const stored = rows[0];
  if (!stored) throw new AppError(409, "BUSY", "Please retry.");
  if (stored.request_hash !== requestHash) {
    throw new AppError(422, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was used for a different request.");
  }
  return stored.response;
}

export async function storeResponse(tx: Tx, userId: string, key: string, response: unknown): Promise<void> {
  await tx.query("UPDATE idempotency_keys SET response = $3 WHERE user_id = $1 AND key = $2", [
    userId,
    key,
    JSON.stringify(response),
  ]);
}
