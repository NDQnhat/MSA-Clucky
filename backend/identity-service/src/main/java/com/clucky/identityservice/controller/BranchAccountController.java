package com.clucky.identityservice.controller;

import com.clucky.identityservice.config.AuthProperties;
import com.clucky.identityservice.dto.BranchAccountData.*;
import com.clucky.identityservice.exception.ApiException;
import com.clucky.identityservice.exception.ErrorCode;
import com.clucky.identityservice.service.BranchAccountService;
import com.clucky.identityservice.service.InternalHmacVerifier;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.validation.Valid;
import jakarta.validation.Validator;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseCookie;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.*;
import java.time.Instant;

@RestController
@RequestMapping("/api/auth")
public class BranchAccountController {
    private final BranchAccountService service;
    private final InternalHmacVerifier signatures;
    private final ObjectMapper mapper;
    private final Validator validator;
    private final AuthProperties authProperties;
    public BranchAccountController(BranchAccountService service, InternalHmacVerifier signatures, ObjectMapper mapper,
            Validator validator, AuthProperties authProperties) {
        this.service = service; this.signatures = signatures; this.mapper = mapper; this.validator = validator;
        this.authProperties = authProperties;
    }
    @PostMapping("/branch/challenge")
    public Challenge challenge(@Valid @RequestBody RequestChallenge request) { return service.request(request); }
    @PostMapping("/branch/finish")
    public ResponseEntity<Void> finish(@Valid @RequestBody Finish request) {
        service.precheckFinish(request.challengeId());
        service.finish(request, false);
        return ResponseEntity.noContent().build();
    }
    @PostMapping("/branch/management/finish")
    @PreAuthorize("hasAnyRole('ADMIN','STORE_MANAGER')")
    public ResponseEntity<Void> finishManagement(@Valid @RequestBody Finish request) {
        service.precheckFinish(request.challengeId());
        service.finish(request, true);
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/branch/change-password/request")
    @PreAuthorize("hasAnyRole('STAFF','STORE_MANAGER')")
    public Challenge requestOwnPasswordChange(@Valid @RequestBody OwnPasswordChangeRequest request) {
        return service.requestOwnPasswordChange(request.currentPassword());
    }

    @PostMapping("/branch/change-password/confirm")
    @PreAuthorize("hasAnyRole('STAFF','STORE_MANAGER')")
    public ResponseEntity<Void> confirmOwnPasswordChange(@Valid @RequestBody OwnPasswordChangeConfirm request,
            HttpServletResponse response) {
        service.precheckFinish(request.challengeId());
        service.finishOwnPasswordChange(request);
        clearAdminCookie(response, "clucky_admin_access", "/api");
        clearAdminCookie(response, "clucky_admin_refresh", "/api/auth");
        clearAdminCookie(response, AuthController.REFRESH_COOKIE_NAME, "/api/auth");
        return ResponseEntity.noContent().build();
    }

    private void clearAdminCookie(HttpServletResponse response, String name, String path) {
        response.addHeader(HttpHeaders.SET_COOKIE, ResponseCookie.from(name, "")
                .httpOnly(true).secure(authProperties.cookie().secure()).sameSite("Lax")
                .path(path).maxAge(0).build().toString());
    }
    @GetMapping("/branch/stores/{storeId}")
    @PreAuthorize("hasAnyRole('ADMIN','STORE_MANAGER')")
    public Pair pair(@PathVariable long storeId) { return service.get(storeId); }
    @PostMapping("/branch/accounts/{id}/challenge")
    @PreAuthorize("hasAnyRole('ADMIN','STORE_MANAGER')")
    public Challenge manage(@PathVariable long id, @Valid @RequestBody Management request) { return service.manage(id, request); }
    @PutMapping("/branch/accounts/{id}/lock")
    @PreAuthorize("hasRole('ADMIN')")
    public ResponseEntity<Void> lock(@PathVariable long id, @RequestParam boolean locked) { service.lockAccount(id, locked); return ResponseEntity.noContent().build(); }

    @GetMapping("/internal/branch-accounts/{storeId}")
    public Pair status(@PathVariable long storeId, @RequestHeader("X-Branch-Time") long timestamp,
            @RequestHeader("X-Branch-Signature") String signature) {
        verify(storeId, timestamp, signature, "");
        return service.internalGet(storeId);
    }

    private void verify(long storeId, long timestamp, String signature, String body) {
        long now = Instant.now().getEpochSecond();
        if (body.length() > 8192 || timestamp < now - 120 || timestamp > now + 30) {
            throw new ApiException(ErrorCode.FORBIDDEN);
        }
        signatures.verifyAndConsume("X-Branch-Signature", timestamp,
                "branch-provision-v1:" + storeId + ":" + timestamp + ":" + body, signature);
    }

    @PutMapping("/internal/branch-accounts/{storeId}")
    public Pair provision(@PathVariable long storeId, @RequestHeader("X-Branch-Time") long timestamp,
            @RequestHeader("X-Branch-Signature") String signature, @RequestBody String body) {
        verify(storeId, timestamp, signature, body);
        Provision request;
        try { request = mapper.readValue(body, Provision.class); } catch (Exception failure) { throw new ApiException(ErrorCode.VALIDATION_ERROR); }
        if (!validator.validate(request).isEmpty()) throw new ApiException(ErrorCode.VALIDATION_ERROR);
        return service.provision(storeId, request);
    }
}
