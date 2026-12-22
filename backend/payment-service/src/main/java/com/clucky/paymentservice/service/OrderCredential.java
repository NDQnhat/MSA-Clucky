package com.clucky.paymentservice.service;

import com.clucky.paymentservice.config.JwtSettings;
import com.clucky.paymentservice.config.SecurityConfig;
import com.nimbusds.jose.jwk.source.ImmutableSecret;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.*;
import org.springframework.stereotype.Component;

@Component
public class OrderCredential {
    private final JwtSettings settings;
    private final JwtEncoder encoder;

    public OrderCredential(JwtSettings settings) {
        this.settings = settings;
        this.encoder = new NimbusJwtEncoder(new ImmutableSecret<>(SecurityConfig.validateJwtSecret(settings.secret())));
    }

    public String token() {
        Instant now = Instant.now();
        JwtClaimsSet claims = JwtClaimsSet.builder().issuer(settings.issuer()).audience(List.of(settings.audience()))
                .subject(Long.toString(Long.MAX_VALUE)).issuedAt(now).expiresAt(now.plusSeconds(60))
                .claim("role", "INTERNAL_SERVICE").claim("service", "payment-service").claim("typ", "access")
                .claim("sid", "payment-order:" + UUID.randomUUID()).build();
        return encoder.encode(JwtEncoderParameters.from(JwsHeader.with(MacAlgorithm.HS256).build(), claims)).getTokenValue();
    }
}
