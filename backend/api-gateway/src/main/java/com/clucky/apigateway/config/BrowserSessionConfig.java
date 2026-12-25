package com.clucky.apigateway.config;

import com.clucky.apigateway.dto.ApiError;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.net.URI;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.web.cors.CorsConfiguration;
import org.springframework.web.cors.reactive.CorsWebFilter;
import org.springframework.web.cors.reactive.UrlBasedCorsConfigurationSource;
import org.springframework.web.server.WebFilter;

@Configuration(proxyBeanMethods = false)
public class BrowserSessionConfig {
    private static final Set<String> SAFE_METHODS = Set.of("GET", "HEAD", "OPTIONS");
    private static final Set<String> PUBLIC_AUTH_POST_PATHS = Set.of(
            "/api/auth/register", "/api/auth/resend-otp", "/api/auth/verify-otp",
            "/api/auth/login", "/api/auth/refresh", "/api/auth/logout",
            "/api/auth/forgot-password", "/api/auth/reset-password",
            "/api/auth/google", "/api/auth/google/complete",
            "/api/auth/branch/challenge", "/api/auth/branch/finish",
            "/api/auth/driver/login", "/api/auth/driver/refresh", "/api/auth/driver/logout");
    private static final Set<String> DRIVER_MOBILE_AUTH_PATHS = Set.of(
            "/api/auth/driver/login", "/api/auth/driver/refresh", "/api/auth/driver/logout");
    private static final Set<String> DRIVER_MOBILE_PROTECTED_PATHS = Set.of(
            "/api/auth/driver/session", "/api/auth/driver/change-password");
    private final List<String> customerOrigins;
    private final List<String> adminOrigins;
    private final List<String> driverOrigins;
    private final TrustedProxyResolver trustedProxies;

    public BrowserSessionConfig(List<String> customerOrigins, List<String> adminOrigins) {
        this(customerOrigins, adminOrigins, List.of(), TrustedProxyResolver.DEFAULT_CIDRS);
    }

    public BrowserSessionConfig(List<String> customerOrigins, List<String> adminOrigins, List<String> trustedProxyCidrs) {
        this(customerOrigins, adminOrigins, List.of(), trustedProxyCidrs);
    }

    @org.springframework.beans.factory.annotation.Autowired
    public BrowserSessionConfig(
            @Value("${clucky.auth.customer-origins}") List<String> customerOrigins,
            @Value("${clucky.auth.admin-origins}") List<String> adminOrigins,
            @Value("${clucky.auth.driver-origins:}") List<String> driverOrigins,
            @Value("${clucky.security.trusted-proxy-cidrs:127.0.0.1/32,::1/128}") List<String> trustedProxyCidrs) {
        this.customerOrigins = customerOrigins.stream().map(BrowserSessionConfig::normalizeOrigin).toList();
        this.adminOrigins = adminOrigins.stream().map(BrowserSessionConfig::normalizeOrigin).toList();
        this.driverOrigins = driverOrigins == null ? List.of()
                : driverOrigins.stream().filter(s -> s != null && !s.isBlank()).map(BrowserSessionConfig::normalizeOrigin).toList();
        List<String> parsedCidrs = trustedProxyCidrs.stream()
                .flatMap(entry -> java.util.Arrays.stream(entry.split(",")))
                .map(String::trim)
                .filter(entry -> !entry.isEmpty())
                .toList();
        this.trustedProxies = new TrustedProxyResolver(parsedCidrs);
    }

    @Bean
    @Order(-300)
    CorsWebFilter browserCorsFilter() {
        CorsConfiguration cors = new CorsConfiguration();
        customerOrigins.forEach(cors::addAllowedOrigin);
        adminOrigins.forEach(cors::addAllowedOrigin);
        driverOrigins.forEach(cors::addAllowedOrigin);
        cors.setAllowCredentials(true);
        cors.setAllowedMethods(List.of("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"));
        cors.setAllowedHeaders(List.of("Content-Type", "Authorization", "Accept-Language",
                "X-Clucky-Client", "X-Guest-Session-Id", "X-Session-Id", "X-Correlation-ID", "Idempotency-Key"));
        cors.setExposedHeaders(List.of("X-Correlation-ID", "X-Guest-Session-Id"));
        UrlBasedCorsConfigurationSource source = new UrlBasedCorsConfigurationSource();
        source.registerCorsConfiguration("/api/**", cors);
        return new CorsWebFilter(source);
    }

    @Bean
    @Order(-200)
    WebFilter browserSessionFilter(ObjectMapper mapper) {
        return (exchange, chain) -> {
            var request = exchange.getRequest();
            String path = request.getPath().value();
            if (!path.startsWith("/api/")) return chain.filter(exchange);
            exchange.getResponse().getHeaders().setCacheControl("no-store");
            if ("POST".equals(request.getMethod().name()) && "/api/payments/webhook/sepay".equals(path)) {
                var forwarded = request.mutate().headers(headers -> {
                    headers.remove(HttpHeaders.COOKIE);
                    headers.remove("X-Clucky-Client");
                }).build();
                return chain.filter(exchange.mutate().request(forwarded).build());
            }
            String client = request.getHeaders().getFirst("X-Clucky-Client");
            boolean admin = "admin".equals(client);
            String cookieName = admin ? "clucky_admin_access" : "clucky_customer_access";
            var cookie = request.getCookies().getFirst(cookieName);
            boolean authMutation = path.startsWith("/api/auth/")
                    && !SAFE_METHODS.contains(request.getMethod().name());
            boolean publicAuthMutation = "POST".equals(request.getMethod().name())
                    && PUBLIC_AUTH_POST_PATHS.contains(path);
            boolean hasCluckyCookie = request.getCookies().keySet().stream().anyMatch(name -> name.startsWith("clucky_"));
            boolean isDriverMobilePublicAuth = DRIVER_MOBILE_AUTH_PATHS.contains(path) && client == null && !hasCluckyCookie;
            boolean isDriverMobileProtectedAuth = DRIVER_MOBILE_PROTECTED_PATHS.contains(path) && client == null && !hasCluckyCookie;
            boolean cookieMutation = !SAFE_METHODS.contains(request.getMethod().name()) && hasCluckyCookie;
            String origin = request.getHeaders().getOrigin();
            if (origin == null) origin = refererOrigin(request.getHeaders().getFirst(HttpHeaders.REFERER));
            boolean invalidClient = client != null && !Set.of("customer", "admin").contains(client);
            boolean originAllowed = (admin ? adminOrigins : customerOrigins).contains(normalizeOrigin(origin == null ? "" : origin));
            boolean invalidOrigin = origin == null || !originAllowed;
            if (invalidClient || (!isDriverMobilePublicAuth && !isDriverMobileProtectedAuth
                    && (authMutation || cookieMutation || (client != null && origin != null))
                    && invalidOrigin)) {
                exchange.getAttributes().put(CorrelationIdFilter.ERROR_CODE, "FORBIDDEN");
                exchange.getResponse().setStatusCode(HttpStatus.FORBIDDEN);
                exchange.getResponse().getHeaders().setContentType(MediaType.APPLICATION_JSON);
                byte[] body;
                try {
                    body = mapper.writeValueAsBytes(ApiError.of(HttpStatus.FORBIDDEN, path));
                } catch (java.io.IOException failure) {
                    return reactor.core.publisher.Mono.error(failure);
                }
                return exchange.getResponse().writeWith(reactor.core.publisher.Mono.just(
                        exchange.getResponse().bufferFactory().wrap(body)));
            }
            String clientIp = trustedProxies.resolveClientIp(request);
            var forwarded = request.mutate().headers(headers -> {
                // Never trust a browser-supplied value. The gateway overwrites this
                // internal header with the resolved client IP (honoring X-Real-IP only
                // from configured trusted proxy CIDRs).
                headers.remove("X-Clucky-Client-IP");
                if (clientIp != null && !clientIp.isBlank()) headers.set("X-Clucky-Client-IP", clientIp);
                if ((authMutation && !isDriverMobileProtectedAuth) || client != null) headers.remove(HttpHeaders.AUTHORIZATION);
                boolean publicReadOnlyCustomerPath = !admin
                        && ((request.getMethod() == org.springframework.http.HttpMethod.GET
                            && (path.equals("/api/stores") || path.matches("/api/stores/\\d+")
                                || path.startsWith("/api/catalog/categories")
                                || path.startsWith("/api/catalog/products")
                                || path.startsWith("/api/catalog/combos")
                                || path.startsWith("/api/locations/")
                                || path.equals("/api/loyalty/policy")
                                || path.startsWith("/api/legal/public/")
                                || path.equals("/api/promotions/banners")
                                || path.equals("/api/promotions/vouchers/available")
                                || path.matches("/api/reviews/products/\\d+")
                                || path.startsWith("/api/reports/public/")
                                || path.equals("/api/assistant/health")
                                || path.equals("/api/assistant/history")))
                        || (request.getMethod() == org.springframework.http.HttpMethod.POST
                            && path.equals("/api/assistant/chat")));
                // Auth mutations still need the access cookie when the endpoint is
                // protected (for example, changing a session limit). Public read-only
                // storefront and guest assistant endpoints must not fail with 401 when
                // a stale cookie exists.
                if (!publicAuthMutation && !publicReadOnlyCustomerPath && client != null && cookie != null) {
                    headers.setBearerAuth(cookie.getValue());
                }
                if (!path.startsWith("/api/auth/")) headers.remove(HttpHeaders.COOKIE);
            }).build();
            return chain.filter(exchange.mutate().request(forwarded).build());
        };
    }

    private static String normalizeOrigin(String origin) {
        return origin.strip().toLowerCase(Locale.ROOT).replaceAll("/+$", "");
    }

    private static String refererOrigin(String referer) {
        if (referer == null) return null;
        try {
            URI uri = URI.create(referer);
            if (uri.getHost() == null || uri.getUserInfo() != null
                    || !("http".equalsIgnoreCase(uri.getScheme()) || "https".equalsIgnoreCase(uri.getScheme()))) {
                return null;
            }
            return uri.getScheme() + "://" + uri.getRawAuthority();
        } catch (IllegalArgumentException failure) {
            return null;
        }
    }
}
