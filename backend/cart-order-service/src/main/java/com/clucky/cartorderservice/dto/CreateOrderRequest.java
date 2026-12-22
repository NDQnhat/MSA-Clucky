package com.clucky.cartorderservice.dto;

import com.clucky.cartorderservice.cart.CartItemDto;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.PositiveOrZero;
import jakarta.validation.constraints.Size;
import java.time.Instant;
import java.util.List;

public record CreateOrderRequest(
        @NotNull(message = "storeId is required") @Positive Long storeId,
        @NotBlank(message = "type is required") @Size(max = 32) String type,
        @NotBlank(message = "receiverName is required") @Size(max = 160) String receiverName,
        @NotBlank(message = "receiverPhone is required") @Size(max = 32) String receiverPhone,
        @Size(max = 500) String deliveryAddress,
        @Size(max = 1000) String note,
        @NotBlank(message = "paymentMethod is required") @Size(max = 32) String paymentMethod,
        @Size(max = 80) String voucherCode,
        @PositiveOrZero @Max(1_000_000) Integer pointsUsed,
        Instant scheduledAt,
        @Size(max = 50) @Valid List<CartItemDto> items,
        @jakarta.validation.constraints.DecimalMin("-90") @jakarta.validation.constraints.DecimalMax("90") Double latitude,
        @jakarta.validation.constraints.DecimalMin("-180") @jakarta.validation.constraints.DecimalMax("180") Double longitude,
        @jakarta.validation.constraints.DecimalMin("0") @jakarta.validation.constraints.Digits(integer = 12, fraction = 0) java.math.BigDecimal expectedTotal,
        java.util.UUID voucherInstanceId
) {
    public CreateOrderRequest(Long storeId, String type, String receiverName, String receiverPhone, String deliveryAddress,
            String note, String paymentMethod, String voucherCode, Integer pointsUsed, Instant scheduledAt,
            List<CartItemDto> items, Double latitude, Double longitude, java.math.BigDecimal expectedTotal) {
        this(storeId, type, receiverName, receiverPhone, deliveryAddress, note, paymentMethod, voucherCode, pointsUsed,
                scheduledAt, items, latitude, longitude, expectedTotal, null);
    }
    @jakarta.validation.constraints.AssertTrue
    public boolean isCoordinatePairValid() {
        return (latitude == null && longitude == null) || (latitude != null && longitude != null
                && Double.isFinite(latitude) && Double.isFinite(longitude));
    }
}
