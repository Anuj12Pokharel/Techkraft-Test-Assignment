import type { PayOrderRequest } from "@tickets/shared";

export interface ChargeRequest {
  orderId: string;
  amountCents: number;
  paymentToken: PayOrderRequest["paymentToken"];
}

export interface PaymentProvider {
  charge(request: ChargeRequest): Promise<"succeeded" | "declined">;
  refund(orderId: string, amountCents: number): Promise<void>;
}

/** Stand-in for a real provider: the token decides the outcome, after some network-like delay. */
export function simulatedProvider(delayMs: number): PaymentProvider {
  return {
    async charge({ paymentToken }) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return paymentToken === "tok_success" ? "succeeded" : "declined";
    },
    async refund(orderId, amountCents) {
      console.warn(`simulated refund of ${amountCents} cents for order ${orderId}`);
    },
  };
}
