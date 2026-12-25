CREATE TABLE IF NOT EXISTS order_service.delivery_event_receipts (
  event_id VARCHAR(160) PRIMARY KEY,
  order_id BIGINT NOT NULL,
  attempt_number INT NOT NULL,
  phase VARCHAR(32) NOT NULL,
  source VARCHAR(32) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_event_receipts_order_attempt_idx
  ON order_service.delivery_event_receipts (order_id, attempt_number, phase);
