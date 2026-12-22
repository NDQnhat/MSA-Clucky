-- Allow retrying with the same Idempotency-Key after an expired unfunded POS QR
-- session is archived (live_payment = false), while preserving uniqueness for
-- active live POS SePay payment sessions.
DROP INDEX IF EXISTS payment_service.uq_pos_sepay_request_key;

CREATE UNIQUE INDEX uq_pos_sepay_request_key
    ON payment_service.payments(pos_request_key)
    WHERE pos_request_key IS NOT NULL AND live_payment;
