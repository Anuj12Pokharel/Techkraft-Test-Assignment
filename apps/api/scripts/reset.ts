import { config } from "../src/config";
import { createPool } from "../src/db/pool";
import { dropSchema, setupDatabase } from "../src/db/setup";

const db = createPool(config.databaseUrl);
await dropSchema(db);
await setupDatabase(db);
await db.end();
console.log("Database reset and reseeded.");
