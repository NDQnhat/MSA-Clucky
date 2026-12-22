package com.clucky.apigateway.config;

import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.ArrayList;
import java.util.List;
import org.springframework.http.server.reactive.ServerHttpRequest;

/**
 * Resolves the caller IP address while trusting {@code X-Real-IP} only when the
 * TCP peer matches one of the configured trusted proxy CIDRs.
 */
final class TrustedProxyResolver {
    static final List<String> DEFAULT_CIDRS = List.of("127.0.0.1/32", "::1/128");

    private final List<Cidr> trustedCidrs;

    TrustedProxyResolver(List<String> cidrs) {
        List<Cidr> parsed = new ArrayList<>();
        if (cidrs != null) {
            for (String entry : cidrs) {
                if (entry != null && !entry.isBlank()) {
                    parsed.add(Cidr.parse(entry.trim()));
                }
            }
        }
        this.trustedCidrs = List.copyOf(parsed);
    }

    String resolveClientIp(ServerHttpRequest request) {
        var remoteAddress = request.getRemoteAddress();
        InetAddress peer = remoteAddress == null ? null : remoteAddress.getAddress();
        if (peer != null && isTrustedProxy(peer)) {
            String realIp = request.getHeaders().getFirst("X-Real-IP");
            if (realIp != null) {
                String normalized = realIp.trim();
                if (normalized.length() <= 45 && normalized.matches("[0-9A-Fa-f:.]+")) {
                    return normalized;
                }
            }
        }
        return peer == null ? null : peer.getHostAddress();
    }

    boolean isTrustedProxy(InetAddress address) {
        if (address == null) return false;
        byte[] candidate = normalizeBytes(address.getAddress());
        for (Cidr cidr : trustedCidrs) {
            if (cidr.matches(candidate)) return true;
        }
        return false;
    }

    private static byte[] normalizeBytes(byte[] bytes) {
        // Unwrap IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) so IPv4 CIDRs match consistently.
        if (bytes.length == 16) {
            boolean mapped = true;
            for (int i = 0; i < 10; i++) {
                if (bytes[i] != 0) { mapped = false; break; }
            }
            if (mapped && bytes[10] == (byte) 0xff && bytes[11] == (byte) 0xff) {
                byte[] v4 = new byte[4];
                System.arraycopy(bytes, 12, v4, 0, 4);
                return v4;
            }
        }
        return bytes;
    }

    private record Cidr(byte[] network, int prefixLength) {
        static Cidr parse(String raw) {
            String[] parts = raw.split("/", 2);
            try {
                byte[] addr = normalizeBytes(InetAddress.getByName(parts[0].trim()).getAddress());
                int maxBits = addr.length * 8;
                int prefix = parts.length == 2 ? Integer.parseInt(parts[1].trim()) : maxBits;
                if (prefix < 0 || prefix > maxBits) {
                    throw new IllegalArgumentException("Invalid CIDR prefix: " + raw);
                }
                return new Cidr(addr, prefix);
            } catch (UnknownHostException | NumberFormatException failure) {
                throw new IllegalArgumentException("Invalid trusted proxy CIDR: " + raw, failure);
            }
        }

        boolean matches(byte[] candidate) {
            if (candidate.length != network.length) return false;
            int fullBytes = prefixLength / 8;
            int remBits = prefixLength % 8;
            for (int i = 0; i < fullBytes; i++) {
                if (candidate[i] != network[i]) return false;
            }
            if (remBits == 0) return true;
            int mask = 0xFF << (8 - remBits);
            return (candidate[fullBytes] & mask) == (network[fullBytes] & mask);
        }
    }
}
