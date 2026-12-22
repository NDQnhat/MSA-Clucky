package com.clucky.cartorderservice.controller;

import com.clucky.cartorderservice.cart.CartDto;
import com.clucky.cartorderservice.dto.*;
import com.clucky.cartorderservice.service.OrderService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Positive;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Pageable;
import org.springframework.data.domain.Sort;
import org.springframework.http.HttpStatus;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/orders")
public class OrderController {
    private final OrderService orderService;
    private final com.clucky.cartorderservice.service.RefundRequestService refundRequestService;

    public OrderController(OrderService orderService, com.clucky.cartorderservice.service.RefundRequestService refundRequestService) {
        this.orderService = orderService;
        this.refundRequestService = refundRequestService;
    }

    @PostMapping("/preview")
    public ResponseEntity<OrderPreviewResponse> preview(
            @Valid @RequestBody(required = false) OrderPreviewRequest request,
            HttpServletRequest httpRequest
    ) {
        OrderPreviewRequest req = request != null ? request : new OrderPreviewRequest(
                null, "DELIVERY", null, 0, null, null, null, null
        );
        OrderPreviewResponse response = orderService.previewOrder(req, httpRequest);
        return ResponseEntity.ok(response);
    }

    @PostMapping
    public ResponseEntity<OrderResponse> createOrder(
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody CreateOrderRequest request) {
        OrderResponse response = orderService.createOrder(request, idempotencyKey);
        return ResponseEntity.status(HttpStatus.CREATED).body(response);
    }

    @PostMapping("/counter")
    public ResponseEntity<OrderResponse> createCounterOrder(
            @RequestHeader(value = "Idempotency-Key", required = false) String idempotencyKey,
            @Valid @RequestBody CreateCounterOrderRequest request
    ) {
        OrderResponse response = orderService.createCounterOrder(request, idempotencyKey);
        return ResponseEntity.status(HttpStatus.CREATED).body(response);
    }
    @PostMapping("/counter/draft-hash")
    public java.util.Map<String,String> counterDraftHash(@Valid @RequestBody CreateCounterOrderRequest request) {
        return java.util.Map.of("draftHash", orderService.counterDraftHash(request));
    }
    @PostMapping("/counter/preview")
    public CounterOrderPreviewResponse counterPreview(@Valid @RequestBody CreateCounterOrderRequest request) {
        return orderService.previewCounterOrder(request);
    }

    @GetMapping("/my")
    public ResponseEntity<PageResponse<OrderResponse>> getMyOrders(
            @RequestParam(value = "status", required = false) String status,
            @RequestParam(value = "page", defaultValue = "0") int page,
            @RequestParam(value = "size", defaultValue = "20") int size
    ) {
        int pageNum = Math.max(0, page);
        int pageSize = Math.min(Math.max(1, size), 200);
        Pageable pageable = PageRequest.of(pageNum, pageSize, Sort.by(Sort.Direction.DESC, "createdAt"));

        PageResponse<OrderResponse> response = orderService.getMyOrders(status, pageable);
        return ResponseEntity.ok(response);
    }

    @GetMapping
    public ResponseEntity<PageResponse<OrderResponse>> getOrders(
            @RequestParam(value = "customerId", required = false) Long customerId,
            @RequestParam(value = "storeId", required = false) Long storeId,
            @RequestParam(value = "status", required = false) String status,
            @RequestParam(value = "paymentStatus", required = false) String paymentStatus,
            @RequestParam(value = "orderSource", required = false) String orderSource,
            @RequestParam(value = "date", required = false) String date,
            @RequestParam(value = "orderCode", required = false) String orderCode,
            @RequestParam(value = "queueNumber", required = false) Integer queueNumber,
            @RequestParam(value = "page", defaultValue = "0") int page,
            @RequestParam(value = "size", defaultValue = "20") int size
    ) {
        int pageNum = Math.max(0, page);
        int pageSize = Math.min(Math.max(1, size), 200);
        Pageable pageable = PageRequest.of(pageNum, pageSize, Sort.by(Sort.Direction.DESC, "createdAt"));

        PageResponse<OrderResponse> response = orderService.getOrders(
                customerId, storeId, status, paymentStatus, orderSource, date, orderCode, queueNumber, pageable);
        return ResponseEntity.ok(response);
    }

    @GetMapping("/dashboard-summary")
    public ResponseEntity<OrderDashboardSummaryResponse> getDashboardSummary(
            @RequestParam(value = "storeId", required = false) Long storeId
    ) {
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(orderService.getDashboardSummary(storeId, refundRequestService::countOpenRefundRequests));
    }

    @GetMapping("/{id}")
    public ResponseEntity<OrderResponse> getOrderById(@PathVariable("id") @Positive Long id) {
        return ResponseEntity.ok(orderService.getOrderDetails(id));
    }

    @GetMapping("/code/{orderCode}")
    public ResponseEntity<OrderResponse> getOrderByCode(@PathVariable("orderCode") String orderCode) {
        return ResponseEntity.ok(orderService.getOrderByCode(orderCode));
    }

    @PutMapping("/{id}/status")
    public ResponseEntity<OrderResponse> updateOrderStatus(
            @PathVariable("id") @Positive Long id,
            @Valid @RequestBody UpdateOrderStatusRequest request) {
        OrderResponse response = orderService.updateStatus(id, request);
        return ResponseEntity.ok(response);
    }

    @PutMapping("/{id}/counter/payment-method")
    public ResponseEntity<OrderResponse> changeCounterPaymentMethod(
            @PathVariable("id") @Positive Long id,
            @Valid @RequestBody ChangeCounterPaymentMethodRequest request) {
        return ResponseEntity.ok(orderService.changeCounterPaymentMethod(id, request));
    }

    @PutMapping("/{id}/cancel")
    public ResponseEntity<OrderResponse> cancelOrder(
            @PathVariable("id") @Positive Long id,
            @RequestBody(required = false) CancelOrderRequest request) {
        OrderResponse response = orderService.cancelOrder(id, request);
        return ResponseEntity.ok(response);
    }

    @PutMapping("/{id}/reject")
    public ResponseEntity<OrderResponse> rejectOrder(@PathVariable("id") @Positive Long id,
            @Valid @RequestBody CancelOrderRequest request) {
        return ResponseEntity.ok(orderService.rejectOrder(id, request));
    }

    @PostMapping("/{id}/reorder")
    public ResponseEntity<CartDto> reorder(@PathVariable("id") @Positive Long id) {
        return ResponseEntity.ok(orderService.reorder(id));
    }

    @PostMapping("/{id}/refund-requests")
    public ResponseEntity<RefundRequestResponse> createRefundRequestForOrder(
            @PathVariable("id") @Positive Long id,
            @Valid @RequestBody CreateRefundRequest request) {
        CreateRefundRequest effective = new CreateRefundRequest(
                id, request.reason(), request.bankBin(), request.bankName(),
                request.bankAccountNo(), request.bankAccountName(), request.expectedBankDetailsVersion()
        );
        var result = refundRequestService.createRefundRequest(effective);
        return ResponseEntity.status(result.created() ? HttpStatus.CREATED : HttpStatus.OK)
                .cacheControl(CacheControl.noStore()).body(result.refund());
    }
}
