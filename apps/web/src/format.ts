const usdFormat = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** Single display currency for every visitor. */
export const usd = (cents: number): string => usdFormat.format(cents / 100);

/** Stored in UTC, shown in the visitor's own time zone and locale. */
export const localDateTime = (iso: string): string =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "short" }).format(new Date(iso)) +
  ` (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;

export const clock = (ms: number): string => {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};
