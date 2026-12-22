package com.clucky.cartorderservice.service;

import com.clucky.cartorderservice.cart.CartDto;
import com.clucky.cartorderservice.cart.CartItemDto;
import com.clucky.cartorderservice.cart.CartService;
import com.clucky.cartorderservice.cart.ComboSelectionDto;
import com.clucky.cartorderservice.config.AccessGuard;
import com.clucky.cartorderservice.config.CurrentActor;
import com.clucky.cartorderservice.config.LocaleResolverHelper;
import com.clucky.cartorderservice.config.RedisConfig;
import com.clucky.cartorderservice.dto.*;
import com.clucky.cartorderservice.entity.Order;
import com.clucky.cartorderservice.entity.OrderItem;
import com.clucky.cartorderservice.entity.OrderStatusHistory;
import com.clucky.cartorderservice.exception.ApiException;
import com.clucky.cartorderservice.exception.ErrorCode;
import com.clucky.cartorderservice.mapper.DomainMapper;
import com.clucky.cartorderservice.repository.OrderItemRepository;
import com.clucky.cartorderservice.repository.OrderRepository;
import com.clucky.cartorderservice.repository.OrderStatusHistoryRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.Pageable;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.math.BigDecimal;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.stream.Collectors;

@Service
public class OrderService {
    private static final Logger LOG = LoggerFactory.getLogger(OrderService.class);

    private final OrderRepository orderRepository;
    private final OrderItemRepository orderItemRepository;
    private final OrderStatusHistoryRepository orderStatusHistoryRepository;
    private final CartService cartService;
    private final AccessGuard accessGuard;
    private final ObjectMapper objectMapper;
    private final OrderEventPublisher orderEventPublisher;
    private final CatalogClient catalogClient;
    private final PromotionClient promotionClient;
    private final LoyaltyClient loyaltyClient;
    private final ShippingClient shippingClient;
    private final StringRedisTemplate redisTemplate;
    private final VoucherCheckoutRecovery voucherRecovery;
    private final CustomerProfileClient customerProfiles;
    private final PaymentClient paymentClient;
    private final JdbcTemplate jdbc;
    private final org.springframework.transaction.support.TransactionTemplate transactionTemplate;
    private final org.springframework.transaction.PlatformTransactionManager transactionManager;
    private final Random random = new SecureRandom();
    @org.springframework.beans.factory.annotation.Value("${payment.session-ttl:15m}")
    private Duration paymentSessionTtl = Duration.ofMinutes(15);
    @org.springframework.beans.factory.annotation.Value("${clucky.shipping.mock.enabled:true}")
    private boolean shippingMockEnabled = true;

    /** Server and POS use the same identity for a counter draft; points are excluded. */
    private String counterDraftHash(CreateCounterOrderRequest request, long storeId) {
        try {
            Map<String,Object> normalized = new LinkedHashMap<>();
            normalized.put("storeId", storeId);
            // QR scan supplies the wallet subject only after scanning; proof binds
            // the resolved customer separately inside Promotion.
            normalized.put("voucherCode", request.voucherCode());
            normalized.put("voucherInstanceId", request.voucherInstanceId());
            normalized.put("items", request.items().stream().map(item -> {
                Map<String,Object> line = new LinkedHashMap<>();
                line.put("productId", item.productId());
                line.put("comboId", item.comboId());
                line.put("quantity", item.quantity() == null ? 1 : item.quantity());
                line.put("optionIds", item.resolveOptionIds().stream().sorted().toList());
                line.put("toppingIds", item.toppingIds() == null ? List.of() : item.toppingIds().stream().sorted().toList());
                line.put("comboSelections", item.comboSelections() == null ? List.of() : item.comboSelections().stream().map(sel -> {
                    Map<String, Object> c = new LinkedHashMap<>();
                    c.put("comboItemId", sel.getComboItemId());
                    c.put("optionIds", sel.getOptionIds() == null ? List.of() : sel.getOptionIds().stream().sorted().toList());
                    c.put("toppingIds", sel.getToppingIds() == null ? List.of() : sel.getToppingIds().stream().sorted().toList());
                    return c;
                }).sorted(java.util.Comparator.comparing(Map::toString)).toList());
                return line;
            }).sorted(java.util.Comparator.comparing(Map::toString)).toList());
            return HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256")
                    .digest(objectMapper.writeValueAsBytes(normalized)));
        } catch (java.security.NoSuchAlgorithmException | com.fasterxml.jackson.core.JsonProcessingException failure) {
            throw new IllegalStateException("Cannot encode counter draft", failure);
        }
    }
    private String hashedScanProof(String proof) {
        if (proof == null || proof.isBlank()) return null;
        try {
            return HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256")
                    .digest(proof.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
        } catch (java.security.NoSuchAlgorithmException failure) {
            throw new IllegalStateException("SHA-256 unavailable");
        }
    }

    private long effectiveCounterStore(Long requested) {
        accessGuard.requireCounterStaff();
        CurrentActor actor = CurrentActor.require();
        if (actor.role() == Role.ADMIN) {
            if (requested == null || requested <= 0) throw new ApiException(ErrorCode.VALIDATION_ERROR, "storeId required");
            return requested;
        }
        if (actor.storeId() == null || actor.storeId() <= 0) throw new AccessDeniedException("Store missing");
        if (requested != null && !requested.equals(actor.storeId()))
            throw new AccessDeniedException("Store mismatch");
        return actor.storeId();
    }

    private List<CartItemDto> counterItems(CreateCounterOrderRequest request, long storeId) {
        if (request.items() == null || request.items().isEmpty())
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Danh sách món không được để trống");
        List<CartItemDto> items = new ArrayList<>();
        for (CounterOrderItemRequest item : request.items()) {
            if (item.quantity() == null || item.quantity() < 1 || item.quantity() > CartService.MAX_ITEM_QUANTITY) {
                throw new ApiException(ErrorCode.VALIDATION_ERROR, "Số lượng món phải từ 1 đến " + CartService.MAX_ITEM_QUANTITY);
            }
            CartItemDto dto = new CartItemDto();
            dto.setProductId(item.productId());
            dto.setComboId(item.comboId());
            dto.setQuantity(item.quantity());
            dto.setOptionIds(item.resolveOptionIds());
            dto.setToppingIds(item.toppingIds() != null ? item.toppingIds() : List.of());
            dto.setComboSelections(item.comboSelections());
            dto.setNote(item.note());
            dto.setStoreId(storeId);
            items.add(dto);
        }
        return items;
    }

    public String counterDraftHash(CreateCounterOrderRequest request) {
        return counterDraftHash(request, effectiveCounterStore(request.storeId()));
    }

    public CounterOrderPreviewResponse previewCounterOrder(CreateCounterOrderRequest request) {
        long storeId = effectiveCounterStore(request.storeId());
        String draftHash = counterDraftHash(request, storeId);
        var catalog = catalogClient.validateItems(storeId, counterItems(request, storeId));
        if (!catalog.valid() || !catalog.storeOpen()) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Món hoặc chi nhánh không còn khả dụng");
        }
        BigDecimal subtotal = catalog.subtotal();
        var voucher = promotionClient.validateVoucher(request.voucherCode(), request.voucherInstanceId(), storeId, subtotal, "COUNTER");
        BigDecimal afterVoucher = subtotal.subtract(voucher.discountAmount()).max(BigDecimal.ZERO);
        int counterPointsRequested = afterVoucher.compareTo(BigDecimal.ZERO) <= 0 ? 0 : request.pointsUsed();
        LoyaltyClient.CounterQuote points = request.loyaltySubject() != null
                ? loyaltyClient.counterPreview(request.loyaltySubject(), request.loyaltyScanProof(), counterPointsRequested,
                        afterVoucher, CurrentActor.require().userId(), storeId, draftHash)
                : null;
        if (points == null && request.pointsUsed() > 0)
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Phải quét QR Loyalty để dùng điểm");
        BigDecimal tier = points == null ? BigDecimal.ZERO : points.tierDiscount();
        BigDecimal pointsAmount = points == null ? BigDecimal.ZERO : points.pointsAmount();
        BigDecimal total = afterVoucher.subtract(tier).subtract(pointsAmount).max(BigDecimal.ZERO);
        return new CounterOrderPreviewResponse(draftHash, subtotal, voucher.discountAmount(), tier,
                points == null ? 0 : points.pointsUsed(), pointsAmount,
                points == null ? 0 : points.pointsToEarn(), points == null ? 0 : points.availablePoints(),
                points == null ? 0 : points.maxRedeemablePoints(),
                total, points != null && points.redeemAllowed(), voucher.valid(), voucher.message());
    }

    public OrderService(
            OrderRepository orderRepository,
            OrderItemRepository orderItemRepository,
            OrderStatusHistoryRepository orderStatusHistoryRepository,
            CartService cartService,
            AccessGuard accessGuard,
            ObjectMapper objectMapper,
            OrderEventPublisher orderEventPublisher,
            CatalogClient catalogClient,
            PromotionClient promotionClient,
            ShippingClient shippingClient,
            LoyaltyClient loyaltyClient,
            VoucherCheckoutRecovery voucherRecovery,
            CustomerProfileClient customerProfiles
    ) {
        this(orderRepository, orderItemRepository, orderStatusHistoryRepository, cartService,
                accessGuard, objectMapper, orderEventPublisher, catalogClient, promotionClient,
                shippingClient, loyaltyClient, null, voucherRecovery, customerProfiles, null, null, null);
    }

    public OrderService(
            OrderRepository orderRepository,
            OrderItemRepository orderItemRepository,
            OrderStatusHistoryRepository orderStatusHistoryRepository,
            CartService cartService,
            AccessGuard accessGuard,
            ObjectMapper objectMapper,
            OrderEventPublisher orderEventPublisher,
            CatalogClient catalogClient,
            PromotionClient promotionClient,
            ShippingClient shippingClient,
            LoyaltyClient loyaltyClient,
            StringRedisTemplate redisTemplate,
            VoucherCheckoutRecovery voucherRecovery,
            CustomerProfileClient customerProfiles,
            JdbcTemplate jdbc
    ) {
        this(orderRepository, orderItemRepository, orderStatusHistoryRepository, cartService,
                accessGuard, objectMapper, orderEventPublisher, catalogClient, promotionClient,
                shippingClient, loyaltyClient, redisTemplate, voucherRecovery, customerProfiles, jdbc, null, null);
    }

    @Autowired
    public OrderService(
            OrderRepository orderRepository,
            OrderItemRepository orderItemRepository,
            OrderStatusHistoryRepository orderStatusHistoryRepository,
            CartService cartService,
            AccessGuard accessGuard,
            ObjectMapper objectMapper,
            OrderEventPublisher orderEventPublisher,
            CatalogClient catalogClient,
            PromotionClient promotionClient,
            ShippingClient shippingClient,
            LoyaltyClient loyaltyClient,
            StringRedisTemplate redisTemplate,
            VoucherCheckoutRecovery voucherRecovery,
            CustomerProfileClient customerProfiles,
            JdbcTemplate jdbc,
            PaymentClient paymentClient,
            org.springframework.transaction.PlatformTransactionManager transactionManager
    ) {
        this.orderRepository = orderRepository;
        this.orderItemRepository = orderItemRepository;
        this.orderStatusHistoryRepository = orderStatusHistoryRepository;
        this.cartService = cartService;
        this.accessGuard = accessGuard;
        this.objectMapper = objectMapper;
        this.orderEventPublisher = orderEventPublisher;
        this.catalogClient = catalogClient;
        this.promotionClient = promotionClient;
        this.shippingClient = shippingClient;
        this.loyaltyClient = loyaltyClient;
        this.redisTemplate = redisTemplate;
        this.voucherRecovery = voucherRecovery;
        this.customerProfiles = customerProfiles;
        this.jdbc = jdbc;
        this.paymentClient = paymentClient;
        this.transactionManager = transactionManager;
        this.transactionTemplate = transactionManager != null
                ? new org.springframework.transaction.support.TransactionTemplate(transactionManager)
                : new org.springframework.transaction.support.TransactionTemplate(new org.springframework.transaction.support.AbstractPlatformTransactionManager() {
                    @Override
                    protected Object doGetTransaction() { return new Object(); }
                    @Override
                    protected void doBegin(Object transaction, org.springframework.transaction.TransactionDefinition definition) {}
                    @Override
                    protected void doCommit(org.springframework.transaction.support.DefaultTransactionStatus status) {}
                    @Override
                    protected void doRollback(org.springframework.transaction.support.DefaultTransactionStatus status) {}
                });
    }

    public OrderPreviewResponse previewOrder(OrderPreviewRequest request, HttpServletRequest httpRequest) {
        CurrentActor currentActor = CurrentActor.optional().orElse(null);
        if (currentActor != null && currentActor.role() != Role.CUSTOMER) {
            throw new ApiException(ErrorCode.FORBIDDEN);
        }
        boolean isCustomer = currentActor != null && currentActor.role() == Role.CUSTOMER;
        if (request.voucherCode() != null && !request.voucherCode().isBlank()) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR,
                    "Checkout Web chỉ áp dụng voucher cá nhân đã nhận trong tài khoản");
        }
        List<CartItemDto> items = resolvePreviewItems(request, httpRequest);
        if (items.isEmpty()) {
            return new OrderPreviewResponse(
                    BigDecimal.ZERO, BigDecimal.ZERO, 0, BigDecimal.ZERO,
                    BigDecimal.ZERO, BigDecimal.ZERO, false, null, List.of()
            );
        }

        Long storeId = request.storeId();
        if (storeId == null) {
            for (CartItemDto it : items) {
                if (it.getStoreId() != null) {
                    storeId = it.getStoreId();
                    break;
                }
            }
        }
        if (storeId == null) {
            storeId = 1L;
        }

        // Validate items with Catalog Service (P1-01)
        CatalogClient.CatalogValidationResponse catalogValidation = catalogClient.validateItems(storeId, items);
        if (!catalogValidation.valid() || !catalogValidation.storeOpen()) {
            return new OrderPreviewResponse(
                    BigDecimal.ZERO, BigDecimal.ZERO, 0, BigDecimal.ZERO,
                    BigDecimal.ZERO, BigDecimal.ZERO, false,
                    catalogValidation.message() != null ? catalogValidation.message() : "Sản phẩm hoặc cửa hàng không khả dụng",
                    items
            );
        }

        applyValidatedSnapshots(items, catalogValidation.items());

        BigDecimal subtotal = catalogValidation.subtotal();

        String type = request.type() != null ? request.type().trim().toUpperCase() : "DELIVERY";
        if (!Set.of("DELIVERY", "PICKUP").contains(type)) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Hình thức nhận hàng không hợp lệ.");
        }
        // P1.2: Validate shipping fee with Shipping Service (INT-38), no hardcoded default
        ShippingClient.ShippingFeeResult shippingResult = shippingClient.calculateShippingFee(
                type, storeId, request.latitude(), request.longitude()
        );
        if (!shippingResult.available() && !"PICKUP".equalsIgnoreCase(type)) {
            return new OrderPreviewResponse(subtotal, BigDecimal.ZERO, 0, BigDecimal.ZERO, null, null,
                    false, null, items, BigDecimal.ZERO, false, shippingResult);
        }
        BigDecimal shippingFee = shippingResult.fee() != null ? shippingResult.fee() : BigDecimal.ZERO;

        // Validate voucher & loyalty with Promotion Service only for authenticated customers
        PromotionClient.VoucherResult voucherCalc = isCustomer
                ? promotionClient.validateVoucher(request.voucherCode(), request.voucherInstanceId(), storeId, subtotal, "WEB")
                : new PromotionClient.VoucherResult(false, null, BigDecimal.ZERO);
        BigDecimal discountAmount = voucherCalc.discountAmount();

        // Check merchandise amount remaining after voucher. If voucher covers all merchandise, points cannot be used.
        BigDecimal merchandiseAfterVoucher = subtotal.subtract(discountAmount).max(BigDecimal.ZERO);
        int pointsRequested = request.pointsUsed() != null ? request.pointsUsed() : 0;
        int pointsToPreview = merchandiseAfterVoucher.compareTo(BigDecimal.ZERO) <= 0 ? 0 : pointsRequested;

        LoyaltyClient.Quote loyaltyCalc = isCustomer
                ? loyaltyClient.preview(pointsToPreview, merchandiseAfterVoucher)
                : new LoyaltyClient.Quote(0, 0, 0, BigDecimal.ZERO, 0, "MEMBER", BigDecimal.ZERO);
        discountAmount = discountAmount.add(loyaltyCalc.tierDiscount());
        int pointsUsed = loyaltyCalc.pointsUsed();
        BigDecimal pointsAmount = loyaltyCalc.pointsAmount();

        // Points and tier discount can ONLY reduce the merchandise amount, NEVER shipping fee!
        BigDecimal merchandiseRemaining = subtotal.subtract(discountAmount).max(BigDecimal.ZERO);
        if (pointsAmount.compareTo(merchandiseRemaining) > 0) {
            pointsAmount = merchandiseRemaining;
        }
        BigDecimal merchandiseAfterPoints = merchandiseRemaining.subtract(pointsAmount).max(BigDecimal.ZERO);
        BigDecimal totalAmount = merchandiseAfterPoints.add(shippingFee != null ? shippingFee : BigDecimal.ZERO);

        return new OrderPreviewResponse(
                subtotal,
                discountAmount,
                pointsUsed,
                pointsAmount,
                shippingFee,
                totalAmount,
                voucherCalc.valid(),
                voucherCalc.message(),
                items,
                loyaltyCalc.tierDiscount(),
                true,
                shippingResult
        );
    }

    public OrderResponse createOrder(CreateOrderRequest request) {
        return createOrder(request, null);
    }

    public OrderResponse createOrder(CreateOrderRequest request, String idempotencyKey) {
        accessGuard.requireCustomer();
        if (request.voucherCode() != null && !request.voucherCode().isBlank()) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR,
                    "Checkout Web chỉ áp dụng voucher cá nhân đã nhận trong tài khoản");
        }
        Long customerId = CurrentActor.require().userId();

        // Look up completed attempts before pricing again. The claim itself is
        // committed atomically with the draft in phase 1, below.
        final String operationKey = idempotencyKey == null ? null : idempotencyKey.trim();
        String requestHash = null;
        if (idempotencyKey != null) {
            if (idempotencyKey.isBlank() || idempotencyKey.indexOf('\0') >= 0
                    || idempotencyKey.trim().length() > 128 || jdbc == null) {
                throw new ApiException(ErrorCode.VALIDATION_ERROR, "Idempotency-Key không hợp lệ");
            }
            try {
                requestHash = HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256")
                        .digest(objectMapper.writeValueAsBytes(request)));
            } catch (java.security.NoSuchAlgorithmException | com.fasterxml.jackson.core.JsonProcessingException failure) {
                throw new IllegalStateException("Cannot hash checkout draft", failure);
            }
            OrderResponse previous = replayWebOrder(customerId, operationKey, requestHash);
            if (previous != null) return previous;
        }
        final String payloadHash = requestHash;

        String userCartKey = RedisConfig.key("cart", customerId.toString());
        List<CartItemDto> items = (request.items() != null && !request.items().isEmpty())
                ? request.items()
                : List.of();
        if (items.isEmpty()) {
            CartDto cart = cartService.getCart(userCartKey);
            items = (cart != null && cart.getItems() != null) ? cart.getItems() : List.of();
        }
        if (items.isEmpty()) {
            LOG.warn("event=order_create_failed reason=cart_empty customerId={}", customerId);
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }

        for (CartItemDto it : items) {
            if (it.getStoreId() != null && !it.getStoreId().equals(request.storeId())) {
                LOG.warn("event=order_create_failed reason=store_mismatch itemStoreId={} requestStoreId={}",
                        it.getStoreId(), request.storeId());
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Món trong giỏ thuộc chi nhánh khác (" + it.getStoreId() + "). Vui lòng chọn đúng chi nhánh.");
            }
        }

        // Validate items with Catalog Service (P1-01: Client price is NEVER trusted)
        CatalogClient.CatalogValidationResponse catalogValidation = catalogClient.validateItems(request.storeId(), items);
        if (!catalogValidation.valid()) {
            String msg = catalogValidation.message() != null ? catalogValidation.message() : ErrorCode.RESOURCE_CONFLICT.message();
            LOG.warn("event=order_create_failed reason=catalog_items_invalid message={}", msg);
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, msg);
        }
        if (!catalogValidation.storeOpen()) {
            String msg = catalogValidation.message() != null ? catalogValidation.message() : "Chi nhánh hiện đang ngoài giờ phục vụ";
            LOG.warn("event=order_create_failed reason=store_closed message={}", msg);
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, msg);
        }

        BigDecimal subtotal = catalogValidation.subtotal();

        String type = request.type() != null ? request.type().trim().toUpperCase() : "DELIVERY";
        if (!Set.of("DELIVERY", "PICKUP").contains(type)) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Hình thức nhận hàng không hợp lệ.");
        }
        if ("DELIVERY".equals(type) && (request.deliveryAddress() == null
                || request.deliveryAddress().isBlank()
                || request.latitude() == null || request.longitude() == null)) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR,
                    "Đơn giao hàng cần địa chỉ và vị trí giao hàng hợp lệ.");
        }
        // P1.2: Validate shipping fee with Shipping Service (INT-38), no hardcoded default
        ShippingClient.ShippingFeeResult shippingResult = shippingClient.calculateShippingFee(
                type, request.storeId(), request.latitude(), request.longitude()
        );
        if (!shippingResult.available() && !"PICKUP".equalsIgnoreCase(type)) {
            throw new ApiException(Set.of("OUT_OF_RANGE", "LOCATION_REQUIRED").contains(shippingResult.reason())
                    ? ErrorCode.RESOURCE_CONFLICT : ErrorCode.DEPENDENCY_UNAVAILABLE);
        }
        BigDecimal shippingFee = shippingResult.fee() != null ? shippingResult.fee() : BigDecimal.ZERO;

        // Validate voucher with Promotion Service (P1-02: No hardcoded voucher strings)
        PromotionClient.VoucherResult voucherCalc = promotionClient.validateVoucher(
                request.voucherCode(), request.voucherInstanceId(), request.storeId(), subtotal, "WEB");
        if ((request.voucherCode() != null && !request.voucherCode().isBlank()
                || request.voucherInstanceId() != null) && !voucherCalc.valid()) {
            throw new ApiException(ErrorCode.VOUCHER_INACTIVE);
        }
        BigDecimal discountAmount = voucherCalc.discountAmount();

        // Check merchandise amount remaining after voucher. If voucher covers all merchandise, points cannot be used.
        BigDecimal merchandiseAfterVoucher = subtotal.subtract(discountAmount).max(BigDecimal.ZERO);
        int pointsRequested = request.pointsUsed() != null ? request.pointsUsed() : 0;
        int pointsToPreview = merchandiseAfterVoucher.compareTo(BigDecimal.ZERO) <= 0 ? 0 : pointsRequested;

        // Validate loyalty points with Promotion Service (P1-02: Verified reservation)
        LoyaltyClient.Quote loyaltyCalc = loyaltyClient.preview(
                pointsToPreview,
                merchandiseAfterVoucher
        );
        discountAmount = discountAmount.add(loyaltyCalc.tierDiscount());
        int pointsUsed = loyaltyCalc.pointsUsed();
        BigDecimal pointsAmount = loyaltyCalc.pointsAmount();

        // Points and tier discount can ONLY reduce the merchandise amount, NEVER shipping fee!
        BigDecimal merchandiseRemaining = subtotal.subtract(discountAmount).max(BigDecimal.ZERO);
        if (pointsAmount.compareTo(merchandiseRemaining) > 0) {
            pointsAmount = merchandiseRemaining;
        }
        BigDecimal merchandiseAfterPoints = merchandiseRemaining.subtract(pointsAmount).max(BigDecimal.ZERO);
        BigDecimal totalAmount = merchandiseAfterPoints.add(shippingFee != null ? shippingFee : BigDecimal.ZERO);

        if (request.expectedTotal() != null && totalAmount.compareTo(request.expectedTotal()) != 0) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        }
        String paymentMethod = request.paymentMethod() != null ? request.paymentMethod().trim().toUpperCase() : "COD";
        if (!Set.of("COD", "BANK_TRANSFER").contains(paymentMethod)) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Phương thức thanh toán không được hỗ trợ.");
        }
        if (totalAmount.signum() == 0) paymentMethod = "COD";
        // QR is prepaid by the customer before preparation, including DELIVERY.
        // COD delivery is instead funded by a simulated rider advance at pickup.
        // If order total is 0, no payment needed -> confirmed immediately.
        String initialStatus = "COD".equalsIgnoreCase(paymentMethod) || totalAmount.signum() == 0
                ? OrderStatus.CONFIRMED.name()
                : OrderStatus.PENDING_PAYMENT.name();

        final BigDecimal finalDiscountAmount = discountAmount;
        final BigDecimal finalPointsAmount = pointsAmount;
        final BigDecimal finalTotalAmount = totalAmount;
        final List<CartItemDto> finalItems = items;
        final String effectivePaymentMethod = paymentMethod;

        // Fetch optional customer email OUTSIDE DB transaction so identity-service latency/outage never holds DB locks or aborts checkout.
        String resolvedCustomerEmail = null;
        try {
            resolvedCustomerEmail = customerProfiles.currentCustomerEmail(customerId);
        } catch (RuntimeException ex) {
            LOG.warn("event=checkout_customer_email_unavailable customerId={} err={}", customerId, ex.getMessage());
        }
        final String customerEmailSnapshot = resolvedCustomerEmail;

        // Phase 1: Persist Order Draft with status PENDING_STOCK
        java.util.concurrent.atomic.AtomicReference<OrderResponse> replayedOrder = new java.util.concurrent.atomic.AtomicReference<>();
        Order draftOrder = transactionTemplate.execute(status -> {
            if (operationKey != null) {
                int inserted = jdbc.update("""
                        INSERT INTO order_service.web_order_operations (customer_id,idempotency_key,payload_hash)
                        VALUES (?,?,?) ON CONFLICT DO NOTHING
                        """, customerId, operationKey, payloadHash);
                if (inserted == 0) {
                    OrderResponse replay = replayWebOrder(customerId, operationKey, payloadHash);
                    if (replay == null) throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
                    replayedOrder.set(replay);
                    return null;
                }
            }
            Order order = new Order();
            order.setOrderCode(generateOrderCode());
            order.setCustomerId(customerId);
            order.setCustomerEmail(customerEmailSnapshot);
            order.setCustomerEmailVerified(customerEmailSnapshot != null);
            order.setStoreId(request.storeId());
            order.setQueueNumber(generateDailyQueueNumber(request.storeId()));
            order.setType(type);
            order.setStatus(OrderStatus.PENDING_STOCK.name());
            order.setSubtotal(subtotal);
            order.setDiscountAmount(finalDiscountAmount);
            order.setPointsUsed(pointsUsed);
            order.setPointsAmount(finalPointsAmount);
            order.setShippingFee(shippingFee);
            order.setTotalAmount(finalTotalAmount);
            order.setPaymentMethod(effectivePaymentMethod);
            if (finalTotalAmount.signum() == 0) {
                // A fully discounted order has nothing to collect. Keep it
                // eligible for the same paid-order loyalty/voucher settlement,
                // without issuing a zero-value transfer or cash collection.
                order.setPaymentStatus("COLLECTED");
                order.setCollectionMethod("NO_PAYMENT");
                order.setCollectedCash(BigDecimal.ZERO);
                order.setDeclaredTransfer(BigDecimal.ZERO);
            }
            // Personal credentials never enter Order persistence or outbound events.
            order.setVoucherCode(voucherCalc.valid() && request.voucherCode() != null
                    && voucherCalc.voucherInstanceId() == null ? request.voucherCode().trim() : null);
            order.setReceiverName(request.receiverName().trim());
            order.setReceiverPhone(request.receiverPhone().trim());
            order.setDeliveryAddress(request.deliveryAddress() == null ? null : request.deliveryAddress().trim());
            order.setLatitude("DELIVERY".equals(type) ? request.latitude() : null);
            order.setLongitude("DELIVERY".equals(type) ? request.longitude() : null);
            order.setNote(request.note());
            order.setScheduledAt(request.scheduledAt());
            order = orderRepository.save(order);

            if (operationKey != null) {
                jdbc.update("UPDATE order_service.web_order_operations SET order_id=? WHERE customer_id=? AND idempotency_key=?",
                        order.getId(), customerId, operationKey);
            }
            return order;
        });
        if (draftOrder == null) return replayedOrder.get();

        // Phase 2: Synchronous Stock Reservation (outside DB transaction)
        Map<Long, Integer> stockMap = new HashMap<>();
        if (catalogValidation.stockQuantities() != null) {
            catalogValidation.stockQuantities().forEach((k, v) -> stockMap.put(k, v != null ? v.intValue() : 1));
        }
        Map<Long, Long> expectedVersions = new HashMap<>();
        for (CartItemDto it : finalItems) {
            if (it.getProductId() != null && it.getExpectedVersion() != null) {
                expectedVersions.put(it.getProductId(), it.getExpectedVersion());
            }
        }
        try {
            catalogClient.reserveStock(draftOrder.getId(), draftOrder.getStoreId(), stockMap, expectedVersions);
        } catch (RuntimeException ex) {
            LOG.warn("event=order_stock_reservation_failed orderId={} reason={}", draftOrder.getId(), ex.getMessage());
            markOrderCancelledWithCompensation(draftOrder.getId(), draftOrder.getStoreId(), "Stock reservation rejected: " + ex.getMessage(), true);
            throw ex;
        }

        // Phase 3: Finalize order in database transaction with guaranteed compensation on failure
        try {
            return transactionTemplate.execute(status -> {
                // Voucher recovery acquires the advisory lock before the order row.
                // Keep the same order to avoid a DB deadlock with voucher recovery.
                voucherRecovery.lock(draftOrder.getId());
                Order order = orderRepository.lockById(draftOrder.getId())
                        .orElseThrow(() -> new ApiException(ErrorCode.RESOURCE_NOT_FOUND));
                if (!OrderStatus.PENDING_STOCK.name().equals(order.getStatus())) {
                    throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn đã kết thúc giữ hàng");
                }

                if (order.getVoucherCode() != null || request.voucherInstanceId() != null) {
                    voucherRecovery.track(order.getId());
                    loyaltyClient.reserveVoucher(order.getId(), customerId, order.getStoreId(),
                            order.getVoucherCode(), request.voucherInstanceId(), subtotal, voucherCalc.discountAmount());
                }
                if (voucherCalc.valid() && jdbc != null) {
                    jdbc.update("""
                            UPDATE order_service.orders SET
                              customer_voucher_instance_id=?, voucher_campaign_id=?,
                              voucher_policy_version=?, voucher_discount_amount=?
                            WHERE id=?
                            """, request.voucherInstanceId(), voucherCalc.campaignId(),
                            voucherCalc.campaignVersion(), voucherCalc.discountAmount(), order.getId());
                }
                LoyaltyClient.Quote reserved = loyaltyClient.reserveWithReceipt(
                        order.getId(), customerId,
                        subtotal.subtract(voucherCalc.discountAmount()).max(BigDecimal.ZERO), loyaltyCalc);
                if (jdbc != null) {
                    jdbc.update("""
                            UPDATE order_service.orders
                            SET loyalty_wallet_id=?,loyalty_subject_type='CUSTOMER',loyalty_policy_version=?,
                                loyalty_auth_method='ACCOUNT',points_to_earn=?
                            WHERE id=?
                            """, reserved.walletId(), reserved.policyVersion(), reserved.pointsToEarn(), order.getId());
                }

                List<OrderItem> savedItems = new ArrayList<>();
                for (int i = 0; i < finalItems.size(); i++) {
                    CartItemDto it = finalItems.get(i);
                    CatalogClient.ValidatedCatalogItem validated = catalogValidation.items().get(i);
                    BigDecimal unitPrice = validated.unitPrice();
                    BigDecimal extraPrice = validated.extraPrice() != null ? validated.extraPrice() : BigDecimal.ZERO;
                    LocalizedText itemNameI18n = validated.nameI18n() != null
                            ? validated.nameI18n()
                            : (it.getItemNameI18n() != null
                                ? it.getItemNameI18n()
                                : LocalizedText.ofSingle(validated.name()));

                    OrderItem item = new OrderItem();
                    item.setOrderId(order.getId());
                    item.setItemType(it.getProductId() != null ? "PRODUCT" : "COMBO");
                    item.setProductId(it.getProductId());
                    item.setComboId(it.getComboId());
                    item.setItemName(itemNameI18n);
                    item.setUnitPrice(unitPrice.add(extraPrice));
                    item.setQuantity(it.getQuantity());
                    item.setNote(it.getNote());
                    item.setLineTotal(unitPrice.add(extraPrice).multiply(BigDecimal.valueOf(it.getQuantity())));

                    if (it.getComboId() != null) {
                        if (validated.comboOptionsSnapshot() != null && !validated.comboOptionsSnapshot().isEmpty()) {
                            item.setOptionsSnapshot(objectMapper.valueToTree(validated.comboOptionsSnapshot()));
                        }
                        if (validated.comboToppingsSnapshot() != null && !validated.comboToppingsSnapshot().isEmpty()) {
                            item.setToppingsSnapshot(objectMapper.valueToTree(validated.comboToppingsSnapshot()));
                        }
                    } else {
                        if (validated.optionsSnapshot() != null && !validated.optionsSnapshot().isEmpty()) {
                            item.setOptionsSnapshot(objectMapper.valueToTree(validated.optionsSnapshot()));
                        } else if (it.getOptionsSnapshot() != null) {
                            item.setOptionsSnapshot(objectMapper.valueToTree(it.getOptionsSnapshot()));
                        } else if (it.getOptionIds() != null && !it.getOptionIds().isEmpty()) {
                            item.setOptionsSnapshot(objectMapper.valueToTree(it.getOptionIds()));
                        }
                        if (validated.toppingsSnapshot() != null && !validated.toppingsSnapshot().isEmpty()) {
                            item.setToppingsSnapshot(objectMapper.valueToTree(validated.toppingsSnapshot()));
                        } else if (it.getToppingsSnapshot() != null) {
                            item.setToppingsSnapshot(objectMapper.valueToTree(it.getToppingsSnapshot()));
                        } else if (it.getToppingIds() != null && !it.getToppingIds().isEmpty()) {
                            item.setToppingsSnapshot(objectMapper.valueToTree(it.getToppingIds()));
                        }
                    }
                    savedItems.add(orderItemRepository.save(item));
                }

                order.setStatus(initialStatus);
                if (OrderStatus.PENDING_PAYMENT.name().equals(initialStatus) && order.getPaymentExpiresAt() == null) {
                    order.setPaymentExpiresAt(Instant.now().plus(paymentSessionTtl).truncatedTo(java.time.temporal.ChronoUnit.MILLIS));
                }
                order = orderRepository.save(order);

                OrderStatusHistory history = new OrderStatusHistory();
                history.setOrderId(order.getId());
                history.setFromStatus(OrderStatus.PENDING_STOCK.name());
                history.setToStatus(initialStatus);
                history.setChangedBy(customerId);
                history.setChangedRole("CUSTOMER");
                history.setReason("Order created with payment method: " + effectivePaymentMethod);
                history.setCreatedAt(Instant.now());
                orderStatusHistoryRepository.save(history);

                // Clear user cart in Redis ONLY after DB transaction commits so rollback never wipes the cart.
                if (org.springframework.transaction.support.TransactionSynchronizationManager.isSynchronizationActive()) {
                    org.springframework.transaction.support.TransactionSynchronizationManager.registerSynchronization(
                            new org.springframework.transaction.support.TransactionSynchronization() {
                                @Override
                                public void afterCommit() {
                                    try {
                                        cartService.clearCart(userCartKey);
                                    } catch (RuntimeException ex) {
                                        LOG.warn("event=cart_clear_after_commit_failed key={} err={}", userCartKey, ex.getMessage());
                                    }
                                }
                            });
                } else {
                    cartService.clearCart(userCartKey);
                }

                LOG.info("event=order_created orderId={} orderCode={} customerId={} storeId={} total={} paymentMethod={}",
                        order.getId(), order.getOrderCode(), customerId, order.getStoreId(), order.getTotalAmount(), effectivePaymentMethod);

                // Transactional Outbox: Saves outbox event in the same DB transaction
                orderEventPublisher.publishOrderCreated(order, savedItems, catalogValidation.stockQuantities());

                return DomainMapper.toResponse(order, savedItems, List.of(history));
            });
        } catch (Exception failure) {
            LOG.warn("event=order_creation_failed_releasing_stock orderId={} storeId={} reason={}",
                    draftOrder.getId(), draftOrder.getStoreId(), failure.getMessage());
            try {
                catalogClient.releaseStock(draftOrder.getId(), draftOrder.getStoreId());
            } catch (Exception releaseEx) {
                LOG.error("event=sync_release_stock_failed orderId={} storeId={} err={}",
                        draftOrder.getId(), draftOrder.getStoreId(), releaseEx.getMessage());
            }
            markOrderCancelledWithCompensation(draftOrder.getId(), draftOrder.getStoreId(), failure.getMessage(), true);
            if (failure instanceof RuntimeException re) throw re;
            throw new IllegalStateException("Failed to finalize order", failure);
        }
    }

    public OrderResponse createCounterOrder(CreateCounterOrderRequest request, String idempotencyKey) {
        accessGuard.requireCounterStaff();
        CurrentActor actor = CurrentActor.require();

        Long effectiveStoreId;
        if (actor.role() == Role.ADMIN) {
            if (request.storeId() == null || request.storeId() <= 0) {
                throw new ApiException(ErrorCode.VALIDATION_ERROR, "storeId is required and must be positive for ADMIN");
            }
            effectiveStoreId = request.storeId();
        } else {
            if (actor.storeId() == null || actor.storeId() <= 0) {
                throw new AccessDeniedException("Store ID missing in staff token");
            }
            if (request.storeId() != null && !request.storeId().equals(actor.storeId())) {
                throw new AccessDeniedException("Store mismatch");
            }
            effectiveStoreId = actor.storeId();
        }

        String requestedDiningOption = (request.diningOption() != null && !request.diningOption().isBlank())
                ? request.diningOption().trim().toUpperCase(Locale.ROOT) : "TAKE_AWAY";
        if (!Set.of("DINE_IN", "TAKE_AWAY").contains(requestedDiningOption)) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "diningOption không hợp lệ");
        }
        String requestedPaymentMethod = (request.paymentMethod() != null && !request.paymentMethod().isBlank())
                ? request.paymentMethod().trim().toUpperCase(Locale.ROOT) : "CASH";
        if (!Set.of("CASH", "BANK_TRANSFER", "SPLIT").contains(requestedPaymentMethod)) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Phương thức thanh toán POS không hợp lệ");
        }

        if (idempotencyKey == null || idempotencyKey.isBlank() || idempotencyKey.indexOf('\0') >= 0 || idempotencyKey.trim().length() > 128) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Idempotency-Key is required");
        }

        String payloadHash;
        try {
            payloadHash = HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(objectMapper.writeValueAsBytes(request)));
        } catch (java.security.NoSuchAlgorithmException | com.fasterxml.jackson.core.JsonProcessingException failure) {
            throw new IllegalStateException("Cannot encode counter order", failure);
        }

        if (jdbc == null) throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        final String operationKey = idempotencyKey.trim();
        OrderResponse previous = replayCounterOrder(effectiveStoreId, operationKey, payloadHash);
        if (previous != null) return previous;

        if (request.items() == null || request.items().isEmpty()) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Danh sách món không được để trống");
        }

        List<CartItemDto> items = new ArrayList<>();
        for (CounterOrderItemRequest it : request.items()) {
            if (it.quantity() == null || it.quantity() < 1 || it.quantity() > CartService.MAX_ITEM_QUANTITY) {
                throw new ApiException(ErrorCode.VALIDATION_ERROR, "Số lượng món phải từ 1 đến " + CartService.MAX_ITEM_QUANTITY);
            }
            CartItemDto itemDto = new CartItemDto();
            itemDto.setProductId(it.productId());
            itemDto.setComboId(it.comboId());
            itemDto.setQuantity(it.quantity());
            itemDto.setOptionIds(it.resolveOptionIds());
            itemDto.setToppingIds(it.toppingIds() != null ? it.toppingIds() : List.of());
            itemDto.setComboSelections(it.comboSelections());
            itemDto.setNote(it.note());
            itemDto.setStoreId(effectiveStoreId);
            items.add(itemDto);
        }

        // Validate items with Catalog Service (server-side verification of item, options, store availability & inventory)
        CatalogClient.CatalogValidationResponse catalogValidation = catalogClient.validateItems(effectiveStoreId, items);
        if (!catalogValidation.valid()) {
            String msg = catalogValidation.message() != null ? catalogValidation.message() : "Sản phẩm không hợp lệ";
            boolean isInventoryIssue = false;
            if (catalogValidation.items() != null) {
                for (CatalogClient.ValidatedCatalogItem vi : catalogValidation.items()) {
                    if (!vi.available()) {
                        String reasonLower = vi.reason() != null ? vi.reason().toLowerCase(Locale.ROOT) : "";
                        boolean itemInventory = vi.insufficientStock()
                                || "INSUFFICIENT_INVENTORY".equals(vi.errorCode())
                                || reasonLower.contains("tồn kho")
                                || reasonLower.contains("hết hàng")
                                || reasonLower.contains("insufficient stock")
                                || reasonLower.contains("out of stock");
                        if (itemInventory) {
                            isInventoryIssue = true;
                            if (vi.reason() != null) {
                                msg = vi.reason();
                            }
                            break;
                        }
                    }
                }
            }
            String msgLower = msg.toLowerCase(Locale.ROOT);
            if (isInventoryIssue || msgLower.contains("tồn kho") || msgLower.contains("hết hàng")
                    || msgLower.contains("insufficient stock") || msgLower.contains("out of stock")) {
                throw new ApiException(ErrorCode.INSUFFICIENT_INVENTORY, msg);
            }
            throw new ApiException(ErrorCode.VALIDATION_ERROR, msg);
        }

        if (!catalogValidation.storeOpen()) {
            String msg = catalogValidation.message() != null ? catalogValidation.message() : "Chi nhánh hiện đang ngoài giờ phục vụ";
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, msg);
        }

        BigDecimal subtotal = catalogValidation.subtotal();
        String draftHash = counterDraftHash(request, effectiveStoreId);
        PromotionClient.VoucherResult counterVoucher = promotionClient.validateVoucher(
                request.voucherCode(), request.voucherInstanceId(), effectiveStoreId, subtotal, "COUNTER");
        boolean wantsVoucher = (request.voucherCode() != null && !request.voucherCode().isBlank())
                || request.voucherInstanceId() != null;
        if (wantsVoucher && !counterVoucher.valid())
            throw new ApiException(ErrorCode.VOUCHER_INACTIVE, "Voucher không còn áp dụng được");
        BigDecimal merchandiseAfterVoucher = subtotal.subtract(counterVoucher.discountAmount()).max(BigDecimal.ZERO);
        int counterPointsRequested = merchandiseAfterVoucher.compareTo(BigDecimal.ZERO) <= 0 ? 0 : request.pointsUsed();
        LoyaltyClient.CounterQuote counterLoyalty = request.loyaltySubject() == null
                ? null : loyaltyClient.counterPreview(request.loyaltySubject(), request.loyaltyScanProof(),
                    counterPointsRequested, merchandiseAfterVoucher, actor.userId(), effectiveStoreId, draftHash);
        if (counterLoyalty == null && request.pointsUsed() > 0)
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Chỉ QR Loyalty mới được dùng điểm");
        BigDecimal tierDiscount = counterLoyalty == null ? BigDecimal.ZERO : counterLoyalty.tierDiscount();
        BigDecimal redeemedAmount = counterLoyalty == null ? BigDecimal.ZERO : counterLoyalty.pointsAmount();
        BigDecimal amountToCollect = merchandiseAfterVoucher.subtract(tierDiscount).subtract(redeemedAmount).max(BigDecimal.ZERO);

        // Generate daily queueNumber (1-999) per store
        int queueNumber = generateDailyQueueNumber(effectiveStoreId);

        String diningOption = requestedDiningOption;
        String paymentMethod = requestedPaymentMethod;
        if (amountToCollect.signum() == 0) paymentMethod = "CASH";

        final String effectivePaymentMethod = paymentMethod;

        // Phase 1: Persist Counter Order Draft with status PENDING_STOCK
        java.util.concurrent.atomic.AtomicReference<OrderResponse> replayedOrder = new java.util.concurrent.atomic.AtomicReference<>();
        Order draftOrder = transactionTemplate.execute(status -> {
            int inserted = jdbc.update("INSERT INTO order_service.counter_order_operations(idempotency_key,store_id,payload_hash) VALUES (?,?,?) ON CONFLICT DO NOTHING",
                    operationKey, effectiveStoreId, payloadHash);
            if (inserted == 0) {
                OrderResponse replay = replayCounterOrder(effectiveStoreId, operationKey, payloadHash);
                if (replay == null) throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
                replayedOrder.set(replay);
                return null;
            }
            Order order = new Order();
            order.setOrderCode(generateOrderCode());
            order.setCustomerId(null);
            order.setStoreId(effectiveStoreId);
            order.setOrderSource("COUNTER");
            order.setDiningOption(diningOption);
            order.setQueueNumber(queueNumber);
            order.setType("PICKUP");
            order.setStatus(OrderStatus.PENDING_STOCK.name());
            order.setPaymentStatus(amountToCollect.signum() == 0 ? "COLLECTED" : "PENDING");
            if (amountToCollect.signum() == 0) {
                order.setCollectionMethod("NO_PAYMENT");
                order.setCollectedCash(BigDecimal.ZERO);
                order.setDeclaredTransfer(BigDecimal.ZERO);
            }
            order.setPaymentMethod(effectivePaymentMethod);
            order.setVoucherCode(counterVoucher.valid() && request.voucherCode() != null
                    && counterVoucher.voucherInstanceId() == null ? request.voucherCode().trim() : null);
            order.setSubtotal(subtotal);
            order.setDiscountAmount(counterVoucher.discountAmount().add(tierDiscount));
            order.setPointsUsed(counterLoyalty == null ? 0 : counterLoyalty.pointsUsed());
            order.setPointsAmount(redeemedAmount);
            order.setShippingFee(BigDecimal.ZERO);
            order.setTotalAmount(amountToCollect);
            order.setReceiverName("Khách tại quầy #" + String.format("%03d", queueNumber));
            order.setReceiverPhone("Tại quầy");
            order.setDeliveryAddress("Tại quầy");
            order.setNote(request.note());
            order.setVersion(0L);

            order = orderRepository.save(order);

            jdbc.update("UPDATE order_service.counter_order_operations SET order_id=? WHERE store_id=? AND idempotency_key=?",
                    order.getId(), effectiveStoreId, operationKey);
            return order;
        });
        if (draftOrder == null) return replayedOrder.get();

        // Phase 2: Synchronous Stock Reservation for Counter Order (outside DB transaction)
        Map<Long, Integer> counterStockMap = new HashMap<>();
        if (catalogValidation.stockQuantities() != null) {
            catalogValidation.stockQuantities().forEach((k, v) -> counterStockMap.put(k, v != null ? v.intValue() : 1));
        }
        try {
            catalogClient.reserveStock(draftOrder.getId(), effectiveStoreId, counterStockMap, Map.of());
        } catch (RuntimeException ex) {
            LOG.warn("event=counter_order_stock_reservation_failed orderId={} reason={}", draftOrder.getId(), ex.getMessage());
            markOrderCancelledWithCompensation(draftOrder.getId(), effectiveStoreId, "Stock reservation rejected: " + ex.getMessage(), true);
            throw ex;
        }

        // Phase 3: Finalize Counter Order in database transaction with compensation
        try {
            return transactionTemplate.execute(status -> {
                voucherRecovery.lock(draftOrder.getId());
                Order order = orderRepository.lockById(draftOrder.getId())
                        .orElseThrow(() -> new ApiException(ErrorCode.RESOURCE_NOT_FOUND));
                if (!OrderStatus.PENDING_STOCK.name().equals(order.getStatus())) {
                    throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn đã kết thúc giữ hàng");
                }

                if (jdbc != null) {
                    jdbc.update("""
                            UPDATE order_service.orders SET
                                loyalty_policy_version=?, loyalty_auth_method=?, points_to_earn=?,
                                customer_voucher_instance_id=?, voucher_campaign_id=?,
                                voucher_policy_version=?, voucher_discount_amount=?, loyalty_subject_type=?,
                                loyalty_scan_proof_id=?
                            WHERE id=?
                            """, counterLoyalty == null ? null : counterLoyalty.policyVersion(),
                            counterLoyalty == null ? null : counterLoyalty.redeemAllowed() ? "QR_SCAN" : "CONTACT",
                            counterLoyalty == null ? 0 : counterLoyalty.pointsToEarn(),
                            counterVoucher.voucherInstanceId(), counterVoucher.campaignId(),
                            counterVoucher.campaignVersion(), counterVoucher.discountAmount(),
                            request.loyaltySubject() == null ? null : "COUNTER",
                            hashedScanProof(request.loyaltyScanProof()), order.getId());
                }

                // The Order owns the price. Promotion independently verifies/locks the
                // voucher and points using this order ID and the server-calculated quote.
                if (wantsVoucher) {
                    voucherRecovery.track(order.getId());
                    loyaltyClient.reserveVoucher(order.getId(), null, effectiveStoreId,
                            request.voucherCode(), request.voucherInstanceId(), subtotal, counterVoucher.discountAmount());
                }
                if (counterLoyalty != null) {
                    LoyaltyClient.CounterQuote reserved = loyaltyClient.counterReserve(
                            order.getId(), request.loyaltySubject(), request.loyaltyScanProof(),
                            merchandiseAfterVoucher, counterLoyalty, actor.userId(), effectiveStoreId, draftHash);
                    if (reserved.walletId() == null || reserved.walletId() <= 0)
                        throw new ApiException(ErrorCode.UPSTREAM_ERROR, "Loyalty wallet was not reserved");
                    if (jdbc != null) {
                        jdbc.update("UPDATE order_service.orders SET loyalty_wallet_id=? WHERE id=?",
                                reserved.walletId(), order.getId());
                    }
                }

                List<OrderItem> savedItems = new ArrayList<>();
                for (int i = 0; i < items.size(); i++) {
                    CartItemDto it = items.get(i);
                    CatalogClient.ValidatedCatalogItem validated = catalogValidation.items().get(i);
                    BigDecimal unitPrice = validated.unitPrice();
                    BigDecimal extraPrice = validated.extraPrice() != null ? validated.extraPrice() : BigDecimal.ZERO;
                    BigDecimal effectiveUnitPrice = unitPrice.add(extraPrice);

                    OrderItem item = new OrderItem();
                    item.setOrderId(order.getId());
                    item.setItemType(it.getProductId() != null ? "PRODUCT" : "COMBO");
                    item.setProductId(it.getProductId());
                    item.setComboId(it.getComboId());
                    item.setItemName(validated.nameI18n() != null
                            ? validated.nameI18n()
                            : LocalizedText.ofSingle(validated.name()));
                    item.setUnitPrice(effectiveUnitPrice);
                    item.setQuantity(it.getQuantity());
                    item.setNote(it.getNote());
                    item.setLineTotal(effectiveUnitPrice.multiply(BigDecimal.valueOf(it.getQuantity())));

                    if (it.getComboId() != null) {
                        if (validated.comboOptionsSnapshot() != null && !validated.comboOptionsSnapshot().isEmpty()) {
                            item.setOptionsSnapshot(objectMapper.valueToTree(validated.comboOptionsSnapshot()));
                        }
                        if (validated.comboToppingsSnapshot() != null && !validated.comboToppingsSnapshot().isEmpty()) {
                            item.setToppingsSnapshot(objectMapper.valueToTree(validated.comboToppingsSnapshot()));
                        }
                    } else {
                        if (validated.optionsSnapshot() != null && !validated.optionsSnapshot().isEmpty()) {
                            item.setOptionsSnapshot(objectMapper.valueToTree(validated.optionsSnapshot()));
                        }
                        if (validated.toppingsSnapshot() != null && !validated.toppingsSnapshot().isEmpty()) {
                            item.setToppingsSnapshot(objectMapper.valueToTree(validated.toppingsSnapshot()));
                        }
                    }
                    savedItems.add(orderItemRepository.save(item));
                }

                order.setStatus("CONFIRMED");
                order = orderRepository.save(order);

                OrderStatusHistory history = new OrderStatusHistory();
                history.setOrderId(order.getId());
                history.setFromStatus(OrderStatus.PENDING_STOCK.name());
                history.setToStatus("CONFIRMED");
                history.setChangedBy(actor.userId());
                history.setChangedRole(actor.role() != null ? actor.role().name() : "STAFF");
                history.setReason("Tạo đơn quầy #" + queueNumber);
                history.setCreatedAt(Instant.now());
                orderStatusHistoryRepository.save(history);

                // Transactional Outbox
                orderEventPublisher.publishOrderCreated(order, savedItems, catalogValidation.stockQuantities());
                orderEventPublisher.auditOrderAction(order, "COUNTER_ORDER_CREATED");

                LOG.info("event=counter_order_created orderId={} orderCode={} queueNumber={} storeId={} total={}",
                        order.getId(), order.getOrderCode(), queueNumber, effectiveStoreId, order.getTotalAmount());

                return DomainMapper.toResponse(order, savedItems, List.of(history));
            });
        } catch (Exception failure) {
            LOG.warn("event=counter_order_creation_failed_releasing_stock orderId={} storeId={} reason={}",
                    draftOrder.getId(), effectiveStoreId, failure.getMessage());
            try {
                catalogClient.releaseStock(draftOrder.getId(), effectiveStoreId);
            } catch (Exception releaseEx) {
                LOG.error("event=sync_release_stock_failed orderId={} storeId={} err={}",
                        draftOrder.getId(), effectiveStoreId, releaseEx.getMessage());
            }
            markOrderCancelledWithCompensation(draftOrder.getId(), effectiveStoreId, failure.getMessage(), true);
            if (failure instanceof RuntimeException re) throw re;
            throw new IllegalStateException("Failed to finalize counter order", failure);
        }
    }

    private OrderResponse replayWebOrder(Long customerId, String key, String fingerprint) {
        var rows = jdbc.queryForList("""
                SELECT payload_hash,order_id FROM order_service.web_order_operations
                WHERE customer_id=? AND idempotency_key=?
                """, customerId, key);
        if (rows.isEmpty()) return null;
        if (!fingerprint.equals(rows.getFirst().get("payload_hash"))) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Khóa gửi đơn đã dùng cho nội dung khác");
        }
        Object id = rows.getFirst().get("order_id");
        if (id == null) throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn đang xử lý, vui lòng thử lại");
        Order order = orderRepository.findById(((Number) id).longValue())
                .orElseThrow(() -> new ApiException(ErrorCode.RESOURCE_NOT_FOUND));
        if (!customerId.equals(order.getCustomerId())) throw new ApiException(ErrorCode.FORBIDDEN);
        return replayFinishedOrder(order);
    }

    private OrderResponse replayCounterOrder(Long storeId, String key, String fingerprint) {
        var rows = jdbc.queryForList("""
                SELECT payload_hash,order_id FROM order_service.counter_order_operations
                WHERE store_id=? AND idempotency_key=?
                """, storeId, key);
        if (rows.isEmpty()) return null;
        if (!fingerprint.equals(rows.getFirst().get("payload_hash"))) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Khóa gửi đơn đã dùng cho nội dung khác");
        }
        Object id = rows.getFirst().get("order_id");
        if (id == null) throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn đang xử lý, vui lòng thử lại");
        Order order = orderRepository.findById(((Number) id).longValue())
                .orElseThrow(() -> new ApiException(ErrorCode.RESOURCE_NOT_FOUND));
        if (!storeId.equals(order.getStoreId())) throw new ApiException(ErrorCode.FORBIDDEN);
        return replayFinishedOrder(order);
    }

    private OrderResponse replayFinishedOrder(Order order) {
        // The draft is committed before its stock/loyalty reservation. A concurrent
        // retry must never report that draft as a successfully placed order.
        if (OrderStatus.PENDING_STOCK.name().equals(order.getStatus())) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn đang xử lý, vui lòng thử lại");
        }
        return DomainMapper.toResponse(order,
                orderItemRepository.findByOrderIdOrderByIdAsc(order.getId()),
                orderStatusHistoryRepository.findByOrderIdOrderByCreatedAtAsc(order.getId()));
    }

    public void markOrderCancelledWithCompensation(Long orderId, Long storeId, String reason, boolean publishOutbox) {
        if (orderId == null) return;
        org.springframework.transaction.support.TransactionTemplate requiresNewTemplate = transactionManager != null
                ? new org.springframework.transaction.support.TransactionTemplate(transactionManager)
                : transactionTemplate;
        requiresNewTemplate.setPropagationBehavior(org.springframework.transaction.TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        requiresNewTemplate.execute(status -> {
            Order order = orderRepository.lockById(orderId).orElse(null);
            if (order != null && OrderStatus.PENDING_STOCK.name().equals(order.getStatus())) {
                cancelPendingStockDraft(order, "Hủy do lỗi tạo đơn: " + (reason != null ? reason : ""), publishOutbox);
            }
            return null;
        });
    }

    @Transactional
    public boolean cancelStalePendingStock(Long orderId, Duration minAge) {
        Order order = orderRepository.lockById(orderId).orElse(null);
        if (order == null || !OrderStatus.PENDING_STOCK.name().equals(order.getStatus())
                || order.getCreatedAt() == null || order.getCreatedAt().isAfter(Instant.now().minus(minAge))) {
            return false;
        }
        cancelPendingStockDraft(order, "Quá thời gian giữ hàng chờ hoàn tất đơn", true);
        return true;
    }

    private void cancelPendingStockDraft(Order order, String reason, boolean publishOutbox) {
        order.setStatus(OrderStatus.CANCELLED.name());
        order = orderRepository.save(order);

        OrderStatusHistory history = new OrderStatusHistory();
        history.setOrderId(order.getId());
        history.setFromStatus(OrderStatus.PENDING_STOCK.name());
        history.setToStatus(OrderStatus.CANCELLED.name());
        history.setChangedRole("SYSTEM");
        history.setReason(reason);
        history.setCreatedAt(Instant.now());
        orderStatusHistoryRepository.save(history);

        // A failed draft is retryable with the same key. Both deletes and
        // cancellation/outbox commit together while holding the order row lock.
        if (jdbc != null) {
            jdbc.update("DELETE FROM order_service.web_order_operations WHERE order_id=?", order.getId());
            jdbc.update("DELETE FROM order_service.counter_order_operations WHERE order_id=?", order.getId());
        }
        voucherRecovery.cancelled(order.getId());
        if (publishOutbox) {
            orderEventPublisher.publishOrderCancelled(order, List.of(), reason);
        }
    }

    @Transactional
    public OrderResponse cancelOrder(Long id, CancelOrderRequest request) {
        Order order = orderRepository.lockById(id)
                .orElseThrow(() -> new ApiException(ErrorCode.RESOURCE_NOT_FOUND));

        accessGuard.requireOwner(order.getCustomerId());

        String currentStatus = order.getStatus();
        String reason = cancellationReason(order, request == null ? null : request.reason());

        order.setStatus(OrderStatus.CANCELLED.name());
        order = orderRepository.save(order);

        OrderStatusHistory history = new OrderStatusHistory();
        history.setOrderId(order.getId());
        history.setFromStatus(currentStatus);
        history.setToStatus(OrderStatus.CANCELLED.name());
        history.setChangedBy(CurrentActor.require().userId());
        history.setChangedRole("CUSTOMER");
        history.setReason(reason);
        history.setCreatedAt(Instant.now());
        orderStatusHistoryRepository.save(history);

        List<OrderItem> items = orderItemRepository.findByOrderIdOrderByIdAsc(order.getId());
        List<OrderStatusHistory> histories = orderStatusHistoryRepository.findByOrderIdOrderByCreatedAtAsc(order.getId());

        LOG.info("event=order_cancelled orderId={} orderCode={} by=CUSTOMER", order.getId(), order.getOrderCode());

        // P1.1: Release voucher and loyalty points if applied
        voucherRecovery.cancelled(order.getId());

        boolean restoreStock = !Set.of("PREPARING", "READY").contains(currentStatus);
        // Publish order.cancelled Kafka event via Transactional Outbox
        orderEventPublisher.publishOrderCancelled(order, items, history.getReason(), false, restoreStock);

        return DomainMapper.toResponse(order, items, histories);
    }

    @Transactional
    public OrderResponse rejectOrder(Long id, CancelOrderRequest request) {
        Order order = orderRepository.lockById(id)
                .orElseThrow(() -> new ApiException(ErrorCode.RESOURCE_NOT_FOUND));

        accessGuard.requireStore(order.getStoreId());

        String currentStatus = order.getStatus();
        String reason = cancellationReason(order, request == null ? null : request.reason());

        CurrentActor actor = CurrentActor.require();
        order.setStatus(OrderStatus.CANCELLED.name());
        order = orderRepository.save(order);

        OrderStatusHistory history = new OrderStatusHistory();
        history.setOrderId(order.getId());
        history.setFromStatus(currentStatus);
        history.setToStatus(OrderStatus.CANCELLED.name());
        history.setChangedBy(actor.userId());
        history.setChangedRole(actor.role().name());
        history.setReason(reason);
        history.setCreatedAt(Instant.now());
        orderStatusHistoryRepository.save(history);

        List<OrderItem> items = orderItemRepository.findByOrderIdOrderByIdAsc(order.getId());
        List<OrderStatusHistory> histories = orderStatusHistoryRepository.findByOrderIdOrderByCreatedAtAsc(order.getId());

        LOG.info("event=order_rejected orderId={} orderCode={} by={}", order.getId(), order.getOrderCode(), actor.role());

        // P1.1: Release voucher and loyalty points if applied
        voucherRecovery.cancelled(order.getId());

        boolean restoreStock = !Set.of("PREPARING", "READY").contains(currentStatus);
        // Publish order.cancelled Kafka event via Transactional Outbox
        orderEventPublisher.publishOrderCancelled(order, items, history.getReason(), false, restoreStock);

        return DomainMapper.toResponse(order, items, histories);
    }

    public OrderResponse changeCounterPaymentMethod(Long id, ChangeCounterPaymentMethodRequest request) {
        CurrentActor actor = CurrentActor.require();
        if (!Set.of(Role.STAFF, Role.STORE_MANAGER, Role.ADMIN).contains(actor.role()))
            throw new ApiException(ErrorCode.FORBIDDEN);
        String method = request.paymentMethod().trim().toUpperCase(Locale.ROOT);
        if (!Set.of("CASH", "BANK_TRANSFER", "SPLIT").contains(method))
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Phương thức thanh toán không hợp lệ");
        if (jdbc == null) throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        // Check legacy payment activity BEFORE locking the Order. A pending POS
        // payment can hold payment-service locks while it calls the Order claim API.
        // No network call may run while we hold the Order row lock.
        var stores = jdbc.queryForList("SELECT store_id FROM order_service.orders WHERE id=?", Long.class, id);
        if (stores.isEmpty()) throw new ApiException(ErrorCode.RESOURCE_NOT_FOUND);
        accessGuard.requireStore(stores.getFirst());
        if (paymentClient == null) throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        PaymentClient.CounterActivityStatus activity = paymentClient.counterActivityStatus(id);

        return transactionTemplate.execute(status -> {
            Order order = orderRepository.lockById(id)
                    .orElseThrow(() -> new ApiException(ErrorCode.RESOURCE_NOT_FOUND));
            accessGuard.requireStore(order.getStoreId());
            if (!"COUNTER".equals(order.getOrderSource()) || !"PENDING".equals(order.getPaymentStatus())
                    || !Set.of("CONFIRMED", "PREPARING", "READY").contains(order.getStatus())
                    || order.getTotalAmount().signum() <= 0)
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn quầy không còn chờ thanh toán");
            if (request.version() != null && !Objects.equals(request.version(), order.getVersion()))
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn đã thay đổi, vui lòng tải lại");
            if (!method.equals(order.getPaymentMethod())) {
                boolean expiredAndUnfunded = activity.resettable()
                        && "CASH".equals(method)
                        && order.getPaymentExpiresAt() != null
                        && !order.getPaymentExpiresAt().isAfter(Instant.now());
                if ((order.isCounterPaymentStarted() || activity.started()) && !expiredAndUnfunded)
                    throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn đã có phiên QR hoặc thao tác thu tiền, không thể đổi phương thức");
                String oldMethod = order.getPaymentMethod();
                order.setPaymentMethod(method);
                if (expiredAndUnfunded) {
                    order.setPaymentExpiresAt(null);
                    order.setCounterPaymentStarted(false);
                }
                order = orderRepository.saveAndFlush(order);
                OrderStatusHistory history = new OrderStatusHistory();
                history.setOrderId(order.getId());
                history.setFromStatus(order.getStatus());
                history.setToStatus(order.getStatus());
                history.setChangedBy(actor.userId());
                history.setChangedRole(actor.role().name());
                history.setReason("Đổi phương thức thanh toán quầy: " + oldMethod + " -> " + method);
                history.setCreatedAt(Instant.now());
                orderStatusHistoryRepository.save(history);
                orderEventPublisher.auditOrderAction(order, "COUNTER_PAYMENT_METHOD_CHANGED");
            }
            return DomainMapper.toResponse(order, orderItemRepository.findByOrderIdOrderByIdAsc(id),
                    orderStatusHistoryRepository.findByOrderIdOrderByCreatedAtAsc(id));
        });
    }

    @Transactional
    public OrderResponse updateStatus(Long id, UpdateOrderStatusRequest request) {
        Order order = orderRepository.lockById(id)
                .orElseThrow(() -> new ApiException(ErrorCode.RESOURCE_NOT_FOUND));

        accessGuard.requireStore(order.getStoreId());

        if (request.version() != null && !Objects.equals(request.version(), order.getVersion())) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Dữ liệu đơn hàng đã bị thay đổi, vui lòng tải lại.");
        }

        String current = order.getStatus().toUpperCase();
        String target = request.status().trim().toUpperCase();
        CurrentActor actor = CurrentActor.require();
        boolean manualDeliveryAllowed = !shippingMockEnabled
                && Set.of(Role.STORE_MANAGER, Role.ADMIN).contains(actor.role());
        if ("DELIVERY".equalsIgnoreCase(order.getType()) && Set.of("SHIPPING", "COMPLETED", "DELIVERY_FAILED").contains(target)
                && !manualDeliveryAllowed) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT,
                    "Đơn giao hàng do hệ thống vận chuyển mô phỏng cập nhật, không thể kết thúc thủ công.");
        }
        if ("CANCELLED".equals(target)) {
            cancellationReason(order, request.note());
        }

        // A status action is not proof of collection or settlement. Payment state is
        // changed only by the payment integration, never by a staff-supplied field.
        if (request.paymentStatus() != null) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR, "Không thể cập nhật trạng thái thanh toán qua API trạng thái đơn hàng");
        }

        if ("COMPLETED".equals(target)) {
            boolean deliveryCodManual = manualDeliveryAllowed && "DELIVERY".equalsIgnoreCase(order.getType())
                    && "COD".equalsIgnoreCase(order.getPaymentMethod());
            if (!deliveryCodManual && (order.getPaymentStatus() == null || "PENDING".equalsIgnoreCase(order.getPaymentStatus())
                    || !Set.of("PAID", "COLLECTED").contains(order.getPaymentStatus()))) {
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn hàng chưa được thanh toán đầy đủ trước khi bàn giao.");
            }
        }
        if ("PENDING_PAYMENT".equals(current) && "CONFIRMED".equals(target)) {
            if (order.getPaymentStatus() == null || !Set.of("PAID", "COLLECTED").contains(order.getPaymentStatus())) {
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
            }
        }

        if (current.equals(target)) {
            order = orderRepository.save(order);
            List<OrderItem> items = orderItemRepository.findByOrderIdOrderByIdAsc(order.getId());
            List<OrderStatusHistory> histories = orderStatusHistoryRepository.findByOrderIdOrderByCreatedAtAsc(order.getId());
            return DomainMapper.toResponse(order, items, histories);
        }

        boolean managerUnpaidCancelAfterCook = "CANCELLED".equals(target)
                && Set.of("PREPARING", "READY").contains(current)
                && "PENDING".equalsIgnoreCase(order.getPaymentStatus())
                && Set.of(Role.STORE_MANAGER, Role.ADMIN).contains(actor.role());
        boolean valid = switch (current) {
            case "PENDING_PAYMENT" -> "CONFIRMED".equals(target) || "CANCELLED".equals(target);
            case "CONFIRMED" -> "PREPARING".equals(target) || "CANCELLED".equals(target);
            case "PREPARING" -> "READY".equals(target) || managerUnpaidCancelAfterCook;
            case "READY" -> ("COMPLETED".equals(target) && "PICKUP".equalsIgnoreCase(order.getType()))
                    || ("SHIPPING".equals(target) && manualDeliveryAllowed && "DELIVERY".equalsIgnoreCase(order.getType()))
                    || managerUnpaidCancelAfterCook;
            case "SHIPPING" -> manualDeliveryAllowed && "DELIVERY".equalsIgnoreCase(order.getType())
                    && Set.of("COMPLETED", "DELIVERY_FAILED").contains(target);
            default -> false;
        };

        if (!valid) {
            LOG.warn("event=invalid_status_transition orderId={} from={} to={}", order.getId(), current, target);
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        }

        order.setStatus(target);
        order = orderRepository.save(order);

        OrderStatusHistory history = new OrderStatusHistory();
        history.setOrderId(order.getId());
        history.setFromStatus(current);
        history.setToStatus(target);
        history.setChangedBy(actor.userId());
        history.setChangedRole(actor.role().name());
        history.setReason(request.note() != null && !request.note().isBlank()
                ? request.note().trim() : ("Status updated to " + target));
        history.setCreatedAt(Instant.now());
        orderStatusHistoryRepository.save(history);

        List<OrderItem> items = orderItemRepository.findByOrderIdOrderByIdAsc(order.getId());
        List<OrderStatusHistory> histories = orderStatusHistoryRepository.findByOrderIdOrderByCreatedAtAsc(order.getId());

        LOG.info("event=order_status_updated orderId={} orderCode={} from={} to={}",
                order.getId(), order.getOrderCode(), current, target);

        // Publish Kafka event via Transactional Outbox
        if (OrderStatus.COMPLETED.name().equals(target)) {
            orderEventPublisher.publishOrderCompleted(order, items);
        } else if (OrderStatus.CANCELLED.name().equals(target)) {
            voucherRecovery.cancelled(order.getId());
            boolean restoreStock = !Set.of("PREPARING", "READY").contains(current);
            orderEventPublisher.publishOrderCancelled(order, items, history.getReason(), false, restoreStock);
        } else {
            orderEventPublisher.publishOrderStatusChanged(order, items, current);
            if ("DELIVERY_FAILED".equals(target)) {
                voucherRecovery.cancelled(order.getId());
                if ("BANK_TRANSFER".equals(order.getPaymentMethod()) && "PAID".equals(order.getPaymentStatus())) {
                    orderEventPublisher.enqueueRefundWork(order.getId());
                }
            }
        }

        return DomainMapper.toResponse(order, items, histories);
    }

    @Transactional
    public void compensateFailedPayment(Long orderId, String orderCode, String reason) {
        Optional<Order> orderOpt = Optional.empty();
        if (orderId != null) {
            orderOpt = orderRepository.lockById(orderId);
        }
        if (orderOpt.isEmpty() && orderCode != null && !orderCode.isBlank()) {
            orderOpt = orderRepository.lockByOrderCode(orderCode);
        }

        if (orderOpt.isEmpty()) {
            LOG.warn("event=saga_order_not_found orderId={} orderCode={}", orderId, orderCode);
            return;
        }

        Order order = orderOpt.get();
        String currentStatus = order.getStatus();

        // Idempotency: Do not compensate already cancelled orders
        if (OrderStatus.CANCELLED.name().equalsIgnoreCase(currentStatus)) {
            LOG.info("event=saga_order_already_cancelled orderId={} orderCode={}", order.getId(), order.getOrderCode());
            return;
        }

        if (!"PENDING".equals(order.getPaymentStatus()) || order.getPaymentExpiresAt() != null && !OrderStatus.PENDING_PAYMENT.name().equals(currentStatus)) return;

        if (!OrderStatus.PENDING_PAYMENT.name().equalsIgnoreCase(currentStatus)
                && !OrderStatus.CONFIRMED.name().equalsIgnoreCase(currentStatus)) {
            LOG.warn("event=saga_invalid_order_state orderId={} orderCode={} status={}",
                    order.getId(), order.getOrderCode(), currentStatus);
            return;
        }

        order.setStatus(OrderStatus.CANCELLED.name());
        order = orderRepository.save(order);

        OrderStatusHistory history = new OrderStatusHistory();
        history.setOrderId(order.getId());
        history.setFromStatus(currentStatus);
        history.setToStatus(OrderStatus.CANCELLED.name());
        history.setChangedBy(null);
        history.setChangedRole("SYSTEM_SAGA");
        history.setReason(reason != null && !reason.isBlank()
                ? reason.trim() : "Payment failed / cancelled by saga compensation");
        history.setCreatedAt(Instant.now());
        orderStatusHistoryRepository.save(history);

        List<OrderItem> items = orderItemRepository.findByOrderIdOrderByIdAsc(order.getId());

        LOG.info("event=saga_order_cancelled orderId={} orderCode={} fromStatus={}",
                order.getId(), order.getOrderCode(), currentStatus);

        // P1.1: Compensate voucher and loyalty points if applied
        voucherRecovery.cancelled(order.getId());

        // Publish order.cancelled compensation event via Transactional Outbox
        orderEventPublisher.publishOrderCancelled(order, items, history.getReason(), "PAYMENT_EXPIRED".equals(reason));
    }

    public CartDto reorder(Long id) {
        Order order = orderRepository.findById(id)
                .orElseThrow(() -> new ApiException(ErrorCode.RESOURCE_NOT_FOUND));

        accessGuard.requireOwner(order.getCustomerId());

        List<OrderItem> items = orderItemRepository.findByOrderIdOrderByIdAsc(id);
        if (items.isEmpty()) {
            throw new ApiException(ErrorCode.RESOURCE_NOT_FOUND);
        }

        String cartKey = RedisConfig.key("cart", order.getCustomerId().toString());
        // Keep cart bound cleanly to the reordered order's store to prevent cross-branch conflicts
        CartDto currentCart = cartService.getCart(cartKey);
        if (currentCart != null && currentCart.getItems() != null) {
            boolean hasOtherStoreItem = currentCart.getItems().stream()
                    .anyMatch(existing -> existing.getStoreId() == null || !Objects.equals(existing.getStoreId(), order.getStoreId()));
            if (hasOtherStoreItem) {
                cartService.clearCart(cartKey);
            }
        }

        for (OrderItem it : items) {
            if (it.getProductId() == null && it.getComboId() == null) {
                continue;
            }
            List<Long> optionIds = new ArrayList<>();
            List<ComboSelectionDto> comboSelections = new ArrayList<>();
            if (it.getComboId() != null) {
                Map<Long, ComboSelectionDto> selectionsByComboItemId = new LinkedHashMap<>();
                if (it.getOptionsSnapshot() != null && it.getOptionsSnapshot().isArray()) {
                    for (JsonNode snapshot : it.getOptionsSnapshot()) {
                        long comboItemId = snapshot.path("comboItemId").asLong();
                        long optionId = snapshot.path("id").asLong();
                        if (comboItemId > 0 && optionId > 0 && !snapshot.path("fixed").asBoolean(false)) {
                            selectionsByComboItemId.computeIfAbsent(comboItemId,
                                    idValue -> new ComboSelectionDto(idValue, new ArrayList<>(), new ArrayList<>()))
                                    .getOptionIds().add(optionId);
                        }
                    }
                }
                if (it.getToppingsSnapshot() != null && it.getToppingsSnapshot().isArray()) {
                    for (JsonNode snapshot : it.getToppingsSnapshot()) {
                        long comboItemId = snapshot.path("comboItemId").asLong();
                        long toppingId = snapshot.path("id").asLong();
                        if (comboItemId > 0 && toppingId > 0) {
                            selectionsByComboItemId.computeIfAbsent(comboItemId,
                                    idValue -> new ComboSelectionDto(idValue, new ArrayList<>(), new ArrayList<>()))
                                    .getToppingIds().add(toppingId);
                        }
                    }
                }
                comboSelections.addAll(selectionsByComboItemId.values());
            } else if (it.getOptionsSnapshot() != null && it.getOptionsSnapshot().isArray()) {
                for (JsonNode n : it.getOptionsSnapshot()) {
                    long optId = n.isObject() ? n.path("id").asLong() : n.asLong();
                    if (optId > 0) {
                        optionIds.add(optId);
                    }
                }
            }
            List<Long> toppingIds = new ArrayList<>();
            if (it.getComboId() == null && it.getToppingsSnapshot() != null && it.getToppingsSnapshot().isArray()) {
                for (JsonNode n : it.getToppingsSnapshot()) {
                    long topId = n.isObject() ? n.path("id").asLong() : n.asLong();
                    if (topId > 0) {
                        toppingIds.add(topId);
                    }
                }
            }
            String lang = LocaleResolverHelper.currentRequestLang();
            CartItemDto cartItem = new CartItemDto(
                    it.getProductId(),
                    it.getComboId(),
                    it.resolveItemName(lang),
                    it.getQuantity() != null && it.getQuantity() > 0 ? it.getQuantity() : 1,
                    it.getUnitPrice(),
                    optionIds,
                    toppingIds,
                    it.getNote(),
                    order.getStoreId()
            );
            cartItem.setItemNameI18n(it.getItemName());
            cartItem.setComboSelections(comboSelections);
            cartItem.setOptionsSnapshot(LocalizedText.localizeSnapshotNode(it.getOptionsSnapshot(), lang));
            cartItem.setToppingsSnapshot(LocalizedText.localizeSnapshotNode(it.getToppingsSnapshot(), lang));
            cartService.addItem(cartKey, cartItem, CartService.CUSTOMER_CART_TTL);
        }

        return cartService.getCart(cartKey);
    }

    public PageResponse<OrderResponse> getMyOrders(String status, Pageable pageable) {
        accessGuard.requireCustomer();
        Long customerId = CurrentActor.require().userId();
        String cleanStatus = (status != null && !status.isBlank()) ? status.trim().toUpperCase() : null;

        Page<Order> orderPage = orderRepository.findCustomerOrders(customerId, cleanStatus, pageable);
        return mapToOrderResponsePage(orderPage);
    }

    public PageResponse<OrderResponse> getOrders(Long requestedStoreId, String status, String orderCode, Pageable pageable) {
        return getOrders(null, requestedStoreId, status, null, null, null, orderCode, pageable);
    }

    public PageResponse<OrderResponse> getOrders(Long customerId, Long requestedStoreId, String status, String orderCode, Pageable pageable) {
        return getOrders(customerId, requestedStoreId, status, null, null, null, orderCode, pageable);
    }

    public PageResponse<OrderResponse> getOrders(
            Long customerId,
            Long requestedStoreId,
            String status,
            String paymentStatus,
            String orderSource,
            String date,
            String orderCode,
            Pageable pageable
    ) {
        return getOrders(customerId, requestedStoreId, status, paymentStatus, orderSource, date, orderCode, null, pageable);
    }

    public PageResponse<OrderResponse> getOrders(
            Long customerId,
            Long requestedStoreId,
            String status,
            String paymentStatus,
            String orderSource,
            String date,
            String orderCode,
            Integer queueNumber,
            Pageable pageable
    ) {
        CurrentActor actor = CurrentActor.require();
        if (customerId != null && actor.role() != Role.ADMIN) throw new ApiException(ErrorCode.FORBIDDEN);
        if (customerId != null && customerId <= 0 || requestedStoreId != null && requestedStoreId <= 0
                || queueNumber != null && queueNumber <= 0) throw new ApiException(ErrorCode.VALIDATION_ERROR);
        Long effectiveStoreId = accessGuard.effectiveStore(requestedStoreId);
        String cleanStatus = (status != null && !status.isBlank()) ? status.trim().toUpperCase() : null;
        if (cleanStatus != null && Arrays.stream(OrderStatus.values()).noneMatch(value -> value.name().equals(cleanStatus))) throw new ApiException(ErrorCode.VALIDATION_ERROR);
        String cleanPaymentStatus = (paymentStatus != null && !paymentStatus.isBlank()) ? paymentStatus.trim().toUpperCase() : null;
        String cleanOrderSource = (orderSource != null && !orderSource.isBlank()) ? orderSource.trim().toUpperCase() : null;
        String orderCodePattern = (orderCode != null && !orderCode.isBlank())
                ? "%" + orderCode.trim().toLowerCase() + "%"
                : "%";

        Instant createdFrom = null;
        Instant createdTo = null;
        if (date != null && !date.isBlank()) {
            try {
                LocalDate localDate = LocalDate.parse(date.trim());
                createdFrom = localDate.atStartOfDay(ZoneId.of("Asia/Ho_Chi_Minh")).toInstant();
                createdTo = localDate.plusDays(1).atStartOfDay(ZoneId.of("Asia/Ho_Chi_Minh")).toInstant();
            } catch (Exception e) {
                throw new ApiException(ErrorCode.VALIDATION_ERROR);
            }
        }

        Page<Order> orderPage = orderRepository.findOrdersFiltered(
                customerId, effectiveStoreId, cleanStatus, cleanPaymentStatus, cleanOrderSource,
                createdFrom, createdTo, orderCodePattern, queueNumber, pageable);
        return mapToOrderResponsePage(orderPage);
    }

    @Transactional(readOnly = true)
    public OrderDashboardSummaryResponse getDashboardSummary(
            Long requestedStoreId,
            java.util.function.Function<Long, Long> openRefundCounter
    ) {
        CurrentActor actor = CurrentActor.require();
        if (actor.role() != Role.ADMIN && actor.role() != Role.STORE_MANAGER) {
            throw new ApiException(ErrorCode.FORBIDDEN);
        }
        if (requestedStoreId != null && requestedStoreId <= 0) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        Long effectiveStoreId = accessGuard.effectiveStore(requestedStoreId);
        if (actor.role() == Role.STORE_MANAGER) {
            if (effectiveStoreId == null || effectiveStoreId <= 0) {
                throw new ApiException(ErrorCode.FORBIDDEN);
            }
            if (requestedStoreId != null && !requestedStoreId.equals(effectiveStoreId)) {
                throw new ApiException(ErrorCode.FORBIDDEN);
            }
        }

        ZoneId vnZone = ZoneId.of("Asia/Ho_Chi_Minh");
        LocalDate today = LocalDate.now(vnZone);
        Instant startOfDay = today.atStartOfDay(vnZone).toInstant();
        Instant endOfDay = today.plusDays(1).atStartOfDay(vnZone).toInstant();

        long todayOrderCount = orderRepository.countOrdersForDateRange(effectiveStoreId, startOfDay, endOfDay);
        long todayCancelledCount = orderRepository.countOrdersByStatusForDateRange(effectiveStoreId, "CANCELLED", startOfDay, endOfDay);
        long activeKitchenCount = orderRepository.countActiveKitchenOrders(effectiveStoreId);
        long openRefundCount = openRefundCounter != null ? openRefundCounter.apply(effectiveStoreId) : 0L;

        Pageable topFive = org.springframework.data.domain.PageRequest.of(
                0, 5, org.springframework.data.domain.Sort.by(org.springframework.data.domain.Sort.Direction.DESC, "createdAt", "id"));
        Page<Order> recentPage = orderRepository.findOrdersFiltered(
                null, effectiveStoreId, null, null, null, null, null, "%", null, topFive);
        List<OrderResponse> recentOrders = mapToOrderResponsePage(recentPage).content();

        return new OrderDashboardSummaryResponse(
                todayOrderCount,
                activeKitchenCount,
                todayCancelledCount,
                openRefundCount,
                recentOrders
        );
    }

    // P2.3: Extracted common lookup and security verification for order details
    public OrderResponse getOrderDetails(Long id) {
        Order order = orderRepository.findById(id)
                .orElseThrow(() -> new ApiException(ErrorCode.RESOURCE_NOT_FOUND));
        return buildOrderDetailsResponse(order);
    }

    // P2.3: Extracted common lookup and security verification for order details
    public OrderResponse getOrderByCode(String orderCode) {
        if (orderCode == null || orderCode.isBlank()) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        Order order = orderRepository.findByOrderCode(orderCode.trim())
                .orElseThrow(() -> new ApiException(ErrorCode.RESOURCE_NOT_FOUND));
        return buildOrderDetailsResponse(order);
    }

    private OrderResponse buildOrderDetailsResponse(Order order) {
        CurrentActor actor = CurrentActor.require();
        if (actor.role() == Role.CUSTOMER) {
            accessGuard.requireOwner(order.getCustomerId());
        } else {
            accessGuard.requireStore(order.getStoreId());
        }

        List<OrderItem> items = orderItemRepository.findByOrderIdOrderByIdAsc(order.getId());
        List<OrderStatusHistory> history = orderStatusHistoryRepository.findByOrderIdOrderByCreatedAtAsc(order.getId());
        return DomainMapper.toResponse(order, items, history);
    }

    private PageResponse<OrderResponse> mapToOrderResponsePage(Page<Order> orderPage) {
        List<Long> orderIds = orderPage.getContent().stream().map(Order::getId).toList();
        if (orderIds.isEmpty()) {
            return PageResponse.from(orderPage.map(DomainMapper::toResponse));
        }

        Map<Long, List<OrderItem>> itemsByOrderId =
                orderItemRepository.findByOrderIdIn(orderIds).stream()
                        .collect(Collectors.groupingBy(OrderItem::getOrderId));

        Page<OrderResponse> responsePage = orderPage.map(o ->
                DomainMapper.toResponse(o, itemsByOrderId.getOrDefault(o.getId(), List.of()))
        );
        return PageResponse.from(responsePage);
    }

    private List<CartItemDto> resolvePreviewItems(OrderPreviewRequest request, HttpServletRequest httpRequest) {
        if (request.items() != null && !request.items().isEmpty()) {
            return request.items();
        }

        Authentication auth = SecurityContextHolder.getContext().getAuthentication();
        if (auth instanceof JwtAuthenticationToken jwtToken && jwtToken.isAuthenticated()) {
            String sub = jwtToken.getToken().getSubject();
            if (sub != null && !sub.isBlank()) {
                String userCartKey = RedisConfig.key("cart", sub);
                CartDto cart = cartService.getCart(userCartKey);
                if (cart != null && cart.getItems() != null && !cart.getItems().isEmpty()) {
                    return cart.getItems();
                }
            }
        }

        if (httpRequest != null) {
            String sessionId = httpRequest.getHeader("X-Guest-Session-Id");
            if (sessionId == null || sessionId.isBlank()) {
                Cookie[] cookies = httpRequest.getCookies();
                if (cookies != null) {
                    for (Cookie c : cookies) {
                        if ("clucky_guest_session".equals(c.getName()) && c.getValue() != null && !c.getValue().isBlank()) {
                            sessionId = c.getValue();
                            break;
                        }
                    }
                }
            }
            if (sessionId != null && !sessionId.isBlank()) {
                String guestCartKey = RedisConfig.key("cart:guest", sessionId);
                CartDto cart = cartService.getCart(guestCartKey);
                if (cart != null && cart.getItems() != null && !cart.getItems().isEmpty()) {
                    return cart.getItems();
                }
            }
        }

        return List.of();
    }

    private void applyValidatedSnapshots(List<CartItemDto> items,
                                         List<CatalogClient.ValidatedCatalogItem> validatedItems) {
        if (items == null || validatedItems == null || items.size() != validatedItems.size()) return;
        for (int index = 0; index < items.size(); index++) {
            CartItemDto item = items.get(index);
            CatalogClient.ValidatedCatalogItem validated = validatedItems.get(index);
            BigDecimal extraPrice = validated.extraPrice() != null ? validated.extraPrice() : BigDecimal.ZERO;
            item.setItemName(validated.name());
            item.setItemNameI18n(validated.nameI18n() != null
                    ? validated.nameI18n()
                    : LocalizedText.ofSingle(validated.name()));
            item.setUnitPrice(validated.unitPrice().add(extraPrice));
            item.setLineTotal(validated.lineTotal());
            if (item.getComboId() != null) {
                item.setOptionsSnapshot(validated.comboOptionsSnapshot() != null
                        ? validated.comboOptionsSnapshot() : List.of());
                item.setToppingsSnapshot(validated.comboToppingsSnapshot() != null
                        ? validated.comboToppingsSnapshot() : List.of());
            } else {
                item.setOptionsSnapshot(validated.optionsSnapshot() != null ? validated.optionsSnapshot() : List.of());
                item.setToppingsSnapshot(validated.toppingsSnapshot() != null ? validated.toppingsSnapshot() : List.of());
            }
        }
    }

    private String cancellationReason(Order order, String reason) {
        if (Set.of("PREPARING", "READY").contains(order.getStatus())) {
            CurrentActor actor = CurrentActor.optional().orElse(null);
            boolean managerUnpaidOverride = actor != null
                    && Set.of(Role.STORE_MANAGER, Role.ADMIN).contains(actor.role())
                    && "PENDING".equalsIgnoreCase(order.getPaymentStatus());
            if (!managerUnpaidOverride) {
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Không thể hủy đơn hàng đã chế biến");
            }
        } else if (!Set.of("PENDING_PAYMENT", "CONFIRMED").contains(order.getStatus())) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        }
        if (reason == null || reason.isBlank() || reason.trim().length() > 1000) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        return reason.trim();
    }

    private String generateOrderCode() {
        ZoneId vnZone = ZoneId.of("Asia/Ho_Chi_Minh");
        String dateStr = DateTimeFormatter.ofPattern("yyyyMMdd").format(LocalDate.now(vnZone));
        String chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        for (int attempt = 0; attempt < 20; attempt++) {
            StringBuilder sb = new StringBuilder(4);
            for (int i = 0; i < 4; i++) {
                sb.append(chars.charAt(random.nextInt(chars.length())));
            }
            String candidate = "CLU-" + dateStr + "-" + sb;
            if (!orderRepository.existsByOrderCode(candidate)) {
                return candidate;
            }
        }
        return "CLU-" + dateStr + "-" + UUID.randomUUID().toString().replace("-", "").substring(0, 4).toUpperCase();
    }

    private int generateDailyQueueNumber(Long storeId) {
        ZoneId vnZone = ZoneId.of("Asia/Ho_Chi_Minh");
        LocalDate todayVn = LocalDate.now(vnZone);
        String dateStr = DateTimeFormatter.ofPattern("yyyyMMdd").format(todayVn);
        Instant startOfDay = todayVn.atStartOfDay(vnZone).toInstant();
        Instant endOfDay = todayVn.plusDays(1).atStartOfDay(vnZone).toInstant();
        Integer maxQueue = orderRepository.findMaxQueueNumberForStoreAndDate(storeId, startOfDay, endOfDay);
        int dbBase = maxQueue != null ? maxQueue : 0;

        String queueKey = "queue:store:" + storeId + ":" + dateStr;
        if (redisTemplate != null) {
            try {
                Long seq = redisTemplate.opsForValue().increment(queueKey);
                if (seq != null) {
                    if (seq <= dbBase) {
                        seq = (long) (dbBase + 1);
                        redisTemplate.opsForValue().set(queueKey, String.valueOf(seq), Duration.ofDays(2));
                    } else if (seq == 1L) {
                        redisTemplate.expire(queueKey, Duration.ofDays(2));
                    }
                    return (int) (((seq - 1) % 999) + 1);
                }
            } catch (Exception e) {
                LOG.warn("Failed to generate queue number with redis for store {}: {}", storeId, e.getMessage());
            }
        }
        int next = dbBase + 1;
        return ((next - 1) % 999) + 1;
    }
}

