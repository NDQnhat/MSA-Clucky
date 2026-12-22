package com.clucky.cartorderservice.cart;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.Size;

import java.util.List;

@JsonIgnoreProperties(ignoreUnknown = true)
public class UpdateCartItemRequest {
    @Min(value = 1, message = "Quantity must be greater than 0")
    @Max(value = 99, message = "Quantity must not exceed 99")
    private Integer quantity;
    @Size(max = 500)
    private String note;
    @Size(max = 50)
    private List<@Positive Long> optionIds;
    @Size(max = 50)
    private List<@Positive Long> toppingIds;
    @Size(max = 50)
    @Valid
    private List<ComboSelectionDto> comboSelections;

    public UpdateCartItemRequest() {}

    public UpdateCartItemRequest(Integer quantity, String note) {
        this.quantity = quantity;
        this.note = note;
    }

    public Integer getQuantity() { return quantity; }
    public void setQuantity(Integer quantity) { this.quantity = quantity; }

    public String getNote() { return note; }
    public void setNote(String note) { this.note = note; }

    public List<Long> getOptionIds() { return optionIds; }
    public void setOptionIds(List<Long> optionIds) { this.optionIds = optionIds; }

    public List<Long> getToppingIds() { return toppingIds; }
    public void setToppingIds(List<Long> toppingIds) { this.toppingIds = toppingIds; }

    public List<ComboSelectionDto> getComboSelections() { return comboSelections; }
    public void setComboSelections(List<ComboSelectionDto> comboSelections) { this.comboSelections = comboSelections; }
}
