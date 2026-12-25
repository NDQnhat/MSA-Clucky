package com.clucky.shippingservice.controller;

import com.clucky.shippingservice.config.CurrentActor;
import com.clucky.shippingservice.dto.LiveDeliveryDto.*;
import com.clucky.shippingservice.service.LiveDeliveryService;
import com.clucky.shippingservice.service.LiveLocationService;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Positive;
import java.util.List;
import org.springframework.http.MediaType;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.validation.annotation.Validated;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RequestPart;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.multipart.MultipartFile;

@RestController
@RequestMapping("/api/shipping/driver")
@PreAuthorize("hasRole('SHIPPER')")
@Validated
public class DriverDeliveryController {
    private final LiveDeliveryService delivery;
    private final LiveLocationService locations;

    public DriverDeliveryController(LiveDeliveryService delivery, LiveLocationService locations) {
        this.delivery = delivery;
        this.locations = locations;
    }

    @GetMapping("/profile")
    public DriverProfileResponse profile() {
        return delivery.getOrCreateMyProfile();
    }

    @PutMapping("/profile")
    public DriverProfileResponse updateProfile(@Valid @RequestBody DriverProfileRequest request) {
        return delivery.updateMyProfile(request);
    }

    @PostMapping("/status")
    public DriverProfileResponse setStatus(@Valid @RequestBody OnlineStatusRequest request) {
        return delivery.setOnlineStatus(request);
    }

    @GetMapping("/orders/available")
    public List<AvailableOrderSummary> availableOrders() {
        return delivery.listAvailableOrders();
    }

    @GetMapping("/shipments/active")
    public List<DriverShipmentResponse> activeShipments() {
        return delivery.listMyActiveShipments();
    }

    @GetMapping("/shipments/history")
    public List<DriverShipmentResponse> history(@RequestParam(defaultValue = "30") int limit) {
        return delivery.listMyHistory(limit);
    }

    @GetMapping("/shipments/{orderId}")
    public DriverShipmentResponse getShipment(@PathVariable @Positive long orderId) {
        return delivery.getMyShipment(orderId);
    }

    @PostMapping("/shipments/{orderId}/accept")
    public DriverShipmentResponse accept(
            @PathVariable @Positive long orderId,
            @RequestHeader(name = "Idempotency-Key", required = false) String key) {
        return delivery.accept(orderId, key);
    }

    @PostMapping("/shipments/{orderId}/arrived-store")
    public DriverShipmentResponse arrivedStore(
            @PathVariable @Positive long orderId,
            @Valid @RequestBody(required = false) GeoActionRequest request,
            @RequestHeader(name = "Idempotency-Key", required = false) String key) {
        return delivery.arrivedStore(orderId, withKey(request, key));
    }

    @PostMapping("/shipments/{orderId}/pickup")
    public DriverShipmentResponse pickup(
            @PathVariable @Positive long orderId,
            @Valid @RequestBody(required = false) GeoActionRequest request,
            @RequestHeader(name = "Idempotency-Key", required = false) String key) {
        return delivery.pickup(orderId, withKey(request, key));
    }

    @PostMapping(value = "/shipments/{orderId}/proof", consumes = MediaType.MULTIPART_FORM_DATA_VALUE)
    public ProofUploadResponse uploadProof(
            @PathVariable @Positive long orderId,
            @RequestPart("file") MultipartFile file,
            @RequestParam(required = false) Double lat,
            @RequestParam(required = false) Double lng) {
        return delivery.uploadProof(orderId, file, lat, lng);
    }

    @PostMapping("/shipments/{orderId}/deliver")
    public DriverShipmentResponse deliver(
            @PathVariable @Positive long orderId,
            @Valid @RequestBody(required = false) DeliverRequest request,
            @RequestHeader(name = "Idempotency-Key", required = false) String key) {
        DeliverRequest effective = request == null
                ? new DeliverRequest(null, null, null, null, null, key)
                : new DeliverRequest(request.codCollectedAmount(), request.lat(), request.lng(),
                        request.version(), request.attemptNumber(),
                        request.idempotencyKey() == null ? key : request.idempotencyKey());
        return delivery.deliver(orderId, effective);
    }

    @PostMapping("/shipments/{orderId}/fail")
    public DriverShipmentResponse fail(
            @PathVariable @Positive long orderId,
            @Valid @RequestBody FailRequest request,
            @RequestHeader(name = "Idempotency-Key", required = false) String key) {
        FailRequest effective = new FailRequest(request.reasonCode(), request.note(),
                request.lat(), request.lng(), request.version(), request.attemptNumber(),
                request.idempotencyKey() == null ? key : request.idempotencyKey());
        return delivery.failByDriver(orderId, effective);
    }

    @PostMapping("/location")
    public LocationUpdateResult updateLocation(@Valid @RequestBody LocationUpdateRequest request) {
        CurrentActor actor = CurrentActor.require();
        return locations.recordDriverLocation(actor.userId(), actor.storeId(), request);
    }

    @GetMapping("/cod-settlements")
    public CodSummaryResponse myCodSettlements() {
        return delivery.listMyCodSettlements();
    }

    private static GeoActionRequest withKey(GeoActionRequest req, String key) {
        if (req == null) return new GeoActionRequest(null, null, null, null, key);
        return new GeoActionRequest(req.lat(), req.lng(), req.version(), req.attemptNumber(),
                req.idempotencyKey() == null ? key : req.idempotencyKey());
    }
}
