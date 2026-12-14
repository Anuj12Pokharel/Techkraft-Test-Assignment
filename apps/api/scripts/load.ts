/**
 * Booking latency under concurrency. Each virtual user repeatedly holds one GA
 * ticket and cancels it, so inventory is not exhausted.
 *
 *   npm run load -- [concurrency] [totalHolds]
 *
 * Start the API with RATE_LIMIT_WRITES=0 first: all virtual users share one IP.
 */
import { randomUUID } from "node:crypto";

const base = process.env.API_URL ?? "http://localhost:3001";
const concurrency = Number(process.argv[2] ?? 100);
const total = Number(process.argv[3] ?? 3000);
const latencies: number[] = [];
const statuses = new Map<number, number>();
let started = 0;

async function virtualUser(): Promise<void> {
  const userId = randomUUID();
  while (started++ < total) {
    const begin = performance.now();
    const response = await fetch(`${base}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-user-id": userId, "idempotency-key": randomUUID() },
      body: JSON.stringify({ eventId: 1, items: [{ tier: "GA", quantity: 1 }] }),
    });
    const body = (await response.json()) as { id?: string };
    if (response.status === 429) throw new Error("Rate limited. Restart the API with RATE_LIMIT_WRITES=0.");
    latencies.push(performance.now() - begin);
    statuses.set(response.status, (statuses.get(response.status) ?? 0) + 1);
    if (body.id) {
      const cancelled = await fetch(`${base}/api/orders/${body.id}`, {
        method: "DELETE",
        headers: { "x-user-id": userId },
      });
      await cancelled.arrayBuffer();
    }
  }
}

const begin = performance.now();
await Promise.all(Array.from({ length: concurrency }, virtualUser));
const seconds = (performance.now() - begin) / 1000;

latencies.sort((a, b) => a - b);
const percentile = (p: number) => latencies[Math.ceil((p / 100) * latencies.length) - 1]!.toFixed(0);
console.log(`holds: ${latencies.length}, concurrency: ${concurrency}, statuses: ${JSON.stringify(Object.fromEntries(statuses))}`);
console.log(`throughput: ${(latencies.length / seconds).toFixed(0)} holds/s (plus a cancel for each)`);
console.log(`latency ms: p50 ${percentile(50)}, p95 ${percentile(95)}, p99 ${percentile(99)}`);
