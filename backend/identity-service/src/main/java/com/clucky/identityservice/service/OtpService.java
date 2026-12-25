package com.clucky.identityservice.service;

import com.clucky.identityservice.config.AuthProperties;
import com.clucky.identityservice.config.JwtSettings;
import com.clucky.identityservice.entity.OtpCode;
import com.clucky.identityservice.exception.ApiException;
import com.clucky.identityservice.exception.ErrorCode;
import com.clucky.identityservice.repository.OtpCodeRepository;
import org.springframework.stereotype.Service;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.transaction.annotation.Transactional;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Instant;
import java.util.HexFormat;
import java.util.List;

/**
 * OTP lifecycle service.
 *
 * <p>Security notes:
 * <ul>
 *   <li>A 6-digit code has a small search space, so the stored verifier is an HMAC-SHA-256 keyed with
 *       the protected server secret instead of a plain digest. A leaked database alone is therefore not
 *       enough to recover a code.</li>
 *   <li>Issuing a new challenge invalidates every previous unused challenge for the same
 *       identifier + purpose (BLOCKER 11). Purpose isolation is enforced by the repository query.</li>
 *   <li>Consumption uses a conditional UPDATE so two concurrent verifications cannot both succeed.</li>
 * </ul>
 */
@Service
public class OtpService {
    public static final String PURPOSE_REGISTER = "REGISTER";
    public static final String PURPOSE_RESET = "RESET";
    public static final String PURPOSE_EMAIL_BIND = "EMAIL_BIND";
    public static final String PURPOSE_PASSWORD_CHANGE = "PASSWORD_CHANGE";

    private static final String HMAC_ALGORITHM = "HmacSHA256";
    private static final DefaultRedisScript<Long> ATTEMPT_COUNTER = new DefaultRedisScript<>(
            "local count = redis.call('INCR', KEYS[1]); "
                    + "if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end; return count", Long.class);

    private final OtpCodeRepository otpCodeRepository;
    private final AuthProperties authProperties;
    private final StringRedisTemplate redis;
    private final byte[] verifierKey;
    private final byte[] previousVerifierKey;
    private final byte[] legacyJwtKey;
    private final SecureRandom secureRandom = new SecureRandom();

    public OtpService(OtpCodeRepository otpCodeRepository, AuthProperties authProperties, JwtSettings jwtSettings,
            StringRedisTemplate redis) {
        this(otpCodeRepository, authProperties, jwtSettings, redis, "", "");
    }

    @org.springframework.beans.factory.annotation.Autowired
    public OtpService(OtpCodeRepository otpCodeRepository, AuthProperties authProperties, JwtSettings jwtSettings,
            StringRedisTemplate redis,
            @org.springframework.beans.factory.annotation.Value("${clucky.security.otp-hmac-secret:}") String otpSecret,
            @org.springframework.beans.factory.annotation.Value("${clucky.security.otp-hmac-secret-previous:}") String previousOtpSecret) {
        this.otpCodeRepository = otpCodeRepository;
        this.authProperties = authProperties;
        this.redis = redis;
        this.legacyJwtKey = jwtSettings.secret() == null ? new byte[0]
                : jwtSettings.secret().getBytes(StandardCharsets.UTF_8);
        this.verifierKey = (otpSecret != null && !otpSecret.isBlank())
                ? otpSecret.getBytes(StandardCharsets.UTF_8) : this.legacyJwtKey;
        if (otpSecret == null || otpSecret.isBlank()) {
            org.slf4j.LoggerFactory.getLogger(OtpService.class)
                    .warn("event=security_key_fallback key=OTP_HMAC_SECRET fallback=JWT_SECRET");
        }
        this.previousVerifierKey = (previousOtpSecret != null && !previousOtpSecret.isBlank())
                ? previousOtpSecret.getBytes(StandardCharsets.UTF_8) : null;
        if (this.verifierKey.length < 32) {
            throw new IllegalStateException("OTP verifier requires a configured secret of at least 32 bytes");
        }
    }

    @Transactional
    public String generateAndSaveOtp(String identifier, String purpose) {
        if (identifier == null || identifier.isBlank() || purpose == null || purpose.isBlank()) {
            throw new IllegalArgumentException("Identifier and purpose are required");
        }
        if (!PURPOSE_REGISTER.equals(purpose) && !PURPOSE_RESET.equals(purpose)
                && !PURPOSE_EMAIL_BIND.equals(purpose) && !PURPOSE_PASSWORD_CHANGE.equals(purpose)) {
            throw new IllegalArgumentException("Unsupported OTP purpose");
        }

        // Invalidate every previous unused challenge for the same identifier + purpose.
        otpCodeRepository.invalidatePrevious(identifier, purpose);

        String rawCode = String.format("%06d", secureRandom.nextInt(1_000_000));

        OtpCode entity = new OtpCode();
        entity.setIdentifier(identifier);
        entity.setCodeHash(verifier(purpose, identifier, rawCode));
        entity.setPurpose(purpose);
        Instant createdAt = Instant.now();
        entity.setExpiresAt(createdAt.plus(authProperties.otpTtl()));
        entity.setUsed(false);
        entity.setCreatedAt(createdAt);

        otpCodeRepository.save(entity);

        return rawCode;
    }

    @Transactional
    public void verifyAndConsume(String identifier, String purpose, String rawCode) {
        if (identifier == null || identifier.isBlank() || purpose == null || purpose.isBlank()
                || rawCode == null || rawCode.isBlank()) {
            throw new ApiException(ErrorCode.INVALID_OTP);
        }

        limitAttempts("verify", identifier, purpose);

        OtpCode otp = otpCodeRepository
                .findFirstByIdentifierAndPurposeAndUsedFalseOrderByCreatedAtDesc(identifier, purpose)
                .orElseThrow(() -> new ApiException(ErrorCode.INVALID_OTP));

        if (Boolean.TRUE.equals(otp.getUsed()) || !purpose.equals(otp.getPurpose())) {
            throw new ApiException(ErrorCode.INVALID_OTP);
        }

        if (otp.getExpiresAt().isBefore(Instant.now())) {
            throw new ApiException(ErrorCode.OTP_EXPIRED);
        }

        if (!matches(purpose, identifier, rawCode.trim(), otp.getCodeHash())) {
            throw new ApiException(ErrorCode.INVALID_OTP);
        }

        // Conditional update: only one concurrent caller can flip used=false -> true.
        if (otpCodeRepository.consumeOtp(otp.getId()) == 0) {
            throw new ApiException(ErrorCode.INVALID_OTP);
        }
    }

    public void limitIssuance(String identifier, String purpose) {
        limitAttempts("issue", identifier, purpose);
    }

    public void limitVerification(String identifier, String purpose) {
        limitAttempts("verify", identifier, purpose);
    }

    private void limitAttempts(String action, String identifier, String purpose) {
        Long count;
        try {
            String key = "rate-limit:otp:" + action + ":" + purpose + ":" + verifier(identifier);
            count = redis.execute(ATTEMPT_COUNTER, List.of(key), String.valueOf(authProperties.otpTtl().toMillis()));
        } catch (RuntimeException failure) {
            throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        }
        if (count == null) {
            throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        }
        if (count > 5) {
            throw new ApiException(ErrorCode.TOO_MANY_REQUESTS);
        }
    }

    /** Purpose- and identifier-bound keyed verifier so OTP codes cannot be replayed across contexts. */
    public String verifier(String purpose, String identifier, String rawCode) {
        String normalizedId = identifier == null ? "" : identifier.trim().toLowerCase(java.util.Locale.ROOT);
        return hmac(verifierKey, purpose + ":" + normalizedId + ":" + rawCode);
    }

    /** Verifies current domain-bound hash first, then previous key and legacy unbound jwt.secret hash. */
    public boolean matches(String purpose, String identifier, String rawCode, String storedHash) {
        if (storedHash == null || storedHash.isBlank() || rawCode == null) {
            return false;
        }
        byte[] expected = storedHash.getBytes(StandardCharsets.UTF_8);
        String normalizedId = identifier == null ? "" : identifier.trim().toLowerCase(java.util.Locale.ROOT);
        String boundMessage = purpose + ":" + normalizedId + ":" + rawCode;
        if (MessageDigest.isEqual(hmac(verifierKey, boundMessage).getBytes(StandardCharsets.UTF_8), expected)) {
            return true;
        }
        if (previousVerifierKey != null && previousVerifierKey.length >= 32
                && MessageDigest.isEqual(hmac(previousVerifierKey, boundMessage).getBytes(StandardCharsets.UTF_8), expected)) {
            return true;
        }
        // Compatibility for unexpired OTP rows created before domain-binding/key-separation rollout.
        if (legacyJwtKey.length >= 32
                && MessageDigest.isEqual(hmac(legacyJwtKey, rawCode).getBytes(StandardCharsets.UTF_8), expected)) {
            return true;
        }
        return previousVerifierKey != null && previousVerifierKey.length >= 32
                && MessageDigest.isEqual(hmac(previousVerifierKey, rawCode).getBytes(StandardCharsets.UTF_8), expected);
    }

    /** Keyed verifier so stored values cannot be brute-forced from the database alone. */
    public String verifier(String rawCode) {
        return hmac(verifierKey, rawCode);
    }

    private static String hmac(byte[] key, String input) {
        try {
            Mac mac = Mac.getInstance(HMAC_ALGORITHM);
            mac.init(new SecretKeySpec(key, HMAC_ALGORITHM));
            return HexFormat.of().formatHex(mac.doFinal(input.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception failure) {
            throw new IllegalStateException("OTP verifier is unavailable", failure);
        }
    }
}
