package com.clucky.identityservice.controller;

import com.clucky.identityservice.config.AuthProperties;
import com.clucky.identityservice.dto.Role;
import com.clucky.identityservice.dto.auth.DriverAuthDto;
import com.clucky.identityservice.dto.auth.LoginRequest;
import com.clucky.identityservice.dto.auth.MessageResponse;
import com.clucky.identityservice.entity.User;
import com.clucky.identityservice.exception.ApiException;
import com.clucky.identityservice.exception.ErrorCode;
import com.clucky.identityservice.service.AuthService;
import jakarta.validation.Valid;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** Bearer-token auth endpoints dedicated to the native React Native/Expo driver app. */
@RestController
@RequestMapping("/api/auth/driver")
public class DriverAuthController {
    private final AuthService authService;
    private final AuthProperties authProperties;

    public DriverAuthController(AuthService authService, AuthProperties authProperties) {
        this.authService = authService;
        this.authProperties = authProperties;
    }

    @PostMapping("/login")
    public DriverAuthDto.TokenResponse login(
            @Valid @RequestBody DriverAuthDto.LoginRequest request,
            @RequestHeader(value = "User-Agent", required = false) String userAgent,
            @RequestHeader(value = "X-Clucky-Client-IP", required = false) String clientIp) {
        AuthService.AuthResult result = authService.login(
                new LoginRequest(request.email(), request.password()), userAgent, clientIp);
        User user = result.user();
        if (user.getRole() != Role.SHIPPER || user.getStoreId() == null || user.getStoreId() <= 0) {
            authService.logout(result.refreshToken());
            throw new ApiException(ErrorCode.FORBIDDEN);
        }
        return toTokenResponse(result);
    }

    @PostMapping("/refresh")
    public DriverAuthDto.TokenResponse refresh(@Valid @RequestBody DriverAuthDto.RefreshRequest request) {
        AuthService.AuthResult result = authService.refresh(request.refreshToken());
        User user = result.user();
        if (user.getRole() != Role.SHIPPER || user.getStoreId() == null || user.getStoreId() <= 0) {
            authService.logout(result.refreshToken());
            throw new ApiException(ErrorCode.FORBIDDEN);
        }
        return toTokenResponse(result);
    }

    @PostMapping("/logout")
    public MessageResponse logout(@RequestBody(required = false) DriverAuthDto.LogoutRequest request) {
        if (request != null && request.refreshToken() != null && !request.refreshToken().isBlank()) {
            try {
                authService.logout(request.refreshToken());
            } catch (ApiException failure) {
                if (failure.getCode().httpStatus() != 401) throw failure;
            }
        }
        return new MessageResponse("Đăng xuất thành công.");
    }

    @GetMapping("/session")
    @PreAuthorize("hasRole('SHIPPER')")
    public DriverAuthDto.DriverUser session(@AuthenticationPrincipal Jwt jwt) {
        return authService.driverSession(Long.valueOf(jwt.getSubject()));
    }

    @PostMapping("/change-password")
    @PreAuthorize("hasRole('SHIPPER')")
    public MessageResponse changePassword(
            @AuthenticationPrincipal Jwt jwt,
            @Valid @RequestBody DriverAuthDto.ChangePasswordRequest request) {
        return authService.changeDriverPassword(
                Long.valueOf(jwt.getSubject()), request.currentPassword(), request.newPassword());
    }

    private DriverAuthDto.TokenResponse toTokenResponse(AuthService.AuthResult result) {
        User u = result.user();
        return new DriverAuthDto.TokenResponse(
                result.accessToken(),
                result.refreshToken(),
                "Bearer",
                authProperties.accessTtl().toSeconds(),
                new DriverAuthDto.DriverUser(
                        u.getId(), u.getRole(), u.getStoreId(),
                        u.getEmail(), u.getPhone(), u.getFullName(), u.getStatus()));
    }
}
