package com.clucky.notificationservice.service;

import com.clucky.notificationservice.config.JwtSettings;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import javax.crypto.Cipher;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.HexFormat;

@Component
public class EmailPayloadCodec {
    private final byte[] encryptionKey;
    private final byte[] fingerprintKey;
    private final byte[] previousEncryptionKey;
    private final SecureRandom random = new SecureRandom();

    public EmailPayloadCodec(JwtSettings settings) {
        this(settings, "", "");
    }

    @Autowired
    public EmailPayloadCodec(
            JwtSettings settings,
            @Value("${clucky.security.email-enc-key:}") String emailEncKey,
            @Value("${clucky.security.email-enc-key-previous:}") String previousEmailEncKey) {
        boolean usingDedicatedKey = emailEncKey != null && !emailEncKey.isBlank();
        String activeSecret = usingDedicatedKey ? emailEncKey : settings.secret();
        if (!usingDedicatedKey) {
            org.slf4j.LoggerFactory.getLogger(EmailPayloadCodec.class)
                    .warn("event=security_key_fallback key=EMAIL_ENC_KEY fallback=JWT_SECRET");
        }
        byte[] activeBytes = activeSecret == null ? new byte[0] : activeSecret.getBytes(StandardCharsets.UTF_8);
        if (activeBytes.length < 32) {
            throw new IllegalArgumentException("Email snapshots require a configured secret of at least 32 UTF-8 bytes");
        }
        encryptionKey = hmac(activeBytes, "clucky/email/encryption/v1");
        fingerprintKey = hmac(activeBytes, "clucky/email/fingerprint/v1");
        if (previousEmailEncKey != null && !previousEmailEncKey.isBlank()) {
            byte[] previousBytes = previousEmailEncKey.getBytes(StandardCharsets.UTF_8);
            if (previousBytes.length < 32) {
                throw new IllegalArgumentException("Previous email encryption key must be at least 32 UTF-8 bytes");
            }
            previousEncryptionKey = hmac(previousBytes, "clucky/email/encryption/v1");
        } else {
            previousEncryptionKey = null;
        }
    }

    public String fingerprint(String command) {
        return HexFormat.of().formatHex(hmac(fingerprintKey, command));
    }

    public String encrypt(String messageId, String plaintext) {
        try {
            byte[] nonce = new byte[12];
            random.nextBytes(nonce);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(encryptionKey, "AES"), new GCMParameterSpec(128, nonce));
            cipher.updateAAD(messageId.getBytes(StandardCharsets.UTF_8));
            byte[] encrypted = cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));
            return "v1:" + Base64.getEncoder().encodeToString(ByteBuffer.allocate(nonce.length + encrypted.length)
                    .put(nonce).put(encrypted).array());
        } catch (Exception failure) {
            throw new IllegalStateException("Email snapshot encryption failed");
        }
    }

    public String decrypt(String messageId, String snapshot) {
        try {
            if (snapshot == null || !snapshot.startsWith("v1:")) throw new IllegalArgumentException();
            ByteBuffer bytes = ByteBuffer.wrap(Base64.getDecoder().decode(snapshot.substring(3)));
            byte[] nonce = new byte[12];
            bytes.get(nonce);
            byte[] encrypted = new byte[bytes.remaining()];
            bytes.get(encrypted);
            try {
                return decryptWithKey(encryptionKey, messageId, nonce, encrypted);
            } catch (Exception primaryFailure) {
                if (previousEncryptionKey == null) {
                    throw primaryFailure;
                }
                return decryptWithKey(previousEncryptionKey, messageId, nonce, encrypted);
            }
        } catch (Exception failure) {
            throw new IllegalStateException("Email snapshot unavailable");
        }
    }

    private String decryptWithKey(byte[] key, String messageId, byte[] nonce, byte[] encrypted) throws Exception {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new GCMParameterSpec(128, nonce));
        cipher.updateAAD(messageId.getBytes(StandardCharsets.UTF_8));
        return new String(cipher.doFinal(encrypted), StandardCharsets.UTF_8);
    }

    private byte[] hmac(byte[] key, String value) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal(value.getBytes(StandardCharsets.UTF_8));
        } catch (Exception failure) {
            throw new IllegalStateException("Email fingerprint unavailable");
        }
    }
}
