package com.clucky.shippingservice.service;

import com.clucky.shippingservice.config.AccessGuard;
import com.clucky.shippingservice.config.CurrentActor;
import com.clucky.shippingservice.dto.DomainEvent;
import com.clucky.shippingservice.dto.LiveDeliveryDto.*;
import com.clucky.shippingservice.dto.Role;
import com.clucky.shippingservice.exception.ApiException;
import com.clucky.shippingservice.exception.ErrorCode;
import com.clucky.shippingservice.mapper.EventMapper;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.cloud.client.discovery.DiscoveryClient;
import org.springframework.http.HttpHeaders;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.client.RestClient;
import org.springframework.web.multipart.MultipartFile;

/** Live branch-scoped driver delivery engine (no escrow wallet, no mock timers). */
@Service
public class LiveDeliveryService {
    private static final Logger LOG = LoggerFactory.getLogger(LiveDeliveryService.class);
    private static final String SHIPMENT = "shipping_service.shipments";
    private static final String READY = "shipping_service.live_ready_orders";
    private static final String ATTEMPTS = "shipping_service.delivery_attempts";
    private static final String PROFILES = "shipping_service.shipper_profiles";
    private static final String SETTLEMENTS = "shipping_service.cod_settlements";
    private static final String OUTBOX = "shipping_service.shipping_event_outbox";
    private static final Set<String> FAILURE_CODES = Set.of(
            "CUSTOMER_UNREACHABLE", "CUSTOMER_ABSENT", "WRONG_ADDRESS",
            "ACCESS_BLOCKED", "CUSTOMER_REFUSED", "DAMAGED_ITEMS",
            "RIDER_INCIDENT", "OTHER");
    private static final Set<String> VEHICLE_TYPES = Set.of("MOTORBIKE", "BICYCLE", "CAR", "EV_BIKE");
    private static final Set<String> ONLINE_STATUSES = Set.of("OFFLINE", "AVAILABLE", "BUSY");

    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final EventMapper events;
    private final MapboxRouteProvider routes;
    private final PodMediaService podMedia;
    private final LiveLocationService locations;
    private final AccessGuard access;
    private final KafkaTemplate<String, String> kafka;
    private final DiscoveryClient discovery;
    private final RestClient restClient;
    private final TransactionTemplate transactions;
    private final int maxAttempts;

    public LiveDeliveryService(
            JdbcTemplate jdbc,
            ObjectMapper json,
            EventMapper events,
            MapboxRouteProvider routes,
            PodMediaService podMedia,
            LiveLocationService locations,
            AccessGuard access,
            KafkaTemplate<String, String> kafka,
            DiscoveryClient discovery,
            RestClient.Builder restClientBuilder,
            PlatformTransactionManager txManager,
            @Value("${clucky.shipping.max-attempts:3}") int maxAttempts) {
        this.jdbc = jdbc;
        this.json = json;
        this.events = events;
        this.routes = routes;
        this.podMedia = podMedia;
        this.locations = locations;
        this.access = access;
        this.kafka = kafka;
        this.discovery = discovery;
        this.restClient = restClientBuilder.build();
        this.transactions = new TransactionTemplate(txManager);
        this.maxAttempts = Math.max(1, Math.min(maxAttempts, 5));
    }

    // ------------------------------------------------------------------
    // Kafka consumer ingestion (order.status-changed / order.cancelled)
    // ------------------------------------------------------------------
    @Transactional
    public void acceptOrderStatus(DomainEvent event) {
        if (!"cart-order-service".equals(event.sourceService())
                || !Set.of("order.status-changed", "order.cancelled").contains(event.eventType())) {
            throw new IllegalArgumentException("Invalid order status event source");
        }
        JsonNode payload = event.payload();
        if (!"DELIVERY".equalsIgnoreCase(payload.path("type").asText())) return;
        String status = "order.cancelled".equals(event.eventType())
                ? "CANCELLED" : payload.path("status").asText().toUpperCase();
        long orderId = requiredPositiveLong(payload, "orderId");

        if ("READY".equals(status)) {
            long storeId = requiredPositiveLong(payload, "storeId");
            String method = payload.path("paymentMethod").asText("UNKNOWN");
            String paymentStatus = payload.path("paymentStatus").asText("PENDING");
            BigDecimal total = requiredMoney(payload, "totalAmount");
            BigDecimal shippingFee = payload.hasNonNull("shippingFee")
                    ? requiredMoney(payload, "shippingFee") : BigDecimal.ZERO;
            String orderCode = payload.path("orderCode").isTextual() ? payload.path("orderCode").asText() : null;
            boolean freeOrder = "COLLECTED".equals(paymentStatus) && total.signum() == 0;
            if (!("COD".equals(method) && "PENDING".equals(paymentStatus))
                    && !("BANK_TRANSFER".equals(method) && "PAID".equals(paymentStatus))
                    && !freeOrder) {
                throw new IllegalArgumentException("READY delivery has invalid payment snapshot");
            }
            jdbc.update("INSERT INTO " + READY
                    + " (order_id,order_code,store_id,payment_method,payment_status,shipping_fee,total_amount,event_id,ready_at) "
                    + "VALUES (?,?,?,?,?,?,?,?,clock_timestamp()) "
                    + "ON CONFLICT (order_id) DO UPDATE SET "
                    + "payment_method=EXCLUDED.payment_method, payment_status=EXCLUDED.payment_status, "
                    + "order_code=COALESCE(EXCLUDED.order_code, " + READY + ".order_code)",
                    orderId, orderCode, storeId, freeOrder ? "COD" : method, paymentStatus,
                    shippingFee, total, event.eventId());
            jdbc.update("UPDATE " + SHIPMENT + " SET ready_at=COALESCE(ready_at, clock_timestamp()), "
                    + "delivery_mode='LIVE', updated_at=clock_timestamp() "
                    + "WHERE order_id=? AND status='CREATED'", orderId);
            return;
        }

        if (Set.of("CANCELLED", "DELIVERY_FAILED", "COMPLETED").contains(status)) {
            jdbc.update("DELETE FROM " + READY + " WHERE order_id=?", orderId);
            if ("CANCELLED".equals(status)) {
                Map<String, Object> locked = nullableRow("SELECT id, status, shipper_id, store_id FROM " + SHIPMENT + " WHERE order_id=? FOR UPDATE", orderId);
                if (locked != null && Set.of("CREATED", "ASSIGNED", "PICKED_UP", "SHIPPING").contains(str(locked, "status"))) {
                    jdbc.update("UPDATE " + ATTEMPTS + " SET phase='CLOSED', resolved_at=clock_timestamp(), "
                            + "resolution_note='ORDER_CANCELLED' WHERE order_id=? AND phase IN ('ASSIGNED','ARRIVED_STORE','PICKED_UP','SHIPPING')",
                            orderId);
                    jdbc.update("UPDATE " + SHIPMENT + " SET status='CANCELLED', delivery_version=delivery_version+1, updated_at=clock_timestamp() "
                            + "WHERE order_id=?", orderId);
                    jdbc.update("INSERT INTO shipping_service.shipment_status_history(shipment_id,status,note) VALUES (?,'CANCELLED','ORDER_CANCELLED')",
                            locked.get("id"));
                    if (locked.get("shipper_id") instanceof Number s) {
                        refreshProfileStatus(s.longValue());
                    }
                    locations.evictOrderHistoryCache(orderId);
                    locations.publishStatusChange(orderId, "CANCELLED", "CLOSED", currentVersion(orderId));
                }
            }
        }
    }

    // ------------------------------------------------------------------
    // Driver profile & presence
    // ------------------------------------------------------------------
    @Transactional
    public DriverProfileResponse getOrCreateMyProfile() {
        CurrentActor actor = requireShipper();
        ensureProfile(actor.userId(), actor.storeId(), null, null);
        return readProfile(actor.userId());
    }

    @Transactional
    public DriverProfileResponse updateMyProfile(DriverProfileRequest request) {
        CurrentActor actor = requireShipper();
        ensureProfile(actor.userId(), actor.storeId(), request.fullName(), request.phone());
        String vehicleType = request.vehicleType() == null || request.vehicleType().isBlank()
                ? null : request.vehicleType().trim().toUpperCase();
        if (vehicleType != null && !VEHICLE_TYPES.contains(vehicleType)) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        String plate = request.vehiclePlate() == null ? null : request.vehiclePlate().trim().toUpperCase();
        String name = request.fullName() == null || request.fullName().isBlank() ? null : request.fullName().trim();
        String phone = request.phone() == null || request.phone().isBlank() ? null : request.phone().trim();
        jdbc.update("UPDATE " + PROFILES + " SET "
                + "full_name=COALESCE(?, full_name), phone=COALESCE(?, phone), "
                + "vehicle_type=COALESCE(?, vehicle_type), vehicle_plate=COALESCE(?, vehicle_plate), "
                + "updated_at=clock_timestamp() WHERE user_id=?",
                name, phone, vehicleType, plate, actor.userId());
        return readProfile(actor.userId());
    }

    @Transactional
    public DriverProfileResponse setOnlineStatus(OnlineStatusRequest request) {
        CurrentActor actor = requireShipper();
        String target = request.onlineStatus().trim().toUpperCase();
        if (!ONLINE_STATUSES.contains(target)) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        ensureProfile(actor.userId(), actor.storeId(), null, null);
        int active = activeOrderCount(actor.userId());
        if ("AVAILABLE".equals(target) && active > 0) {
            int max = maxConcurrent(actor.userId());
            if (active >= max) target = "BUSY";
        }
        jdbc.update("UPDATE " + PROFILES + " SET online_status=?, last_seen_at=clock_timestamp(), updated_at=clock_timestamp() WHERE user_id=?",
                target, actor.userId());
        locations.updateGeoPresence(actor.userId(), actor.storeId(), target, request.lat(), request.lng());
        return readProfile(actor.userId());
    }

    @Transactional(readOnly = true)
    public BranchDriversResponse listBranchDrivers(Long requestedStoreId) {
        Long storeId = access.effectiveStore(requestedStoreId);
        List<Map<String, Object>> rows = storeId == null
                ? jdbc.queryForList("SELECT user_id FROM " + PROFILES + " ORDER BY store_id ASC, online_status ASC, full_name ASC")
                : jdbc.queryForList("SELECT user_id FROM " + PROFILES + " WHERE store_id=? ORDER BY online_status ASC, full_name ASC", storeId);
        List<DriverProfileResponse> list = rows.stream()
                .map(row -> readProfile(((Number) row.get("user_id")).longValue()))
                .toList();
        return new BranchDriversResponse(storeId, list);
    }

    // ------------------------------------------------------------------
    // Driver order discovery & lifecycle
    // ------------------------------------------------------------------
    @Transactional(readOnly = true)
    public List<AvailableOrderSummary> listAvailableOrders() {
        CurrentActor actor = requireShipper();
        List<Map<String, Object>> rows = jdbc.queryForList("""
                SELECT s.order_id, r.order_code, s.store_id, s.address, s.distance_km, s.fee,
                       s.cod_amount, r.payment_method, r.payment_status, r.ready_at
                FROM shipping_service.shipments s
                JOIN shipping_service.live_ready_orders r ON r.order_id = s.order_id
                WHERE s.store_id = ?
                  AND s.delivery_mode = 'LIVE'
                  AND s.status = 'CREATED'
                  AND s.shipper_id IS NULL
                  AND r.store_id = s.store_id
                ORDER BY r.ready_at ASC
                LIMIT 50
                """, actor.storeId());
        return rows.stream().map(row -> new AvailableOrderSummary(
                ((Number) row.get("order_id")).longValue(),
                str(row, "order_code"),
                ((Number) row.get("store_id")).longValue(),
                maskArea(str(row, "address")),
                row.get("distance_km") instanceof Number d ? d.doubleValue() : null,
                decimal(row.get("fee")),
                decimal(row.get("cod_amount")),
                str(row, "payment_method"),
                str(row, "payment_status"),
                time(row, "ready_at")
        )).toList();
    }

    @Transactional(readOnly = true)
    public List<DriverShipmentResponse> listMyActiveShipments() {
        CurrentActor actor = requireShipper();
        List<Long> orderIds = jdbc.queryForList(
                "SELECT order_id FROM " + SHIPMENT
                        + " WHERE shipper_id=? AND store_id=? AND status IN ('ASSIGNED','PICKED_UP','SHIPPING') "
                        + "ORDER BY assigned_at DESC NULLS LAST, updated_at DESC",
                Long.class, actor.userId(), actor.storeId());
        return orderIds.stream().map(this::buildDriverShipment).toList();
    }

    @Transactional(readOnly = true)
    public List<DriverShipmentResponse> listMyHistory(int limit) {
        CurrentActor actor = requireShipper();
        int safeLimit = Math.max(1, Math.min(limit, 100));
        List<Long> orderIds = jdbc.queryForList(
                "SELECT order_id FROM " + SHIPMENT
                        + " WHERE shipper_id=? AND store_id=? AND status IN ('DELIVERED','FAILED','CANCELLED') "
                        + "ORDER BY updated_at DESC LIMIT ?",
                Long.class, actor.userId(), actor.storeId(), safeLimit);
        return orderIds.stream().map(this::buildDriverShipment).toList();
    }

    @Transactional(readOnly = true)
    public DriverShipmentResponse getMyShipment(long orderId) {
        CurrentActor actor = requireShipper();
        Map<String, Object> s = shipment(orderId, false);
        access.requireAssignedShipper(nullableLong(s.get("shipper_id")), ((Number) s.get("store_id")).longValue());
        return buildDriverShipment(orderId);
    }

    public DriverShipmentResponse accept(long orderId, String idempotencyKey) {
        validateKey(idempotencyKey);
        CurrentActor actor = requireShipper();
        Map<String, Object> preview = shipment(orderId, false);
        long storeId = ((Number) preview.get("store_id")).longValue();
        access.requireShipperStore(storeId);
        Double destLat = preview.get("latitude") instanceof Number n ? n.doubleValue() : null;
        Double destLng = preview.get("longitude") instanceof Number n ? n.doubleValue() : null;

        // Idempotent fast-path if already claimed by this exact shipper with the same key.
        Map<String, Object> latestExisting = latestAttempt(orderId, false);
        if (idempotencyKey != null && latestExisting != null
                && idempotencyKey.equals(str(latestExisting, "accept_key"))
                && Objects.equals(actor.userId(), nullableLong(preview.get("shipper_id")))) {
            return buildDriverShipment(orderId);
        }

        // Fetch route OUTSIDE DB transaction so slow external Mapbox HTTP never holds row locks.
        MapboxRouteProvider.Route route = safeFetchRoute(storeId, destLat, destLng);

        transactions.executeWithoutResult(tx -> {
            ensureProfile(actor.userId(), storeId, null, null);
            Map<String, Object> locked = shipment(orderId, true);
            long lockedStoreId = ((Number) locked.get("store_id")).longValue();
            access.requireShipperStore(lockedStoreId);

            if (Objects.equals(actor.userId(), nullableLong(locked.get("shipper_id")))
                    && "ASSIGNED".equals(str(locked, "status"))) {
                Map<String, Object> existingAttempt = latestAttempt(orderId, false);
                if (idempotencyKey != null && existingAttempt != null
                        && idempotencyKey.equals(str(existingAttempt, "accept_key"))) {
                    return;
                }
            }

            int active = activeOrderCount(actor.userId());
            if (active >= maxConcurrent(actor.userId())) {
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Bạn đã đạt giới hạn số đơn giao cùng lúc.");
            }
            if (!Boolean.TRUE.equals(jdbc.queryForObject("SELECT EXISTS (SELECT 1 FROM " + READY + " WHERE order_id=? AND store_id=?)",
                    Boolean.class, orderId, lockedStoreId))) {
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn hàng chưa sẵn sàng để nhận giao.");
            }

            int claimed = jdbc.update("UPDATE " + SHIPMENT
                    + " SET shipper_id=?, status='ASSIGNED', delivery_mode='LIVE', "
                    + "assigned_at=clock_timestamp(), delivery_version=delivery_version+1, "
                    + "distance_km=COALESCE(?, distance_km), updated_at=clock_timestamp() "
                    + "WHERE order_id=? AND store_id=? AND status='CREATED' AND shipper_id IS NULL",
                    actor.userId(),
                    route.distanceMeters() > 0 ? BigDecimal.valueOf(route.distanceMeters()).divide(BigDecimal.valueOf(1000), 2, RoundingMode.HALF_UP) : null,
                    orderId, lockedStoreId);
            if (claimed != 1) {
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn hàng đã được tài xế khác nhận.");
            }

            int nextAttempt = nextAttemptNumber(orderId);
            jdbc.update("INSERT INTO " + ATTEMPTS
                    + " (order_id,attempt_number,shipper_id,phase,route,route_distance_meters,route_is_fallback,store_lat,store_lng,assigned_at,accept_key) "
                    + "VALUES (?,?,?,'ASSIGNED',?::jsonb,?,?,?,?,clock_timestamp(),?)",
                    orderId, nextAttempt, actor.userId(),
                    route.geometry() == null ? null : route.geometry().toString(),
                    route.distanceMeters() > 0 ? route.distanceMeters() : null,
                    route.fallback(), route.storeLat(), route.storeLng(), idempotencyKey);
            jdbc.update("INSERT INTO shipping_service.shipment_status_history(shipment_id,status,changed_by,note) VALUES (?,'ASSIGNED',?,'DRIVER_ACCEPTED')",
                    locked.get("id"), actor.userId());
            refreshProfileStatus(actor.userId());
        });

        locations.publishStatusChange(orderId, "ASSIGNED", "ASSIGNED", currentVersion(orderId));
        return buildDriverShipment(orderId);
    }

    public DriverShipmentResponse assignByManager(long orderId, AssignDriverRequest request) {
        validateKey(request.idempotencyKey());
        CurrentActor actor = requireManager();
        Map<String, Object> preview = shipment(orderId, false);
        long storeId = ((Number) preview.get("store_id")).longValue();
        access.requireStore(storeId);

        // Verify target shipper belongs to the exact store via identity-service (zero trust of client claims).
        DriverIdentity verified = verifyShipperWithIdentity(request.shipperId(), storeId);
        Double destLat = preview.get("latitude") instanceof Number n ? n.doubleValue() : null;
        Double destLng = preview.get("longitude") instanceof Number n ? n.doubleValue() : null;
        MapboxRouteProvider.Route route = safeFetchRoute(storeId, destLat, destLng);

        transactions.executeWithoutResult(tx -> {
            ensureProfile(verified.id(), storeId, verified.fullName(), verified.phone());
            Map<String, Object> locked = shipment(orderId, true);
            long lockedStoreId = ((Number) locked.get("store_id")).longValue();
            access.requireStore(lockedStoreId);
            if (request.version() != null && request.version() != ((Number) locked.get("delivery_version")).longValue()) {
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
            }
            if (!"CREATED".equals(str(locked, "status"))) {
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Chỉ có thể gán tài xế cho đơn chưa bắt đầu giao.");
            }
            if (!Boolean.TRUE.equals(jdbc.queryForObject("SELECT EXISTS (SELECT 1 FROM " + READY + " WHERE order_id=? AND store_id=?)",
                    Boolean.class, orderId, lockedStoreId))) {
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn hàng chưa ở trạng thái READY.");
            }
            jdbc.update("UPDATE " + SHIPMENT
                    + " SET shipper_id=?, status='ASSIGNED', delivery_mode='LIVE', "
                    + "assigned_at=clock_timestamp(), delivery_version=delivery_version+1, "
                    + "distance_km=COALESCE(?, distance_km), updated_at=clock_timestamp() "
                    + "WHERE order_id=? AND status='CREATED'",
                    verified.id(),
                    route.distanceMeters() > 0 ? BigDecimal.valueOf(route.distanceMeters()).divide(BigDecimal.valueOf(1000), 2, RoundingMode.HALF_UP) : null,
                    orderId);
            int nextAttempt = nextAttemptNumber(orderId);
            jdbc.update("INSERT INTO " + ATTEMPTS
                    + " (order_id,attempt_number,shipper_id,phase,route,route_distance_meters,route_is_fallback,store_lat,store_lng,assigned_at,accept_key) "
                    + "VALUES (?,?,?,'ASSIGNED',?::jsonb,?,?,?,?,clock_timestamp(),?)",
                    orderId, nextAttempt, verified.id(),
                    route.geometry() == null ? null : route.geometry().toString(),
                    route.distanceMeters() > 0 ? route.distanceMeters() : null,
                    route.fallback(), route.storeLat(), route.storeLng(), request.idempotencyKey());
            jdbc.update("INSERT INTO shipping_service.shipment_status_history(shipment_id,status,changed_by,note) VALUES (?,'ASSIGNED',?,'MANAGER_ASSIGNED')",
                    locked.get("id"), actor.userId());
            refreshProfileStatus(verified.id());
        });

        locations.publishStatusChange(orderId, "ASSIGNED", "ASSIGNED", currentVersion(orderId));
        return buildDriverShipment(orderId);
    }

    @Transactional
    public DriverShipmentResponse arrivedStore(long orderId, GeoActionRequest request) {
        CurrentActor actor = requireShipper();
        Map<String, Object> locked = shipment(orderId, true);
        access.requireAssignedShipper(nullableLong(locked.get("shipper_id")), ((Number) locked.get("store_id")).longValue());
        Map<String, Object> attempt = requireLatestAttempt(orderId, true);
        String phase = str(attempt, "phase");
        if ("ARRIVED_STORE".equals(phase)) {
            return buildDriverShipment(orderId);
        }
        checkVersion(request == null ? null : request.version(), locked);
        if (!"ASSIGNED".equals(phase)) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        }
        jdbc.update("UPDATE " + ATTEMPTS + " SET phase='ARRIVED_STORE', arrived_store_at=clock_timestamp() "
                + "WHERE order_id=? AND attempt_number=?", orderId, attempt.get("attempt_number"));
        jdbc.update("UPDATE " + SHIPMENT + " SET delivery_version=delivery_version+1, updated_at=clock_timestamp() WHERE order_id=?", orderId);
        jdbc.update("INSERT INTO shipping_service.shipment_status_history(shipment_id,status,changed_by,note) VALUES (?,'ASSIGNED',?,'DRIVER_ARRIVED_STORE')",
                locked.get("id"), actor.userId());
        locations.publishStatusChange(orderId, "ASSIGNED", "ARRIVED_STORE", currentVersion(orderId));
        return buildDriverShipment(orderId);
    }

    @Transactional
    public DriverShipmentResponse pickup(long orderId, GeoActionRequest request) {
        CurrentActor actor = requireShipper();
        String key = request == null ? null : request.idempotencyKey();
        validateKey(key);
        Map<String, Object> locked = shipment(orderId, true);
        access.requireAssignedShipper(nullableLong(locked.get("shipper_id")), ((Number) locked.get("store_id")).longValue());
        Map<String, Object> attempt = requireLatestAttempt(orderId, true);
        if (key != null && key.equals(str(attempt, "pickup_key"))) {
            return buildDriverShipment(orderId);
        }
        checkVersion(request == null ? null : request.version(), locked);
        String phase = str(attempt, "phase");
        if (!Set.of("ASSIGNED", "ARRIVED_STORE", "PICKED_UP").contains(phase)) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        }
        int attemptNumber = ((Number) attempt.get("attempt_number")).intValue();
        jdbc.update("UPDATE " + ATTEMPTS
                + " SET phase='SHIPPING', picked_up_at=COALESCE(picked_up_at, clock_timestamp()), "
                + "started_at=clock_timestamp(), pickup_key=? WHERE order_id=? AND attempt_number=?",
                key, orderId, attemptNumber);
        jdbc.update("UPDATE " + SHIPMENT
                + " SET status='SHIPPING', picked_up_at=clock_timestamp(), delivery_version=delivery_version+1, updated_at=clock_timestamp() "
                + "WHERE order_id=?", orderId);
        jdbc.update("INSERT INTO shipping_service.shipment_status_history(shipment_id,status,changed_by,note) VALUES (?,'SHIPPING',?,'DRIVER_PICKED_UP_AND_STARTED')",
                locked.get("id"), actor.userId());
        enqueueOutbox("shipping.started", locked, attemptNumber, "SHIPPING", actor.userId(), null, null, null, null);
        locations.publishStatusChange(orderId, "SHIPPING", "SHIPPING", currentVersion(orderId));
        return buildDriverShipment(orderId);
    }

    public ProofUploadResponse uploadProof(long orderId, MultipartFile file, Double lat, Double lng) {
        CurrentActor actor = requireShipper();
        Map<String, Object> preview = shipment(orderId, false);
        access.requireAssignedShipper(nullableLong(preview.get("shipper_id")), ((Number) preview.get("store_id")).longValue());
        if (!"SHIPPING".equals(str(preview, "status"))) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Chỉ tải ảnh minh chứng khi đang giao hàng.");
        }
        PodMediaService.UploadResult uploaded = podMedia.uploadPod(orderId, file);
        Double destLat = preview.get("latitude") instanceof Number n ? n.doubleValue() : null;
        Double destLng = preview.get("longitude") instanceof Number n ? n.doubleValue() : null;
        Double distM = (lat != null && lng != null && destLat != null && destLng != null
                && MapboxRouteProvider.valid(lat, lng))
                ? Math.round(MapboxRouteProvider.haversineMeters(lat, lng, destLat, destLng) * 10.0) / 10.0 : null;
        Instant capturedAt = Instant.now();

        transactions.executeWithoutResult(tx -> {
            Map<String, Object> locked = shipment(orderId, true);
            access.requireAssignedShipper(nullableLong(locked.get("shipper_id")), ((Number) locked.get("store_id")).longValue());
            Map<String, Object> attempt = requireLatestAttempt(orderId, true);
            if (!"SHIPPING".equals(str(attempt, "phase"))) {
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
            }
            jdbc.update("UPDATE " + ATTEMPTS
                    + " SET proof_url=?, proof_public_id=?, proof_captured_at=?, proof_lat=?, proof_lng=?, proof_distance_m=? "
                    + "WHERE order_id=? AND attempt_number=?",
                    uploaded.secureUrl(), uploaded.publicId(), Timestamp.from(capturedAt),
                    lat, lng, distM, orderId, attempt.get("attempt_number"));
            jdbc.update("UPDATE " + SHIPMENT + " SET delivery_version=delivery_version+1, updated_at=clock_timestamp() WHERE order_id=?", orderId);
        });
        return new ProofUploadResponse(orderId, uploaded.secureUrl(), uploaded.publicId(), capturedAt, distM);
    }

    @Transactional
    public DriverShipmentResponse deliver(long orderId, DeliverRequest request) {
        CurrentActor actor = requireShipper();
        String key = request == null ? null : request.idempotencyKey();
        validateKey(key);
        Map<String, Object> locked = shipment(orderId, true);
        long storeId = ((Number) locked.get("store_id")).longValue();
        long shipmentId = ((Number) locked.get("id")).longValue();
        access.requireAssignedShipper(nullableLong(locked.get("shipper_id")), storeId);
        Map<String, Object> attempt = requireLatestAttempt(orderId, true);
        if (key != null && key.equals(str(attempt, "deliver_key"))) {
            return buildDriverShipment(orderId);
        }
        checkVersion(request == null ? null : request.version(), locked);
        if (!"SHIPPING".equals(str(attempt, "phase")) || !"SHIPPING".equals(str(locked, "status"))) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        }
        String proofUrl = str(attempt, "proof_url");
        if (proofUrl == null || proofUrl.isBlank()) {
            throw new ApiException(ErrorCode.EVIDENCE_REQUIRED, "Vui lòng chụp/tải ảnh minh chứng giao hàng trước khi hoàn tất.");
        }

        Map<String, Object> ready = nullableRow("SELECT payment_method, payment_status, total_amount FROM " + READY + " WHERE order_id=?", orderId);
        BigDecimal codExpected = decimal(locked.get("cod_amount"));
        String paymentMethod = ready != null ? str(ready, "payment_method") : (codExpected.signum() > 0 ? "COD" : "BANK_TRANSFER");
        String paymentStatus = ready != null ? str(ready, "payment_status") : (codExpected.signum() > 0 ? "PENDING" : "PAID");
        boolean requiresCodCollection = "COD".equals(paymentMethod) && "PENDING".equals(paymentStatus) && codExpected.signum() > 0;
        BigDecimal codCollected = BigDecimal.ZERO;
        if (requiresCodCollection) {
            codCollected = request == null || request.codCollectedAmount() == null ? null : request.codCollectedAmount();
            if (codCollected == null || codCollected.compareTo(codExpected) != 0) {
                throw new ApiException(ErrorCode.VALIDATION_ERROR, "Số tiền COD xác nhận đã thu phải khớp số tiền đơn hàng.");
            }
            jdbc.update("INSERT INTO " + SETTLEMENTS
                    + " (order_id,shipment_id,store_id,shipper_id,expected_amount,collected_amount,status,collected_at,updated_at) "
                    + "VALUES (?,?,?,?,?,?,'COLLECTED_BY_RIDER',clock_timestamp(),clock_timestamp()) "
                    + "ON CONFLICT (order_id) DO NOTHING",
                    orderId, shipmentId, storeId, actor.userId(), codExpected, codCollected);
        }

        int attemptNumber = ((Number) attempt.get("attempt_number")).intValue();
        Instant now = Instant.now();
        jdbc.update("UPDATE " + ATTEMPTS
                + " SET phase='DELIVERED', delivered_at=clock_timestamp(), cod_collected_amount=?, cod_collected_at=?, deliver_key=? "
                + "WHERE order_id=? AND attempt_number=?",
                requiresCodCollection ? codCollected : null,
                requiresCodCollection ? Timestamp.from(now) : null,
                key, orderId, attemptNumber);
        jdbc.update("UPDATE " + SHIPMENT
                + " SET status='DELIVERED', delivered_at=clock_timestamp(), delivery_version=delivery_version+1, updated_at=clock_timestamp() "
                + "WHERE order_id=?", orderId);
        jdbc.update("INSERT INTO shipping_service.shipment_status_history(shipment_id,status,changed_by,note) VALUES (?,'DELIVERED',?,'DRIVER_DELIVERED_WITH_POD')",
                shipmentId, actor.userId());
        jdbc.update("DELETE FROM " + READY + " WHERE order_id=?", orderId);
        enqueueOutbox("shipping.delivered", locked, attemptNumber, "DELIVERED", actor.userId(),
                proofUrl, requiresCodCollection ? codCollected : null, requiresCodCollection ? now : null, null);
        refreshProfileStatus(actor.userId());
        locations.evictOrderHistoryCache(orderId);
        locations.publishStatusChange(orderId, "DELIVERED", "DELIVERED", currentVersion(orderId));
        return buildDriverShipment(orderId);
    }

    @Transactional
    public DriverShipmentResponse failByDriver(long orderId, FailRequest request) {
        if (request == null || !FAILURE_CODES.contains(request.reasonCode())
                || (request.note() != null && request.note().length() > 1000)
                || ("OTHER".equals(request.reasonCode()) && (request.note() == null || request.note().isBlank()))) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        validateKey(request.idempotencyKey());
        CurrentActor actor = requireShipper();
        Map<String, Object> locked = shipment(orderId, true);
        access.requireAssignedShipper(nullableLong(locked.get("shipper_id")), ((Number) locked.get("store_id")).longValue());
        Map<String, Object> attempt = requireLatestAttempt(orderId, true);
        if (request.idempotencyKey() != null && request.idempotencyKey().equals(str(attempt, "failure_key"))) {
            return buildDriverShipment(orderId);
        }
        checkVersion(request.version(), locked);
        if (!Set.of("ASSIGNED", "ARRIVED_STORE", "PICKED_UP", "SHIPPING").contains(str(attempt, "phase"))) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        }
        int attemptNumber = ((Number) attempt.get("attempt_number")).intValue();
        jdbc.update("UPDATE " + ATTEMPTS
                + " SET phase='FAILED', failed_at=clock_timestamp(), failure_code=?, failure_note=?, "
                + "failure_lat=?, failure_lng=?, failed_by=?, failure_key=? "
                + "WHERE order_id=? AND attempt_number=?",
                request.reasonCode(), request.note(), request.lat(), request.lng(),
                actor.userId(), request.idempotencyKey(), orderId, attemptNumber);
        jdbc.update("UPDATE " + SHIPMENT
                + " SET status='FAILED', failed_at=clock_timestamp(), delivery_version=delivery_version+1, updated_at=clock_timestamp() "
                + "WHERE order_id=?", orderId);
        jdbc.update("INSERT INTO shipping_service.shipment_status_history(shipment_id,status,changed_by,note) VALUES (?,'FAILED',?,?)",
                locked.get("id"), actor.userId(), "DRIVER_FAILED:" + request.reasonCode());
        enqueueOutbox("shipping.failed", locked, attemptNumber, "FAILED", actor.userId(), null, null, null, null);
        refreshProfileStatus(actor.userId());
        locations.evictOrderHistoryCache(orderId);
        locations.publishStatusChange(orderId, "FAILED", "FAILED", currentVersion(orderId));
        return buildDriverShipment(orderId);
    }

    // ------------------------------------------------------------------
    // Staff / Manager failure resolution & COD remittance
    // ------------------------------------------------------------------
    @Transactional
    public LiveTrackingResponse confirmReturn(long orderId, NoteRequest request) {
        String key = request == null ? null : request.idempotencyKey();
        validateKey(key);
        CurrentActor actor = requireStaffOrManager();
        Map<String, Object> locked = shipment(orderId, true);
        access.requireStore(((Number) locked.get("store_id")).longValue());
        Map<String, Object> attempt = requireLatestAttempt(orderId, true);
        if ("RETURNED".equals(str(attempt, "phase"))) {
            return tracking(orderId);
        }
        checkVersion(request == null ? null : request.version(), locked);
        if (!"FAILED".equals(str(attempt, "phase"))) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        }
        int attemptNumber = ((Number) attempt.get("attempt_number")).intValue();
        jdbc.update("UPDATE " + ATTEMPTS
                + " SET phase='RETURNED', returned_at=clock_timestamp(), returned_by=?, return_note=?, return_key=? "
                + "WHERE order_id=? AND attempt_number=?",
                actor.userId(), request == null ? null : request.note(), key, orderId, attemptNumber);
        jdbc.update("UPDATE " + SHIPMENT + " SET delivery_version=delivery_version+1, updated_at=clock_timestamp() WHERE order_id=?", orderId);
        jdbc.update("INSERT INTO shipping_service.shipment_status_history(shipment_id,status,changed_by,note) VALUES (?,'FAILED',?,'RETURNED_TO_STORE')",
                locked.get("id"), actor.userId());
        enqueueOutbox("shipping.resolved", locked, attemptNumber, "RETURNED", actor.userId(), null, null, null, "RETURNED");
        locations.publishStatusChange(orderId, "FAILED", "RETURNED", currentVersion(orderId));
        return tracking(orderId);
    }

    @Transactional
    public LiveTrackingResponse retryDelivery(long orderId, NoteRequest request) {
        String key = request == null ? null : request.idempotencyKey();
        validateKey(key);
        CurrentActor actor = requireManager();
        Map<String, Object> locked = shipment(orderId, true);
        access.requireStore(((Number) locked.get("store_id")).longValue());
        Map<String, Object> attempt = requireLatestAttempt(orderId, true);
        if (key != null && key.equals(str(attempt, "retry_key"))) {
            return tracking(orderId);
        }
        checkVersion(request == null ? null : request.version(), locked);
        int currentAttempt = ((Number) attempt.get("attempt_number")).intValue();
        if (!"RETURNED".equals(str(attempt, "phase")) || currentAttempt >= maxAttempts) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Không thể tạo thêm lần giao lại.");
        }
        jdbc.update("UPDATE " + ATTEMPTS + " SET retry_note=?, retry_key=? WHERE order_id=? AND attempt_number=?",
                request == null ? null : request.note(), key, orderId, currentAttempt);
        jdbc.update("UPDATE " + SHIPMENT
                + " SET shipper_id=NULL, status='CREATED', assigned_at=NULL, picked_up_at=NULL, failed_at=NULL, "
                + "delivery_version=delivery_version+1, updated_at=clock_timestamp() WHERE order_id=?", orderId);
        jdbc.update("INSERT INTO shipping_service.shipment_status_history(shipment_id,status,changed_by,note) VALUES (?,'CREATED',?,'RETRY_RELEASED_TO_BRANCH')",
                locked.get("id"), actor.userId());
        // Ensure live_ready_orders still has the entry for drivers to claim.
        Boolean readyExists = jdbc.queryForObject("SELECT EXISTS (SELECT 1 FROM " + READY + " WHERE order_id=?)", Boolean.class, orderId);
        if (!Boolean.TRUE.equals(readyExists)) {
            BigDecimal cod = decimal(locked.get("cod_amount"));
            BigDecimal fee = decimal(locked.get("fee"));
            jdbc.update("INSERT INTO " + READY
                    + " (order_id,store_id,payment_method,payment_status,shipping_fee,total_amount,event_id,ready_at) "
                    + "VALUES (?,?,?,?,?,?,?,clock_timestamp()) ON CONFLICT (order_id) DO NOTHING",
                    orderId, locked.get("store_id"), cod.signum() > 0 ? "COD" : "BANK_TRANSFER",
                    cod.signum() > 0 ? "PENDING" : "PAID", fee, cod.signum() > 0 ? cod : fee, "retry-" + orderId + "-" + currentAttempt);
        }
        locations.publishStatusChange(orderId, "CREATED", "READY_FOR_DRIVER", currentVersion(orderId));
        return tracking(orderId);
    }

    @Transactional
    public LiveTrackingResponse closeUndeliverable(long orderId, NoteRequest request) {
        if (request == null || request.note() == null || request.note().isBlank() || request.note().length() > 1000) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        validateKey(request.idempotencyKey());
        CurrentActor actor = requireManager();
        Map<String, Object> locked = shipment(orderId, true);
        access.requireStore(((Number) locked.get("store_id")).longValue());
        Map<String, Object> attempt = requireLatestAttempt(orderId, true);
        if ("CLOSED".equals(str(attempt, "phase"))) {
            return tracking(orderId);
        }
        checkVersion(request.version(), locked);
        if (!"RETURNED".equals(str(attempt, "phase"))) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        }
        int attemptNumber = ((Number) attempt.get("attempt_number")).intValue();
        jdbc.update("UPDATE " + ATTEMPTS
                + " SET phase='CLOSED', resolved_at=clock_timestamp(), resolved_by=?, resolution_note=?, resolution_key=? "
                + "WHERE order_id=? AND attempt_number=?",
                actor.userId(), request.note().trim(), request.idempotencyKey(), orderId, attemptNumber);
        jdbc.update("UPDATE " + SHIPMENT + " SET delivery_version=delivery_version+1, updated_at=clock_timestamp() WHERE order_id=?", orderId);
        jdbc.update("DELETE FROM " + READY + " WHERE order_id=?", orderId);
        jdbc.update("INSERT INTO shipping_service.shipment_status_history(shipment_id,status,changed_by,note) VALUES (?,'FAILED',?,'CLOSED_UNDELIVERABLE')",
                locked.get("id"), actor.userId());
        enqueueOutbox("shipping.resolved", locked, attemptNumber, "CLOSED", actor.userId(), null, null, null, "CLOSED_UNDELIVERABLE");
        locations.publishStatusChange(orderId, "FAILED", "CLOSED", currentVersion(orderId));
        return tracking(orderId);
    }

    @Transactional
    public CodSettlementResponse remitCod(long orderId, RemitCodRequest request) {
        validateKey(request.idempotencyKey());
        CurrentActor actor = requireStaffOrManager();
        Map<String, Object> rows = nullableRow("SELECT * FROM " + SETTLEMENTS + " WHERE order_id=? FOR UPDATE", orderId);
        if (rows == null) throw new ApiException(ErrorCode.RESOURCE_NOT_FOUND);
        long storeId = ((Number) rows.get("store_id")).longValue();
        access.requireStore(storeId);
        if (!"COLLECTED_BY_RIDER".equals(str(rows, "status"))) {
            if (request.idempotencyKey() != null && request.idempotencyKey().equals(str(rows, "remit_key"))) {
                return toSettlement(rows);
            }
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Khoản COD này đã được đối soát.");
        }
        BigDecimal expected = decimal(rows.get("expected_amount"));
        BigDecimal collected = decimal(rows.get("collected_amount"));
        BigDecimal remitted = request.remittedAmount();
        BigDecimal variance = remitted.subtract(expected);
        String nextStatus = variance.signum() == 0 ? "REMITTED_TO_STORE" : "DISCREPANCY";
        jdbc.update("UPDATE " + SETTLEMENTS
                + " SET remitted_amount=?, variance_amount=?, status=?, note=?, remitted_at=clock_timestamp(), "
                + "verified_by=?, remit_key=?, updated_at=clock_timestamp() WHERE order_id=?",
                remitted, variance, nextStatus,
                request.note() == null || request.note().isBlank() ? null : request.note().trim(),
                actor.userId(), request.idempotencyKey(), orderId);

        UUID eventId = UUID.randomUUID();
        ObjectNode payload = json.createObjectNode();
        payload.put("orderId", orderId);
        payload.put("shipmentId", ((Number) rows.get("shipment_id")).longValue());
        payload.put("storeId", storeId);
        payload.put("shipperId", ((Number) rows.get("shipper_id")).longValue());
        payload.put("expectedAmount", expected);
        payload.put("collectedAmount", collected);
        payload.put("remittedAmount", remitted);
        payload.put("varianceAmount", variance);
        payload.put("reconciliationStatus", variance.signum() == 0 ? "RECONCILED" : "DISCREPANCY");
        payload.put("verifiedBy", actor.userId());
        payload.put("source", "DRIVER_APP");
        payload.put("simulationOnly", false);
        String correlation = currentCorrelation(eventId);
        DomainEvent event = new DomainEvent(eventId.toString(), correlation, "shipping.cod-remitted",
                "shipping-service", Instant.now(), payload);
        jdbc.update("INSERT INTO " + OUTBOX + " (event_id,order_id,envelope) VALUES (?,?,?::jsonb)",
                eventId, orderId, events.toJson(event));

        return toSettlement(nullableRow("SELECT * FROM " + SETTLEMENTS + " WHERE order_id=?", orderId));
    }

    @Transactional(readOnly = true)
    public CodSummaryResponse listCodSettlements(Long requestedStoreId, String statusFilter) {
        Long storeId = access.effectiveStore(requestedStoreId);
        String normalizedStatus = (statusFilter != null && !statusFilter.isBlank())
                ? statusFilter.trim().toUpperCase()
                : null;

        StringBuilder where = new StringBuilder(" WHERE 1=1");
        List<Object> params = new ArrayList<>();
        if (storeId != null) {
            where.append(" AND store_id=?");
            params.add(storeId);
        }
        if (normalizedStatus != null) {
            where.append(" AND status=?");
            params.add(normalizedStatus);
        }
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT * FROM " + SETTLEMENTS + where + " ORDER BY collected_at DESC LIMIT 200",
                params.toArray());
        List<CodSettlementResponse> items = rows.stream().map(this::toSettlement).toList();

        Object[] storeArgs = storeId == null ? new Object[0] : new Object[]{storeId};
        String storeClause = storeId == null ? "" : "store_id=? AND ";
        BigDecimal pending = jdbc.queryForObject(
                "SELECT COALESCE(SUM(expected_amount),0) FROM " + SETTLEMENTS + " WHERE " + storeClause + "status='COLLECTED_BY_RIDER'",
                BigDecimal.class, storeArgs);
        BigDecimal remitted = jdbc.queryForObject(
                "SELECT COALESCE(SUM(remitted_amount),0) FROM " + SETTLEMENTS + " WHERE " + storeClause + "status IN ('REMITTED_TO_STORE','DISCREPANCY')",
                BigDecimal.class, storeArgs);
        Integer count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM " + SETTLEMENTS + " WHERE " + storeClause + "status='COLLECTED_BY_RIDER'",
                Integer.class, storeArgs);
        return new CodSummaryResponse(
                pending == null ? BigDecimal.ZERO : pending,
                remitted == null ? BigDecimal.ZERO : remitted,
                count == null ? 0 : count,
                items);
    }

    @Transactional(readOnly = true)
    public CodSummaryResponse listMyCodSettlements() {
        CurrentActor actor = requireShipper();
        List<Map<String, Object>> rows = jdbc.queryForList(
                "SELECT * FROM " + SETTLEMENTS + " WHERE shipper_id=? AND store_id=? ORDER BY collected_at DESC LIMIT 100",
                actor.userId(), actor.storeId());
        List<CodSettlementResponse> items = rows.stream().map(this::toSettlement).toList();
        BigDecimal pending = items.stream()
                .filter(i -> "COLLECTED_BY_RIDER".equals(i.status()))
                .map(CodSettlementResponse::collectedAmount)
                .reduce(BigDecimal.ZERO, BigDecimal::add);
        BigDecimal remitted = items.stream()
                .filter(i -> !"COLLECTED_BY_RIDER".equals(i.status()))
                .map(i -> i.remittedAmount() == null ? BigDecimal.ZERO : i.remittedAmount())
                .reduce(BigDecimal.ZERO, BigDecimal::add);
        int pendingCount = (int) items.stream().filter(i -> "COLLECTED_BY_RIDER".equals(i.status())).count();
        return new CodSummaryResponse(pending, remitted, pendingCount, items);
    }

    // ------------------------------------------------------------------
    // Unified tracking endpoint (LIVE + read-only legacy MOCK fallback)
    // ------------------------------------------------------------------
    @Transactional(readOnly = true)
    public LiveTrackingResponse tracking(long orderId) {
        Map<String, Object> s = shipment(orderId, false);
        authorizeViewer(s);
        String deliveryMode = str(s, "delivery_mode");
        String simMode = str(s, "simulation_mode");
        if ("MOCK".equals(simMode) && !"LIVE".equals(deliveryMode)) {
            return legacyMockTracking(orderId, s);
        }
        Map<String, Object> attempt = latestAttempt(orderId, false);
        Map<String, Object> ready = nullableRow("SELECT payment_method,payment_status,total_amount FROM " + READY + " WHERE order_id=?", orderId);
        Map<String, Object> settlementRow = nullableRow("SELECT * FROM " + SETTLEMENTS + " WHERE order_id=?", orderId);
        Long shipperId = nullableLong(s.get("shipper_id"));
        DriverSummary driver = shipperId == null ? null : loadDriverSummary(shipperId);
        DriverLocation currentLoc = shipperId == null || !Set.of("ASSIGNED", "PICKED_UP", "SHIPPING").contains(str(s, "status"))
                ? null : locations.getDriverLocation(shipperId);

        GeoPoint customerLoc = (s.get("latitude") instanceof Number lat && s.get("longitude") instanceof Number lng)
                ? new GeoPoint(lat.doubleValue(), lng.doubleValue()) : null;
        GeoPoint storeLoc = (attempt != null && attempt.get("store_lat") instanceof Number slat && attempt.get("store_lng") instanceof Number slng)
                ? new GeoPoint(slat.doubleValue(), slng.doubleValue()) : null;
        ProofInfo proof = (attempt != null && str(attempt, "proof_url") != null)
                ? new ProofInfo("REAL_CLOUDINARY", time(attempt, "proof_captured_at"), null, str(attempt, "proof_url"),
                        attempt.get("proof_distance_m") instanceof Number d ? d.doubleValue() : null)
                : null;
        String phase = attempt == null ? (ready != null ? "READY_FOR_DRIVER" : "CREATED") : str(attempt, "phase");
        String resolution = "CLOSED".equals(phase) ? "CLOSED_UNDELIVERABLE"
                : "RETURNED".equals(phase) ? "RETURNED" : null;
        BigDecimal codAmount = decimal(s.get("cod_amount"));
        String paymentMethod = ready != null ? str(ready, "payment_method") : (codAmount.signum() > 0 ? "COD" : "BANK_TRANSFER");
        String originalPaymentStatus = ready != null ? str(ready, "payment_status")
                : (settlementRow != null ? "COLLECTED" : (codAmount.signum() > 0 ? "PENDING" : "PAID"));
        boolean isCustomer = CurrentActor.require().role() == Role.CUSTOMER;
        String collectionStatus = "PAID".equals(originalPaymentStatus) ? "NOT_APPLICABLE_PREPAID"
                : settlementRow != null ? "COLLECTED_BY_RIDER" : "PENDING_ON_DELIVERY";
        CodSettlementResponse settlement = settlementRow == null ? null : toSettlement(settlementRow);
        return new LiveTrackingResponse(
                orderId,
                ((Number) s.get("id")).longValue(),
                ((Number) s.get("store_id")).longValue(),
                str(s, "status"),
                phase,
                "LIVE",
                "NONE",
                ((Number) s.get("delivery_version")).longValue(),
                Instant.now(),
                attempt == null ? 0 : ((Number) attempt.get("attempt_number")).intValue(),
                maxAttempts,
                attempt == null ? time(s, "assigned_at") : time(attempt, "assigned_at"),
                attempt == null ? null : time(attempt, "arrived_store_at"),
                attempt == null ? time(s, "picked_up_at") : time(attempt, "picked_up_at"),
                attempt == null ? null : time(attempt, "started_at"),
                null,
                attempt == null ? time(s, "delivered_at") : time(attempt, "delivered_at"),
                attempt == null ? time(s, "failed_at") : time(attempt, "failed_at"),
                attempt == null ? null : time(attempt, "returned_at"),
                attempt == null ? null : str(attempt, "failure_code"),
                isCustomer || attempt == null ? null : str(attempt, "failure_note"),
                resolution,
                attempt == null ? null : parseJson(attempt.get("route")),
                attempt != null && Boolean.TRUE.equals(attempt.get("route_is_fallback")),
                proof,
                str(s, "customer_name"),
                str(s, "phone"),
                str(s, "address"),
                storeLoc,
                customerLoc,
                driver,
                currentLoc,
                codAmount,
                decimal(s.get("fee")),
                paymentMethod,
                originalPaymentStatus,
                settlement != null ? "COLLECTED_BY_RIDER" : ("PAID".equals(originalPaymentStatus) ? "PAID_REAL_PROCESSOR" : "AWAITING_COLLECTION"),
                collectionStatus,
                "PAID".equals(originalPaymentStatus) ? BigDecimal.ZERO : codAmount,
                isCustomer ? null : settlement,
                null
        );
    }

    private LiveTrackingResponse legacyMockTracking(long orderId, Map<String, Object> s) {
        Map<String, Object> attempt = nullableRow(
                "SELECT * FROM shipping_service.mock_delivery_attempts WHERE order_id=? ORDER BY attempt_number DESC LIMIT 1",
                orderId);
        Map<String, Object> ready = nullableRow(
                "SELECT payment_method, payment_status, total_amount FROM shipping_service.mock_ready_orders WHERE order_id=?",
                orderId);
        String phase = attempt == null ? "NOT_STARTED" : str(attempt, "phase");
        String resolution = "CLOSED".equals(phase) ? "CLOSED_UNDELIVERABLE"
                : "RETURNED".equals(phase) ? "RETURNED" : null;
        ProofInfo proof = (attempt != null && time(attempt, "proof_at") != null)
                ? new ProofInfo("SIMULATED_WATERMARK", time(attempt, "proof_at"), null, null, null) : null;
        return new LiveTrackingResponse(
                orderId,
                ((Number) s.get("id")).longValue(),
                ((Number) s.get("store_id")).longValue(),
                str(s, "status"),
                phase,
                "MOCK",
                "MOCK",
                ((Number) s.get("mock_version")).longValue(),
                Instant.now(),
                attempt == null ? 0 : ((Number) attempt.get("attempt_number")).intValue(),
                2,
                attempt == null ? null : time(attempt, "assigned_at"),
                null,
                null,
                attempt == null ? null : time(attempt, "started_at"),
                attempt == null ? null : time(attempt, "due_at"),
                attempt == null ? null : time(attempt, "completed_at"),
                attempt == null ? null : time(attempt, "failed_at"),
                attempt == null ? null : time(attempt, "returned_at"),
                attempt == null ? null : str(attempt, "failure_code"),
                null,
                resolution,
                attempt == null ? null : parseJson(attempt.get("route")),
                false,
                proof,
                str(s, "customer_name"),
                str(s, "phone"),
                str(s, "address"),
                null,
                (s.get("latitude") instanceof Number lat && s.get("longitude") instanceof Number lng)
                        ? new GeoPoint(lat.doubleValue(), lng.doubleValue()) : null,
                null,
                null,
                decimal(s.get("cod_amount")),
                decimal(s.get("fee")),
                ready == null ? null : str(ready, "payment_method"),
                ready == null ? null : str(ready, "payment_status"),
                null,
                "OUT_OF_BAND_UNVERIFIED",
                decimal(s.get("cod_amount")),
                null,
                null
        );
    }

    public void authorizeTrackingRead(long orderId) {
        Map<String, Object> s = shipment(orderId, false);
        authorizeViewer(s);
    }

    // ------------------------------------------------------------------
    // Outbox publisher
    // ------------------------------------------------------------------
    @Scheduled(fixedDelayString = "${clucky.shipping.outbox.tick-ms:500}")
    public void publishOutbox() {
        transactions.executeWithoutResult(tx -> {
            var pending = jdbc.queryForList("SELECT event_id, order_id, envelope::text AS envelope FROM " + OUTBOX
                    + " WHERE published_at IS NULL ORDER BY created_at, event_id LIMIT 40 FOR UPDATE SKIP LOCKED");
            for (var row : pending) {
                try {
                    String raw = (String) row.get("envelope");
                    DomainEvent event = events.fromJson(raw, parseJson(raw).path("eventType").asText());
                    kafka.send(events.toRecord(event, row.get("order_id").toString())).get(5, TimeUnit.SECONDS);
                    jdbc.update("UPDATE " + OUTBOX + " SET published_at=clock_timestamp() WHERE event_id=? AND published_at IS NULL",
                            row.get("event_id"));
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                } catch (Exception ex) {
                    LOG.warn("event=live_shipping_outbox_retry reason={}", ex.getClass().getSimpleName());
                    return;
                }
            }
        });
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------
    private DriverShipmentResponse buildDriverShipment(long orderId) {
        Map<String, Object> s = shipment(orderId, false);
        Map<String, Object> attempt = latestAttempt(orderId, false);
        Map<String, Object> ready = nullableRow("SELECT payment_method, payment_status FROM " + READY + " WHERE order_id=?", orderId);
        Map<String, Object> settlement = nullableRow("SELECT id FROM " + SETTLEMENTS + " WHERE order_id=?", orderId);
        GeoPoint customerLoc = (s.get("latitude") instanceof Number lat && s.get("longitude") instanceof Number lng)
                ? new GeoPoint(lat.doubleValue(), lng.doubleValue()) : null;
        GeoPoint storeLoc = (attempt != null && attempt.get("store_lat") instanceof Number slat && attempt.get("store_lng") instanceof Number slng)
                ? new GeoPoint(slat.doubleValue(), slng.doubleValue()) : null;
        ProofInfo proof = (attempt != null && str(attempt, "proof_url") != null)
                ? new ProofInfo("REAL_CLOUDINARY", time(attempt, "proof_captured_at"), null, str(attempt, "proof_url"),
                        attempt.get("proof_distance_m") instanceof Number d ? d.doubleValue() : null)
                : null;
        BigDecimal cod = decimal(s.get("cod_amount"));
        String paymentMethod = ready != null ? str(ready, "payment_method") : (cod.signum() > 0 ? "COD" : "BANK_TRANSFER");
        String paymentStatus = settlement != null ? "COLLECTED"
                : (ready != null ? str(ready, "payment_status") : (cod.signum() > 0 ? "PENDING" : "PAID"));
        return new DriverShipmentResponse(
                orderId,
                ((Number) s.get("id")).longValue(),
                ((Number) s.get("store_id")).longValue(),
                nullableLong(s.get("shipper_id")),
                str(s, "status"),
                attempt == null ? str(s, "status") : str(attempt, "phase"),
                ((Number) s.get("delivery_version")).longValue(),
                attempt == null ? 0 : ((Number) attempt.get("attempt_number")).intValue(),
                str(s, "customer_name"),
                str(s, "phone"),
                str(s, "address"),
                customerLoc,
                storeLoc,
                attempt == null ? null : parseJson(attempt.get("route")),
                attempt != null && Boolean.TRUE.equals(attempt.get("route_is_fallback")),
                s.get("distance_km") instanceof Number d ? d.doubleValue() : null,
                decimal(s.get("fee")),
                cod,
                paymentMethod,
                paymentStatus,
                proof,
                attempt == null ? time(s, "assigned_at") : time(attempt, "assigned_at"),
                attempt == null ? null : time(attempt, "arrived_store_at"),
                attempt == null ? time(s, "picked_up_at") : time(attempt, "picked_up_at"),
                attempt == null ? time(s, "delivered_at") : time(attempt, "delivered_at"),
                attempt == null ? time(s, "failed_at") : time(attempt, "failed_at"),
                attempt == null ? null : str(attempt, "failure_code"),
                attempt == null ? null : str(attempt, "failure_note"),
                time(s, "created_at"),
                time(s, "updated_at")
        );
    }

    private void enqueueOutbox(String topic, Map<String, Object> shipment, int attemptNumber, String phase,
            Long shipperId, String proofUrl, BigDecimal codCollectedAmount, Instant codCollectedAt, String resolution) {
        UUID eventId = UUID.randomUUID();
        long orderId = ((Number) shipment.get("order_id")).longValue();
        long version = currentVersion(orderId);
        ObjectNode payload = json.createObjectNode();
        payload.put("orderId", orderId);
        payload.put("storeId", ((Number) shipment.get("store_id")).longValue());
        payload.put("shipmentId", ((Number) shipment.get("id")).longValue());
        payload.put("attemptNumber", attemptNumber);
        payload.put("phase", phase);
        payload.put("source", "DRIVER_APP");
        payload.put("simulationOnly", false);
        payload.put("version", version);
        if (shipperId != null) payload.put("shipperId", shipperId);
        if (proofUrl != null) {
            payload.put("proofRecorded", true);
            payload.put("proofUrl", proofUrl);
        } else {
            payload.put("proofRecorded", false);
        }
        if (codCollectedAmount != null) {
            payload.put("codCollectedAmount", codCollectedAmount);
            payload.put("codCollectedAt", (codCollectedAt == null ? Instant.now() : codCollectedAt).toString());
        }
        if (resolution != null) payload.put("resolution", resolution);
        DomainEvent event = new DomainEvent(eventId.toString(), currentCorrelation(eventId), topic,
                "shipping-service", Instant.now(), payload);
        jdbc.update("INSERT INTO " + OUTBOX + " (event_id,order_id,envelope) VALUES (?,?,?::jsonb)",
                eventId, orderId, events.toJson(event));
    }

    private record DriverIdentity(long id, long storeId, String fullName, String phone) {}

    private DriverIdentity verifyShipperWithIdentity(long shipperId, long storeId) {
        var instances = discovery.getInstances("identity-service");
        if (!instances.isEmpty()) {
            String bearer = extractBearer();
            if (bearer != null) {
                try {
                    JsonNode users = restClient.get()
                            .uri(instances.getFirst().getUri() + "/api/users?role=SHIPPER&storeId=" + storeId + "&size=200")
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + bearer)
                            .retrieve()
                            .body(JsonNode.class);
                    if (users != null && users.isArray()) {
                        for (JsonNode user : users) {
                            if (user.path("id").asLong() == shipperId
                                    && "SHIPPER".equals(user.path("role").asText())
                                    && "ACTIVE".equals(user.path("status").asText())
                                    && user.path("storeId").asLong() == storeId) {
                                return new DriverIdentity(
                                        shipperId, storeId,
                                        user.path("fullName").asText("Tài xế #" + shipperId),
                                        user.hasNonNull("phone") ? user.get("phone").asText() : null);
                            }
                        }
                        throw new ApiException(ErrorCode.VALIDATION_ERROR, "Tài xế không thuộc chi nhánh hoặc đang bị khóa.");
                    }
                } catch (ApiException ex) {
                    throw ex;
                } catch (Exception ex) {
                    LOG.warn("event=identity_shipper_lookup_failed shipperId={} reason={}", shipperId, ex.getClass().getSimpleName());
                }
            }
        }
        // Fallback only if identity-service lookup unavailable AND profile was already verified in shipping DB.
        Map<String, Object> existing = nullableRow("SELECT user_id, store_id, full_name, phone FROM " + PROFILES + " WHERE user_id=? AND store_id=?",
                shipperId, storeId);
        if (existing == null) {
            throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE, "Không thể xác minh tài xế từ identity-service.");
        }
        return new DriverIdentity(shipperId, storeId, str(existing, "full_name"), str(existing, "phone"));
    }

    private MapboxRouteProvider.Route safeFetchRoute(long storeId, Double destLat, Double destLng) {
        try {
            return routes.fetch(storeId, destLat, destLng);
        } catch (ApiException ex) {
            LOG.warn("event=route_fetch_unavailable storeId={} code={}", storeId, ex.getCode());
            return new MapboxRouteProvider.Route(null, 0, true, null, null);
        }
    }

    private void ensureProfile(long userId, long storeId, String fullName, String phone) {
        String safeName = (fullName == null || fullName.isBlank()) ? "Tài xế #" + userId : fullName.trim();
        jdbc.update("INSERT INTO " + PROFILES + " (user_id, store_id, full_name, phone, online_status, updated_at) "
                + "VALUES (?,?,?,?,'OFFLINE',clock_timestamp()) "
                + "ON CONFLICT (user_id) DO UPDATE SET "
                + "store_id=EXCLUDED.store_id, "
                + "full_name=CASE WHEN " + PROFILES + ".full_name LIKE 'Tài xế #%' AND EXCLUDED.full_name NOT LIKE 'Tài xế #%' THEN EXCLUDED.full_name ELSE " + PROFILES + ".full_name END, "
                + "phone=COALESCE(" + PROFILES + ".phone, EXCLUDED.phone)",
                userId, storeId, safeName, phone);
    }

    private DriverProfileResponse readProfile(long userId) {
        Map<String, Object> row = nullableRow("SELECT * FROM " + PROFILES + " WHERE user_id=?", userId);
        if (row == null) throw new ApiException(ErrorCode.RESOURCE_NOT_FOUND);
        return new DriverProfileResponse(
                ((Number) row.get("user_id")).longValue(),
                ((Number) row.get("store_id")).longValue(),
                str(row, "full_name"),
                str(row, "phone"),
                str(row, "vehicle_type"),
                str(row, "vehicle_plate"),
                str(row, "online_status"),
                ((Number) row.get("max_concurrent_orders")).intValue(),
                activeOrderCount(userId),
                time(row, "last_seen_at"),
                locations.getDriverLocation(userId)
        );
    }

    private DriverSummary loadDriverSummary(long shipperId) {
        Map<String, Object> row = nullableRow("SELECT user_id, store_id, full_name, phone, vehicle_type, vehicle_plate FROM " + PROFILES + " WHERE user_id=?", shipperId);
        if (row == null) {
            return new DriverSummary(shipperId, 0, "Tài xế #" + shipperId, null, "MOTORBIKE", null);
        }
        return new DriverSummary(
                ((Number) row.get("user_id")).longValue(),
                ((Number) row.get("store_id")).longValue(),
                str(row, "full_name"),
                str(row, "phone"),
                str(row, "vehicle_type"),
                str(row, "vehicle_plate")
        );
    }

    private CodSettlementResponse toSettlement(Map<String, Object> row) {
        long shipperId = ((Number) row.get("shipper_id")).longValue();
        Map<String, Object> profile = nullableRow("SELECT full_name FROM " + PROFILES + " WHERE user_id=?", shipperId);
        return new CodSettlementResponse(
                ((Number) row.get("id")).longValue(),
                ((Number) row.get("order_id")).longValue(),
                ((Number) row.get("shipment_id")).longValue(),
                ((Number) row.get("store_id")).longValue(),
                shipperId,
                profile == null ? "Tài xế #" + shipperId : str(profile, "full_name"),
                decimal(row.get("expected_amount")),
                decimal(row.get("collected_amount")),
                row.get("remitted_amount") == null ? null : decimal(row.get("remitted_amount")),
                row.get("variance_amount") == null ? null : decimal(row.get("variance_amount")),
                str(row, "status"),
                str(row, "note"),
                time(row, "collected_at"),
                time(row, "remitted_at"),
                nullableLong(row.get("verified_by"))
        );
    }

    private void refreshProfileStatus(long shipperId) {
        Map<String, Object> profile = nullableRow("SELECT online_status, max_concurrent_orders FROM " + PROFILES + " WHERE user_id=?", shipperId);
        if (profile == null) return;
        String current = str(profile, "online_status");
        if ("OFFLINE".equals(current)) return;
        int active = activeOrderCount(shipperId);
        int max = ((Number) profile.get("max_concurrent_orders")).intValue();
        String next = active >= max ? "BUSY" : "AVAILABLE";
        if (!current.equals(next)) {
            jdbc.update("UPDATE " + PROFILES + " SET online_status=?, updated_at=clock_timestamp() WHERE user_id=?", next, shipperId);
        }
    }

    private int activeOrderCount(long shipperId) {
        Integer count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM " + SHIPMENT + " WHERE shipper_id=? AND status IN ('ASSIGNED','PICKED_UP','SHIPPING')",
                Integer.class, shipperId);
        return count == null ? 0 : count;
    }

    private int maxConcurrent(long shipperId) {
        Integer max = jdbc.queryForObject("SELECT max_concurrent_orders FROM " + PROFILES + " WHERE user_id=?", Integer.class, shipperId);
        return max == null ? 3 : max;
    }

    private int nextAttemptNumber(long orderId) {
        Integer max = jdbc.queryForObject("SELECT COALESCE(MAX(attempt_number), 0) FROM " + ATTEMPTS + " WHERE order_id=?", Integer.class, orderId);
        return (max == null ? 0 : max) + 1;
    }

    private long currentVersion(long orderId) {
        Long v = jdbc.queryForObject("SELECT delivery_version FROM " + SHIPMENT + " WHERE order_id=?", Long.class, orderId);
        return v == null ? 0L : v;
    }

    private Map<String, Object> shipment(long orderId, boolean lock) {
        var found = nullableRow("SELECT id,order_id,customer_id,store_id,shipper_id,customer_name,phone,address,"
                + "latitude,longitude,fee,distance_km,cod_amount,status,delivery_mode,delivery_version,"
                + "simulation_mode,mock_version,ready_at,assigned_at,picked_up_at,delivered_at,failed_at,created_at,updated_at "
                + "FROM " + SHIPMENT + " WHERE order_id=?" + (lock ? " FOR UPDATE" : ""), orderId);
        if (found == null) throw new ApiException(ErrorCode.RESOURCE_NOT_FOUND);
        return found;
    }

    private Map<String, Object> latestAttempt(long orderId, boolean lock) {
        return nullableRow("SELECT * FROM " + ATTEMPTS + " WHERE order_id=? ORDER BY attempt_number DESC LIMIT 1"
                + (lock ? " FOR UPDATE" : ""), orderId);
    }

    private Map<String, Object> requireLatestAttempt(long orderId, boolean lock) {
        Map<String, Object> found = latestAttempt(orderId, lock);
        if (found == null) throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        return found;
    }

    private Map<String, Object> nullableRow(String sql, Object... args) {
        var rows = jdbc.queryForList(sql, args);
        return rows.isEmpty() ? null : rows.getFirst();
    }

    private void authorizeViewer(Map<String, Object> s) {
        CurrentActor actor = CurrentActor.require();
        if (actor.role() == Role.CUSTOMER) {
            access.requireOwner(nullableLong(s.get("customer_id")));
        } else if (actor.role() == Role.SHIPPER) {
            access.requireAssignedShipper(nullableLong(s.get("shipper_id")), ((Number) s.get("store_id")).longValue());
        } else if (actor.role() == Role.STAFF || actor.role() == Role.STORE_MANAGER || actor.role() == Role.ADMIN) {
            access.requireStore(((Number) s.get("store_id")).longValue());
        } else {
            throw new ApiException(ErrorCode.FORBIDDEN);
        }
    }

    private CurrentActor requireShipper() {
        CurrentActor actor = CurrentActor.require();
        if (actor.role() != Role.SHIPPER || actor.storeId() == null || actor.storeId() <= 0) {
            throw new ApiException(ErrorCode.FORBIDDEN);
        }
        return actor;
    }

    private CurrentActor requireStaffOrManager() {
        CurrentActor actor = CurrentActor.require();
        if (!Set.of(Role.STAFF, Role.STORE_MANAGER, Role.ADMIN).contains(actor.role())) {
            throw new ApiException(ErrorCode.FORBIDDEN);
        }
        return actor;
    }

    private CurrentActor requireManager() {
        CurrentActor actor = CurrentActor.require();
        if (!Set.of(Role.STORE_MANAGER, Role.ADMIN).contains(actor.role())) {
            throw new ApiException(ErrorCode.FORBIDDEN);
        }
        return actor;
    }

    private void checkVersion(Long expectedVersion, Map<String, Object> lockedShipment) {
        if (expectedVersion != null && expectedVersion != ((Number) lockedShipment.get("delivery_version")).longValue()) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Trạng thái giao hàng đã thay đổi, vui lòng tải lại.");
        }
    }

    private static String extractBearer() {
        var auth = SecurityContextHolder.getContext().getAuthentication();
        if (auth instanceof JwtAuthenticationToken jwt) {
            return jwt.getToken().getTokenValue();
        }
        return null;
    }

    private static String maskArea(String address) {
        if (address == null || address.isBlank()) return "";
        String[] parts = address.split(",");
        if (parts.length >= 2) {
            return parts[parts.length - 2].trim() + ", " + parts[parts.length - 1].trim();
        }
        return address.length() > 32 ? "..." + address.substring(address.length() - 28) : address;
    }

    private static void validateKey(String key) {
        if (key != null && !key.matches("[A-Za-z0-9._:-]{1,160}")) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
    }

    private static String currentCorrelation(UUID fallback) {
        String c = MDC.get("correlationId");
        return (c != null && c.matches("[A-Za-z0-9._-]{1,128}")) ? c : fallback.toString();
    }

    private static long requiredPositiveLong(JsonNode node, String field) {
        JsonNode v = node.path(field);
        if (!v.canConvertToLong() || v.longValue() <= 0) throw new IllegalArgumentException("Invalid " + field);
        return v.longValue();
    }

    private static BigDecimal requiredMoney(JsonNode node, String field) {
        JsonNode v = node.path(field);
        if (!v.isNumber() || v.decimalValue().signum() < 0) throw new IllegalArgumentException("Invalid " + field);
        return v.decimalValue().setScale(0, RoundingMode.HALF_UP);
    }

    private JsonNode parseJson(Object value) {
        if (value == null) return null;
        try {
            return json.readTree(value.toString());
        } catch (Exception ex) {
            return null;
        }
    }

    private static String str(Map<String, Object> row, String col) {
        if (row == null) return null;
        Object val = row.get(col);
        return val == null ? null : val.toString();
    }

    private static Long nullableLong(Object val) {
        return val instanceof Number n ? n.longValue() : null;
    }

    private static BigDecimal decimal(Object val) {
        if (val instanceof BigDecimal bd) return bd;
        if (val instanceof Number n) return BigDecimal.valueOf(n.longValue());
        return BigDecimal.ZERO;
    }

    private static Instant time(Map<String, Object> row, String col) {
        if (row == null) return null;
        Object val = row.get(col);
        if (val instanceof Timestamp ts) return ts.toInstant();
        if (val instanceof Instant i) return i;
        return null;
    }
}
