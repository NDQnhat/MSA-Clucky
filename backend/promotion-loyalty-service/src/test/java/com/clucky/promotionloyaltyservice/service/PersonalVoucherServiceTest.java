package com.clucky.promotionloyaltyservice.service;

import com.clucky.promotionloyaltyservice.controller.VoucherController;
import com.clucky.promotionloyaltyservice.exception.ApiException;
import com.clucky.promotionloyaltyservice.exception.ErrorCode;
import com.clucky.promotionloyaltyservice.model.Voucher;
import com.clucky.promotionloyaltyservice.model.VoucherCampaignKind;
import com.clucky.promotionloyaltyservice.model.VoucherType;
import com.clucky.promotionloyaltyservice.repository.VoucherRepository;
import java.math.BigDecimal;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.Mockito.*;

class PersonalVoucherServiceTest {
    @AfterEach
    void clearActor() {
        SecurityContextHolder.clearContext();
    }

    @Test
    void authenticatedCustomerCannotClaimLegacyCampaignOrAccessInstanceTable() {
        var campaigns = mock(VoucherRepository.class);
        var jdbc = mock(JdbcTemplate.class);
        var audit = mock(VoucherAuditOutbox.class);
        var service = new PersonalVoucherService(campaigns, jdbc, mock(StringRedisTemplate.class),
                audit, "test-hmac-key", "test-encryption-key", "unused");

        var legacy = new Voucher();
        legacy.setCampaignKind(VoucherCampaignKind.LEGACY);
        legacy.setStartAt(Instant.now().minusSeconds(60));
        legacy.setEndAt(Instant.now().plusSeconds(3600));
        when(campaigns.findByIdWithLock(42L)).thenReturn(Optional.of(legacy));

        var jwt = Jwt.withTokenValue("test").header("alg", "HS256").subject("7")
                .claim("role", "CUSTOMER").build();
        SecurityContextHolder.getContext().setAuthentication(new JwtAuthenticationToken(jwt,
                List.of(new SimpleGrantedAuthority("ROLE_CUSTOMER"))));

        var controller = new VoucherController(mock(VoucherService.class), service);
        var error = assertThrows(ApiException.class, () -> controller.claim(42L, null, null));
        assertEquals(ErrorCode.VOUCHER_NOT_FOUND, error.getCode());
        verify(campaigns).findByIdWithLock(42L);
        verifyNoInteractions(jdbc, audit);
    }

    @Test
    void mineBatchesCampaignLookupsAcrossMultipleVouchers() {
        var campaigns = mock(VoucherRepository.class);
        var jdbc = mock(JdbcTemplate.class);
        var audit = mock(VoucherAuditOutbox.class);
        var service = new PersonalVoucherService(campaigns, jdbc, mock(StringRedisTemplate.class),
                audit, "test-hmac-key", "test-encryption-key", "unused");

        Instant now = Instant.now();
        Voucher c1 = new Voucher();
        c1.setId(10L);
        c1.setCampaignKind(VoucherCampaignKind.PERSONAL);
        c1.setType(VoucherType.AMOUNT);
        c1.setValue(BigDecimal.valueOf(10000));
        c1.setStartAt(now.minusSeconds(60));
        c1.setEndAt(now.plusSeconds(3600));
        c1.setStoreIds(Set.of(1L));

        Voucher c2 = new Voucher();
        c2.setId(20L);
        c2.setCampaignKind(VoucherCampaignKind.PERSONAL);
        c2.setType(VoucherType.PERCENT);
        c2.setValue(BigDecimal.valueOf(15));
        c2.setStartAt(now.minusSeconds(60));
        c2.setEndAt(now.plusSeconds(3600));
        c2.setStoreIds(Set.of(2L));

        when(jdbc.queryForList(anyString(), eq(7L))).thenReturn(List.of(
                Map.of("id", UUID.randomUUID(), "campaign_id", 10L, "state", "ISSUED",
                        "issued_at", Timestamp.from(now.minusSeconds(30)), "expires_at", Timestamp.from(now.plusSeconds(3600))),
                Map.of("id", UUID.randomUUID(), "campaign_id", 20L, "state", "ISSUED",
                        "issued_at", Timestamp.from(now.minusSeconds(20)), "expires_at", Timestamp.from(now.plusSeconds(3600)))
        ));
        when(campaigns.findAllByIdInWithStoreIds(Set.of(10L, 20L))).thenReturn(List.of(c1, c2));

        var views = service.mine(7L, "vi");

        assertEquals(2, views.size());
        assertEquals(Set.of(1L), views.get(0).campaign().getStoreIds());
        assertEquals(Set.of(2L), views.get(1).campaign().getStoreIds());
        verify(campaigns, times(1)).findAllByIdInWithStoreIds(Set.of(10L, 20L));
        verify(campaigns, never()).findById(any());
    }
}
