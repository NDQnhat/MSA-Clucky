package com.clucky.cartorderservice.cart;

import com.clucky.cartorderservice.config.LocaleResolverHelper;
import com.clucky.cartorderservice.config.RedisConfig;
import com.clucky.cartorderservice.dto.LocalizedText;
import com.clucky.cartorderservice.exception.ApiException;
import com.clucky.cartorderservice.exception.ErrorCode;
import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Service;

import java.math.BigDecimal;
import java.time.Duration;
import java.util.*;

@Service
public class CartService {
    private static final Logger LOG = LoggerFactory.getLogger(CartService.class);

    public static final Duration GUEST_CART_TTL = Duration.ofHours(24);
    public static final Duration CUSTOMER_CART_TTL = Duration.ofDays(7);
    public static final int MAX_ITEM_QUANTITY = 99;
    public static final int MAX_CART_LINES = 50;
    public static final int MAX_NOTE_LENGTH = 500;

    private final StringRedisTemplate redisTemplate;
    private final ObjectMapper objectMapper;

    public CartService(StringRedisTemplate redisTemplate, ObjectMapper objectMapper) {
        this.redisTemplate = redisTemplate;
        this.objectMapper = objectMapper;
    }

    public CartDto getCart(String cartKey) {
        if (cartKey == null || cartKey.isBlank()) {
            return new CartDto(new ArrayList<>(), 0, BigDecimal.ZERO);
        }
        Map<Object, Object> rawEntries = redisTemplate.opsForHash().entries(cartKey);
        if (rawEntries == null || rawEntries.isEmpty()) {
            return new CartDto(new ArrayList<>(), 0, BigDecimal.ZERO);
        }
        List<CartItemDto> items = new ArrayList<>();
        for (Map.Entry<Object, Object> entry : rawEntries.entrySet()) {
            String itemJson = entry.getValue().toString();
            try {
                CartItemDto item = objectMapper.readValue(itemJson, CartItemDto.class);
                if (item.getItemKey() == null || item.getItemKey().isBlank()) {
                    item.setItemKey(entry.getKey().toString());
                }
                items.add(item);
            } catch (JsonProcessingException e) {
                LOG.warn("Failed to parse cart item JSON from key {}: {}", cartKey, itemJson, e);
            }
        }
        items.sort(Comparator.comparing(CartItemDto::getItemKey));
        String lang = LocaleResolverHelper.currentRequestLang();
        for (CartItemDto item : items) {
            localizeCartItem(item, lang);
        }
        return CartDto.of(items);
    }

    public CartDto localizeCart(CartDto cart, String lang) {
        if (cart != null && cart.getItems() != null) {
            for (CartItemDto item : cart.getItems()) {
                localizeCartItem(item, lang);
            }
        }
        return cart;
    }

    private void localizeCartItem(CartItemDto item, String lang) {
        if (item == null) return;
        item.localizeFor(lang);
        if (item.getOptionsSnapshot() != null) {
            JsonNode optsNode = objectMapper.valueToTree(item.getOptionsSnapshot());
            item.setOptionsSnapshot(LocalizedText.localizeSnapshotNode(optsNode, lang));
        }
        if (item.getToppingsSnapshot() != null) {
            JsonNode topsNode = objectMapper.valueToTree(item.getToppingsSnapshot());
            item.setToppingsSnapshot(LocalizedText.localizeSnapshotNode(topsNode, lang));
        }
    }

    private static void validateQuantity(int quantity) {
        if (quantity < 1 || quantity > MAX_ITEM_QUANTITY) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Số lượng món phải từ 1 đến " + MAX_ITEM_QUANTITY);
        }
    }

    private static int addQuantitySafely(int current, int delta) {
        long sum = (long) current + (long) delta;
        if (sum < 1 || sum > MAX_ITEM_QUANTITY) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Số lượng món vượt quá giới hạn " + MAX_ITEM_QUANTITY);
        }
        return (int) sum;
    }

    private static void validateNote(String note) {
        if (note != null && note.length() > MAX_NOTE_LENGTH) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Ghi chú không được vượt quá " + MAX_NOTE_LENGTH + " ký tự");
        }
    }

    public CartDto addItem(String cartKey, CartItemDto item, Duration ttl) {
        if (item == null) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        if (!item.isValidItemType()) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        if (item.getQuantity() == null) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        validateQuantity(item.getQuantity());
        validateNote(item.getNote());
        if (item.getUnitPrice() == null) {
            item.setUnitPrice(BigDecimal.ZERO);
        }

        String itemKey = item.generateItemKey();
        item.setItemKey(itemKey);
        Map<Object, Object> currentEntries = redisTemplate.opsForHash().entries(cartKey);
        if (item.getStoreId() != null && currentEntries != null && !currentEntries.isEmpty()) {
            for (Object val : currentEntries.values()) {
                try {
                    CartItemDto existingEntry = objectMapper.readValue(val.toString(), CartItemDto.class);
                    if (existingEntry.getStoreId() != null && !item.getStoreId().equals(existingEntry.getStoreId())) {
                        redisTemplate.delete(cartKey);
                        currentEntries = Map.of();
                        break;
                    }
                } catch (JsonProcessingException ignored) { }
            }
        }
        Object existingJsonObj = redisTemplate.opsForHash().get(cartKey, itemKey);
        if (existingJsonObj == null && currentEntries != null && currentEntries.size() >= MAX_CART_LINES) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Giỏ hàng không được vượt quá " + MAX_CART_LINES + " dòng món");
        }
        try {
            if (existingJsonObj != null) {
                String existingJson = existingJsonObj.toString();
                CartItemDto existing = objectMapper.readValue(existingJson, CartItemDto.class);
                int newQty = addQuantitySafely(existing.getQuantity() != null ? existing.getQuantity() : 0, item.getQuantity());
                existing.setQuantity(newQty);
                if (item.getNote() != null && !item.getNote().isBlank()) {
                    existing.setNote(item.getNote());
                }
                if (item.getUnitPrice() != null && item.getUnitPrice().compareTo(BigDecimal.ZERO) > 0) {
                    existing.setUnitPrice(item.getUnitPrice());
                }
                if (item.getItemName() != null && !item.getItemName().isBlank()) {
                    existing.setItemName(item.getItemName());
                }
                if (item.getItemNameI18n() != null) {
                    existing.setItemNameI18n(item.getItemNameI18n());
                }
                if (item.getOptionsSnapshot() != null) {
                    existing.setOptionsSnapshot(item.getOptionsSnapshot());
                }
                if (item.getToppingsSnapshot() != null) {
                    existing.setToppingsSnapshot(item.getToppingsSnapshot());
                }
                existing.setItemKey(itemKey);
                redisTemplate.opsForHash().put(cartKey, itemKey, objectMapper.writeValueAsString(existing));
            } else {
                item.setItemKey(itemKey);
                redisTemplate.opsForHash().put(cartKey, itemKey, objectMapper.writeValueAsString(item));
            }
            redisTemplate.expire(cartKey, ttl);
        } catch (JsonProcessingException e) {
            LOG.error("Failed to serialize cart item: {}", e.getMessage(), e);
            throw new ApiException(ErrorCode.INTERNAL_ERROR);
        }

        return getCart(cartKey);
    }

    public CartDto updateItemQuantity(String cartKey, String itemKey, int quantity, Duration ttl) {
        if (itemKey == null || itemKey.isBlank()) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        if (quantity <= 0) {
            redisTemplate.opsForHash().delete(cartKey, itemKey);
            return getCart(cartKey);
        }
        validateQuantity(quantity);
        Object existingJsonObj = redisTemplate.opsForHash().get(cartKey, itemKey);
        if (existingJsonObj == null) {
            throw new ApiException(ErrorCode.RESOURCE_NOT_FOUND);
        }
        try {
            CartItemDto existing = objectMapper.readValue(existingJsonObj.toString(), CartItemDto.class);
            existing.setQuantity(quantity);
            existing.setItemKey(itemKey);
            redisTemplate.opsForHash().put(cartKey, itemKey, objectMapper.writeValueAsString(existing));
            redisTemplate.expire(cartKey, ttl);
        } catch (JsonProcessingException e) {
            LOG.error("Failed to serialize cart item: {}", e.getMessage(), e);
            throw new ApiException(ErrorCode.INTERNAL_ERROR);
        }
        return getCart(cartKey);
    }

    public CartDto updateItem(String cartKey, String itemKey, UpdateCartItemRequest request, Duration ttl) {
        if (request == null || request.getQuantity() == null) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        if (request.getQuantity() <= 0) {
            return updateItemQuantity(cartKey, itemKey, 0, ttl);
        }
        validateQuantity(request.getQuantity());
        validateNote(request.getNote());
        if (itemKey == null || itemKey.isBlank()) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        Object existingJsonObj = redisTemplate.opsForHash().get(cartKey, itemKey);
        if (existingJsonObj == null) {
            throw new ApiException(ErrorCode.RESOURCE_NOT_FOUND);
        }
        try {
            CartItemDto existing = objectMapper.readValue(existingJsonObj.toString(), CartItemDto.class);
            existing.setQuantity(request.getQuantity());
            if (request.getNote() != null) {
                existing.setNote(request.getNote());
            }
            if (request.getOptionIds() != null) {
                existing.setOptionIds(request.getOptionIds());
            }
            if (request.getToppingIds() != null) {
                existing.setToppingIds(request.getToppingIds());
            }
            boolean selectionsChanged = request.getOptionIds() != null || request.getToppingIds() != null
                    || request.getComboSelections() != null;
            if (request.getComboSelections() != null) {
                existing.setComboSelections(request.getComboSelections());
            }
            if (selectionsChanged) {
                existing.setOptionsSnapshot(null);
                existing.setToppingsSnapshot(null);
            }

            String updatedItemKey = existing.generateItemKey();
            if (!itemKey.equals(updatedItemKey)) {
                Object collisionJson = redisTemplate.opsForHash().get(cartKey, updatedItemKey);
                if (collisionJson != null) {
                    CartItemDto collision = objectMapper.readValue(collisionJson.toString(), CartItemDto.class);
                    int collisionQuantity = collision.getQuantity() != null ? collision.getQuantity() : 0;
                    int updatedQuantity = existing.getQuantity() != null ? existing.getQuantity() : 0;
                    collision.setQuantity(addQuantitySafely(collisionQuantity, updatedQuantity));
                    if (existing.getNote() != null && !existing.getNote().isBlank()) {
                        collision.setNote(existing.getNote());
                    }
                    collision.setItemKey(updatedItemKey);
                    redisTemplate.opsForHash().put(cartKey, updatedItemKey, objectMapper.writeValueAsString(collision));
                } else {
                    existing.setItemKey(updatedItemKey);
                    redisTemplate.opsForHash().put(cartKey, updatedItemKey, objectMapper.writeValueAsString(existing));
                }
                redisTemplate.opsForHash().delete(cartKey, itemKey);
            } else {
                existing.setItemKey(itemKey);
                redisTemplate.opsForHash().put(cartKey, itemKey, objectMapper.writeValueAsString(existing));
            }
            redisTemplate.expire(cartKey, ttl);
        } catch (JsonProcessingException e) {
            LOG.error("Failed to update cart item: {}", e.getMessage(), e);
            throw new ApiException(ErrorCode.INTERNAL_ERROR);
        }
        return getCart(cartKey);
    }

    public CartDto removeItem(String cartKey, String itemKey) {
        if (itemKey != null && !itemKey.isBlank()) {
            redisTemplate.opsForHash().delete(cartKey, itemKey);
        }
        return getCart(cartKey);
    }

    public CartDto clearCart(String cartKey) {
        if (cartKey != null && !cartKey.isBlank()) {
            redisTemplate.delete(cartKey);
        }
        return new CartDto(new ArrayList<>(), 0, BigDecimal.ZERO);
    }

    public CartDto mergeCart(String guestSessionId, Long userId) {
        if (userId == null) {
            throw new ApiException(ErrorCode.UNAUTHENTICATED);
        }
        String userKey = RedisConfig.key("cart", userId.toString());
        if (guestSessionId == null || guestSessionId.isBlank()) {
            return getCart(userKey);
        }
        String guestKey;
        try {
            guestKey = RedisConfig.key("cart:guest", guestSessionId);
        } catch (IllegalArgumentException e) {
            return getCart(userKey);
        }

        Map<Object, Object> guestEntries = redisTemplate.opsForHash().entries(guestKey);
        if (guestEntries != null && !guestEntries.isEmpty()) {
            Map<Object, Object> userEntries = redisTemplate.opsForHash().entries(userKey);
            Map<String, String> updates = new HashMap<>();
            Long cartStoreId = null;
            Set<String> resultingKeys = new HashSet<>();

            if (userEntries != null) {
                for (Map.Entry<Object, Object> entry : userEntries.entrySet()) {
                    resultingKeys.add(entry.getKey().toString());
                    try {
                        CartItemDto userItem = objectMapper.readValue(entry.getValue().toString(), CartItemDto.class);
                        if (userItem.getStoreId() != null) {
                            if (cartStoreId == null) {
                                cartStoreId = userItem.getStoreId();
                            } else if (!cartStoreId.equals(userItem.getStoreId())) {
                                throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Giỏ hàng chứa món từ nhiều chi nhánh khác nhau");
                            }
                        }
                    } catch (JsonProcessingException e) {
                        LOG.warn("Failed to parse existing user item during merge: {}", e.getMessage());
                    }
                }
            }

            for (Map.Entry<Object, Object> entry : guestEntries.entrySet()) {
                String itemKey = entry.getKey().toString();
                String guestJson = entry.getValue().toString();
                try {
                    CartItemDto guestItem = objectMapper.readValue(guestJson, CartItemDto.class);
                    if (guestItem.getStoreId() != null) {
                        if (cartStoreId == null) {
                            cartStoreId = guestItem.getStoreId();
                        } else if (!cartStoreId.equals(guestItem.getStoreId())) {
                            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Giỏ hàng khách thuộc chi nhánh khác");
                        }
                    }
                    int guestQty = guestItem.getQuantity() != null ? guestItem.getQuantity() : 0;
                    validateQuantity(guestQty);
                    validateNote(guestItem.getNote());
                    if (userEntries != null && userEntries.containsKey(itemKey)) {
                        String userJson = userEntries.get(itemKey).toString();
                        CartItemDto userItem = objectMapper.readValue(userJson, CartItemDto.class);
                        int mergedQty = addQuantitySafely(userItem.getQuantity() != null ? userItem.getQuantity() : 0, guestQty);
                        userItem.setQuantity(mergedQty);
                        userItem.setItemKey(itemKey);
                        updates.put(itemKey, objectMapper.writeValueAsString(userItem));
                    } else {
                        if (resultingKeys.size() >= MAX_CART_LINES) {
                            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Giỏ hàng không được vượt quá " + MAX_CART_LINES + " dòng món");
                        }
                        resultingKeys.add(itemKey);
                        guestItem.setItemKey(itemKey);
                        updates.put(itemKey, objectMapper.writeValueAsString(guestItem));
                    }
                } catch (JsonProcessingException e) {
                    LOG.warn("Failed to process item during merge: {}", e.getMessage());
                }
            }

            if (!updates.isEmpty()) {
                redisTemplate.opsForHash().putAll(userKey, updates);
            }
            redisTemplate.expire(userKey, CUSTOMER_CART_TTL);
            redisTemplate.delete(guestKey);
        }
        return getCart(userKey);
    }
}
