package com.clucky.catalogstoreservice.service;

import com.clucky.catalogstoreservice.config.LocaleResolverHelper;
import com.clucky.catalogstoreservice.dto.ComboDto;
import com.clucky.catalogstoreservice.dto.MediaDto;
import com.clucky.catalogstoreservice.dto.ProductDto;
import com.clucky.catalogstoreservice.entity.Combo;
import com.clucky.catalogstoreservice.entity.ComboItem;
import com.clucky.catalogstoreservice.entity.Product;
import com.clucky.catalogstoreservice.entity.ProductOption;
import com.clucky.catalogstoreservice.entity.StoreInventory;
import com.clucky.catalogstoreservice.entity.StoreProduct;
import com.clucky.catalogstoreservice.exception.ResourceNotFoundException;
import com.clucky.catalogstoreservice.exception.ApiException;
import com.clucky.catalogstoreservice.exception.ErrorCode;
import com.clucky.catalogstoreservice.media.CloudinaryMediaAdapter;
import com.clucky.catalogstoreservice.repository.ComboItemRepository;
import com.clucky.catalogstoreservice.repository.ComboRepository;
import com.clucky.catalogstoreservice.repository.ProductOptionRepository;
import com.clucky.catalogstoreservice.repository.ProductRepository;
import com.clucky.catalogstoreservice.repository.StoreInventoryRepository;
import com.clucky.catalogstoreservice.repository.StoreProductRepository;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.multipart.MultipartFile;

import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.stream.Collectors;

@Service
@Transactional
public class ComboService {

    private final ComboRepository comboRepository;
    private final ComboItemRepository comboItemRepository;
    private final ProductRepository productRepository;
    private final ProductOptionRepository optionRepository;
    private final StoreProductRepository storeProductRepository;
    private final StoreInventoryRepository storeInventoryRepository;
    private final CloudinaryMediaAdapter mediaAdapter;
    private final CatalogCacheService cacheService;
    private final CatalogEvents events;

    public ComboService(ComboRepository comboRepository,
                        ComboItemRepository comboItemRepository,
                        ProductRepository productRepository,
                        StoreProductRepository storeProductRepository,
                        StoreInventoryRepository storeInventoryRepository,
                        CloudinaryMediaAdapter mediaAdapter,
                        CatalogCacheService cacheService, CatalogEvents events) {
        this(comboRepository, comboItemRepository, productRepository, null,
                storeProductRepository, storeInventoryRepository, mediaAdapter, cacheService, events);
    }

    @Autowired
    public ComboService(ComboRepository comboRepository,
                        ComboItemRepository comboItemRepository,
                        ProductRepository productRepository,
                        ProductOptionRepository optionRepository,
                        StoreProductRepository storeProductRepository,
                        StoreInventoryRepository storeInventoryRepository,
                        CloudinaryMediaAdapter mediaAdapter,
                        CatalogCacheService cacheService, CatalogEvents events) {
        this.comboRepository = comboRepository;
        this.comboItemRepository = comboItemRepository;
        this.productRepository = productRepository;
        this.optionRepository = optionRepository;
        this.storeProductRepository = storeProductRepository;
        this.storeInventoryRepository = storeInventoryRepository;
        this.mediaAdapter = mediaAdapter;
        this.cacheService = cacheService;
        this.events = events;
    }

    @Transactional(readOnly = true)
    public List<ComboDto.Response> getAllCombos(boolean activeOnly) {
        return getAllCombos(null, activeOnly, LocaleResolverHelper.currentRequestLang());
    }

    @Transactional(readOnly = true)
    public List<ComboDto.Response> getAllCombos(Long storeId, boolean activeOnly) {
        return getAllCombos(storeId, activeOnly, LocaleResolverHelper.currentRequestLang());
    }

    @Transactional(readOnly = true)
    public List<ComboDto.Response> getAllCombos(Long storeId, boolean activeOnly, String lang) {
        List<Combo> combos = comboRepository.findAllWithItems();
        OffsetDateTime now = OffsetDateTime.now();
        if (activeOnly) {
            combos = combos.stream().filter(c ->
                Boolean.TRUE.equals(c.getIsActive())
                && (c.getStartAt() == null || !now.isBefore(c.getStartAt()))
                && (c.getEndAt() == null || !now.isAfter(c.getEndAt()))
            ).collect(Collectors.toList());
        }
        Map<Long, StoreProduct> spMap = Map.of();
        Map<Long, StoreInventory> siMap = Map.of();
        if (storeId != null && !combos.isEmpty()) {
            spMap = storeProductRepository.findByStoreId(storeId).stream()
                    .filter(sp -> sp.getProduct() != null && sp.getProduct().getId() != null)
                    .collect(Collectors.toMap(sp -> sp.getProduct().getId(), sp -> sp, (first, second) -> first));
            siMap = storeInventoryRepository.findByStoreId(storeId).stream()
                    .filter(si -> si.getProduct() != null && si.getProduct().getId() != null)
                    .collect(Collectors.toMap(si -> si.getProduct().getId(), si -> si, (first, second) -> first));
        }
        final Map<Long, StoreProduct> storeProductMap = spMap;
        final Map<Long, StoreInventory> storeInventoryMap = siMap;
        return combos.stream()
                .map(c -> toResponse(c, storeId, lang, storeProductMap, storeInventoryMap))
                .collect(Collectors.toList());
    }

    @Transactional(readOnly = true)
    public ComboDto.Response getComboById(Long id) {
        return getComboById(id, null, LocaleResolverHelper.currentRequestLang());
    }

    @Transactional(readOnly = true)
    public ComboDto.Response getComboById(Long id, Long storeId) {
        return getComboById(id, storeId, LocaleResolverHelper.currentRequestLang());
    }

    @Transactional(readOnly = true)
    public ComboDto.Response getComboById(Long id, Long storeId, String lang) {
        Combo combo = comboRepository.findByIdWithItems(id)
                .orElseThrow(() -> new ResourceNotFoundException("Combo not found: " + id));
        Map<Long, StoreProduct> spMap = Map.of();
        Map<Long, StoreInventory> siMap = Map.of();
        if (storeId != null && combo.getItems() != null && !combo.getItems().isEmpty()) {
            Set<Long> productIds = combo.getItems().stream()
                    .map(ComboItem::getProduct)
                    .filter(Objects::nonNull)
                    .map(Product::getId)
                    .filter(Objects::nonNull)
                    .collect(Collectors.toSet());
            if (!productIds.isEmpty()) {
                spMap = storeProductRepository.findByStoreIdAndProductIdIn(storeId, productIds).stream()
                        .filter(sp -> sp.getProduct() != null && sp.getProduct().getId() != null)
                        .collect(Collectors.toMap(sp -> sp.getProduct().getId(), sp -> sp, (first, second) -> first));
                siMap = storeInventoryRepository.findByStoreIdAndProductIdIn(storeId, productIds).stream()
                        .filter(si -> si.getProduct() != null && si.getProduct().getId() != null)
                        .collect(Collectors.toMap(si -> si.getProduct().getId(), si -> si, (first, second) -> first));
            }
        }
        return toResponse(combo, storeId, lang, spMap, siMap);
    }

    public ComboDto.Response createCombo(ComboDto.Request request) {
        CloudinaryMediaAdapter.requireUnchangedImage(request.getImageUrl(), request.getImagePublicId(), null, null);
        if (request.getItems() == null || request.getItems().isEmpty()) throw new ApiException(ErrorCode.VALIDATION_ERROR);
        Combo combo = new Combo();
        combo.setName(request.getName());
        combo.setDescription(request.getDescription());
        combo.setComboPrice(request.getComboPrice());
        combo.setImageUrl(request.getImageUrl());
        combo.setImagePublicId(request.getImagePublicId());
        combo.setStartAt(request.getStartAt());
        combo.setEndAt(request.getEndAt());
        combo.setIsActive(request.getIsActive() != null ? request.getIsActive() : true);

        applyItems(combo, request.getItems());

        validateDates(combo);
        Combo saved = comboRepository.saveAndFlush(combo);
        events.audit("COMBO_CREATED", "Combo", saved.getId(), null);
        cacheService.evictAllStoreMenuCaches();
        return toResponse(saved);
    }

    public ComboDto.Response updateCombo(Long id, ComboDto.Request request) {
        events.expect("combos", id, request.getExpectedVersion());
        Combo combo = comboRepository.findByIdWithItems(id)
                .orElseThrow(() -> new ResourceNotFoundException("Không tìm thấy combo với mã: " + id));
        CloudinaryMediaAdapter.requireUnchangedImage(request.getImageUrl(), request.getImagePublicId(), combo.getImageUrl(), combo.getImagePublicId());

        if (request.getName() != null && request.getName().hasText()) combo.setName(request.getName());
        if (request.getDescription() != null && request.getDescription().hasText()) combo.setDescription(request.getDescription());
        if (request.getComboPrice() != null) combo.setComboPrice(request.getComboPrice());
        if (request.getImageUrl() != null) combo.setImageUrl(request.getImageUrl());
        if (request.getImagePublicId() != null) combo.setImagePublicId(request.getImagePublicId());
        if (request.isStartAtSpecified()) combo.setStartAt(request.getStartAt());
        if (request.isEndAtSpecified()) combo.setEndAt(request.getEndAt());
        if (request.getIsActive() != null) combo.setIsActive(request.getIsActive());

        if (request.getItems() != null) {
            applyItems(combo, request.getItems());
        }

        validateDates(combo);
        Combo saved = comboRepository.saveAndFlush(combo);
        events.audit("COMBO_UPDATED", "Combo", id, null);
        cacheService.evictAllStoreMenuCaches();
        return toResponse(saved);
    }

    public ComboDto.Response updateComboStatus(Long id, boolean isActive, Long expectedVersion) {
        events.expect("combos", id, expectedVersion);
        Combo combo = comboRepository.findByIdWithItems(id)
                .orElseThrow(() -> new ResourceNotFoundException("Không tìm thấy combo với mã: " + id));
        combo.setIsActive(isActive);
        Combo saved = comboRepository.saveAndFlush(combo);
        events.audit("COMBO_STATUS_CHANGED", "Combo", id, null);
        cacheService.evictAllStoreMenuCaches();
        return toResponse(saved);
    }

    public void deleteCombo(Long id, Long expectedVersion) {
        events.expect("combos", id, expectedVersion);
        Combo combo = comboRepository.findById(id)
                .orElseThrow(() -> new ResourceNotFoundException("Không tìm thấy combo với mã: " + id));

        String oldPublicId = combo.getImagePublicId();
        comboRepository.delete(combo);
        comboRepository.flush();
        events.audit("COMBO_DELETED", "Combo", id, null);

        if (oldPublicId != null && !oldPublicId.isBlank()) {
            mediaAdapter.deleteOldAssetAfterCommit(oldPublicId);
        }
        cacheService.evictAllStoreMenuCaches();
    }

    public ComboDto.Response uploadComboImage(Long id, MultipartFile file, Long expectedVersion) {
        events.expect("combos", id, expectedVersion);
        Combo combo = comboRepository.findById(id)
                .orElseThrow(() -> new ResourceNotFoundException("Không tìm thấy combo với mã: " + id));

        String oldPublicId = combo.getImagePublicId();
        MediaDto.UploadResponse uploadRes = mediaAdapter.uploadImage(file, "combos");

        combo.setImageUrl(uploadRes.getSecureUrl());
        combo.setImagePublicId(uploadRes.getPublicId());
        Combo saved = comboRepository.saveAndFlush(combo);
        events.audit("COMBO_IMAGE_REPLACED", "Combo", id, null);

        if (oldPublicId != null && !oldPublicId.isBlank() && !oldPublicId.equals(uploadRes.getPublicId())) {
            mediaAdapter.deleteOldAssetAfterCommit(oldPublicId);
        }

        cacheService.evictAllStoreMenuCaches();
        return toResponse(saved);
    }

    private void applyItems(Combo combo, List<ComboDto.ItemDto> itemsDto) {
        if (itemsDto != null) {
            if (itemsDto.isEmpty()) throw new ApiException(ErrorCode.VALIDATION_ERROR);
            for (ComboDto.ItemDto it : itemsDto) {
                if (it.getQuantity() == null || it.getQuantity() < 1 || it.getProductId() == null) {
                    throw new ApiException(ErrorCode.VALIDATION_ERROR);
                }
            }
            Set<Long> productIds = itemsDto.stream()
                    .map(ComboDto.ItemDto::getProductId)
                    .collect(Collectors.toSet());
            Map<Long, Product> productsById = productRepository.findAllById(productIds).stream()
                    .filter(p -> p.getId() != null)
                    .collect(Collectors.toMap(Product::getId, p -> p, (first, second) -> first));
            boolean hasOptionChecks = itemsDto.stream().anyMatch(it -> it.getOptionId() != null);
            Map<Long, Set<Long>> optionIdsByProductId = (hasOptionChecks && optionRepository != null)
                    ? optionRepository.findByProductIdIn(productIds).stream()
                            .filter(opt -> opt.getProduct() != null && opt.getProduct().getId() != null)
                            .collect(Collectors.groupingBy(
                                    opt -> opt.getProduct().getId(),
                                    Collectors.mapping(ProductOption::getId, Collectors.toSet())))
                    : Map.of();

            var remaining = combo.getItems().stream().collect(Collectors.toMap(ComboItem::getId, item -> item));
            List<ComboItem> retained = new ArrayList<>();
            for (ComboDto.ItemDto it : itemsDto) {
                Product product = productsById.get(it.getProductId());
                if (product == null) {
                    throw new ResourceNotFoundException("Không tìm thấy món ăn với mã: " + it.getProductId());
                }
                if (it.getOptionId() != null) {
                    boolean validOption = optionRepository != null
                            ? optionIdsByProductId.getOrDefault(product.getId(), Set.of()).contains(it.getOptionId())
                            : product.getOptions().stream().anyMatch(option -> it.getOptionId().equals(option.getId()));
                    if (!validOption) {
                        throw new ApiException(ErrorCode.VALIDATION_ERROR);
                    }
                }
                ComboItem item = it.getId() == null ? new ComboItem(null, combo, product, it.getQuantity(), it.getOptionId()) : remaining.remove(it.getId());
                if (item == null) throw new ApiException(ErrorCode.VALIDATION_ERROR);
                item.setProduct(product);
                item.setQuantity(it.getQuantity());
                item.setOptionId(it.getOptionId());
                retained.add(item);
            }
            combo.getItems().removeIf(item -> !retained.contains(item));
            for (ComboItem item : retained) if (!combo.getItems().contains(item)) combo.getItems().add(item);
        }
    }

    private void validateDates(Combo combo) {
        if (combo.getStartAt() != null && combo.getEndAt() != null && !combo.getEndAt().isAfter(combo.getStartAt()))
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
    }

    private ComboDto.Response toResponse(Combo c) {
        return toResponse(c, null, LocaleResolverHelper.currentRequestLang(), Map.of(), Map.of());
    }

    private ComboDto.Response toResponse(Combo c,
                                         Long storeId,
                                         String lang,
                                         Map<Long, StoreProduct> spMap,
                                         Map<Long, StoreInventory> siMap) {
        ComboDto.Response r = new ComboDto.Response();
        r.setId(c.getId());
        r.setVersion(c.getVersion());
        r.setName(c.resolveName(lang));
        r.setNameI18n(c.getName());
        r.setSlug(ProductDto.toSlug(c.resolveName("vi")) + "-" + c.getId());
        r.setDescription(c.resolveDescription(lang));
        r.setDescriptionI18n(c.getDescription());
        r.setComboPrice(c.getComboPrice());
        r.setImageUrl(c.getImageUrl());
        r.setImagePublicId(c.getImagePublicId());
        r.setStartAt(c.getStartAt() != null ? c.getStartAt().toString() : null);
        r.setEndAt(c.getEndAt() != null ? c.getEndAt().toString() : null);
        r.setIsActive(c.getIsActive());

        List<ComboDto.ItemDto> items = new ArrayList<>();
        if (c.getItems() != null) {
            for (ComboItem item : c.getItems()) {
                var responseItem = new ComboDto.ItemDto(
                        item.getProduct().getId(),
                        item.getProduct().resolveName(lang),
                        item.getProduct().getName(),
                        item.getQuantity(),
                        item.getOptionId()
                );
                responseItem.setId(item.getId());
                items.add(responseItem);
            }
        }
        r.setItems(items);
        if (storeId != null) {
            applyStoreAvailability(c, storeId, r, spMap, siMap);
        }
        return r;
    }

    private void applyStoreAvailability(Combo c,
                                        Long storeId,
                                        ComboDto.Response r,
                                        Map<Long, StoreProduct> spMap,
                                        Map<Long, StoreInventory> siMap) {
        if (storeId != null) {
            boolean available = Boolean.TRUE.equals(c.getIsActive());
            OffsetDateTime now = OffsetDateTime.now();
            if (c.getStartAt() != null && now.isBefore(c.getStartAt())) available = false;
            if (c.getEndAt() != null && now.isAfter(c.getEndAt())) available = false;

            boolean soldOut = false;
            if (c.getItems() == null || c.getItems().isEmpty()) {
                available = false;
            } else {
                var requiredByProduct = c.getItems().stream().collect(Collectors.groupingBy(item -> item.getProduct().getId(),
                        Collectors.summingLong(item -> item.getQuantity() != null && item.getQuantity() > 0 ? item.getQuantity() : 1)));
                for (ComboItem item : c.getItems()) {
                    Product cp = item.getProduct();
                    if (cp == null || !Boolean.TRUE.equals(cp.getIsActive())) {
                        available = false;
                        break;
                    }
                    StoreProduct sp = spMap.get(cp.getId());
                    StoreInventory si = siMap.get(cp.getId());
                    if (sp == null || !Boolean.TRUE.equals(sp.getIsAvailable())) {
                        available = false;
                        break;
                    }
                    if (Boolean.TRUE.equals(sp.getIsSoldOut())) {
                        soldOut = true;
                        available = false;
                        break;
                    }
                    long required = requiredByProduct.get(cp.getId());
                    if (si == null || si.getQuantityAvailable() == null || si.getQuantityAvailable() < required) {
                        soldOut = true;
                        available = false;
                        break;
                    }
                }
            }
            r.setIsAvailable(available);
            r.setIsSoldOut(soldOut);
        }
    }
}
