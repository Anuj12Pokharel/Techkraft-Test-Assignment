/** Mocked identity and the in-progress order, kept across page refreshes. */
const USER_KEY = "tickets.userId";
const ORDER_KEY = "tickets.orderId";

export function userId(): string {
  let id = localStorage.getItem(USER_KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(USER_KEY, id);
  }
  return id;
}

export const savedOrderId = (): string | null => localStorage.getItem(ORDER_KEY);

export function saveOrderId(id: string | null): void {
  if (id) localStorage.setItem(ORDER_KEY, id);
  else localStorage.removeItem(ORDER_KEY);
}
