package com.clucky.identityservice.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import java.nio.charset.StandardCharsets;
import java.sql.Timestamp;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

@Component
@EnableScheduling
public class BranchAccountOutbox {
    private static final Logger LOG = LoggerFactory.getLogger(BranchAccountOutbox.class);
    private final JdbcTemplate jdbc;
    private final ObjectMapper mapper;
    private final BranchAccountService accounts;
    private final KafkaTemplate<String, String> kafka;
    private final TransactionTemplate transactions;

    public BranchAccountOutbox(JdbcTemplate jdbc, ObjectMapper mapper, BranchAccountService accounts,
            KafkaTemplate<String, String> kafka, PlatformTransactionManager manager) {
        this.jdbc = jdbc; this.mapper = mapper; this.accounts = accounts; this.kafka = kafka;
        this.transactions = new TransactionTemplate(manager);
    }

    private void send(String topic, String id, String correlation, Object payload) throws Exception {
        ProducerRecord<String, String> record = new ProducerRecord<>(topic, id, mapper.writeValueAsString(payload));
        record.headers().add("X-Event-ID", id.getBytes(StandardCharsets.UTF_8));
        record.headers().add("X-Correlation-ID", correlation.getBytes(StandardCharsets.UTF_8));
        kafka.send(record).get(10, TimeUnit.SECONDS);
    }

    @Scheduled(fixedDelayString = "${clucky.branch.outbox-delay-ms:5000}")
    public void publish() {
        List<UUID> challengeIds;
        try {
            challengeIds = jdbc.queryForList(
                    "SELECT id FROM identity_service.branch_challenges WHERE NOT used AND expires_at>now() "
                            + "AND next_attempt_at<=now() "
                            + "AND (NOT sent_primary OR (new_email IS NOT NULL AND NOT sent_secondary)) "
                            + "ORDER BY next_attempt_at, created_at LIMIT 10",
                    UUID.class);
        } catch (RuntimeException failure) {
            LOG.warn("event=branch_outbox_pending stage=challenge_select");
            challengeIds = List.of();
        }
        for (UUID id : challengeIds) {
            publishChallenge(id);
        }

        List<UUID> eventIds;
        try {
            eventIds = jdbc.queryForList(
                    "SELECT event_id FROM identity_service.branch_outbox WHERE NOT published "
                            + "AND next_attempt_at<=now() "
                            + "ORDER BY next_attempt_at, created_at LIMIT 20",
                    UUID.class);
        } catch (RuntimeException failure) {
            LOG.warn("event=branch_outbox_pending stage=audit_select");
            eventIds = List.of();
        }
        for (UUID eventId : eventIds) {
            publishAudit(eventId);
        }
    }

    private void publishChallenge(UUID id) {
        try {
            transactions.executeWithoutResult(transaction -> {
                var rows = jdbc.queryForList(
                        "SELECT * FROM identity_service.branch_challenges WHERE id=? AND NOT used AND expires_at>now() "
                                + "AND next_attempt_at<=now() "
                                + "AND (NOT sent_primary OR (new_email IS NOT NULL AND NOT sent_secondary)) "
                                + "FOR UPDATE SKIP LOCKED",
                        id);
                if (rows.isEmpty()) return;
                var row = rows.getFirst();
                for (String channel : new String[] { "primary", "secondary" }) {
                    if (Boolean.TRUE.equals(row.get("sent_" + channel))
                            || ("secondary".equals(channel) && row.get("new_email") == null)) continue;
                    String eventId = id + "." + channel;
                    String recipient = row.get("primary".equals(channel) ? "recipient" : "new_email").toString();
                    var target = jdbc.queryForMap(
                            "SELECT COALESCE(login_name,email) AS login,role FROM identity_service.users WHERE id=?",
                            row.get("target_id"));
                    var variables = Map.of("otp", accounts.code(id, channel), "challengeId", id.toString(),
                            "purpose", row.get("purpose").toString(), "accountId", row.get("target_id").toString(),
                            "login", target.get("login").toString(), "role", target.get("role").toString(),
                            "expiresAt", ((Timestamp) row.get("expires_at")).toInstant().toString());
                    try {
                        send("identity.branch-email", eventId, id.toString(), Map.of("messageId", eventId, "eventId", eventId,
                                "correlationId", id.toString(), "recipient", recipient, "template", "branch-security",
                                "variables", variables));
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException("Branch email interrupted", interrupted);
                    } catch (Exception failure) {
                        throw new IllegalStateException("Branch email pending", failure);
                    }
                    jdbc.update("UPDATE identity_service.branch_challenges SET sent_" + channel + "=TRUE WHERE id=?", id);
                }
            });
        } catch (RuntimeException failure) {
            scheduleRetry("identity_service.branch_challenges", "id", id);
            LOG.warn("event=branch_outbox_pending stage=challenge id={}", id);
        }
    }

    private void publishAudit(UUID eventId) {
        try {
            transactions.executeWithoutResult(transaction -> {
                var rows = jdbc.queryForList(
                        "SELECT * FROM identity_service.branch_outbox WHERE event_id=? AND NOT published "
                                + "AND next_attempt_at<=now() FOR UPDATE SKIP LOCKED",
                        eventId);
                if (rows.isEmpty()) return;
                var row = rows.getFirst();
                try {
                    send("audit.recorded", eventId.toString(), row.get("correlation_id").toString(), Map.of(
                            "eventId", eventId.toString(), "correlationId", row.get("correlation_id"),
                            "eventType", "audit.recorded", "sourceService", "identity-service",
                            "occurredAt", ((Timestamp) row.get("created_at")).toInstant().toString(),
                            "payload", mapper.readTree(row.get("payload").toString())));
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException("Branch audit interrupted", interrupted);
                } catch (Exception failure) {
                    throw new IllegalStateException("Branch audit pending", failure);
                }
                jdbc.update("UPDATE identity_service.branch_outbox SET published=TRUE WHERE event_id=?", eventId);
            });
        } catch (RuntimeException failure) {
            scheduleRetry("identity_service.branch_outbox", "event_id", eventId);
            LOG.warn("event=branch_outbox_pending stage=audit eventId={}", eventId);
        }
    }

    private void scheduleRetry(String table, String idColumn, UUID id) {
        try {
            transactions.executeWithoutResult(tx -> jdbc.update(
                    "UPDATE " + table
                            + " SET retry_count = retry_count + 1, "
                            + "next_attempt_at = now() + (LEAST(300, 5 * POWER(2, LEAST(retry_count, 6))) * interval '1 second') "
                            + "WHERE " + idColumn + " = ?",
                    id));
        } catch (RuntimeException ignored) {
            LOG.warn("event=branch_outbox_backoff_failed table={} id={}", table, id);
        }
    }
}
