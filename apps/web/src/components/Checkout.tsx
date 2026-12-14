import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OrderView, PayOrderRequest } from "@tickets/shared";
import { useEffect, useRef, useState } from "react";
import { api, ApiError, errorText, isTransient, retryTransient } from "../api";
import { clock, usd } from "../format";

const FINISHED: Record<string, { title: string; text: string }> = {
  confirmed: { title: "Booking confirmed", text: "Your tickets are booked." },
  expired: { title: "Hold expired", text: "The tickets were released. You have not been charged for this order." },
  cancelled: { title: "Reservation cancelled", text: "The tickets were released." },
};

export function Checkout({ orderId, onDone }: { orderId: string; onDone: () => void }) {
  const queryClient = useQueryClient();
  const queryKey = ["order", orderId];
  const order = useQuery({
    queryKey,
    queryFn: () => api.order(orderId),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "paying" ? 1000 : status === "held" ? 5000 : false;
    },
  });

  // Kept until the server gives a definite answer, so retrying after a lost response cannot charge twice.
  const payKeys = useRef<Partial<Record<PayOrderRequest["paymentToken"], string>>>({});
  const refresh = () => queryClient.invalidateQueries({ queryKey });
  const update = (next: OrderView) => queryClient.setQueryData(queryKey, next);

  const pay = useMutation({
    mutationFn: (paymentToken: PayOrderRequest["paymentToken"]) => {
      const key = (payKeys.current[paymentToken] ??= crypto.randomUUID());
      return api.pay(orderId, { paymentToken }, key);
    },
    retry: retryTransient,
    onSuccess: update,
    onError: (error, token) => {
      // Neither code is a final answer about this attempt.
      const undecided =
        error instanceof ApiError && (error.code === "PAYMENT_IN_PROGRESS" || error.code === "RATE_LIMITED");
      if (!isTransient(error) && !undecided) delete payKeys.current[token];
      return refresh();
    },
  });
  const cancel = useMutation({
    mutationFn: () => api.cancel(orderId),
    retry: retryTransient,
    onSuccess: update,
    onError: refresh,
  });

  if (order.isPending) return <p role="status">Loading your order…</p>;
  if (!order.data) {
    return (
      <div role="alert" className="notice error">
        {errorText(order.error)} <button onClick={() => order.refetch()}>Retry</button>{" "}
        <button onClick={onDone}>Back to tickets</button>
      </div>
    );
  }

  const data = order.data;
  const finished = FINISHED[data.status];
  const busy = pay.isPending || cancel.isPending || data.status === "paying";
  const failure = pay.error ?? cancel.error;

  return (
    <section className="card">
      <h1>{finished?.title ?? "Complete your booking"}</h1>
      {finished ? (
        <p role="status">{finished.text}</p>
      ) : (
        <Countdown order={data} receivedAt={order.dataUpdatedAt} onElapsed={refresh} />
      )}

      {data.tickets.length > 0 && (
        <ul className="chips">
          {data.tickets.map((t) => (
            <li key={t.id}>{t.label}</li>
          ))}
        </ul>
      )}
      <ul className="lines">
        {data.items.map((item) => (
          <li key={item.tier}>
            <span>
              {item.quantity} × {item.tier.replace("_", " ")}
            </span>
            <span>{usd(item.quantity * item.unitPriceCents)}</span>
          </li>
        ))}
        <li className="total">
          <span>Total (USD)</span>
          <span>{usd(data.totalCents)}</span>
        </li>
      </ul>

      {failure && !finished && (
        <p role="alert" className="notice error">
          {errorText(failure)}
        </p>
      )}

      {finished ? (
        <button className="primary" onClick={onDone}>
          Back to tickets
        </button>
      ) : (
        <div className="actions">
          <button className="primary" disabled={busy} onClick={() => (cancel.reset(), pay.mutate("tok_success"))}>
            {busy ? "Please wait…" : `Pay ${usd(data.totalCents)}`}
          </button>
          <button disabled={busy} onClick={() => (cancel.reset(), pay.mutate("tok_decline"))}>
            Simulate declined card
          </button>
          <button disabled={busy} onClick={() => (pay.reset(), cancel.mutate())}>
            Cancel
          </button>
        </div>
      )}
      <p className="muted small">Payments are simulated. Order {data.id}</p>
    </section>
  );
}

function Countdown({ order, receivedAt, onElapsed }: { order: OrderView; receivedAt: number; onElapsed: () => void }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // Offset to the server clock, so a wrong device clock does not distort the countdown.
  const serverOffset = Date.parse(order.serverNow) - receivedAt;
  const remaining = Date.parse(order.expiresAt) - (now + serverOffset);
  const elapsed = remaining <= 0;
  useEffect(() => {
    if (elapsed) onElapsed();
  }, [elapsed]); // eslint-disable-line react-hooks/exhaustive-deps

  if (order.status === "paying") return <p role="status">Processing your payment…</p>;
  return (
    <p>
      Your tickets are held for <strong>{clock(remaining)}</strong>.
    </p>
  );
}
