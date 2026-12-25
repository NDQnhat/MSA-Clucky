package com.clucky.shippingservice.dto;

import com.fasterxml.jackson.databind.JsonNode;
import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.PositiveOrZero;
import jakarta.validation.constraints.Size;
import java.math.BigDecimal;
import java.time.Instant;
import java.util.List;

public final class LiveDeliveryDto {
    private LiveDeliveryDto() {}

    public record GeoPoint(double lat, double lng) {}

    public record DriverLocation(
            double lat,
            double lng,
            Double heading,
            Double speedMps,
            Double accuracyM,
            Instant updatedAt,
            boolean stale
    ) {}

    public record LocationUpdateRequest(
            @Positive Long orderId,
            @NotNull @DecimalMin("-90") @DecimalMax("90") Double lat,
            @NotNull @DecimalMin("-180") @DecimalMax("180") Double lng,
            @DecimalMin("0") @DecimalMax("360") Double heading,
            @DecimalMin("0") @DecimalMax("100") Double speedMps,
            @DecimalMin("0") @DecimalMax("5000") Double accuracyM,
            Instant clientRecordedAt
    ) {}

    public record DriverProfileRequest(
            @Size(max = 160) String fullName,
            @Size(max = 30) String phone,
            @Size(max = 30) String vehicleType,
            @Size(max = 32) String vehiclePlate
    ) {}

    public record OnlineStatusRequest(
            @NotBlank String onlineStatus,
            @DecimalMin("-90") @DecimalMax("90") Double lat,
            @DecimalMin("-180") @DecimalMax("180") Double lng
    ) {}

    public record DriverProfileResponse(
            long userId,
            long storeId,
            String fullName,
            String phone,
            String vehicleType,
            String vehiclePlate,
            String onlineStatus,
            int maxConcurrentOrders,
            int activeOrderCount,
            Instant lastSeenAt,
            DriverLocation currentLocation
    ) {}

    public record DriverSummary(
            long userId,
            long storeId,
            String fullName,
            String phone,
            String vehicleType,
            String vehiclePlate
    ) {}

    public record AvailableOrderSummary(
            long orderId,
            String orderCode,
            long storeId,
            String maskedArea,
            Double distanceKm,
            BigDecimal fee,
            BigDecimal codAmount,
            String paymentMethod,
            String paymentStatus,
            Instant readyAt
    ) {}

    public record DriverShipmentResponse(
            long orderId,
            long shipmentId,
            long storeId,
            Long shipperId,
            String status,
            String phase,
            long version,
            int attemptNumber,
            String customerName,
            String phone,
            String address,
            GeoPoint customerLocation,
            GeoPoint storeLocation,
            JsonNode routeGeometry,
            boolean routeIsFallback,
            Double distanceKm,
            BigDecimal fee,
            BigDecimal codAmount,
            String paymentMethod,
            String paymentStatus,
            ProofInfo proof,
            Instant assignedAt,
            Instant arrivedStoreAt,
            Instant pickedUpAt,
            Instant deliveredAt,
            Instant failedAt,
            String failureCode,
            String failureNote,
            Instant createdAt,
            Instant updatedAt
    ) {}

    public record ProofInfo(
            String kind,
            Instant capturedAt,
            String imageDataUrl,
            String imageUrl,
            Double distanceMeters
    ) {}

    public record CodSettlementResponse(
            long id,
            long orderId,
            long shipmentId,
            long storeId,
            long shipperId,
            String shipperName,
            BigDecimal expectedAmount,
            BigDecimal collectedAmount,
            BigDecimal remittedAmount,
            BigDecimal varianceAmount,
            String status,
            String note,
            Instant collectedAt,
            Instant remittedAt,
            Long verifiedBy
    ) {}

    public record LiveTrackingResponse(
            long orderId,
            long shipmentId,
            long storeId,
            String status,
            String phase,
            String deliveryMode,
            String simulationMode,
            long version,
            Instant serverNow,
            int attemptNumber,
            int maxAttempts,
            Instant assignedAt,
            Instant arrivedStoreAt,
            Instant pickedUpAt,
            Instant deliveryStartedAt,
            Instant deliveryDueAt,
            Instant completedAt,
            Instant failedAt,
            Instant returnedAt,
            String failureCode,
            String failureNote,
            String resolution,
            JsonNode routeGeometry,
            boolean routeIsFallback,
            ProofInfo proof,
            String customerName,
            String phone,
            String address,
            GeoPoint storeLocation,
            GeoPoint customerLocation,
            DriverSummary driver,
            DriverLocation currentLocation,
            BigDecimal codAmount,
            BigDecimal fee,
            String paymentMethod,
            String originalPaymentStatus,
            String merchantPaymentStatus,
            String customerCollectionStatus,
            BigDecimal customerCollectionExpectedAmount,
            CodSettlementResponse codSettlement,
            String routeError
    ) {}

    public record GeoActionRequest(
            @DecimalMin("-90") @DecimalMax("90") Double lat,
            @DecimalMin("-180") @DecimalMax("180") Double lng,
            Long version,
            Integer attemptNumber,
            @Size(max = 160) String idempotencyKey
    ) {}

    public record DeliverRequest(
            @PositiveOrZero BigDecimal codCollectedAmount,
            @DecimalMin("-90") @DecimalMax("90") Double lat,
            @DecimalMin("-180") @DecimalMax("180") Double lng,
            Long version,
            Integer attemptNumber,
            @Size(max = 160) String idempotencyKey
    ) {}

    public record FailRequest(
            @NotBlank @Size(max = 48) String reasonCode,
            @Size(max = 1000) String note,
            @DecimalMin("-90") @DecimalMax("90") Double lat,
            @DecimalMin("-180") @DecimalMax("180") Double lng,
            Long version,
            Integer attemptNumber,
            @Size(max = 160) String idempotencyKey
    ) {}

    public record NoteRequest(
            @Size(max = 1000) String note,
            Long version,
            Integer attemptNumber,
            @Size(max = 160) String idempotencyKey
    ) {}

    public record AssignDriverRequest(
            @NotNull @Positive Long shipperId,
            @Size(max = 160) String fullName,
            @Size(max = 30) String phone,
            Long version,
            @Size(max = 160) String idempotencyKey
    ) {}

    public record RemitCodRequest(
            @NotNull @PositiveOrZero BigDecimal remittedAmount,
            @Size(max = 1000) String note,
            @Size(max = 160) String idempotencyKey
    ) {}

    public record BranchDriversResponse(
            Long storeId,
            List<DriverProfileResponse> drivers
    ) {}

    public record CodSummaryResponse(
            BigDecimal totalPendingAmount,
            BigDecimal totalRemittedAmount,
            int pendingCount,
            List<CodSettlementResponse> items
    ) {}

    public record LocationUpdateResult(
            boolean accepted,
            String reason,
            DriverLocation location
    ) {}

    public record ProofUploadResponse(
            long orderId,
            String imageUrl,
            String publicId,
            Instant capturedAt,
            Double distanceMeters
    ) {}
}
