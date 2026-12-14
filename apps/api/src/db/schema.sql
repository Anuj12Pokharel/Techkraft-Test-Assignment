CREATE TABLE IF NOT EXISTS events (
  id        integer PRIMARY KEY,
  name      text NOT NULL,
  venue     text NOT NULL,
  starts_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS tiers (
  id          serial PRIMARY KEY,
  event_id    integer NOT NULL REFERENCES events(id),
  code        text    NOT NULL,
  name        text    NOT NULL,
  price_cents integer NOT NULL CHECK (price_cents > 0),
  UNIQUE (event_id, code)
);

CREATE TABLE IF NOT EXISTS orders (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            text NOT NULL,
  event_id           integer NOT NULL REFERENCES events(id),
  status             text NOT NULL CHECK (status IN ('held','paying','confirmed','cancelled','expired')),
  total_cents        integer NOT NULL DEFAULT 0,
  expires_at         timestamptz NOT NULL,
  payment_started_at timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
-- Lets the sweeper find due orders without scanning finished ones.
CREATE INDEX IF NOT EXISTS orders_open_idx ON orders (expires_at) WHERE status IN ('held','paying');

-- One row per physical ticket. A single order_id column means a ticket
-- structurally cannot belong to two orders at once.
CREATE TABLE IF NOT EXISTS tickets (
  id       serial PRIMARY KEY,
  tier_id  integer NOT NULL REFERENCES tiers(id),
  label    text    NOT NULL,
  status   text    NOT NULL DEFAULT 'available' CHECK (status IN ('available','held','sold')),
  order_id uuid    REFERENCES orders(id),
  UNIQUE (tier_id, label),
  CHECK ((status = 'available') = (order_id IS NULL))
);
CREATE INDEX IF NOT EXISTS tickets_available_idx ON tickets (tier_id, id) WHERE status = 'available';
CREATE INDEX IF NOT EXISTS tickets_order_idx ON tickets (order_id) WHERE order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS order_items (
  order_id         uuid    NOT NULL REFERENCES orders(id),
  tier_id          integer NOT NULL REFERENCES tiers(id),
  quantity         integer NOT NULL CHECK (quantity > 0),
  unit_price_cents integer NOT NULL,
  PRIMARY KEY (order_id, tier_id)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id      text NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  response     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

CREATE TABLE IF NOT EXISTS payment_attempts (
  order_id        uuid NOT NULL REFERENCES orders(id),
  idempotency_key text NOT NULL,
  payment_token   text NOT NULL,
  outcome         text CHECK (outcome IN ('succeeded','declined','refunded')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, idempotency_key)
);
