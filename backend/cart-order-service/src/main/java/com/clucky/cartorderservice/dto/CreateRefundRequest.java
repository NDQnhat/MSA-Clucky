package com.clucky.cartorderservice.dto;

import com.fasterxml.jackson.annotation.JsonAlias;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

public record CreateRefundRequest(
        @NotNull Long orderId,
        @NotBlank @Size(max = 1000) String reason,
        @NotBlank @Pattern(regexp = "\\d{6}") String bankBin,
        @Size(max = 100) String bankName,
        @JsonAlias("accountNumber") @NotBlank @Pattern(regexp = "\\d{1,80}") @Size(max = 80) String bankAccountNo,
        @JsonAlias("accountHolderName") @NotBlank @Size(max = 160) String bankAccountName,
        @Min(1) Integer expectedBankDetailsVersion
) {
    public CreateRefundRequest(Long orderId, String reason, String bankBin, String bankName,
            String bankAccountNo, String bankAccountName) {
        this(orderId, reason, bankBin, bankName, bankAccountNo, bankAccountName, null);
    }

    public CreateRefundRequest(Long orderId, String reason, String bankBin, String bankAccountNo) {
        this(orderId, reason, bankBin, null, bankAccountNo, null, null);
    }

    public CreateRefundRequest(Long orderId, String reason, String legacyBankName,
            String bankAccountNo, String legacyBankAccountName) {
        this(orderId, reason, null, legacyBankName, bankAccountNo, legacyBankAccountName, null);
    }
}
