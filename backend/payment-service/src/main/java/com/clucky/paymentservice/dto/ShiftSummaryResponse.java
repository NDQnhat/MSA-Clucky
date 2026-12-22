package com.clucky.paymentservice.dto;

import java.math.BigDecimal;
import java.time.LocalDate;

public record ShiftSummaryResponse(
    Long storeId,
    LocalDate date,
    BigDecimal totalCashCollected,
    BigDecimal totalCashChangeGiven,
    BigDecimal netCashInDrawer,
    BigDecimal totalBankReconciled,
    BigDecimal totalBankPending,
    BigDecimal totalDiscrepancy,
    long transactionCount,
    long refundedCount,
    BigDecimal refundedAmount
) {
    public ShiftSummaryResponse(
            Long storeId,
            LocalDate date,
            BigDecimal totalCashCollected,
            BigDecimal totalCashChangeGiven,
            BigDecimal netCashInDrawer,
            BigDecimal totalBankReconciled,
            BigDecimal totalBankPending,
            BigDecimal totalDiscrepancy,
            long transactionCount
    ) {
        this(storeId, date, totalCashCollected, totalCashChangeGiven, netCashInDrawer,
                totalBankReconciled, totalBankPending, totalDiscrepancy, transactionCount,
                0L, BigDecimal.ZERO);
    }
}
