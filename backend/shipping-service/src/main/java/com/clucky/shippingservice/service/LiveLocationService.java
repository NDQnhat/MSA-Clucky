package com.clucky.shippingservice.service;

import com.clucky.shippingservice.dto.LiveDeliveryDto.DriverLocation;
import com.clucky.shippingservice.dto.LiveDeliveryDto.LocationUpdateRequest;
import com.clucky.shippingservice.dto.LiveDeliveryDto.LocationUpdateResult;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.geo.Point;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter;

/** Hot-path GPS tracking via Redis (TTL + Geo + Pub/Sub) with SSE fan-out and throttled DB history. */
@Service
public class LiveLocationService {
    private static final Logger LOG = LoggerFactory.getLogger(LiveLocationService.class);
    private static final Duration LOC_TTL = Duration.ofSeconds(90);
    private static final double STALE_SECONDS = 25.0;
    private static final double MAX_ACCURACY_METERS = 150.0;
    private static final double MAX_PLAUSIBLE_SPEED_MPS = 42.0; // ~151 km/h
    private static final long HISTORY_MIN_INTERVAL_MS = 20_000L;
    private static final double HISTORY_MIN_DISTANCE_M = 30.0;
    private static final long SSE_TIMEOUT_MS = 5 * 60 * 1000L;
    private static final String LOC_PREFIX = "clucky:ship:driver:loc:";
    private static final String GEO_PREFIX = "clucky:ship:drivers:store:";
    private static final String CHANNEL_PREFIX = "shipping:track:";

    private record PersistedPoint(double lat, double lng, long epochMs) {}

    private final StringRedisTemplate redis;
    private final JdbcTemplate jdbc;
    private final ObjectMapper mapper;
    private final Map<Long, CopyOnWriteArrayList<SseEmitter>> emittersByOrder = new ConcurrentHashMap<>();
    private final Map<Long, PersistedPoint> lastPersistedByOrder = new ConcurrentHashMap<>();

    public LiveLocationService(StringRedisTemplate redis, JdbcTemplate jdbc, ObjectMapper mapper) {
        this.redis = redis;
        this.jdbc = jdbc;
        this.mapper = mapper;
    }

    public LocationUpdateResult recordDriverLocation(long shipperId, long storeId, LocationUpdateRequest req) {
        double lat = req.lat();
        double lng = req.lng();
        if (!MapboxRouteProvider.valid(lat, lng)) {
            return new LocationUpdateResult(false, "INVALID_COORDINATES", getDriverLocation(shipperId));
        }
        if (req.accuracyM() != null && req.accuracyM() > MAX_ACCURACY_METERS) {
            return new LocationUpdateResult(false, "LOW_ACCURACY", getDriverLocation(shipperId));
        }

        Instant now = Instant.now();
        DriverLocation previous = readRawLocation(shipperId);
        if (previous != null && previous.updatedAt() != null) {
            double dtSec = Math.max(0.5, Duration.between(previous.updatedAt(), now).toMillis() / 1000.0);
            double distM = MapboxRouteProvider.haversineMeters(previous.lat(), previous.lng(), lat, lng);
            double speed = distM / dtSec;
            if (dtSec < 120 && distM > 200 && speed > MAX_PLAUSIBLE_SPEED_MPS) {
                LOG.warn("event=driver_gps_spike shipperId={} speedMps={} distM={}", shipperId, Math.round(speed), Math.round(distM));
                return new LocationUpdateResult(false, "IMPLAUSIBLE_SPEED", toPublicLocation(previous, now));
            }
        }

        ObjectNode payload = mapper.createObjectNode();
        payload.put("shipperId", shipperId);
        payload.put("storeId", storeId);
        payload.put("lat", lat);
        payload.put("lng", lng);
        if (req.heading() != null) payload.put("heading", req.heading());
        if (req.speedMps() != null) payload.put("speedMps", req.speedMps());
        if (req.accuracyM() != null) payload.put("accuracyM", req.accuracyM());
        payload.put("updatedAt", now.toString());

        try {
            redis.opsForValue().set(LOC_PREFIX + shipperId, mapper.writeValueAsString(payload), LOC_TTL);
            String onlineStatus = queryOnlineStatus(shipperId);
            if ("AVAILABLE".equals(onlineStatus) || "BUSY".equals(onlineStatus)) {
                redis.opsForGeo().add(GEO_PREFIX + storeId, new Point(lng, lat), String.valueOf(shipperId));
            }
        } catch (Exception ex) {
            LOG.warn("event=driver_gps_redis_error shipperId={} reason={}", shipperId, ex.getClass().getSimpleName());
        }

        jdbc.update("UPDATE shipping_service.shipper_profiles SET last_seen_at=clock_timestamp(), updated_at=clock_timestamp() WHERE user_id=?",
                shipperId);

        DriverLocation saved = new DriverLocation(lat, lng, req.heading(), req.speedMps(), req.accuracyM(), now, false);

        List<Map<String, Object>> activeShipments = jdbc.queryForList(
                "SELECT id, order_id FROM shipping_service.shipments WHERE shipper_id=? AND status IN ('ASSIGNED','PICKED_UP','SHIPPING')",
                shipperId);
        for (Map<String, Object> row : activeShipments) {
            long shipmentId = ((Number) row.get("id")).longValue();
            long orderId = ((Number) row.get("order_id")).longValue();
            if (req.orderId() == null || req.orderId() == orderId) {
                persistThrottledHistory(shipmentId, orderId, shipperId, saved);
            }
            publishLocationEvent(orderId, saved);
        }
        if (req.orderId() != null) {
            boolean alreadyIncluded = activeShipments.stream()
                    .anyMatch(row -> ((Number) row.get("order_id")).longValue() == req.orderId());
            if (!alreadyIncluded) {
                LOG.debug("event=driver_gps_unassigned_order shipperId={} orderId={}", shipperId, req.orderId());
            }
        }
        return new LocationUpdateResult(true, "OK", saved);
    }

    public void updateGeoPresence(long shipperId, long storeId, String onlineStatus, Double lat, Double lng) {
        try {
            if ("OFFLINE".equals(onlineStatus)) {
                redis.opsForZSet().remove(GEO_PREFIX + storeId, String.valueOf(shipperId));
            } else if (lat != null && lng != null && MapboxRouteProvider.valid(lat, lng)) {
                redis.opsForGeo().add(GEO_PREFIX + storeId, new Point(lng, lat), String.valueOf(shipperId));
                ObjectNode payload = mapper.createObjectNode();
                payload.put("shipperId", shipperId);
                payload.put("storeId", storeId);
                payload.put("lat", lat);
                payload.put("lng", lng);
                payload.put("updatedAt", Instant.now().toString());
                redis.opsForValue().set(LOC_PREFIX + shipperId, mapper.writeValueAsString(payload), LOC_TTL);
            }
        } catch (Exception ex) {
            LOG.warn("event=driver_presence_redis_error shipperId={} reason={}", shipperId, ex.getClass().getSimpleName());
        }
    }

    public DriverLocation getDriverLocation(Long shipperId) {
        if (shipperId == null || shipperId <= 0) return null;
        DriverLocation raw = readRawLocation(shipperId);
        return raw == null ? null : toPublicLocation(raw, Instant.now());
    }

    public void publishStatusChange(long orderId, String status, String phase, long version) {
        ObjectNode event = mapper.createObjectNode();
        event.put("type", "status");
        event.put("orderId", orderId);
        event.put("status", status);
        event.put("phase", phase == null ? status : phase);
        event.put("version", version);
        event.put("serverNow", Instant.now().toString());
        publishRaw(orderId, event);
    }

    public void publishLocationEvent(long orderId, DriverLocation loc) {
        ObjectNode event = mapper.createObjectNode();
        event.put("type", "location");
        event.put("orderId", orderId);
        event.put("serverNow", Instant.now().toString());
        event.set("location", mapper.valueToTree(loc));
        publishRaw(orderId, event);
    }

    public SseEmitter subscribe(long orderId, Object initialSnapshot) {
        SseEmitter emitter = new SseEmitter(SSE_TIMEOUT_MS);
        emittersByOrder.computeIfAbsent(orderId, ignored -> new CopyOnWriteArrayList<>()).add(emitter);
        Runnable cleanup = () -> removeEmitter(orderId, emitter);
        emitter.onCompletion(cleanup);
        emitter.onTimeout(cleanup);
        emitter.onError(ignored -> cleanup.run());
        try {
            emitter.send(SseEmitter.event()
                    .name("snapshot")
                    .data(mapper.writeValueAsString(initialSnapshot)));
        } catch (IOException | IllegalStateException ex) {
            cleanup.run();
        }
        return emitter;
    }

    public void onRedisMessage(byte[] channelBytes, byte[] bodyBytes) {
        try {
            String channel = new String(channelBytes, StandardCharsets.UTF_8);
            if (!channel.startsWith(CHANNEL_PREFIX)) return;
            long orderId = Long.parseLong(channel.substring(CHANNEL_PREFIX.length()));
            var list = emittersByOrder.get(orderId);
            if (list == null || list.isEmpty()) return;
            String body = new String(bodyBytes, StandardCharsets.UTF_8);
            String eventName = mapper.readTree(body).path("type").asText("location");
            for (SseEmitter emitter : list) {
                try {
                    emitter.send(SseEmitter.event().name(eventName).data(body));
                } catch (IOException | IllegalStateException ex) {
                    removeEmitter(orderId, emitter);
                }
            }
        } catch (Exception ex) {
            LOG.debug("event=sse_dispatch_skip reason={}", ex.getClass().getSimpleName());
        }
    }

    @Scheduled(fixedDelay = 15_000)
    public void sendHeartbeats() {
        for (var entry : emittersByOrder.entrySet()) {
            long orderId = entry.getKey();
            for (SseEmitter emitter : entry.getValue()) {
                try {
                    emitter.send(SseEmitter.event().comment("keep-alive"));
                } catch (IOException | IllegalStateException ex) {
                    removeEmitter(orderId, emitter);
                }
            }
        }
    }

    private void removeEmitter(long orderId, SseEmitter emitter) {
        var list = emittersByOrder.get(orderId);
        if (list != null) {
            list.remove(emitter);
            if (list.isEmpty()) {
                emittersByOrder.remove(orderId, list);
            }
        }
    }

    private void publishRaw(long orderId, ObjectNode node) {
        try {
            String json = mapper.writeValueAsString(node);
            redis.convertAndSend(CHANNEL_PREFIX + orderId, json);
        } catch (Exception ex) {
            // Fallback to local SSE fan-out if Redis Pub/Sub is transiently unavailable.
            LOG.debug("event=redis_pubsub_fallback orderId={} reason={}", orderId, ex.getClass().getSimpleName());
            try {
                byte[] channel = (CHANNEL_PREFIX + orderId).getBytes(StandardCharsets.UTF_8);
                byte[] body = mapper.writeValueAsBytes(node);
                onRedisMessage(channel, body);
            } catch (Exception ignored) { }
        }
    }

    private void persistThrottledHistory(long shipmentId, long orderId, long shipperId, DriverLocation loc) {
        long nowMs = loc.updatedAt().toEpochMilli();
        PersistedPoint prev = lastPersistedByOrder.get(orderId);
        if (prev != null) {
            long elapsed = nowMs - prev.epochMs();
            double moved = MapboxRouteProvider.haversineMeters(prev.lat(), prev.lng(), loc.lat(), loc.lng());
            if (elapsed < HISTORY_MIN_INTERVAL_MS && moved < HISTORY_MIN_DISTANCE_M) {
                return;
            }
        }
        try {
            jdbc.update("INSERT INTO shipping_service.shipment_location_history "
                    + "(shipment_id, order_id, shipper_id, lat, lng, heading, speed_mps, accuracy_m, recorded_at) "
                    + "VALUES (?,?,?,?,?,?,?,?,clock_timestamp())",
                    shipmentId, orderId, shipperId, loc.lat(), loc.lng(), loc.heading(), loc.speedMps(), loc.accuracyM());
            lastPersistedByOrder.put(orderId, new PersistedPoint(loc.lat(), loc.lng(), nowMs));
        } catch (Exception ex) {
            LOG.warn("event=location_history_write_failed orderId={} reason={}", orderId, ex.getClass().getSimpleName());
        }
    }

    private DriverLocation readRawLocation(long shipperId) {
        try {
            String raw = redis.opsForValue().get(LOC_PREFIX + shipperId);
            if (raw == null || raw.isBlank()) return null;
            var node = mapper.readTree(raw);
            double lat = node.path("lat").asDouble(Double.NaN);
            double lng = node.path("lng").asDouble(Double.NaN);
            if (!MapboxRouteProvider.valid(lat, lng)) return null;
            Double heading = node.hasNonNull("heading") ? node.get("heading").asDouble() : null;
            Double speed = node.hasNonNull("speedMps") ? node.get("speedMps").asDouble() : null;
            Double accuracy = node.hasNonNull("accuracyM") ? node.get("accuracyM").asDouble() : null;
            Instant updatedAt = node.hasNonNull("updatedAt") ? Instant.parse(node.get("updatedAt").asText()) : Instant.now();
            return new DriverLocation(lat, lng, heading, speed, accuracy, updatedAt, false);
        } catch (Exception ex) {
            return null;
        }
    }

    private DriverLocation toPublicLocation(DriverLocation raw, Instant now) {
        boolean stale = raw.updatedAt() == null
                || Duration.between(raw.updatedAt(), now).toMillis() > STALE_SECONDS * 1000.0;
        return new DriverLocation(raw.lat(), raw.lng(), raw.heading(), raw.speedMps(),
                raw.accuracyM(), raw.updatedAt(), stale);
    }

    private String queryOnlineStatus(long shipperId) {
        var rows = jdbc.queryForList(
                "SELECT online_status FROM shipping_service.shipper_profiles WHERE user_id=?",
                String.class, shipperId);
        return rows.isEmpty() ? "OFFLINE" : rows.getFirst();
    }

    public void evictOrderHistoryCache(long orderId) {
        lastPersistedByOrder.remove(orderId);
    }

    public Set<Long> trackedOrders() {
        return emittersByOrder.keySet();
    }
}
