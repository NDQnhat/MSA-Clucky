package com.clucky.shippingservice.config;

import com.fasterxml.jackson.annotation.JsonIgnore;
import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties("cloudinary")
public record CloudinaryProperties(
        boolean enabled,
        String cloudName,
        @JsonIgnore String apiKey,
        @JsonIgnore String apiSecret,
        String folder) {
    public CloudinaryProperties {
        if (enabled && (isBlank(cloudName) || isBlank(apiKey) || isBlank(apiSecret) || isBlank(folder))) {
            throw new IllegalArgumentException("Enabled Cloudinary requires configured credentials and folder");
        }
        if (folder == null || folder.isBlank()) {
            folder = "clucky";
        }
    }

    private static boolean isBlank(String value) {
        return value == null || value.isBlank();
    }

    @Override
    public String toString() {
        return "CloudinaryProperties[credentials redacted]";
    }
}
