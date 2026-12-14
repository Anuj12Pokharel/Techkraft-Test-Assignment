import { buildApp } from "./app";
import { config } from "./config";
import { createPool } from "./db/pool";
import { setupDatabase } from "./db/setup";

const db = createPool(config.databaseUrl);
await setupDatabase(db);

const app = buildApp({ db, logger: true, holdSeconds: config.holdSeconds });

// Finish in-flight requests before exiting, so rolling deploys drop nothing.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    await db.end();
    process.exit(0);
  });
}

await app.listen({ port: config.port, host: "0.0.0.0" });
