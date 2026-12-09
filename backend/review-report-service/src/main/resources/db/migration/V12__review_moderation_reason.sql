ALTER TABLE review_report_service.reviews
    ADD COLUMN IF NOT EXISTS moderation_reason VARCHAR(500);
