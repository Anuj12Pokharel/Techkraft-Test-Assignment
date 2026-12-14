import { useState } from "react";
import { Catalog } from "./components/Catalog";
import { Checkout } from "./components/Checkout";
import { saveOrderId, savedOrderId } from "./storage";

export function App() {
  const [orderId, setOrderId] = useState(savedOrderId);

  const show = (id: string | null) => {
    saveOrderId(id);
    setOrderId(id);
  };

  return (
    <main>
      {orderId ? <Checkout orderId={orderId} onDone={() => show(null)} /> : <Catalog onHeld={show} />}
    </main>
  );
}
