package com.clucky.auditservice.config;

import com.clucky.auditservice.dto.Role;
import org.springframework.security.authentication.AuthenticationServiceException;
import org.springframework.security.oauth2.core.OAuth2Error;
import org.springframework.security.oauth2.core.OAuth2TokenValidator;
import org.springframework.security.oauth2.core.OAuth2TokenValidatorResult;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.data.redis.core.StringRedisTemplate;
import java.time.Instant;

public final class AccessTokenValidator implements OAuth2TokenValidator<Jwt> {
    private final String audience;
    private final StringRedisTemplate redis;

    public AccessTokenValidator(String audience, StringRedisTemplate redis) {
        this.audience = audience;
        this.redis = redis;
    }

    @Override
    public OAuth2TokenValidatorResult validate(Jwt token) {
        try {
            // A refresh-purpose JWT must never authenticate a protected resource as a Bearer token.
            if ("refresh".equalsIgnoreCase(token.getClaimAsString("typ"))) {
                return invalid();
            }
            Role role = Role.valueOf(token.getClaimAsString("role"));
            Object store = token.getClaim("storeId");
            boolean needsStore = role == Role.STAFF || role == Role.STORE_MANAGER || role == Role.SHIPPER;
            if (Long.parseLong(token.getSubject()) <= 0 || token.getExpiresAt() == null
                    || token.getAudience() == null || !token.getAudience().contains(audience)
                    || (needsStore && store == null)
                    || (store != null && Long.parseLong(store.toString()) <= 0)) {
                return invalid();
            }
            String sid = token.getClaimAsString("sid");
            if (sid == null || sid.isBlank() || token.getIssuedAt() == null) {
                return invalid();
            }
            Boolean sidRevoked;
            String precise;
            String revokedAt = null;
            try {
                sidRevoked = redis.hasKey("auth:revoked:sid:" + sid);
                precise = redis.opsForValue().get("auth:revoked:user-ns:" + token.getSubject());
                if (precise == null) {
                    // Continue honoring old millisecond-only markers until they expire.
                    revokedAt = redis.opsForValue().get("auth:revoked:user:" + token.getSubject());
                }
            } catch (RuntimeException failure) {
                throw new SessionStoreUnavailableException("Session store unavailable", failure);
            }
            if (Boolean.TRUE.equals(sidRevoked)) {
                return invalid();
            }
            if (precise != null) {
                Object issued = token.getClaim("issuedAtNs");
                Instant timestamp = issued instanceof Number nanos
                        ? Instant.ofEpochSecond(0, nanos.longValue()) : token.getIssuedAt();
                long issuedNs = Math.addExact(Math.multiplyExact(timestamp.getEpochSecond(), 1_000_000_000L), timestamp.getNano());
                if (issuedNs <= Long.parseLong(precise)) return invalid();
            } else if (revokedAt != null && token.getIssuedAt().toEpochMilli() <= Long.parseLong(revokedAt)) {
                return invalid();
            }
            return OAuth2TokenValidatorResult.success();
        } catch (SessionStoreUnavailableException unavailable) {
            throw unavailable;
        } catch (RuntimeException failure) {
            return invalid();
        }
    }

    static final class SessionStoreUnavailableException extends AuthenticationServiceException {
        SessionStoreUnavailableException(String message, Throwable cause) {
            super(message, cause);
        }
    }

    private OAuth2TokenValidatorResult invalid() {
        return OAuth2TokenValidatorResult.failure(new OAuth2Error("invalid_token", "Invalid access token", null));
    }
}
