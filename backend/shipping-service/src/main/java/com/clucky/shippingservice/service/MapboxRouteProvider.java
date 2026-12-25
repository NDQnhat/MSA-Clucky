package com.clucky.shippingservice.service;

import com.clucky.shippingservice.exception.ApiException;
import com.clucky.shippingservice.exception.ErrorCode;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.cloud.client.discovery.DiscoveryClient;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;

/** Fetches drivable routes from Mapbox Directions API and reports fallback explicitly. */
@Component
public class MapboxRouteProvider {
    public record Route(JsonNode geometry, double distanceMeters, boolean fallback,
                        Double storeLat, Double storeLng) {}
    public record Store(long id, Double latitude, Double longitude) {}

    private final DiscoveryClient discovery;
    private final RestClient rest;
    private final ObjectMapper mapper;
    private final String mapboxToken;

    public MapboxRouteProvider(DiscoveryClient discovery, RestClient.Builder builder, ObjectMapper mapper,
            @Value("${clucky.shipping.mock.mapbox-token:}") String mapboxToken) {
        this.discovery = discovery;
        this.mapper = mapper;
        this.mapboxToken = mapboxToken;
        var factory = new JdkClientHttpRequestFactory(HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(3)).build());
        factory.setReadTimeout(Duration.ofSeconds(6));
        this.rest = builder.requestFactory(factory).build();
    }

    public Store fetchStore(long storeId) {
        var stores = discovery.getInstances("catalog-store-service");
        if (stores.isEmpty()) throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        try {
            Store store = rest.get().uri(stores.getFirst().getUri() + "/api/stores/" + storeId)
                    .retrieve().body(Store.class);
            if (store == null || store.id() != storeId || store.latitude() == null
                    || store.longitude() == null || !valid(store.latitude(), store.longitude())) {
                throw new ApiException(ErrorCode.UPSTREAM_ERROR);
            }
            return store;
        } catch (RestClientException | IllegalArgumentException failure) {
            throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        }
    }

    public Route fetch(long storeId, Double toLat, Double toLon) {
        Store store = fetchStore(storeId);
        if (toLat == null || toLon == null || !valid(toLat, toLon)) {
            return new Route(null, 0, true, store.latitude(), store.longitude());
        }
        return fetchBetween(store.latitude(), store.longitude(), toLat, toLon, store.latitude(), store.longitude());
    }

    public Route fetchBetween(double fromLat, double fromLon, double toLat, double toLon,
            Double storeLat, Double storeLng) {
        if (!valid(fromLat, fromLon) || !valid(toLat, toLon)) {
            return fallbackStraightLine(fromLat, fromLon, toLat, toLon, storeLat, storeLng);
        }
        if (mapboxToken == null || mapboxToken.isBlank()) {
            return fallbackStraightLine(fromLat, fromLon, toLat, toLon, storeLat, storeLng);
        }
        try {
            String path = fromLon + "," + fromLat + ";" + toLon + "," + toLat;
            String url = "https://api.mapbox.com/directions/v5/mapbox/driving/" + path
                    + "?alternatives=false&steps=false&overview=full&geometries=geojson&access_token="
                    + URLEncoder.encode(mapboxToken, StandardCharsets.UTF_8);
            JsonNode directions = rest.get().uri(URI.create(url)).retrieve().body(JsonNode.class);
            if (directions == null || !"Ok".equals(directions.path("code").asText())
                    || !directions.path("routes").isArray() || directions.path("routes").isEmpty()) {
                return fallbackStraightLine(fromLat, fromLon, toLat, toLon, storeLat, storeLng);
            }
            JsonNode first = directions.path("routes").get(0);
            JsonNode geometry = first.path("geometry");
            if (!"LineString".equals(geometry.path("type").asText())
                    || !geometry.path("coordinates").isArray()
                    || geometry.path("coordinates").size() < 2
                    || geometry.path("coordinates").size() > 15000
                    || !first.path("distance").isNumber()
                    || !Double.isFinite(first.path("distance").asDouble())) {
                return fallbackStraightLine(fromLat, fromLon, toLat, toLon, storeLat, storeLng);
            }
            for (JsonNode point : geometry.path("coordinates")) {
                if (!point.isArray() || point.size() < 2 || !point.get(0).isNumber()
                        || !point.get(1).isNumber() || !valid(point.get(1).asDouble(), point.get(0).asDouble())) {
                    return fallbackStraightLine(fromLat, fromLon, toLat, toLon, storeLat, storeLng);
                }
            }
            return new Route(geometry.deepCopy(), first.path("distance").asDouble(), false, storeLat, storeLng);
        } catch (RestClientException | IllegalArgumentException failure) {
            return fallbackStraightLine(fromLat, fromLon, toLat, toLon, storeLat, storeLng);
        }
    }

    private Route fallbackStraightLine(double fromLat, double fromLon, double toLat, double toLon,
            Double storeLat, Double storeLng) {
        var geo = mapper.createObjectNode().put("type", "LineString");
        var coords = geo.putArray("coordinates");
        coords.addArray().add(fromLon).add(fromLat);
        coords.addArray().add((fromLon + toLon) / 2.0).add((fromLat + toLat) / 2.0);
        coords.addArray().add(toLon).add(toLat);
        double meters = Math.max(50.0, haversineMeters(fromLat, fromLon, toLat, toLon));
        return new Route(geo, meters, true, storeLat, storeLng);
    }

    public static double haversineMeters(double lat1, double lon1, double lat2, double lon2) {
        double dLat = Math.toRadians(lat2 - lat1);
        double dLon = Math.toRadians(lon2 - lon1);
        double a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
                + Math.cos(Math.toRadians(lat1)) * Math.cos(Math.toRadians(lat2))
                * Math.sin(dLon / 2) * Math.sin(dLon / 2);
        return 6_371_000.0 * 2.0 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0.0, 1.0 - a)));
    }

    public static boolean valid(double latitude, double longitude) {
        return Double.isFinite(latitude) && Double.isFinite(longitude)
                && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;
    }
}
