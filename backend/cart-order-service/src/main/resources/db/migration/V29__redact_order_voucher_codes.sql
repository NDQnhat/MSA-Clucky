-- Preserve the presence marker used by voucher release for orders without campaign references.
UPDATE order_service.orders
SET voucher_code = CASE WHEN voucher_campaign_id IS NULL AND customer_voucher_instance_id IS NULL
                        THEN '****' ELSE NULL END
WHERE voucher_code IS NOT NULL;

UPDATE order_service.outbox_events
SET payload = payload #- '{payload,voucherCode}'
WHERE payload #> '{payload,voucherCode}' IS NOT NULL;
