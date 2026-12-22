package com.clucky.auditservice.config;

import com.clucky.auditservice.dto.ApiError;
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
import org.springframework.security.oauth2.core.DelegatingOAuth2TokenValidator;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtValidators;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationConverter;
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
            if (isSessionStoreUnavailable(failure)) {
                request.setAttribute(CorrelationIdFilter.ERROR_CODE, "DEPENDENCY_UNAVAILABLE");
                response.setStatus(503);
                response.setContentType(MediaType.APPLICATION_JSON_VALUE);
                mapper.writeValue(response.getOutputStream(),
                        ApiError.of(HttpStatus.SERVICE_UNAVAILABLE, request.getRequestURI()));
                return;
            }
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
                    auth.requestMatchers(HttpMethod.GET, "/api/audit-logs").hasAnyRole("ADMIN", "STORE_MANAGER");
                    auth.requestMatchers(HttpMethod.GET, "/api/audit-logs/export").hasRole("ADMIN");
                    auth.anyRequest().denyAll();
                })
                .oauth2ResourceServer(resource -> resource.jwt(jwt -> jwt.jwtAuthenticationConverter(converter))
                        .authenticationEntryPoint(unauthorized).accessDeniedHandler(forbidden))
                .exceptionHandling(errors -> errors.authenticationEntryPoint(unauthorized).accessDeniedHandler(forbidden));
        return http.build();
    }

    private static boolean isSessionStoreUnavailable(Throwable failure) {
        for (Throwable cur = failure; cur != null; cur = cur.getCause()) {
            if (cur instanceof AccessTokenValidator.SessionStoreUnavailableException) return true;
        }
        return false;
    }
}
