ALTER TABLE order_service.outbox_events
    ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_outbox_pending_next_attempt
    ON order_service.outbox_events (next_attempt_at, created_at)
    WHERE status = 'PENDING';
