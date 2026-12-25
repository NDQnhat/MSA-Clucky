-- Live branch-scoped driver delivery schema (replaces mock 5s+20s simulation at runtime).
-- Preserves V1..V11 and existing mock_* tables untouched for historical order readability.

ALTER TABLE shipping_service.shipments
  ADD COLUMN IF NOT EXISTS delivery_mode VARCHAR(16) NOT NULL DEFAULT 'MOCK',
  ADD COLUMN IF NOT EXISTS delivery_version BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS ready_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS picked_up_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS shipping_service.shipper_profiles (
  user_id BIGINT PRIMARY KEY,
  store_id BIGINT NOT NULL,
  full_name VARCHAR(160) NOT NULL,
  phone VARCHAR(30),
  vehicle_type VARCHAR(30) NOT NULL DEFAULT 'MOTORBIKE',
  vehicle_plate VARCHAR(32),
  online_status VARCHAR(20) NOT NULL DEFAULT 'OFFLINE'
    CHECK (online_status IN ('OFFLINE', 'AVAILABLE', 'BUSY')),
  max_concurrent_orders INT NOT NULL DEFAULT 3
    CHECK (max_concurrent_orders BETWEEN 1 AND 10),
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shipper_profiles_store_status_idx
  ON shipping_service.shipper_profiles (store_id, online_status);

CREATE TABLE IF NOT EXISTS shipping_service.live_ready_orders (
  order_id BIGINT PRIMARY KEY,
  order_code VARCHAR(64),
  store_id BIGINT NOT NULL,
  payment_method VARCHAR(30) NOT NULL,
  payment_status VARCHAR(30) NOT NULL,
  shipping_fee NUMERIC(12,0) NOT NULL CHECK (shipping_fee >= 0),
  total_amount NUMERIC(12,0) NOT NULL CHECK (total_amount >= 0),
  event_id VARCHAR(160) NOT NULL,
  ready_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS live_ready_orders_store_idx
  ON shipping_service.live_ready_orders (store_id, ready_at);

CREATE TABLE IF NOT EXISTS shipping_service.delivery_attempts (
  order_id BIGINT NOT NULL REFERENCES shipping_service.shipments(order_id),
  attempt_number INT NOT NULL CHECK (attempt_number BETWEEN 1 AND 10),
  shipper_id BIGINT,
  phase VARCHAR(32) NOT NULL
    CHECK (phase IN ('ASSIGNED', 'ARRIVED_STORE', 'PICKED_UP', 'SHIPPING', 'DELIVERED', 'FAILED', 'RETURNED', 'CLOSED')),
  route JSONB,
  route_distance_meters DOUBLE PRECISION,
  route_is_fallback BOOLEAN NOT NULL DEFAULT FALSE,
  store_lat DOUBLE PRECISION,
  store_lng DOUBLE PRECISION,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  arrived_store_at TIMESTAMPTZ,
  picked_up_at TIMESTAMPTZ,
  started_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  failed_at TIMESTAMPTZ,
  returned_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  failure_code VARCHAR(48),
  failure_note TEXT,
  failure_lat DOUBLE PRECISION,
  failure_lng DOUBLE PRECISION,
  failed_by BIGINT,
  return_note TEXT,
  returned_by BIGINT,
  resolution_note TEXT,
  resolved_by BIGINT,
  retry_note TEXT,
  proof_url TEXT,
  proof_public_id VARCHAR(255),
  proof_captured_at TIMESTAMPTZ,
  proof_lat DOUBLE PRECISION,
  proof_lng DOUBLE PRECISION,
  proof_distance_m DOUBLE PRECISION,
  cod_collected_amount NUMERIC(12,0),
  cod_collected_at TIMESTAMPTZ,
  accept_key VARCHAR(160),
  pickup_key VARCHAR(160),
  deliver_key VARCHAR(160),
  failure_key VARCHAR(160),
  return_key VARCHAR(160),
  resolution_key VARCHAR(160),
  retry_key VARCHAR(160),
  PRIMARY KEY (order_id, attempt_number)
);
CREATE INDEX IF NOT EXISTS delivery_attempts_shipper_phase_idx
  ON shipping_service.delivery_attempts (shipper_id, phase);

CREATE TABLE IF NOT EXISTS shipping_service.shipment_location_history (
  id BIGSERIAL PRIMARY KEY,
  shipment_id BIGINT NOT NULL REFERENCES shipping_service.shipments(id),
  order_id BIGINT NOT NULL,
  shipper_id BIGINT NOT NULL,
  lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  heading DOUBLE PRECISION,
  speed_mps DOUBLE PRECISION,
  accuracy_m DOUBLE PRECISION,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shipment_location_history_order_time_idx
  ON shipping_service.shipment_location_history (order_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS shipping_service.cod_settlements (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL UNIQUE REFERENCES shipping_service.shipments(order_id),
  shipment_id BIGINT NOT NULL REFERENCES shipping_service.shipments(id),
  store_id BIGINT NOT NULL,
  shipper_id BIGINT NOT NULL,
  expected_amount NUMERIC(12,0) NOT NULL CHECK (expected_amount >= 0),
  collected_amount NUMERIC(12,0) NOT NULL CHECK (collected_amount >= 0),
  remitted_amount NUMERIC(12,0) CHECK (remitted_amount >= 0),
  variance_amount NUMERIC(12,0),
  status VARCHAR(32) NOT NULL DEFAULT 'COLLECTED_BY_RIDER'
    CHECK (status IN ('COLLECTED_BY_RIDER', 'REMITTED_TO_STORE', 'DISCREPANCY')),
  note TEXT,
  collected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  remitted_at TIMESTAMPTZ,
  verified_by BIGINT,
  remit_key VARCHAR(160),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cod_settlements_store_status_idx
  ON shipping_service.cod_settlements (store_id, status, collected_at DESC);
CREATE INDEX IF NOT EXISTS cod_settlements_shipper_idx
  ON shipping_service.cod_settlements (shipper_id, collected_at DESC);

CREATE TABLE IF NOT EXISTS shipping_service.shipping_event_outbox (
  event_id UUID PRIMARY KEY,
  order_id BIGINT NOT NULL,
  envelope JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS shipping_event_outbox_unpublished_idx
  ON shipping_service.shipping_event_outbox (created_at)
  WHERE published_at IS NULL;

CREATE INDEX IF NOT EXISTS shipments_store_status_idx
  ON shipping_service.shipments (store_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS shipments_shipper_status_idx
  ON shipping_service.shipments (shipper_id, status);
