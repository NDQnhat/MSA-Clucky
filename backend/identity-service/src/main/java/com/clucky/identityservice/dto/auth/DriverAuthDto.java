package com.clucky.identityservice.dto.auth;

import com.clucky.identityservice.dto.Role;
import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.Size;

public final class DriverAuthDto {
    private DriverAuthDto() {}

    public record LoginRequest(
            @NotBlank @Size(max = 255) String email,
            @NotBlank @Size(max = 128) String password
    ) {}

    public record RefreshRequest(
            @NotBlank @Size(max = 2048) String refreshToken
    ) {}

    public record LogoutRequest(
            @Size(max = 2048) String refreshToken
    ) {}

    public record ChangePasswordRequest(
            @NotBlank @Size(max = 128) String currentPassword,
            @NotBlank @Size(max = 72) String newPassword
    ) {}

    public record DriverUser(
            Long id,
            Role role,
            Long storeId,
            String email,
            String phone,
            String fullName,
            String status
    ) {}

    public record TokenResponse(
            String accessToken,
            String refreshToken,
            String tokenType,
            long expiresIn,
            DriverUser user
    ) {}

    public record CreateShipperRequest(
            @NotBlank @Size(max = 160) String fullName,
            @NotBlank @Email @Size(max = 255) String email,
            @NotBlank @Size(max = 30) String phone,
            @NotBlank @Size(max = 72) String password,
            @Positive Long storeId
    ) {}

    public record ShipperStatusRequest(
            @NotNull Boolean locked,
            @Size(max = 500) String reason
    ) {}

    public record ResetShipperPasswordRequest(
            @NotBlank @Size(max = 72) String newPassword
    ) {}
}
