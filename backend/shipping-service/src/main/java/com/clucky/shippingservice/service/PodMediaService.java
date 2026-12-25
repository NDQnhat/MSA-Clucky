package com.clucky.shippingservice.service;

import com.cloudinary.Cloudinary;
import com.cloudinary.utils.ObjectUtils;
import com.clucky.shippingservice.config.CloudinaryProperties;
import com.clucky.shippingservice.exception.ApiException;
import com.clucky.shippingservice.exception.ErrorCode;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.URI;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import javax.imageio.ImageIO;
import org.springframework.stereotype.Service;
import org.springframework.web.multipart.MultipartFile;

/** Uploads and validates real Proof-of-Delivery images to Cloudinary. */
@Service
public class PodMediaService {
    private static final long MAX_FILE_SIZE = 5 * 1024 * 1024;
    private final CloudinaryProperties properties;
    private final Cloudinary cloudinary;

    public record UploadResult(String secureUrl, String publicId, String format, long sizeBytes, int width, int height) {}

    public PodMediaService(CloudinaryProperties properties) {
        this.properties = properties;
        this.cloudinary = properties.enabled()
                ? new Cloudinary(ObjectUtils.asMap(
                        "cloud_name", properties.cloudName(),
                        "api_key", properties.apiKey(),
                        "api_secret", properties.apiSecret(),
                        "secure", true))
                : null;
    }

    public boolean isConfigured() {
        return cloudinary != null;
    }

    public UploadResult uploadPod(long orderId, MultipartFile file) {
        if (file == null || file.isEmpty()) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        if (file.getSize() > MAX_FILE_SIZE) {
            throw new ApiException(ErrorCode.REQUEST_TOO_LARGE);
        }
        String mime = file.getContentType() == null ? "" : file.getContentType().toLowerCase(Locale.ROOT);
        if (!Set.of("image/jpeg", "image/jpg", "image/png", "image/webp").contains(mime)) {
            throw new ApiException(ErrorCode.UNSUPPORTED_MEDIA_TYPE);
        }
        String normalizedMime = "image/jpg".equals(mime) ? "image/jpeg" : mime;
        byte[] content;
        int width;
        int height;
        try {
            content = file.getBytes();
            if (content.length == 0 || content.length > MAX_FILE_SIZE) {
                throw new ApiException(ErrorCode.REQUEST_TOO_LARGE);
            }
            try (var stream = ImageIO.createImageInputStream(new ByteArrayInputStream(content))) {
                var readers = ImageIO.getImageReaders(stream);
                if (!readers.hasNext()) throw new IOException("No image reader");
                var reader = readers.next();
                try {
                    reader.setInput(stream);
                    String format = reader.getFormatName().toLowerCase(Locale.ROOT);
                    String expectedFormat = "image/jpeg".equals(normalizedMime) ? "jpeg" : normalizedMime.substring(6);
                    if (!expectedFormat.equals(format) && !("jpeg".equals(expectedFormat) && "jpg".equals(format))) {
                        throw new IOException("MIME/content mismatch");
                    }
                    width = reader.getWidth(0);
                    height = reader.getHeight(0);
                    if (width <= 0 || height <= 0 || (long) width * height > 24_000_000L) {
                        throw new IOException("Invalid dimensions");
                    }
                    if (reader.read(0) == null) throw new IOException("Unreadable image");
                } finally {
                    reader.dispose();
                }
            }
        } catch (ApiException ex) {
            throw ex;
        } catch (IOException | IllegalArgumentException ex) {
            throw new ApiException(ErrorCode.UNSUPPORTED_MEDIA_TYPE);
        }

        if (cloudinary == null) {
            throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        }
        String publicId = properties.folder() + "/pod/order-" + orderId + "/" + UUID.randomUUID();
        try {
            Map<?, ?> result = cloudinary.uploader().upload(content, ObjectUtils.asMap(
                    "public_id", publicId,
                    "resource_type", "image",
                    "overwrite", false));
            String url = String.valueOf(result.get("secure_url"));
            URI uri = URI.create(url);
            if (!"https".equals(uri.getScheme()) || !"res.cloudinary.com".equals(uri.getHost())
                    || uri.getRawUserInfo() != null
                    || !uri.getPath().startsWith("/" + properties.cloudName() + "/image/upload/")) {
                throw new IllegalArgumentException("Unexpected Cloudinary URL");
            }
            String format = String.valueOf(result.get("format"));
            long bytes = result.get("bytes") instanceof Number n ? n.longValue() : content.length;
            return new UploadResult(url, publicId, format, bytes, width, height);
        } catch (IOException | RuntimeException ex) {
            throw new ApiException(ErrorCode.UPSTREAM_ERROR);
        }
    }
}
