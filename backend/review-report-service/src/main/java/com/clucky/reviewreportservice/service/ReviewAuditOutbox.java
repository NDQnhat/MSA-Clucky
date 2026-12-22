package com.clucky.reviewreportservice.service;

import com.clucky.reviewreportservice.config.CurrentActor;
import com.clucky.reviewreportservice.dto.DomainEvent;
import com.clucky.reviewreportservice.exception.ApiException;
import com.clucky.reviewreportservice.exception.ErrorCode;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.MDC;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;
import java.util.Map;
import java.util.UUID;

@Component
public class ReviewAuditOutbox {
    private final JdbcTemplate jdbc;
    private final ObjectMapper mapper;

    public ReviewAuditOutbox(JdbcTemplate jdbc, ObjectMapper mapper) {
        this.jdbc = jdbc;
        this.mapper = mapper;
    }

    @Transactional(propagation = Propagation.MANDATORY)
    public void record(CurrentActor actor, Long storeId, String action, Long reviewId,
            Map<String, Object> before, Map<String, Object> after) {
        String eventId = UUID.randomUUID().toString();
        String correlationId = MDC.get("correlationId");
        if (correlationId == null || !correlationId.matches("[A-Za-z0-9._-]{1,128}")) {
            correlationId = UUID.randomUUID().toString();
        }
        Map<String, Object> detail = new java.util.LinkedHashMap<>();
        detail.put("before", before);
        detail.put("after", after);
        Map<String, Object> payloadMap = new java.util.LinkedHashMap<>();
        payloadMap.put("actorId", actor.userId());
        payloadMap.put("actorRole", actor.role().name());
        payloadMap.put("storeId", storeId);
        payloadMap.put("action", action);
        payloadMap.put("targetType", "REVIEW");
        payloadMap.put("targetId", reviewId);
        payloadMap.put("detail", detail);
        var payload = mapper.valueToTree(payloadMap);
        DomainEvent event = new DomainEvent(eventId, correlationId, "audit.recorded",
                "review-report-service", Instant.now(), payload);
        try {
            jdbc.update("INSERT INTO review_report_service.audit_outbox (event_id, event) VALUES (?, CAST(? AS jsonb))",
                    eventId, mapper.writeValueAsString(event));
        } catch (JsonProcessingException failure) {
            throw new ApiException(ErrorCode.INTERNAL_ERROR);
        }
    }
}
