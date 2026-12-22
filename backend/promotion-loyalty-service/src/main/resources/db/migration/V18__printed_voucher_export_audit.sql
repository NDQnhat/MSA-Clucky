-- Track printed voucher batch PDF exports and enforce reprint auditability.
ALTER TABLE promotion_service.voucher_print_batches
  ADD COLUMN export_count INTEGER NOT NULL DEFAULT 0 CHECK (export_count >= 0),
  ADD COLUMN last_exported_at TIMESTAMPTZ;
