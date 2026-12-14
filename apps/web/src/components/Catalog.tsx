import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type CreateOrderRequest, MAX_TICKETS_PER_ORDER, type TierCode } from "@tickets/shared";
import { useRef, useState } from "react";
import { api, errorText, retryTransient } from "../api";
import { localDateTime, usd } from "../format";
import { TicketList } from "./TicketList";

const EVENT_ID = 1;

export function Catalog({ onHeld }: { onHeld: (orderId: string) => void }) {
  const queryClient = useQueryClient();
  const event = useQuery({
    queryKey: ["event", EVENT_ID],
    queryFn: () => api.event(EVENT_ID),
    refetchInterval: 5000,
  });
  const [cart, setCart] = useState<Partial<Record<TierCode, number>>>({});
  // One key per distinct cart: a double click or retry reuses it, a changed cart gets a new one.
  const attempt = useRef({ cart: "", key: "" });

  const hold = useMutation({
    mutationFn: ({ body, key }: { body: CreateOrderRequest; key: string }) => api.createOrder(body, key),
    retry: retryTransient,
    onSuccess: (order) => onHeld(order.id),
    onError: () => queryClient.invalidateQueries({ queryKey: ["event", EVENT_ID] }),
  });

  if (event.isPending) return <p role="status">Loading tickets…</p>;
  if (!event.data) {
    return (
      <div role="alert" className="notice error">
        {errorText(event.error)} <button onClick={() => event.refetch()}>Retry</button>
      </div>
    );
  }

  const { name, venue, startsAt, tiers } = event.data;
  // Never ask for more than is left: availability may have dropped since the user chose.
  const selected = Object.fromEntries(tiers.map((t) => [t.code, Math.min(cart[t.code] ?? 0, t.available)]));
  const items = tiers.map((t) => ({ tier: t.code, quantity: selected[t.code]! })).filter((i) => i.quantity > 0);
  const count = items.reduce((sum, i) => sum + i.quantity, 0);
  const total = tiers.reduce((sum, t) => sum + selected[t.code]! * t.priceCents, 0);

  const change = (tier: TierCode, delta: number) => {
    hold.reset();
    setCart({ ...selected, [tier]: Math.max(0, selected[tier]! + delta) });
  };

  const submit = () => {
    const body: CreateOrderRequest = { eventId: EVENT_ID, items };
    const serialized = JSON.stringify(body);
    if (attempt.current.cart !== serialized) attempt.current = { cart: serialized, key: crypto.randomUUID() };
    hold.mutate({ body, key: attempt.current.key });
  };

  return (
    <>
      <header>
        <h1>{name}</h1>
        <p>
          {venue} · {localDateTime(startsAt)}
        </p>
      </header>

      {tiers.map((tier) => {
        const quantity = selected[tier.code]!;
        return (
          <section key={tier.code} className="card" aria-label={tier.name}>
            <div className="tier">
              <div>
                <h2>{tier.name}</h2>
                <p className="muted">
                  {usd(tier.priceCents)} · {tier.available === 0 ? "Sold out" : `${tier.available} left`}
                </p>
              </div>
              <div className="stepper">
                <button onClick={() => change(tier.code, -1)} disabled={quantity === 0} aria-label={`Remove one ${tier.name}`}>
                  −
                </button>
                <output aria-label={`${tier.name} quantity`}>{quantity}</output>
                <button
                  onClick={() => change(tier.code, 1)}
                  disabled={quantity >= tier.available || count >= MAX_TICKETS_PER_ORDER}
                  aria-label={`Add one ${tier.name}`}
                >
                  +
                </button>
              </div>
            </div>
            <TicketList eventId={EVENT_ID} tier={tier.code} />
          </section>
        );
      })}

      {hold.isError && (
        <p role="alert" className="notice error">
          {errorText(hold.error)}
        </p>
      )}

      <div className="card summary">
        <div>
          <strong>{usd(total)}</strong>
          <span className="muted">
            {" "}
            {count} of {MAX_TICKETS_PER_ORDER} tickets max
          </span>
        </div>
        <button className="primary" onClick={submit} disabled={count === 0 || hold.isPending}>
          {hold.isPending ? "Reserving…" : "Reserve tickets"}
        </button>
      </div>
    </>
  );
}
