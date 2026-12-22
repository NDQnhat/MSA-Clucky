package com.clucky.cartorderservice.repository;

import com.clucky.cartorderservice.entity.OutboxEvent;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

import java.util.List;
import java.util.Optional;

public interface OutboxEventRepository extends JpaRepository<OutboxEvent, Long> {
    List<OutboxEvent> findTop50ByStatusOrderByCreatedAtAsc(String status);
    Optional<OutboxEvent> findByEventId(String eventId);

    @Query(value = """
            SELECT id FROM order_service.outbox_events
            WHERE status = 'PENDING' AND next_attempt_at <= now()
            ORDER BY next_attempt_at ASC, created_at ASC
            LIMIT 50
            """, nativeQuery = true)
    List<Long> findDuePendingIds();

    @Query(value = """
            SELECT * FROM order_service.outbox_events
            WHERE id = :id AND status = 'PENDING' AND next_attempt_at <= now()
            FOR UPDATE SKIP LOCKED
            """, nativeQuery = true)
    Optional<OutboxEvent> findByIdForUpdateSkipLocked(@Param("id") Long id);
}
