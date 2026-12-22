package com.clucky.shippingservice.service;

import com.clucky.shippingservice.config.AccessGuard;
import com.clucky.shippingservice.controller.MockDeliveryController;
import com.clucky.shippingservice.dto.DomainEvent;
import com.clucky.shippingservice.mapper.EventMapper;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.SimpleTransactionStatus;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

class MockDeliveryEngineTest {
    private final JdbcTemplate jdbc = mock(JdbcTemplate.class);
    private final ObjectMapper json = new ObjectMapper().findAndRegisterModules();
    private final EventMapper events = mock(EventMapper.class);
    private final MockRouteProvider routes = mock(MockRouteProvider.class);
    private final AccessGuard access = new AccessGuard();
    @SuppressWarnings("unchecked")
    private final KafkaTemplate<String, String> kafka = mock(KafkaTemplate.class);
    private final PlatformTransactionManager txManager = mock(PlatformTransactionManager.class);
    private MockDeliveryEngine engine;

    @BeforeEach
    void setup() {
        when(txManager.getTransaction(any())).thenReturn(new SimpleTransactionStatus());
        engine = new MockDeliveryEngine(jdbc, json, events, routes, access, kafka,
                txManager, true, new BigDecimal("100000000000"), 2);
    }

    @Test
    void mockControllerIsGatedByEnabledProperty() {
        ConditionalOnProperty annotation = MockDeliveryController.class.getAnnotation(ConditionalOnProperty.class);
        assertNotNull(annotation);
        assertArrayEquals(new String[]{"clucky.shipping.mock.enabled"}, annotation.name());
        assertEquals("true", annotation.havingValue());
    }

    @Test
    void cancelledOrderClosesActiveAttemptRefundsAdvanceAndNeverAdvancesToDelivered() {
        ObjectNode payload = json.createObjectNode()
                .put("orderId", 42L)
                .put("type", "DELIVERY")
                .put("status", "CANCELLED");
        DomainEvent cancelled = new DomainEvent("evt-cancel-1", "trace-1", "order.cancelled",
                "cart-order-service", Instant.parse("2026-12-22T00:00:00Z"), payload);

        when(jdbc.queryForList(startsWith("SELECT id,status FROM shipping_service.shipments"), eq(42L)))
                .thenReturn(List.of(Map.of("id", 7L, "status", "SHIPPING")));
        when(jdbc.queryForList(contains("phase IN ('WAITING_RIDER','WALLET_BLOCKED','SHIPPING')"), eq(42L)))
                .thenReturn(List.of(Map.of("attempt_number", 1)));
        when(jdbc.queryForObject(contains("operation=?"), eq(Boolean.class), eq(42L), eq(1), eq("DEBIT_ADVANCE")))
                .thenReturn(true);
        when(jdbc.queryForObject(contains("operation=?"), eq(Boolean.class), eq(42L), eq(1), eq("CREDIT_RETURN")))
                .thenReturn(false);
        when(jdbc.queryForObject(contains("pg_advisory_xact_lock"), any(RowMapper.class)))
                .thenReturn(null);
        when(jdbc.queryForObject(contains("COALESCE(SUM(amount),0)"), eq(BigDecimal.class),
                eq(42L), eq(1), eq("DEBIT_ADVANCE")))
                .thenReturn(new BigDecimal("150000"));

        engine.acceptOrderStatus(cancelled);

        verify(jdbc).update(contains("VALUES (?,?,'CREDIT_RETURN',?)"),
                eq(42L), eq(1), eq(new BigDecimal("150000")));
        verify(jdbc).update(contains("SET phase=?,resolved_at=clock_timestamp(),resolution_note=?"),
                eq("CANCELLED"), eq("ORDER_CANCELLED"), eq(42L), eq(1));
        verify(jdbc).update(contains("SET status='CANCELLED'"), eq(42L));

        // Even if a stale candidate is returned for a CANCELLED shipment, advance() must abort before DELIVERED.
        clearInvocations(jdbc);
        when(jdbc.queryForList(contains("s.status NOT IN ('CANCELLED','FAILED','DELIVERED')")))
                .thenReturn(List.of(Map.of("order_id", 42L, "attempt_number", 1)));
        when(jdbc.queryForList(contains("FROM shipping_service.shipments WHERE order_id=? FOR UPDATE"), eq(42L)))
                .thenReturn(List.of(Map.of("id", 7L, "order_id", 42L, "status", "CANCELLED")));

        engine.reconcileDeadlines();

        verify(jdbc, never()).update(contains("phase='DELIVERED'"), any(), any());
        verify(jdbc, never()).update(contains("mock_delivery_outbox"), any(), any(), any());
    }

    @Test
    void deliveryFailedClosesActiveAttemptAndRefundsAdvanceWithoutCancellingShipment() {
        ObjectNode payload = json.createObjectNode()
                .put("orderId", 55L)
                .put("type", "DELIVERY")
                .put("status", "DELIVERY_FAILED");
        DomainEvent failed = new DomainEvent("evt-fail-1", "trace-2", "order.status-changed",
                "cart-order-service", Instant.parse("2026-12-22T00:00:00Z"), payload);

        when(jdbc.queryForList(startsWith("SELECT id,status FROM shipping_service.shipments"), eq(55L)))
                .thenReturn(List.of(Map.of("id", 9L, "status", "SHIPPING")));
        when(jdbc.queryForList(contains("phase IN ('WAITING_RIDER','WALLET_BLOCKED','SHIPPING')"), eq(55L)))
                .thenReturn(List.of(Map.of("attempt_number", 2)));
        when(jdbc.queryForObject(contains("operation=?"), eq(Boolean.class), eq(55L), eq(2), eq("DEBIT_ADVANCE")))
                .thenReturn(true);
        when(jdbc.queryForObject(contains("operation=?"), eq(Boolean.class), eq(55L), eq(2), eq("CREDIT_RETURN")))
                .thenReturn(false);
        when(jdbc.queryForObject(contains("pg_advisory_xact_lock"), any(RowMapper.class)))
                .thenReturn(null);
        when(jdbc.queryForObject(contains("COALESCE(SUM(amount),0)"), eq(BigDecimal.class),
                eq(55L), eq(2), eq("DEBIT_ADVANCE")))
                .thenReturn(new BigDecimal("90000"));

        engine.acceptOrderStatus(failed);

        verify(jdbc).update(contains("VALUES (?,?,'CREDIT_RETURN',?)"),
                eq(55L), eq(2), eq(new BigDecimal("90000")));
        verify(jdbc).update(contains("SET phase=?,resolved_at=clock_timestamp(),resolution_note=?"),
                eq("CLOSED"), eq("ORDER_DELIVERY_FAILED"), eq(55L), eq(2));
        verify(jdbc, never()).update(contains("SET status='CANCELLED'"), any(Object[].class));
    }

    @Test
    void reconcileDeadlinesIsolatesRowFailuresAndContinuesToNextRow() {
        when(jdbc.queryForList(contains("s.status NOT IN ('CANCELLED','FAILED','DELIVERED')")))
                .thenReturn(List.of(
                        Map.of("order_id", 101L, "attempt_number", 1),
                        Map.of("order_id", 102L, "attempt_number", 1)
                ));
        when(jdbc.queryForList(contains("FROM shipping_service.shipments WHERE order_id=? FOR UPDATE"), eq(101L)))
                .thenThrow(new IllegalStateException("row locked or corrupted"));
        when(jdbc.queryForList(contains("FROM shipping_service.shipments WHERE order_id=? FOR UPDATE"), eq(102L)))
                .thenReturn(List.of(Map.of("id", 12L, "order_id", 102L, "status", "DELIVERED")));

        assertDoesNotThrow(() -> engine.reconcileDeadlines());

        verify(jdbc).queryForList(contains("FROM shipping_service.shipments WHERE order_id=? FOR UPDATE"), eq(101L));
        verify(jdbc).queryForList(contains("FROM shipping_service.shipments WHERE order_id=? FOR UPDATE"), eq(102L));
    }

    @Test
    void publishOutboxUsesForUpdateSkipLocked() {
        when(jdbc.queryForList(contains("FOR UPDATE SKIP LOCKED"))).thenReturn(List.of());
        engine.publishOutbox();
        verify(jdbc).queryForList(contains("FOR UPDATE SKIP LOCKED"));
    }
}
