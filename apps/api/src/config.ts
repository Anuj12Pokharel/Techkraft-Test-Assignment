const int = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  return value;
};

export const config = {
  databaseUrl: process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5440/tickets",
  port: int("PORT", 3001),
  holdSeconds: int("HOLD_SECONDS", 300),
  paymentDelayMs: int("PAYMENT_DELAY_MS", 400),
  /** A payment still unfinished after this long is treated as abandoned. */
  paymentTimeoutSeconds: int("PAYMENT_TIMEOUT_SECONDS", 60),
  sweepIntervalMs: int("SWEEP_INTERVAL_MS", 5000),
  // Per client IP. Generous on reads because many users can share one address.
  rateLimitReads: int("RATE_LIMIT_READS", 600),
  rateLimitWrites: int("RATE_LIMIT_WRITES", 30),
  trustedProxies: (process.env.TRUSTED_PROXIES ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean),
};
