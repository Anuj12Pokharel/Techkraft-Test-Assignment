import { useInfiniteQuery } from "@tanstack/react-query";
import type { TierCode } from "@tickets/shared";
import { useState } from "react";
import { api, errorText } from "../api";

export function TicketList({ eventId, tier }: { eventId: number; tier: TierCode }) {
  const [open, setOpen] = useState(false);
  const pages = useInfiniteQuery({
    queryKey: ["tickets", eventId, tier],
    queryFn: ({ pageParam }) => api.tickets(eventId, tier, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: open,
    refetchInterval: 10_000,
  });

  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>View available tickets</summary>
      {pages.isError && <p role="alert">{errorText(pages.error)}</p>}
      <ul className="chips">
        {pages.data?.pages.flatMap((page) => page.tickets).map((ticket) => <li key={ticket.id}>{ticket.label}</li>)}
      </ul>
      {pages.hasNextPage && (
        <button onClick={() => pages.fetchNextPage()} disabled={pages.isFetchingNextPage}>
          Show more
        </button>
      )}
    </details>
  );
}
