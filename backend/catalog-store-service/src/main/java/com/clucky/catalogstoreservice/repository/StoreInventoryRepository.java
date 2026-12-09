package com.clucky.catalogstoreservice.repository;

import com.clucky.catalogstoreservice.entity.StoreInventory;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;
import org.springframework.stereotype.Repository;

import java.util.Collection;
import java.util.List;
import java.util.Optional;

@Repository
public interface StoreInventoryRepository extends JpaRepository<StoreInventory, Long> {

    Optional<StoreInventory> findByStoreIdAndProductId(Long storeId, Long productId);

    List<StoreInventory> findByStoreIdAndProductIdIn(Long storeId, Collection<Long> productIds);

    @org.springframework.data.jpa.repository.Lock(jakarta.persistence.LockModeType.PESSIMISTIC_WRITE)
    @Query("SELECT si FROM StoreInventory si WHERE si.store.id = :storeId AND si.product.id = :productId")
    Optional<StoreInventory> lockByStoreAndProduct(@Param("storeId") Long storeId, @Param("productId") Long productId);

    @Query("SELECT si FROM StoreInventory si JOIN FETCH si.product p JOIN FETCH p.category WHERE si.store.id = :storeId")
    List<StoreInventory> findByStoreIdWithProductAndCategory(@Param("storeId") Long storeId);

    @Query("SELECT si FROM StoreInventory si JOIN FETCH si.store s JOIN FETCH si.product p WHERE (:storeId IS NULL OR s.id = :storeId) AND p.isActive = true")
    List<StoreInventory> findAllWithStoreAndProduct(@Param("storeId") Long storeId);

    List<StoreInventory> findByStoreId(Long storeId);

    void deleteByProductId(Long productId);
    void deleteByStoreId(Long storeId);
}
