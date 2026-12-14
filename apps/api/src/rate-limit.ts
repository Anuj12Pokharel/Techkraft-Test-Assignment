/** Route option for @fastify/rate-limit; 0 means unlimited. */
export const perMinute = (max: number) => ({
  config: { rateLimit: max > 0 ? { max, timeWindow: "1 minute" } : (false as const) },
});

export type RouteLimit = ReturnType<typeof perMinute>;
