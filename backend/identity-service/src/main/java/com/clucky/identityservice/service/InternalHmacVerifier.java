package com.clucky.identityservice.service;

import com.clucky.identityservice.config.JwtSettings;
import com.clucky.identityservice.exception.ApiException;
import com.clucky.identityservice.exception.ErrorCode;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.HexFormat;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;

/**
 * Verifies HMAC-SHA256 signatures for internal service-to-service endpoints
 * with optional rotation secret and Redis-backed replay protection.
 */
@Component
public class InternalHmacVerifier {
    private static final String HMAC_ALGORITHM = "HmacSHA256";
    private static final Duration NONCE_TTL = Duration.ofSeconds(180);

    private final byte[] currentKey;
    private final byte[] previousKey;
    private final StringRedisTemplate redis;

    @Autowired
    public InternalHmacVerifier(
            JwtSettings jwtSettings,
            @Value("${clucky.security.internal-hmac-secret:}") String internalSecret,
            @Value("${clucky.security.internal-hmac-secret-previous:}") String previousSecret,
            StringRedisTemplate redis) {
        String effective = (internalSecret != null && !internalSecret.isBlank())
                ? internalSecret : jwtSettings.secret();
        this.currentKey = effective == null ? new byte[0] : effective.getBytes(StandardCharsets.UTF_8);
        if (this.currentKey.length < 32) {
            throw new IllegalStateException("Internal HMAC secret must be at least 32 bytes");
        }
        this.previousKey = (previousSecret != null && !previousSecret.isBlank())
                ? previousSecret.getBytes(StandardCharsets.UTF_8) : null;
        this.redis = redis;
    }

    public boolean matches(String message, String signature) {
        if (message == null || signature == null || !signature.matches("[a-f0-9]{64}")) {
            return false;
        }
        byte[] supplied = signature.getBytes(StandardCharsets.UTF_8);
        if (MessageDigest.isEqual(supplied, sign(currentKey, message).getBytes(StandardCharsets.UTF_8))) {
            return true;
        }
        return previousKey != null && previousKey.length >= 32
                && MessageDigest.isEqual(supplied, sign(previousKey, message).getBytes(StandardCharsets.UTF_8));
    }

    /** Records the signature nonce with SET NX EX 180 to block replay within the timestamp window. */
    public void verifyAndConsume(String headerName, long timestamp, String message, String signature) {
        if (!matches(message, signature)) {
            throw new ApiException(ErrorCode.FORBIDDEN);
        }
        if (redis == null) {
            return;
        }
        String nonceKey = "auth:hmac-nonce:" + sha256Hex(headerName + ":" + timestamp + ":" + signature);
        Boolean fresh;
        try {
            fresh = redis.opsForValue().setIfAbsent(nonceKey, "1", NONCE_TTL);
        } catch (RuntimeException failure) {
            throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        }
        if (!Boolean.TRUE.equals(fresh)) {
            throw new ApiException(ErrorCode.FORBIDDEN);
        }
    }

    private static String sign(byte[] key, String message) {
        try {
            Mac mac = Mac.getInstance(HMAC_ALGORITHM);
            mac.init(new SecretKeySpec(key, HMAC_ALGORITHM));
            return HexFormat.of().formatHex(mac.doFinal(message.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception failure) {
            throw new IllegalStateException("Internal HMAC verifier is unavailable", failure);
        }
    }

    private static String sha256Hex(String value) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception failure) {
            throw new IllegalStateException("SHA-256 is unavailable", failure);
        }
    }
}
