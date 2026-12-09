package com.clucky.catalogstoreservice.service;

import com.clucky.catalogstoreservice.config.LocaleResolverHelper;
import com.clucky.catalogstoreservice.dto.LocalizedText;
import com.clucky.catalogstoreservice.dto.StoreDto;
import com.clucky.catalogstoreservice.entity.Product;
import com.clucky.catalogstoreservice.entity.Store;
import com.clucky.catalogstoreservice.entity.StoreInventory;
import com.clucky.catalogstoreservice.entity.StoreProduct;
import com.clucky.catalogstoreservice.entity.StoreStatus;
import com.clucky.catalogstoreservice.exception.ResourceNotFoundException;
import com.clucky.catalogstoreservice.repository.ProductRepository;
import com.clucky.catalogstoreservice.repository.StoreInventoryRepository;
import com.clucky.catalogstoreservice.repository.StoreProductRepository;
import com.clucky.catalogstoreservice.repository.StoreRepository;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.LocalTime;
import java.time.format.DateTimeFormatter;
import java.util.List;
import java.util.stream.Collectors;

@Service
@Transactional
public class StoreService {

    private static final DateTimeFormatter TIME_FORMAT = DateTimeFormatter.ofPattern("HH:mm");
    private static final java.time.ZoneId VIETNAM_ZONE = java.time.ZoneId.of("Asia/Ho_Chi_Minh");

    private final StoreRepository storeRepository;
    private final ProductRepository productRepository;
    private final StoreProductRepository storeProductRepository;
    private final StoreInventoryRepository storeInventoryRepository;
    private final CatalogCacheService cacheService;
    private final CatalogEvents events;

    public StoreService(StoreRepository storeRepository,
                        ProductRepository productRepository,
                        StoreProductRepository storeProductRepository,
                        StoreInventoryRepository storeInventoryRepository,
                        CatalogCacheService cacheService, CatalogEvents events) {
        this.storeRepository = storeRepository;
        this.productRepository = productRepository;
        this.storeProductRepository = storeProductRepository;
        this.storeInventoryRepository = storeInventoryRepository;
        this.cacheService = cacheService;
        this.events = events;
    }

    @Transactional(readOnly = true)
    public List<StoreDto.Response> getAllStores(boolean activeOnly) {
        return getAllStores(activeOnly, LocaleResolverHelper.currentRequestLang());
    }

    @Transactional(readOnly = true)
    public List<StoreDto.Response> getAllStores(boolean activeOnly, String lang) {
        List<Store> stores = activeOnly
                ? storeRepository.findByStatus(StoreStatus.OPEN)
                : storeRepository.findAll();
        return stores.stream().map(store -> toResponse(store, lang)).collect(Collectors.toList());
    }

    @Transactional(readOnly = true)
    public StoreDto.Response getStoreById(Long id) {
        return getStoreById(id, LocaleResolverHelper.currentRequestLang());
    }

    @Transactional(readOnly = true)
    public StoreDto.Response getStoreById(Long id, String lang) {
        Store store = storeRepository.findById(id)
                .orElseThrow(() -> new ResourceNotFoundException("Store not found: " + id));
        return toResponse(store, lang);
    }

    public StoreDto.Response createStore(StoreDto.Request request) {
        Store store = new Store();
        store.setName(request.getName());
        store.setAddress(request.getAddress());
        store.setLatitude(request.getLatitude());
        store.setLongitude(request.getLongitude());
        store.setDistrict(request.getDistrict());
        store.setCity(request.getCity());
        store.setPhone(request.getPhone());
        store.setOpenTime(parseTime(request.getOpenTime()));
        store.setCloseTime(parseTime(request.getCloseTime()));
        if (request.getStatus() != null) store.setStatus(StoreStatus.fromString(request.getStatus()));
        store.setDeliveryArea(request.getDeliveryArea());

        Store saved = storeRepository.saveAndFlush(store);

        // Auto initialize store_products and store_inventory for existing active products
        events.audit("STORE_CREATED", "Store", saved.getId(), saved.getId());
        List<Product> products = productRepository.findAll();
        for (Product p : products) {
            StoreProduct sp = new StoreProduct(null, saved, p, null, true, false);
            storeProductRepository.save(sp);

            StoreInventory si = new StoreInventory(null, saved, p, 0, 10, null);
            storeInventoryRepository.save(si);
        }

        return toResponse(saved);
    }

    public StoreDto.Response updateStore(Long id, StoreDto.Request request) {
        events.expect("stores", id, request.getExpectedVersion());
        Store store = storeRepository.findById(id)
                .orElseThrow(() -> new ResourceNotFoundException("Không tìm thấy chi nhánh với mã: " + id));

        ensureReady(store, request.getStatus() == null ? store.getStatus().name() : request.getStatus());
        store.setName(request.getName());
        store.setAddress(request.getAddress());
        store.setLatitude(request.getLatitude());
        store.setLongitude(request.getLongitude());
        store.setDistrict(request.getDistrict());
        store.setCity(request.getCity());
        store.setPhone(request.getPhone());
        store.setOpenTime(parseTime(request.getOpenTime()));
        store.setCloseTime(parseTime(request.getCloseTime()));
        if (request.getStatus() != null) store.setStatus(StoreStatus.fromString(request.getStatus()));
        if (request.getDeliveryArea() != null) store.setDeliveryArea(request.getDeliveryArea());

        Store saved = storeRepository.saveAndFlush(store);
        events.audit("STORE_UPDATED", "Store", id, id);
        cacheService.evictStoreMenuCache(id);
        return toResponse(saved);
    }

    public StoreDto.Response updateOperation(Long id, StoreDto.OperationRequest request) {
        var actor = com.clucky.catalogstoreservice.config.CurrentActor.require();
        if (actor.role() == com.clucky.catalogstoreservice.dto.Role.ADMIN || request.getExpectedVersion() != null)
            events.expect("stores", id, request.getExpectedVersion());
        Store store = storeRepository.findById(id)
                .orElseThrow(() -> new ResourceNotFoundException("Không tìm thấy chi nhánh với mã: " + id));
        if (actor.role() != com.clucky.catalogstoreservice.dto.Role.ADMIN) {
            if (store.getStatus() == StoreStatus.INACTIVE) {
                throw new com.clucky.catalogstoreservice.exception.ApiException(com.clucky.catalogstoreservice.exception.ErrorCode.FORBIDDEN,
                        "Chỉ quản trị viên hệ thống mới có thể kích hoạt lại chi nhánh đã ngừng hoạt động.");
            }
            if (request.getStatus() != null && StoreStatus.fromString(request.getStatus()) == StoreStatus.INACTIVE) {
                throw new com.clucky.catalogstoreservice.exception.ApiException(com.clucky.catalogstoreservice.exception.ErrorCode.FORBIDDEN,
                        "Chỉ quản trị viên hệ thống mới có thể vô hiệu hóa chi nhánh.");
            }
        }

        ensureReady(store, request.getStatus() == null ? store.getStatus().name() : request.getStatus());
        if (request.getOpenTime() != null) store.setOpenTime(parseTime(request.getOpenTime()));
        if (request.getCloseTime() != null) store.setCloseTime(parseTime(request.getCloseTime()));
        if (request.getStatus() != null) store.setStatus(StoreStatus.fromString(request.getStatus()));
        if (request.getPhone() != null && !request.getPhone().isBlank()) store.setPhone(request.getPhone().trim());
        if (request.getLatitude() != null) store.setLatitude(request.getLatitude());
        if (request.getLongitude() != null) store.setLongitude(request.getLongitude());
        if (request.getDeliveryArea() != null) store.setDeliveryArea(request.getDeliveryArea());
        if (request.getLowStockThreshold() != null) {
            if (request.getLowStockThreshold() < 0) {
                throw new com.clucky.catalogstoreservice.exception.ApiException(com.clucky.catalogstoreservice.exception.ErrorCode.INVALID_THRESHOLD);
            }
            store.setLowStockThreshold(request.getLowStockThreshold());
        }

        Store saved = storeRepository.saveAndFlush(store);
        events.audit("STORE_OPERATION_UPDATED", "Store", id, id);
        cacheService.evictStoreMenuCache(id);
        return toResponse(saved);
    }

    private void ensureReady(Store store, String status) {
        if (status != null && StoreStatus.fromString(status) == StoreStatus.OPEN
                && !"READY".equals(store.getAccountReadiness()))
            throw new com.clucky.catalogstoreservice.exception.ApiException(com.clucky.catalogstoreservice.exception.ErrorCode.RESOURCE_CONFLICT);
    }

    public StoreDto.Response deleteStore(Long id, Long expectedVersion) {
        events.expect("stores", id, expectedVersion);
        Store store = storeRepository.findById(id)
                .orElseThrow(() -> new ResourceNotFoundException("Không tìm thấy chi nhánh với mã: " + id));
        store.setStatus(StoreStatus.INACTIVE);
        Store saved = storeRepository.saveAndFlush(store);
        events.audit("STORE_DEACTIVATED", "Store", id, id);
        cacheService.evictStoreMenuCache(id);
        return toResponse(saved);
    }

    public boolean isStoreServingNow(Store store) {
        if (store == null || store.getStatus() != StoreStatus.OPEN || !"READY".equals(store.getAccountReadiness())) {
            return false;
        }
        LocalTime openTime = store.getOpenTime();
        LocalTime closeTime = store.getCloseTime();
        if (openTime == null || closeTime == null || openTime.equals(closeTime)) {
            return true;
        }
        LocalTime now = LocalTime.now(VIETNAM_ZONE);
        if (openTime.isBefore(closeTime)) {
            return !now.isBefore(openTime) && !now.isAfter(closeTime);
        } else {
            return !now.isBefore(openTime) || !now.isAfter(closeTime);
        }
    }

    public StoreDto.Response toResponse(Store store) {
        return toResponse(store, LocaleResolverHelper.currentRequestLang());
    }

    public StoreDto.Response toResponse(Store store, String lang) {
        StoreDto.Response response = new StoreDto.Response(
                store.getId(),
                store.resolveName(lang),
                store.getAddress(),
                store.getDistrict() != null ? store.getDistrict().resolve(lang) : null,
                store.getCity() != null ? store.getCity().resolve(lang) : null,
                store.getPhone(),
                store.getOpenTime(),
                store.getCloseTime(),
                store.getStatus(),
                store.getDeliveryArea() != null ? store.getDeliveryArea().resolve(lang) : null
        );
        response.setNameI18n(store.getName());
        response.setDistrictI18n(store.getDistrict());
        response.setCityI18n(store.getCity());
        response.setDeliveryAreaI18n(store.getDeliveryArea());
        response.setAccountReadiness(store.getAccountReadiness());
        response.setIsOpenNow(isStoreServingNow(store));
        response.setLatitude(store.getLatitude());
        response.setLongitude(store.getLongitude());
        response.setDeliveryRadiusKm(store.getDeliveryRadiusKm());
        response.setVersion(store.getVersion());
        response.setLowStockThreshold(store.getLowStockThreshold());
        return response;
    }

    public StoreDto.Response updateLocation(Long id, StoreDto.LocationRequest request) {
        if (com.clucky.catalogstoreservice.config.CurrentActor.require().role() == com.clucky.catalogstoreservice.dto.Role.ADMIN || request.expectedVersion() != null)
            events.expect("stores", id, request.expectedVersion());
        Store store = storeRepository.findById(id).orElseThrow(() -> new ResourceNotFoundException("Store not found"));
        store.setLatitude(request.latitude());
        store.setLongitude(request.longitude());
        events.audit("STORE_LOCATION_UPDATED", "Store", id, id);
        cacheService.evictStoreMenuCache(id);
        return toResponse(storeRepository.saveAndFlush(store));
    }

    public StoreDto.Response updateDeliverySettings(Long id, StoreDto.DeliverySettingsRequest request) {
        Store store = storeRepository.findById(id).orElseThrow(() -> new ResourceNotFoundException("Store not found"));
        if (store.getVersion() != request.version()) throw new com.clucky.catalogstoreservice.exception.ApiException(
                com.clucky.catalogstoreservice.exception.ErrorCode.RESOURCE_CONFLICT);
        store.setDeliveryRadiusKm(request.radiusKm());
        events.audit("STORE_DELIVERY_SETTINGS_UPDATED", "Store", id, id);
        cacheService.evictStoreMenuCache(id);
        return toResponse(storeRepository.saveAndFlush(store));
    }

    private LocalTime parseTime(String timeStr) {
        return LocalTime.parse(timeStr.trim(), TIME_FORMAT);
    }
}
