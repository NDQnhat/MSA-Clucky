ALTER TABLE review_report_service.order_projection_trackers
    ADD COLUMN IF NOT EXISTS cancelled_counted BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS delivery_failed_counted BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS review_report_service.pending_refund_events (
    event_id VARCHAR(160) PRIMARY KEY,
    order_id BIGINT NOT NULL,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pending_refund_events_order_id
    ON review_report_service.pending_refund_events (order_id);
