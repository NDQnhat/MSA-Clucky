package com.clucky.paymentservice.controller;

import com.clucky.paymentservice.dto.EligibleRefundQueryResponse;
import com.clucky.paymentservice.dto.ReserveRefundRequest;
import com.clucky.paymentservice.dto.ReserveRefundResponse;
import com.clucky.paymentservice.service.PaymentRefundService;
import org.springframework.jdbc.core.JdbcTemplate;
import jakarta.validation.Valid;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.math.BigDecimal;

@RestController
@RequestMapping("/api/payments/internal")
public class InternalPaymentController {

    private final PaymentRefundService refundService;
    private final JdbcTemplate jdbc;

    public InternalPaymentController(PaymentRefundService refundService, JdbcTemplate jdbc) {
        this.refundService = refundService;
        this.jdbc = jdbc;
    }

    @GetMapping("/orders/{orderId}/counter-activity")
    public java.util.Map<String, Boolean> counterActivity(@PathVariable Long orderId) {
        Boolean exists = jdbc.queryForObject("""
                SELECT EXISTS(SELECT 1 FROM payment_service.payments WHERE order_id=?)
                    OR EXISTS(SELECT 1 FROM payment_service.collections WHERE order_id=? AND status IN ('PENDING','ACCEPTED'))
                    OR EXISTS(SELECT 1 FROM payment_service.counter_payment_receipts WHERE order_id=? AND status<>'VOIDED')
                """, Boolean.class, orderId, orderId, orderId);
        Boolean hasFundedOrActive = jdbc.queryForObject("""
                SELECT EXISTS(SELECT 1 FROM payment_service.payments WHERE order_id=?
                        AND (status IN ('PAID','COLLECTED','REFUNDED') OR received_amount > 0 OR (live_payment AND expires_at > now())))
                    OR EXISTS(SELECT 1 FROM payment_service.collections WHERE order_id=? AND status IN ('PENDING','ACCEPTED'))
                    OR EXISTS(SELECT 1 FROM payment_service.counter_payment_receipts WHERE order_id=? AND status<>'VOIDED')
                    OR EXISTS(SELECT 1 FROM payment_service.bank_transactions bt
                        JOIN payment_service.payments p ON p.id=bt.payment_id
                        WHERE p.order_id=? AND bt.transfer_direction='in')
                """, Boolean.class, orderId, orderId, orderId, orderId);
        boolean started = Boolean.TRUE.equals(exists);
        boolean resettable = started && !Boolean.TRUE.equals(hasFundedOrActive);
        return java.util.Map.of("started", started, "resettable", resettable);
    }

    @GetMapping("/orders/{orderId}/eligible-refund")
    public ResponseEntity<EligibleRefundQueryResponse> getEligibleRefund(
            @PathVariable Long orderId,
            @RequestParam(required = false) BigDecimal orderAmount) {
        return ResponseEntity.ok(refundService.getEligibleRefund(orderId, orderAmount));
    }

    @PostMapping("/refund-reservations")
    public ResponseEntity<ReserveRefundResponse> reserveRefund(@Valid @RequestBody ReserveRefundRequest request) {
        return ResponseEntity.ok(refundService.reserveRefund(request));
    }

    @GetMapping("/refund-reservations/{refundRequestId}")
    public ReserveRefundResponse reservation(@PathVariable Long refundRequestId) {
        return refundService.reservation(refundRequestId);
    }

    @PutMapping("/refund-reservations/{refundRequestId}/confirm")
    public ResponseEntity<Void> confirmRefund(@PathVariable Long refundRequestId,
            @Valid @RequestBody com.clucky.paymentservice.dto.ConfirmRefundRequest request) {
        refundService.confirmRefund(refundRequestId, request);
        return ResponseEntity.noContent().build();
    }

    @PutMapping("/refund-reservations/{refundRequestId}/release")
    public ResponseEntity<Void> releaseRefund(@PathVariable Long refundRequestId) {
        refundService.releaseRefund(refundRequestId);
        return ResponseEntity.noContent().build();
    }
}
