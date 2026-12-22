package com.clucky.promotionloyaltyservice.config;

import com.clucky.promotionloyaltyservice.dto.ApiError;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.charset.StandardCharsets;
import java.util.List;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.security.config.annotation.method.configuration.EnableMethodSecurity;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.authorization.AuthorizationDecision;
import org.springframework.security.oauth2.core.DelegatingOAuth2TokenValidator;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtValidators;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationConverter;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.AuthenticationEntryPoint;
import org.springframework.security.web.access.AccessDeniedHandler;

@Configuration(proxyBeanMethods = false)
@EnableMethodSecurity
@EnableConfigurationProperties(JwtSettings.class)
public class SecurityConfig {
    @Bean
    JwtDecoder jwtDecoder(JwtSettings settings, StringRedisTemplate redis) {
        String secret = settings.secret();
        byte[] key = secret == null ? new byte[0] : secret.getBytes(StandardCharsets.UTF_8);
        String lower = secret == null ? "" : secret.toLowerCase(java.util.Locale.ROOT);
        if (key.length < 32 || lower.startsWith("change-") || lower.contains("change-me")
                || lower.contains("replace-") || lower.contains("example")
                || lower.contains("placeholder") || lower.contains("clucky-dev-secret")) {
            throw new IllegalStateException("Configure a strong JWT_SECRET with at least 32 bytes");
        }
        NimbusJwtDecoder decoder = NimbusJwtDecoder.withSecretKey(new SecretKeySpec(key, "HmacSHA256"))
                .macAlgorithm(MacAlgorithm.HS256).build();
        decoder.setJwtValidator(new DelegatingOAuth2TokenValidator<>(
                JwtValidators.createDefaultWithIssuer(settings.issuer()), new AccessTokenValidator(settings.audience(), redis)));
        return decoder;
    }

    @Bean
    SecurityFilterChain securityFilterChain(HttpSecurity http, ObjectMapper mapper,
            @Value("${springdoc.api-docs.enabled:false}") boolean docsEnabled) throws Exception {
        JwtAuthenticationConverter converter = new JwtAuthenticationConverter();
        converter.setJwtGrantedAuthoritiesConverter(token -> List.of(
                new SimpleGrantedAuthority("ROLE_" + token.getClaimAsString("role"))));
        AuthenticationEntryPoint unauthorized = (request, response, failure) -> {
            request.setAttribute(CorrelationIdFilter.ERROR_CODE, "UNAUTHENTICATED");
            response.setStatus(401);
            response.setHeader("WWW-Authenticate", "Bearer");
            response.setContentType(MediaType.APPLICATION_JSON_VALUE);
            mapper.writeValue(response.getOutputStream(), ApiError.of(HttpStatus.UNAUTHORIZED, request.getRequestURI()));
        };
        AccessDeniedHandler forbidden = (request, response, failure) -> {
            request.setAttribute(CorrelationIdFilter.ERROR_CODE, "FORBIDDEN");
            response.setStatus(403);
            response.setContentType(MediaType.APPLICATION_JSON_VALUE);
            mapper.writeValue(response.getOutputStream(), ApiError.of(HttpStatus.FORBIDDEN, request.getRequestURI()));
        };
        http.csrf(csrf -> csrf.disable())
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .requestCache(cache -> cache.disable())
                .formLogin(form -> form.disable())
                .httpBasic(basic -> basic.disable())
                .logout(logout -> logout.disable())
                .authorizeHttpRequests(auth -> {
                    auth.requestMatchers("/actuator/health", "/actuator/health/**").permitAll();
                    if (docsEnabled) {
                        auth.requestMatchers("/v3/api-docs/**", "/swagger-ui/**", "/swagger-ui.html").permitAll();
                    }
                    auth.requestMatchers(HttpMethod.GET, "/api/promotions/banners").permitAll();
                    auth.requestMatchers("/api/promotions/banners", "/api/promotions/banners/**").hasRole("ADMIN");
                    auth.requestMatchers(HttpMethod.POST, "/api/promotions/vouchers/store-proposals").hasRole("STORE_MANAGER");
                    auth.requestMatchers(HttpMethod.PUT, "/api/promotions/vouchers/*/approve", "/api/promotions/vouchers/*/reject").hasRole("ADMIN");
                    auth.requestMatchers("/api/promotions/vouchers/*/print-quota",
                            "/api/promotions/vouchers/*/print-batches",
                            "/api/promotions/vouchers/print-batches",
                            "/api/promotions/vouchers/print-batches/**").hasAnyRole("ADMIN", "STORE_MANAGER");
                    auth.requestMatchers(HttpMethod.GET, "/api/stores", "/api/stores/{id}",
                            "/api/catalog/categories", "/api/catalog/products", "/api/catalog/products/{id}",
                            "/api/catalog/combos", "/api/reviews/products/{id}").permitAll();
                    auth.requestMatchers("/api/loyalty/me", "/api/loyalty/history").hasRole("CUSTOMER");
                    auth.requestMatchers(HttpMethod.POST, "/api/auth/register", "/api/auth/verify-otp",
                            "/api/auth/login", "/api/auth/refresh", "/api/auth/forgot-password",
                            "/api/auth/reset-password", "/api/auth/google", "/api/auth/google/complete",
                            "/api/promotions/vouchers/validate").permitAll();
                    auth.requestMatchers(HttpMethod.GET, "/api/promotions/vouchers/available", "/api/loyalty/policy").permitAll();
                    auth.requestMatchers(HttpMethod.POST, "/internal/loyalty/preview", "/internal/loyalty/reserve",
                            "/internal/loyalty/counter/preview", "/internal/loyalty/counter/reserve",
                            "/internal/loyalty/voucher-reservations", "/internal/loyalty/voucher-reservations/*/release",
                            "/internal/loyalty/voucher-reservations/*/refund")
                            .access((authentication, context) -> new AuthorizationDecision(authentication.get() instanceof JwtAuthenticationToken token
                                    && "INTERNAL_SERVICE".equals(token.getToken().getClaimAsString("role"))
                                    && "cart-order-service".equals(token.getToken().getClaimAsString("service"))));
                    auth.requestMatchers("/internal/**", "/api/payments/webhook/**").denyAll();
                    auth.anyRequest().authenticated();
                })
                .oauth2ResourceServer(resource -> resource.jwt(jwt -> jwt.jwtAuthenticationConverter(converter))
                        .authenticationEntryPoint(unauthorized).accessDeniedHandler(forbidden))
                .exceptionHandling(errors -> errors.authenticationEntryPoint(unauthorized).accessDeniedHandler(forbidden));
        return http.build();
    }
}
