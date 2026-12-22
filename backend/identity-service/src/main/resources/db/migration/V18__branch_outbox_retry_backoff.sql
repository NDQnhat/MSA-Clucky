ALTER TABLE identity_service.branch_challenges
    ADD COLUMN IF NOT EXISTS retry_count INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS branch_challenges_retry_idx
    ON identity_service.branch_challenges (next_attempt_at, created_at)
    WHERE NOT used AND (NOT sent_primary OR (new_email IS NOT NULL AND NOT sent_secondary));

ALTER TABLE identity_service.branch_outbox
    ADD COLUMN IF NOT EXISTS retry_count INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS branch_outbox_retry_idx
    ON identity_service.branch_outbox (next_attempt_at, created_at)
    WHERE NOT published;
