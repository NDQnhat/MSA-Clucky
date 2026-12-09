package com.clucky.cartorderservice.config;

import com.clucky.cartorderservice.dto.Role;
import org.springframework.security.authentication.AuthenticationCredentialsNotFoundException;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;

public record CurrentActor(Long userId, Role role, Long storeId) {
    public static java.util.Optional<CurrentActor> optional() {
        var authentication = SecurityContextHolder.getContext().getAuthentication();
        if (!(authentication instanceof JwtAuthenticationToken token) || !token.isAuthenticated()) {
            return java.util.Optional.empty();
        }
        Object store = token.getToken().getClaim("storeId");
        return java.util.Optional.of(new CurrentActor(Long.valueOf(token.getToken().getSubject()),
                Role.valueOf(token.getToken().getClaimAsString("role")),
                store == null ? null : Long.valueOf(store.toString())));
    }

    public static CurrentActor require() {
        return optional().orElseThrow(() -> new AuthenticationCredentialsNotFoundException("Authentication required"));
    }
}
