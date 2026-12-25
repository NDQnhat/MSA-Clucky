package com.clucky.apigateway.config;

import com.clucky.apigateway.dto.ApiError;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.util.List;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.redis.core.ReactiveStringRedisTemplate;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.security.config.web.server.ServerHttpSecurity;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.oauth2.core.DelegatingOAuth2TokenValidator;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.JwtValidators;
import org.springframework.security.oauth2.jwt.NimbusReactiveJwtDecoder;
import org.springframework.security.oauth2.jwt.ReactiveJwtDecoder;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationConverter;
import org.springframework.security.oauth2.server.resource.authentication.ReactiveJwtAuthenticationConverterAdapter;
import org.springframework.security.web.server.SecurityWebFilterChain;
import org.springframework.security.web.server.context.NoOpServerSecurityContextRepository;
import org.springframework.security.web.server.savedrequest.NoOpServerRequestCache;
import org.springframework.web.server.ServerWebExchange;
import reactor.core.publisher.Mono;

@Configuration(proxyBeanMethods = false)
@EnableConfigurationProperties(JwtSettings.class)
public class SecurityConfig {
    @Bean
    ReactiveJwtDecoder jwtDecoder(JwtSettings settings, ReactiveStringRedisTemplate redis) {
        String secret = settings.secret();
        byte[] key = secret == null ? new byte[0] : secret.getBytes(StandardCharsets.UTF_8);
        String lower = secret == null ? "" : secret.toLowerCase(java.util.Locale.ROOT);
        if (key.length < 32 || lower.startsWith("change-") || lower.contains("change-me")
                || lower.contains("replace-") || lower.contains("example")
                || lower.contains("placeholder") || lower.contains("clucky-dev-secret")) {
            throw new IllegalStateException("Configure a strong JWT_SECRET with at least 32 bytes");
        }
        NimbusReactiveJwtDecoder decoder = NimbusReactiveJwtDecoder
                .withSecretKey(new SecretKeySpec(key, "HmacSHA256")).macAlgorithm(MacAlgorithm.HS256).build();
        AccessTokenValidator validator = new AccessTokenValidator(settings.audience());
        decoder.setJwtValidator(new DelegatingOAuth2TokenValidator<>(
                JwtValidators.createDefaultWithIssuer(settings.issuer()), validator));
        return token -> decoder.decode(token).flatMap(jwt -> validator.validateSession(jwt, redis));
    }

    @Bean
    SecurityWebFilterChain securityFilterChain(ServerHttpSecurity http, ObjectMapper mapper) {
        JwtAuthenticationConverter converter = new JwtAuthenticationConverter();
        converter.setJwtGrantedAuthoritiesConverter(token -> List.of(
                new SimpleGrantedAuthority("ROLE_" + token.getClaimAsString("role"))));
        return http.csrf(csrf -> csrf.disable())
                .formLogin(form -> form.disable())
                .httpBasic(basic -> basic.disable())
                .logout(logout -> logout.disable())
                .securityContextRepository(NoOpServerSecurityContextRepository.getInstance())
                .requestCache(cache -> cache.requestCache(NoOpServerRequestCache.getInstance()))
                .authorizeExchange(auth -> auth
                        .pathMatchers(HttpMethod.OPTIONS, "/**").permitAll()
                        .pathMatchers(HttpMethod.GET, "/api/loyalty/policy").permitAll()
                        .pathMatchers(HttpMethod.GET, "/api/legal/public/**").permitAll()
                        .pathMatchers("/actuator/health", "/actuator/health/**").permitAll()
                        .pathMatchers(HttpMethod.GET, "/api/locations/search", "/api/locations/reverse", "/api/stores", "/api/stores/{id}",
                                "/api/catalog/categories", "/api/catalog/categories/{id}",
                                "/api/catalog/products", "/api/catalog/products/{id}",
                                "/api/catalog/combos", "/api/catalog/combos/{id}",
                                "/api/promotions/banners", "/api/promotions/vouchers/available",
                                "/api/reviews/products/{id}",
                                "/api/reports/public/highlights",
                                "/api/reports/public/best-sellers",
                                "/api/assistant/health",
                                "/api/assistant/history").permitAll()
                        .pathMatchers(HttpMethod.POST, "/api/assistant/chat").permitAll()
                        .pathMatchers(HttpMethod.DELETE, "/api/assistant/history").permitAll()
                        .pathMatchers("/api/assistant/admin/**").hasRole("ADMIN")
                        .pathMatchers(HttpMethod.POST, "/api/auth/register", "/api/auth/resend-otp", "/api/auth/verify-otp",
                                "/api/auth/login", "/api/auth/refresh", "/api/auth/logout", "/api/auth/forgot-password",
                                "/api/auth/reset-password", "/api/auth/google", "/api/auth/google/complete",
                                "/api/auth/branch/challenge", "/api/auth/branch/finish",
                                "/api/auth/driver/login", "/api/auth/driver/refresh", "/api/auth/driver/logout").permitAll()
                        .pathMatchers(HttpMethod.POST, "/api/cart/merge").authenticated()
                        .pathMatchers(HttpMethod.GET, "/api/cart").permitAll()
                        .pathMatchers(HttpMethod.POST, "/api/cart/items").permitAll()
                        .pathMatchers(HttpMethod.PUT, "/api/cart/items/**").permitAll()
                        .pathMatchers(HttpMethod.DELETE, "/api/cart/items/**", "/api/cart").permitAll()
                        .pathMatchers(HttpMethod.POST, "/api/orders/preview").permitAll()
                        .pathMatchers(HttpMethod.POST, "/api/payments/webhook/sepay").permitAll()
                        .pathMatchers("/internal/**", "/api/catalog/internal/**", "/api/*/internal/**", "/api/payments/webhook/**").denyAll()
                        .anyExchange().authenticated())
                .oauth2ResourceServer(resource -> resource.jwt(jwt -> jwt.jwtAuthenticationConverter(
                                new ReactiveJwtAuthenticationConverterAdapter(converter)))
                        .authenticationEntryPoint((exchange, failure) -> error(exchange, mapper,
                                isSessionStoreUnavailable(failure) ? HttpStatus.SERVICE_UNAVAILABLE : HttpStatus.UNAUTHORIZED))
                        .accessDeniedHandler((exchange, failure) -> error(exchange, mapper,
                                HttpStatus.FORBIDDEN)))
                .exceptionHandling(errors -> errors
                        .authenticationEntryPoint((exchange, failure) -> error(exchange, mapper,
                                isSessionStoreUnavailable(failure) ? HttpStatus.SERVICE_UNAVAILABLE : HttpStatus.UNAUTHORIZED))
                        .accessDeniedHandler((exchange, failure) -> error(exchange, mapper,
                                HttpStatus.FORBIDDEN)))
                .build();
    }

    private static boolean isSessionStoreUnavailable(Throwable failure) {
        for (Throwable cur = failure; cur != null; cur = cur.getCause()) {
            if (cur instanceof AccessTokenValidator.SessionStoreUnavailableException) return true;
        }
        return false;
    }

    private Mono<Void> error(ServerWebExchange exchange, ObjectMapper mapper, HttpStatus status) {
        exchange.getAttributes().put(CorrelationIdFilter.ERROR_CODE, ApiError.of(status, "").code());
        exchange.getResponse().setStatusCode(status);
        if (status == HttpStatus.UNAUTHORIZED) {
            exchange.getResponse().getHeaders().set("WWW-Authenticate", "Bearer");
        }
        exchange.getResponse().getHeaders().setContentType(MediaType.APPLICATION_JSON);
        try {
            byte[] body = mapper.writeValueAsBytes(ApiError.of(status, exchange.getRequest().getPath().value()));
            return exchange.getResponse().writeWith(Mono.just(exchange.getResponse().bufferFactory().wrap(body)));
        } catch (JsonProcessingException failure) {
            return Mono.error(failure);
        }
    }
}
