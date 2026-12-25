package com.clucky.identityservice.config;

import com.clucky.identityservice.dto.Role;
import com.clucky.identityservice.exception.ApiException;
import com.clucky.identityservice.exception.ErrorCode;
import com.clucky.identityservice.service.SessionRevocationService;
import org.springframework.security.authentication.AuthenticationServiceException;
import org.springframework.security.oauth2.core.OAuth2Error;
import org.springframework.security.oauth2.core.OAuth2TokenValidator;
import org.springframework.security.oauth2.core.OAuth2TokenValidatorResult;
import org.springframework.security.oauth2.jwt.Jwt;
import java.time.Instant;

public final class AccessTokenValidator implements OAuth2TokenValidator<Jwt> {
    private final String audience;
    private final SessionRevocationService sessionRevocationService;

    public AccessTokenValidator(String audience) {
        this(audience, null);
    }

    public AccessTokenValidator(String audience, SessionRevocationService sessionRevocationService) {
        this.audience = audience;
        this.sessionRevocationService = sessionRevocationService;
    }

    @Override
    public OAuth2TokenValidatorResult validate(Jwt token) {
        try {
            String typ = token.getClaimAsString("typ");
            if ("refresh".equalsIgnoreCase(typ)) {
                return invalid();
            }

            Role role = Role.valueOf(token.getClaimAsString("role"));
            Object store = token.getClaim("storeId");
            boolean needsStore = role == Role.STAFF || role == Role.STORE_MANAGER || role == Role.SHIPPER;
            long userId = Long.parseLong(token.getSubject());
            if (userId <= 0 || token.getExpiresAt() == null
                    || token.getAudience() == null || !token.getAudience().contains(audience)
                    || (needsStore && store == null)
                    || (store != null && Long.parseLong(store.toString()) <= 0)) {
                return invalid();
            }

            // Internal service identities are reserved and must never be
            // accepted from an ordinary user-shaped JWT.
            if (role == Role.INTERNAL_SERVICE
                    && (userId != Long.MAX_VALUE - 1
                        || !"promotion-loyalty-service".equals(token.getClaimAsString("service")))) {
                return invalid();
            }

            if (sessionRevocationService != null) {
                String sid = token.getClaimAsString("sid");
                if (sid == null || sid.isBlank() || token.getIssuedAt() == null) {
                    return invalid();
                }
                Object precise = token.getClaim("issuedAtNs");
                Instant issuedAt = precise instanceof Number nanos
                        ? Instant.ofEpochSecond(0, nanos.longValue()) : token.getIssuedAt();
                try {
                    if (sessionRevocationService.isSessionRevoked(sid)
                            || sessionRevocationService.isUserRevoked(userId, issuedAt)) {
                        return invalid();
                    }
                } catch (ApiException failure) {
                    if (failure.getCode() == ErrorCode.DEPENDENCY_UNAVAILABLE) {
                        throw new SessionStoreUnavailableException("Session store unavailable", failure);
                    }
                    throw failure;
                } catch (RuntimeException failure) {
                    throw new SessionStoreUnavailableException("Session store unavailable", failure);
                }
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
