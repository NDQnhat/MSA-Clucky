package com.clucky.catalogstoreservice.config;

import com.clucky.catalogstoreservice.dto.ProductDto;
import com.clucky.catalogstoreservice.entity.Combo;
import com.clucky.catalogstoreservice.entity.ComboItem;
import com.clucky.catalogstoreservice.entity.LowStockEpisode;
import com.clucky.catalogstoreservice.entity.Product;
import com.clucky.catalogstoreservice.entity.ProductOption;
import com.clucky.catalogstoreservice.entity.ProductTopping;
import com.clucky.catalogstoreservice.entity.Store;
import com.clucky.catalogstoreservice.entity.StoreInventory;
import com.clucky.catalogstoreservice.entity.StoreProduct;
import com.clucky.catalogstoreservice.repository.*;
import com.clucky.catalogstoreservice.service.CatalogCacheService;
import com.clucky.catalogstoreservice.service.CatalogEvents;
import com.clucky.catalogstoreservice.service.ComboService;
import com.clucky.catalogstoreservice.service.InventoryService;
import com.clucky.catalogstoreservice.service.LowStockAlertPublisher;
import com.clucky.catalogstoreservice.service.ProductService;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.data.domain.PageRequest;

import java.math.BigDecimal;
import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class CatalogRegressionTest {
    @Test
    void storesWithoutCurrentReadyAccountsCannotAcceptOrders() {
        var service = new com.clucky.catalogstoreservice.service.StoreService(null, null, null, null, null, null);
        var store = new Store();
        store.setStatus(com.clucky.catalogstoreservice.entity.StoreStatus.OPEN);
        store.setOpenTime(null);
        store.setCloseTime(null);
        for (String readiness : List.of("UNPROVISIONED", "LEGACY", "PENDING", "PROVISIONED")) {
            store.setAccountReadiness(readiness);
            assertFalse(service.isStoreServingNow(store));
        }
        store.setAccountReadiness("READY");
        assertTrue(service.isStoreServingNow(store));
    }

    @Test
    void missingInventoryCannotBeOrderedFromTheMenu() {
        var products = mock(ProductRepository.class);
        var options = mock(ProductOptionRepository.class);
        var toppings = mock(ProductToppingRepository.class);
        var stores = mock(StoreRepository.class);
        var storeProducts = mock(StoreProductRepository.class);
        var inventory = mock(StoreInventoryRepository.class);
        var product = new Product();
        product.setId(1L);
        var store = new Store();
        store.setId(2L);
        when(products.findAllWithCategory()).thenReturn(List.of(product));
        when(stores.findById(2L)).thenReturn(Optional.of(store));
        when(storeProducts.findByStoreId(2L)).thenReturn(List.of(
                new StoreProduct(null, store, product, null, true, false)));
        var service = new ProductService(products, null, options, toppings, null,
                stores, storeProducts, inventory, null, null, new CatalogCacheService(null), mock(com.clucky.catalogstoreservice.service.CatalogEvents.class));
        var result = service.getProducts(2L, null, null, null, false).getFirst();
        assertFalse(result.getIsAvailable());
        assertTrue(result.getIsSoldOut());
    }

    @Test
    void cacheBeanCanStartWithoutRedis() {
        try (var context = new AnnotationConfigApplicationContext(CatalogCacheService.class)) {
            assertNull(context.getBean(CatalogCacheService.class).getCachedMenu(null));
        }
    }

    @Test
    void largePageDoesNotOverflow() {
        var cache = mock(CatalogCacheService.class);
        var products = mock(ProductRepository.class);
        when(products.findAllWithCategory()).thenReturn(List.of());
        var service = new ProductService(products, null, null, null, null, null, null, null, null, null, cache,
                mock(com.clucky.catalogstoreservice.service.CatalogEvents.class));
        var result = service.getProductsPaged(null, null, null, null, false,
                PageRequest.of(Integer.MAX_VALUE, 20));
        assertTrue(result.content().isEmpty());
    }

    @Test
    void productListBatchesOptionsAndToppingsWithoutNPlusOne() {
        var products = mock(ProductRepository.class);
        var options = mock(ProductOptionRepository.class);
        var toppings = mock(ProductToppingRepository.class);

        Product p1 = new Product();
        p1.setId(1L);
        p1.setName("Chicken 1");
        Product p2 = new Product();
        p2.setId(2L);
        p2.setName("Chicken 2");

        when(products.findAllWithCategory()).thenReturn(List.of(p1, p2));
        when(options.findByProductIdIn(List.of(1L, 2L))).thenReturn(List.of(
                new ProductOption(10L, p1, "Size", "Large", BigDecimal.valueOf(10000), true)
        ));
        when(toppings.findByProductIdIn(List.of(1L, 2L))).thenReturn(List.of(
                new ProductTopping(20L, p2, "Cheese", BigDecimal.valueOf(5000))
        ));

        var service = new ProductService(products, null, options, toppings, null,
                null, null, null, null, null, new CatalogCacheService(null), mock(CatalogEvents.class));
        var responses = service.getProducts(null, null, null, null, false);

        assertEquals(2, responses.size());
        assertEquals(1, responses.get(0).getOptions().size());
        assertEquals(1, responses.get(1).getToppings().size());
        verify(options, times(1)).findByProductIdIn(List.of(1L, 2L));
        verify(toppings, times(1)).findByProductIdIn(List.of(1L, 2L));
        verify(options, never()).findByProductId(any());
        verify(toppings, never()).findByProductId(any());
    }

    @Test
    void comboListPreloadsStoreAvailabilityWithoutNPlusOne() {
        var combos = mock(ComboRepository.class);
        var storeProducts = mock(StoreProductRepository.class);
        var inventories = mock(StoreInventoryRepository.class);

        Store store = new Store();
        store.setId(1L);
        Product p1 = new Product();
        p1.setId(10L);
        p1.setName("Chicken");
        p1.setIsActive(true);
        Product p2 = new Product();
        p2.setId(11L);
        p2.setName("Cola");
        p2.setIsActive(true);

        Combo c1 = new Combo();
        c1.setId(100L);
        c1.setName("Combo A");
        c1.setComboPrice(BigDecimal.valueOf(59000));
        c1.setIsActive(true);
        c1.setItems(List.of(new ComboItem(1L, c1, p1, 1, null), new ComboItem(2L, c1, p2, 1, null)));

        Combo c2 = new Combo();
        c2.setId(101L);
        c2.setName("Combo B");
        c2.setComboPrice(BigDecimal.valueOf(79000));
        c2.setIsActive(true);
        c2.setItems(List.of(new ComboItem(3L, c2, p1, 2, null)));

        when(combos.findAllWithItems()).thenReturn(List.of(c1, c2));
        when(storeProducts.findByStoreId(1L)).thenReturn(List.of(
                new StoreProduct(1L, store, p1, null, true, false),
                new StoreProduct(2L, store, p2, null, true, false)
        ));
        when(inventories.findByStoreId(1L)).thenReturn(List.of(
                new StoreInventory(1L, store, p1, 5, 2, null),
                new StoreInventory(2L, store, p2, 5, 2, null)
        ));

        var service = new ComboService(combos, null, null, null, storeProducts, inventories,
                null, new CatalogCacheService(null), mock(CatalogEvents.class));
        var result = service.getAllCombos(1L, true, "vi");

        assertEquals(2, result.size());
        assertTrue(Boolean.TRUE.equals(result.get(0).getIsAvailable()));
        assertTrue(Boolean.TRUE.equals(result.get(1).getIsAvailable()));
        verify(storeProducts, times(1)).findByStoreId(1L);
        verify(inventories, times(1)).findByStoreId(1L);
        verify(storeProducts, never()).findByStoreIdAndProductId(any(), any());
        verify(inventories, never()).findByStoreIdAndProductId(any(), any());
    }

    @Test
    void updateStoreThresholdPreloadsOpenEpisodesWithoutNPlusOne() {
        var inventories = mock(StoreInventoryRepository.class);
        var storeProducts = mock(StoreProductRepository.class);
        var stores = mock(StoreRepository.class);
        var products = mock(ProductRepository.class);
        var episodes = mock(LowStockEpisodeRepository.class);
        var publisher = mock(LowStockAlertPublisher.class);
        var events = mock(CatalogEvents.class);

        Store store = new Store();
        store.setId(1L);
        store.setLowStockThreshold(5);
        Product p1 = new Product();
        p1.setId(10L);
        p1.setName("P1");
        Product p2 = new Product();
        p2.setId(11L);
        p2.setName("P2");

        when(stores.findById(1L)).thenReturn(Optional.of(store));
        when(inventories.findByStoreIdWithProductAndCategory(1L)).thenReturn(List.of(
                new StoreInventory(1L, store, p1, 3, 5, null),
                new StoreInventory(2L, store, p2, 20, 5, null)
        ));
        LowStockEpisode openP2 = new LowStockEpisode();
        openP2.setProductId(11L);
        openP2.setStatus("OPEN");
        when(episodes.findByStoreIdAndStatus(1L, "OPEN")).thenReturn(List.of(openP2));

        var service = new InventoryService(inventories, storeProducts, stores, products,
                episodes, publisher, new CatalogCacheService(null), events);
        try {
            var jwt = org.springframework.security.oauth2.jwt.Jwt.withTokenValue("t")
                    .header("alg", "HS256").subject("1").claim("role", "STORE_MANAGER").claim("storeId", 1L).build();
            org.springframework.security.core.context.SecurityContextHolder.getContext()
                    .setAuthentication(new org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken(jwt, List.of()));
            service.updateStoreThreshold(1L, 10, null);
        } finally {
            org.springframework.security.core.context.SecurityContextHolder.clearContext();
        }

        verify(episodes, times(1)).findByStoreIdAndStatus(1L, "OPEN");
        verify(episodes, never()).findByStoreIdAndProductIdAndStatus(any(), any(), any());
    }
}
