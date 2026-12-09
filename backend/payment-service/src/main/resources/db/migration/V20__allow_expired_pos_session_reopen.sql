-- Allow archiving an expired unfunded POS SePay QR session (live_payment = false, status = 'EXPIRED')
-- so staff can open a fresh QR session without deadlocking the counter order.
ALTER TABLE payment_service.payments
    DROP CONSTRAINT counter_sepay_payment_shape;

ALTER TABLE payment_service.payments
    ADD CONSTRAINT counter_sepay_payment_shape CHECK (
        NOT pos_order OR (
            (live_payment IS TRUE OR (status = 'EXPIRED' AND closed_reason = 'EXPIRED'))
            AND method = 'BANK_TRANSFER'
            AND customer_id IS NULL
            AND amount > 0
            AND pos_actor_id IS NOT NULL AND pos_actor_id > 0
            AND pos_request_key IS NOT NULL
        ) IS TRUE
    );
