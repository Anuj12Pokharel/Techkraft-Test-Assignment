import { buildApp } from "./app";
import { config } from "./config";
import { createPool } from "./db/pool";
import { setupDatabase } from "./db/setup";
import { simulatedProvider } from "./services/charge";
import { sweepExpired } from "./services/lifecycle";

const db = createPool(config.databaseUrl);
await setupDatabase(db);

const app = buildApp({
  db,
  logger: true,
  holdSeconds: config.holdSeconds,
  provider: simulatedProvider(config.paymentDelayMs),
  rateLimit: { readsPerMinute: config.rateLimitReads, writesPerMinute: config.rateLimitWrites },
  trustedProxies: config.trustedProxies,
});

const sweeper = setInterval(() => {
  sweepExpired(db, config.paymentTimeoutSeconds).catch((err) => app.log.error(err, "sweep failed"));
}, config.sweepIntervalMs);

// Finish in-flight requests before exiting, so rolling deploys drop nothing.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    clearInterval(sweeper);
    await app.close();
    await db.end();
    process.exit(0);
  });
}

await app.listen({ port: config.port, host: "0.0.0.0" });
