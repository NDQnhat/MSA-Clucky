package com.clucky.shippingservice.controller;

import com.clucky.shippingservice.dto.LiveDeliveryDto.*;
import com.clucky.shippingservice.service.LiveDeliveryService;
import com.clucky.shippingservice.service.LiveLocationService;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Positive;
import org.springframework.http.MediaType;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/** Live tracking snapshot, SSE stream, dispatch management, and COD settlement endpoints. */
@RestController
@RequestMapping("/api/shipping")
@Validated
public class LiveTrackingController {
    private final LiveDeliveryService delivery;
    private final LiveLocationService locations;

    public LiveTrackingController(LiveDeliveryService delivery, LiveLocationService locations) {
        this.delivery = delivery;
        this.locations = locations;
    }

    @GetMapping("/shipments/{orderId}/tracking")
    @PreAuthorize("hasAnyRole('CUSTOMER','STAFF','STORE_MANAGER','ADMIN','SHIPPER')")
    public LiveTrackingResponse tracking(@PathVariable @Positive long orderId) {
        return delivery.tracking(orderId);
    }

    @GetMapping(value = "/shipments/{orderId}/tracking/stream", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    @PreAuthorize("hasAnyRole('CUSTOMER','STAFF','STORE_MANAGER','ADMIN','SHIPPER')")
    public SseEmitter stream(@PathVariable @Positive long orderId) {
        LiveTrackingResponse snapshot = delivery.tracking(orderId);
        return locations.subscribe(orderId, snapshot);
    }

    @GetMapping("/drivers/branch")
    @PreAuthorize("hasAnyRole('STAFF','STORE_MANAGER','ADMIN')")
    public BranchDriversResponse branchDrivers(@RequestParam(required = false) @Positive Long storeId) {
        return delivery.listBranchDrivers(storeId);
    }

    @PostMapping("/shipments/{orderId}/assign")
    @PreAuthorize("hasAnyRole('STORE_MANAGER','ADMIN')")
    public DriverShipmentResponse assign(
            @PathVariable @Positive long orderId,
            @Valid @RequestBody AssignDriverRequest request,
            @RequestHeader(name = "Idempotency-Key", required = false) String key) {
        AssignDriverRequest effective = new AssignDriverRequest(
                request.shipperId(), request.fullName(), request.phone(), request.version(),
                request.idempotencyKey() == null ? key : request.idempotencyKey());
        return delivery.assignByManager(orderId, effective);
    }

    @PostMapping("/shipments/{orderId}/return")
    @PreAuthorize("hasAnyRole('STAFF','STORE_MANAGER','ADMIN')")
    public LiveTrackingResponse confirmReturn(
            @PathVariable @Positive long orderId,
            @Valid @RequestBody(required = false) NoteRequest request,
            @RequestHeader(name = "Idempotency-Key", required = false) String key) {
        return delivery.confirmReturn(orderId, withKey(request, key));
    }

    @PostMapping("/shipments/{orderId}/retry")
    @PreAuthorize("hasAnyRole('STORE_MANAGER','ADMIN')")
    public LiveTrackingResponse retry(
            @PathVariable @Positive long orderId,
            @Valid @RequestBody(required = false) NoteRequest request,
            @RequestHeader(name = "Idempotency-Key", required = false) String key) {
        return delivery.retryDelivery(orderId, withKey(request, key));
    }

    @PostMapping("/shipments/{orderId}/close")
    @PreAuthorize("hasAnyRole('STORE_MANAGER','ADMIN')")
    public LiveTrackingResponse close(
            @PathVariable @Positive long orderId,
            @Valid @RequestBody NoteRequest request,
            @RequestHeader(name = "Idempotency-Key", required = false) String key) {
        return delivery.closeUndeliverable(orderId, withKey(request, key));
    }

    @GetMapping("/cod-settlements")
    @PreAuthorize("hasAnyRole('STAFF','STORE_MANAGER','ADMIN')")
    public CodSummaryResponse codSettlements(
            @RequestParam(required = false) @Positive Long storeId,
            @RequestParam(required = false) String status) {
        return delivery.listCodSettlements(storeId, status);
    }

    @PostMapping("/cod-settlements/{orderId}/remit")
    @PreAuthorize("hasAnyRole('STAFF','STORE_MANAGER','ADMIN')")
    public CodSettlementResponse remitCod(
            @PathVariable @Positive long orderId,
            @Valid @RequestBody RemitCodRequest request,
            @RequestHeader(name = "Idempotency-Key", required = false) String key) {
        RemitCodRequest effective = new RemitCodRequest(
                request.remittedAmount(), request.note(),
                request.idempotencyKey() == null ? key : request.idempotencyKey());
        return delivery.remitCod(orderId, effective);
    }

    private static NoteRequest withKey(NoteRequest req, String key) {
        if (req == null) return new NoteRequest(null, null, null, key);
        return new NoteRequest(req.note(), req.version(), req.attemptNumber(),
                req.idempotencyKey() == null ? key : req.idempotencyKey());
    }
}
