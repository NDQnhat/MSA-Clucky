package com.clucky.shippingservice.service;

import com.clucky.shippingservice.exception.ApiException;
import com.clucky.shippingservice.exception.ErrorCode;
import com.fasterxml.jackson.databind.JsonNode;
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

/** Saves the actual drivable Mapbox geometry; a straight line is never substituted. */
@Component
public class MockRouteProvider {
    public record Route(JsonNode geometry, double distanceMeters) {}
    public record Store(long id, Double latitude, Double longitude) {}

    private final DiscoveryClient discovery;
    private final RestClient rest;
    private final String mapboxToken;

    public MockRouteProvider(DiscoveryClient discovery, RestClient.Builder builder,
            @Value("${clucky.shipping.mock.mapbox-token:}") String mapboxToken) {
        this.discovery = discovery;
        this.mapboxToken = mapboxToken;
        var factory = new JdkClientHttpRequestFactory(HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(3)).build());
        factory.setReadTimeout(Duration.ofSeconds(6));
        this.rest = builder.requestFactory(factory).build();
    }

    public Route fetch(long storeId, double toLat, double toLon) {
        if (!valid(toLat, toLon)) throw new ApiException(ErrorCode.VALIDATION_ERROR);
        var stores = discovery.getInstances("catalog-store-service");
        if (stores.isEmpty()) throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        Store store;
        try {
            store = rest.get().uri(stores.getFirst().getUri() + "/api/stores/" + storeId)
                    .retrieve().body(Store.class);
            if (store == null || store.id() != storeId || store.latitude() == null
                    || store.longitude() == null || !valid(store.latitude(), store.longitude())) {
                throw new ApiException(ErrorCode.UPSTREAM_ERROR);
            }
        } catch (RestClientException | IllegalArgumentException failure) {
            throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        }
        if (mapboxToken == null || mapboxToken.isBlank()) {
            return fallbackStraightLine(store.latitude(), store.longitude(), toLat, toLon);
        }
        try {
            String path = store.longitude() + "," + store.latitude() + ";" + toLon + "," + toLat;
            String url = "https://api.mapbox.com/directions/v5/mapbox/driving/" + path
                    + "?alternatives=false&steps=false&overview=full&geometries=geojson&access_token="
                    + URLEncoder.encode(mapboxToken, StandardCharsets.UTF_8);
            JsonNode directions = rest.get().uri(java.net.URI.create(url)).retrieve().body(JsonNode.class);
            if (directions == null || !"Ok".equals(directions.path("code").asText())
                    || !directions.path("routes").isArray() || directions.path("routes").isEmpty()) {
                return fallbackStraightLine(store.latitude(), store.longitude(), toLat, toLon);
            }
            JsonNode first = directions.path("routes").get(0);
            JsonNode geometry = first.path("geometry");
            if (!"LineString".equals(geometry.path("type").asText())
                    || !geometry.path("coordinates").isArray()
                    || geometry.path("coordinates").size() < 2
                    || geometry.path("coordinates").size() > 15000
                    || !first.path("distance").isNumber()
                    || !Double.isFinite(first.path("distance").asDouble())) {
                return fallbackStraightLine(store.latitude(), store.longitude(), toLat, toLon);
            }
            for (JsonNode point : geometry.path("coordinates")) {
                if (!point.isArray() || point.size() < 2 || !point.get(0).isNumber()
                        || !point.get(1).isNumber() || !valid(point.get(1).asDouble(), point.get(0).asDouble())) {
                    return fallbackStraightLine(store.latitude(), store.longitude(), toLat, toLon);
                }
            }
            return new Route(geometry.deepCopy(), first.path("distance").asDouble());
        } catch (RestClientException | IllegalArgumentException failure) {
            return fallbackStraightLine(store.latitude(), store.longitude(), toLat, toLon);
        }
    }

    private Route fallbackStraightLine(double fromLat, double fromLon, double toLat, double toLon) {
        var mapper = new com.fasterxml.jackson.databind.ObjectMapper();
        var geo = mapper.createObjectNode().put("type", "LineString");
        var coords = geo.putArray("coordinates");
        coords.addArray().add(fromLon).add(fromLat);
        coords.addArray().add((fromLon + toLon) / 2.0).add((fromLat + toLat) / 2.0);
        coords.addArray().add(toLon).add(toLat);
        double dLat = Math.toRadians(toLat - fromLat);
        double dLon = Math.toRadians(toLon - fromLon);
        double a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
                + Math.cos(Math.toRadians(fromLat)) * Math.cos(Math.toRadians(toLat))
                * Math.sin(dLon / 2) * Math.sin(dLon / 2);
        double meters = Math.max(100.0, 6_371_000.0 * 2.0 * Math.atan2(Math.sqrt(a), Math.sqrt(1.0 - a)));
        return new Route(geo, meters);
    }

    private static boolean valid(double latitude, double longitude) {
        return Double.isFinite(latitude) && Double.isFinite(longitude)
                && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;
    }
}
