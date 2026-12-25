package com.clucky.reviewreportservice.entity;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import java.math.BigDecimal;
import java.time.Instant;
import java.time.LocalDate;

@Entity
@Table(name = "order_projection_trackers", schema = "review_report_service")
public class OrderProjectionTracker {

    @Id
    @Column(name = "order_id", nullable = false)
    private Long orderId;

    @Column(name = "order_code", length = 64)
    private String orderCode;

    @Column(name = "store_id", nullable = false)
    private Long storeId;

    @Column(name = "stat_date", nullable = false)
    private LocalDate statDate;

    @Column(name = "payment_method", length = 30)
    private String paymentMethod;

    @Column(name = "revenue_amount", nullable = false, precision = 12, scale = 0)
    private BigDecimal revenueAmount = BigDecimal.ZERO;

    @Column(name = "cod_amount", nullable = false, precision = 12, scale = 0)
    private BigDecimal codAmount = BigDecimal.ZERO;

    @Column(name = "transfer_amount", nullable = false, precision = 12, scale = 0)
    private BigDecimal transferAmount = BigDecimal.ZERO;

    @Column(name = "reconciled_transfer_amount", nullable = false, precision = 12, scale = 0)
    private BigDecimal reconciledTransferAmount = BigDecimal.ZERO;

    @Column(name = "pending_reconciliation_amount", nullable = false, precision = 12, scale = 0)
    private BigDecimal pendingReconciliationAmount = BigDecimal.ZERO;

    @Column(name = "excess_amount", nullable = false, precision = 12, scale = 0)
    private BigDecimal excessAmount = BigDecimal.ZERO;

    @Column(name = "expired_receipt_amount", nullable = false, precision = 12, scale = 0)
    private BigDecimal expiredReceiptAmount = BigDecimal.ZERO;

    @Column(name = "reconciliation_status", length = 40)
    private String reconciliationStatus;

    @Column(name = "order_completed", nullable = false)
    private boolean orderCompleted = false;

    @Column(name = "payment_confirmed", nullable = false)
    private boolean paymentConfirmed = false;

    @Column(name = "contributed", nullable = false)
    private boolean contributed = false;

    @org.hibernate.annotations.JdbcTypeCode(org.hibernate.type.SqlTypes.JSON)
    @Column(name = "pending_breakdown", columnDefinition = "jsonb")
    private com.fasterxml.jackson.databind.JsonNode pendingBreakdown;

    public com.fasterxml.jackson.databind.JsonNode getPendingBreakdown() { return pendingBreakdown; }
    public void setPendingBreakdown(com.fasterxml.jackson.databind.JsonNode value) { pendingBreakdown = value; }

    @Column(name = "items_contributed", nullable = false)
    private boolean itemsContributed = false;

    @Column(name = "cancelled_counted", nullable = false)
    private boolean cancelledCounted = false;

    @Column(name = "delivery_failed_counted", nullable = false)
    private boolean deliveryFailedCounted = false;

    @Column(name = "created_at", nullable = false)
    private Instant createdAt = Instant.now();

    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt = Instant.now();

    public OrderProjectionTracker() {
    }

    public OrderProjectionTracker(Long orderId, String orderCode, Long storeId, LocalDate statDate,
                                  String paymentMethod, BigDecimal revenueAmount, BigDecimal codAmount,
                                  BigDecimal transferAmount, boolean orderCompleted, boolean paymentConfirmed,
                                  boolean contributed) {
        this.orderId = orderId;
        this.orderCode = orderCode;
        this.storeId = storeId;
        this.statDate = statDate;
        this.paymentMethod = paymentMethod;
        this.revenueAmount = revenueAmount != null ? revenueAmount : BigDecimal.ZERO;
        this.codAmount = codAmount != null ? codAmount : BigDecimal.ZERO;
        this.transferAmount = transferAmount != null ? transferAmount : BigDecimal.ZERO;
        this.orderCompleted = orderCompleted;
        this.paymentConfirmed = paymentConfirmed;
        this.contributed = contributed;
        this.createdAt = Instant.now();
        this.updatedAt = Instant.now();
    }

    public Long getOrderId() {
        return orderId;
    }

    public void setOrderId(Long orderId) {
        this.orderId = orderId;
    }

    public String getOrderCode() {
        return orderCode;
    }

    public void setOrderCode(String orderCode) {
        this.orderCode = orderCode;
    }

    public Long getStoreId() {
        return storeId;
    }

    public void setStoreId(Long storeId) {
        this.storeId = storeId;
    }

    public LocalDate getStatDate() {
        return statDate;
    }

    public void setStatDate(LocalDate statDate) {
        this.statDate = statDate;
    }

    public String getPaymentMethod() {
        return paymentMethod;
    }

    public void setPaymentMethod(String paymentMethod) {
        this.paymentMethod = paymentMethod;
    }

    public BigDecimal getRevenueAmount() {
        return revenueAmount;
    }

    public void setRevenueAmount(BigDecimal revenueAmount) {
        this.revenueAmount = revenueAmount;
    }

    public BigDecimal getCodAmount() {
        return codAmount;
    }

    public void setCodAmount(BigDecimal codAmount) {
        this.codAmount = codAmount;
    }

    public BigDecimal getTransferAmount() {
        return transferAmount;
    }

    public void setTransferAmount(BigDecimal transferAmount) {
        this.transferAmount = transferAmount;
    }

    public BigDecimal getReconciledTransferAmount() {
        return reconciledTransferAmount;
    }

    public void setReconciledTransferAmount(BigDecimal reconciledTransferAmount) {
        this.reconciledTransferAmount = reconciledTransferAmount;
    }

    public BigDecimal getPendingReconciliationAmount() {
        return pendingReconciliationAmount;
    }

    public void setPendingReconciliationAmount(BigDecimal pendingReconciliationAmount) {
        this.pendingReconciliationAmount = pendingReconciliationAmount;
    }

    public BigDecimal getExcessAmount() {
        return excessAmount;
    }

    public void setExcessAmount(BigDecimal excessAmount) {
        this.excessAmount = excessAmount;
    }

    public BigDecimal getExpiredReceiptAmount() {
        return expiredReceiptAmount;
    }

    public void setExpiredReceiptAmount(BigDecimal expiredReceiptAmount) {
        this.expiredReceiptAmount = expiredReceiptAmount;
    }

    public String getReconciliationStatus() {
        return reconciliationStatus;
    }

    public void setReconciliationStatus(String reconciliationStatus) {
        this.reconciliationStatus = reconciliationStatus;
    }

    public boolean isOrderCompleted() {
        return orderCompleted;
    }

    public void setOrderCompleted(boolean orderCompleted) {
        this.orderCompleted = orderCompleted;
    }

    public boolean isPaymentConfirmed() {
        return paymentConfirmed;
    }

    public void setPaymentConfirmed(boolean paymentConfirmed) {
        this.paymentConfirmed = paymentConfirmed;
    }

    public boolean isContributed() {
        return contributed;
    }

    public void setContributed(boolean contributed) {
        this.contributed = contributed;
    }

    public boolean isItemsContributed() {
        return itemsContributed;
    }

    public void setItemsContributed(boolean itemsContributed) {
        this.itemsContributed = itemsContributed;
    }

    public boolean isCancelledCounted() {
        return cancelledCounted;
    }

    public void setCancelledCounted(boolean cancelledCounted) {
        this.cancelledCounted = cancelledCounted;
    }

    public boolean isDeliveryFailedCounted() {
        return deliveryFailedCounted;
    }

    public void setDeliveryFailedCounted(boolean deliveryFailedCounted) {
        this.deliveryFailedCounted = deliveryFailedCounted;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }

    public void setCreatedAt(Instant createdAt) {
        this.createdAt = createdAt;
    }

    public Instant getUpdatedAt() {
        return updatedAt;
    }

    public void setUpdatedAt(Instant updatedAt) {
        this.updatedAt = updatedAt;
    }
}
