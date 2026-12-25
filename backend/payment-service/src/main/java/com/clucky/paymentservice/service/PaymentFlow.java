package com.clucky.paymentservice.service;

import com.clucky.paymentservice.config.CurrentActor;
import com.clucky.paymentservice.dto.DomainEvent;
import com.clucky.paymentservice.dto.Role;
import com.clucky.paymentservice.exception.ApiException;
import com.clucky.paymentservice.exception.ErrorCode;
import com.clucky.paymentservice.mapper.EventMapper;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.math.BigDecimal;
import java.net.http.HttpClient;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.function.Supplier;
import org.slf4j.MDC;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.cloud.client.discovery.DiscoveryClient;
import org.springframework.http.client.JdkClientHttpRequestFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowMapper;
import org.springframework.security.access.AccessDeniedException;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationToken;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.http.MediaType;
import org.springframework.web.client.RestClient;
import org.springframework.web.client.RestClientException;
import org.springframework.web.client.RestClientResponseException;

@Service
public class PaymentFlow {
    public record Bank(String bankName, String bankCode, String accountNo, String accountName) {}
    public record Summary(String id, long orderId, String orderCode, String status, Instant expiresAt, String reference,
            Bank bankInfo, String amount, String receivedAmount, String missingAmount, String excessAmount,
            boolean confirmationPending, boolean canTransfer, String closedReason) {}
    public record Session(Long orderId, String orderCode, Long customerId, Long storeId,
            BigDecimal amount, String status, String paymentMethod, Instant expiresAt) {}
    public record Context(long orderId, String orderCode, Long customerId, Long storeId, BigDecimal amount,
            String status, String paymentMethod, String paymentStatus, Instant expiresAt, Instant version,
            String orderSource, String orderType, String merchantPaymentStatus) {
        public Context(long orderId, String orderCode, Long customerId, Long storeId, BigDecimal amount,
                String status, String paymentMethod, String paymentStatus, Instant expiresAt, Instant version,
                String orderSource, String orderType) {
            this(orderId, orderCode, customerId, storeId, amount, status, paymentMethod, paymentStatus,
                    expiresAt, version, orderSource, orderType, null);
        }
        public Context(long orderId, String orderCode, Long customerId, Long storeId, BigDecimal amount,
                String status, String paymentMethod, String paymentStatus, Instant expiresAt, Instant version,
                String orderSource) {
            this(orderId, orderCode, customerId, storeId, amount, status, paymentMethod, paymentStatus,
                    expiresAt, version, orderSource, null);
        }
        public Context(long orderId, String orderCode, Long customerId, Long storeId, BigDecimal amount,
                String status, String paymentMethod, String paymentStatus, Instant expiresAt, Instant version) {
            this(orderId, orderCode, customerId, storeId, amount, status, paymentMethod, paymentStatus, expiresAt, version, null, null);
        }
    }
    private record Payment(long id, long orderId, String orderCode, Long customerId, long storeId, BigDecimal amount,
            BigDecimal received, String status, Instant expiresAt, String reference, Bank bank, boolean proposed,
            String closedReason, boolean posOrder, BigDecimal counterCashAmount, boolean livePayment) {}
    private record CounterPrep(Summary existing, Bank bank) {}
    private static final RowMapper<Payment> PAYMENT = (row, index) -> new Payment(row.getLong("id"), row.getLong("order_id"),
            row.getString("order_code"), row.getObject("customer_id", Long.class), row.getLong("store_id"), row.getBigDecimal("amount"),
            row.getBigDecimal("received_amount"), row.getString("status"), row.getTimestamp("expires_at").toInstant(),
            row.getString("transfer_content"), new Bank(row.getString("bank_name"), row.getString("bank_code"),
            row.getString("account_no"), row.getString("account_name")), row.getBoolean("receipt_proposed"),
            row.getString("closed_reason"), row.getBoolean("pos_order"), row.getBigDecimal("counter_cash_amount"),
            row.getBoolean("live_payment"));
    private final JdbcTemplate jdbc;
    private final DiscoveryClient discovery;
    private final RestClient client;
    private final ObjectMapper mapper;
    private final EventMapper events;
    private final OrderCredential orderCredential;
    private final TransactionTemplate transaction;
    private final boolean configured;
    @Value("${payment.sepay.counter-enabled:false}")
    private boolean counterEnabled;

    public PaymentFlow(JdbcTemplate jdbc, DiscoveryClient discovery, RestClient.Builder builder, ObjectMapper mapper,
            EventMapper events, OrderCredential orderCredential, @Value("${payment.sepay.api-key:}") String key) {
        this(jdbc, discovery, builder, mapper, events, orderCredential, key, null);
    }

    @Autowired
    public PaymentFlow(JdbcTemplate jdbc, DiscoveryClient discovery, RestClient.Builder builder, ObjectMapper mapper,
            EventMapper events, OrderCredential orderCredential, @Value("${payment.sepay.api-key:}") String key,
            PlatformTransactionManager transactionManager) {
        this.jdbc = jdbc; this.discovery = discovery; this.mapper = mapper; this.events = events;
        this.orderCredential = orderCredential;
        this.transaction = transactionManager == null ? null : new TransactionTemplate(transactionManager);
        String normalizedKey = key.toLowerCase(java.util.Locale.ROOT);
        this.configured = !key.isBlank() && !normalizedKey.contains("replace-")
                && !normalizedKey.contains("placeholder") && !normalizedKey.contains("change-me");
        var factory = new JdkClientHttpRequestFactory(HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build());
        factory.setReadTimeout(Duration.ofSeconds(5));
        this.client = builder.requestFactory(factory).build();
    }

    private <T> T inTx(Supplier<T> action) {
        return transaction == null ? action.get() : transaction.execute(status -> action.get());
    }

    public Summary initialize(long orderId) {
        CurrentActor actor = CurrentActor.require();
        if (actor.role() != Role.CUSTOMER) throw new AccessDeniedException("Customer required");
        List<Payment> current = jdbc.query("SELECT * FROM payment_service.payments WHERE order_id=? AND live_payment", PAYMENT, orderId);
        if (!current.isEmpty()) { authorize(current.getFirst()); return summarize(current.getFirst()); }
        if (!configured) throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        Session session = orderSession(orderId, false);
        if (session == null || session.orderId() == null || session.orderId() != orderId
                || !actor.userId().equals(session.customerId()) || session.storeId() == null || session.storeId() <= 0
                || session.orderCode() == null || session.orderCode().isBlank() || session.orderCode().length() > 40
                || session.amount() == null || session.amount().signum() <= 0 || session.amount().stripTrailingZeros().scale() > 0
                || session.amount().compareTo(new BigDecimal("999999999999")) > 0
                || !"BANK_TRANSFER".equals(session.paymentMethod()) || !"PENDING_PAYMENT".equals(session.status())) {
            throw new ApiException(ErrorCode.UPSTREAM_ERROR);
        }
        if (session.expiresAt() != null && !session.expiresAt().isAfter(Instant.now()) || !jdbc.queryForList(
                "SELECT order_id FROM payment_service.order_snapshots WHERE order_id=? AND status='CANCELLED'", Long.class, orderId).isEmpty()
                || !jdbc.queryForList("SELECT id FROM payment_service.payments WHERE order_id=?", Long.class, orderId).isEmpty()) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        }
        var precheckBanks = jdbc.query("SELECT account.* FROM payment_service.store_bank_accounts assignment JOIN payment_service.bank_accounts_config account "
                + "ON account.id=assignment.bank_account_id WHERE assignment.store_id=? AND account.is_active AND account.bank_code IS NOT NULL ORDER BY account.id",
                (row, index) -> new Bank(row.getString("bank_name"), row.getString("bank_code"), row.getString("account_no"), row.getString("account_name")), session.storeId());
        if (precheckBanks.isEmpty()) throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        Session opened = orderSession(orderId, true);
        if (opened == null || !session.orderId().equals(opened.orderId()) || !session.customerId().equals(opened.customerId())
                || !session.storeId().equals(opened.storeId()) || !session.orderCode().equals(opened.orderCode())
                || !session.amount().equals(opened.amount()) || !session.status().equals(opened.status())
                || !session.paymentMethod().equals(opened.paymentMethod()) || opened.expiresAt() == null) {
            throw new ApiException(ErrorCode.UPSTREAM_ERROR);
        }
        if (!opened.expiresAt().isAfter(Instant.now())) throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        return inTx(() -> {
            lockOrder(orderId);
            List<Payment> existing = jdbc.query("SELECT * FROM payment_service.payments WHERE order_id=? AND live_payment", PAYMENT, orderId);
            if (!existing.isEmpty()) { authorize(existing.getFirst()); return summarize(existing.getFirst()); }
            if (!jdbc.queryForList("SELECT order_id FROM payment_service.order_snapshots WHERE order_id=? AND status='CANCELLED'", Long.class, orderId).isEmpty()
                    || !jdbc.queryForList("SELECT id FROM payment_service.payments WHERE order_id=?", Long.class, orderId).isEmpty()) {
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
            }
            lockStore(session.storeId());
            var banks = jdbc.query("SELECT account.* FROM payment_service.store_bank_accounts assignment JOIN payment_service.bank_accounts_config account "
                    + "ON account.id=assignment.bank_account_id WHERE assignment.store_id=? AND account.is_active AND account.bank_code IS NOT NULL "
                    + "ORDER BY account.id FOR SHARE OF account",
                    (row, index) -> new Bank(row.getString("bank_name"), row.getString("bank_code"), row.getString("account_no"), row.getString("account_name")), session.storeId());
            if (banks.isEmpty()) throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
            Bank bank = banks.getFirst();
            for (int attempt = 0; attempt < 5; attempt++) {
                List<Payment> inserted = jdbc.query("INSERT INTO payment_service.payments(order_id,order_code,method,amount,status,expires_at,"
                        + "customer_id,store_id,transfer_content,bank_name,bank_code,account_no,account_name,live_payment) "
                        + "VALUES (?,?,'BANK_TRANSFER',?,'PENDING',?,?,?,?,?,?,?,?,true) "
                        + "ON CONFLICT (transfer_content) WHERE transfer_content IS NOT NULL DO NOTHING RETURNING *", PAYMENT,
                        orderId, session.orderCode(), session.amount(), Timestamp.from(opened.expiresAt()), actor.userId(), session.storeId(),
                        TransferReference.create(session.storeId()), bank.bankName(), bank.bankCode(), bank.accountNo(), bank.accountName());
                if (!inserted.isEmpty()) return summarize(inserted.getFirst());
            }
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        });
    }

    /**
     * Create an immutable, uniquely referenced SePay payment for a COUNTER order.
     * cashAmount is the staff-attested cash leg; only a matched SePay receipt
     * for the remaining amount may trigger payment.received.
     */
    public Summary initializeCounter(long orderId, BigDecimal cashAmount, UUID requestKey) {
        CurrentActor actor = CurrentActor.require();
        if (!Set.of(Role.STAFF, Role.STORE_MANAGER, Role.ADMIN).contains(actor.role())) {
            throw new AccessDeniedException("Branch staff required");
        }
        if (requestKey == null || cashAmount == null || cashAmount.signum() < 0 || cashAmount.stripTrailingZeros().scale() > 0
                || cashAmount.compareTo(new BigDecimal("999999999999")) > 0) {
            throw new ApiException(ErrorCode.VALIDATION_ERROR);
        }
        // Context is fetched through the protected Order API with this actor's
        // bearer token; the Order service enforces the authoritative store scope.
        Context order = context(orderId);
        if (!"COUNTER".equals(order.orderSource()) || order.customerId() != null
                || order.storeId() == null || order.storeId() <= 0 || order.amount() == null
                || order.amount().signum() <= 0 || order.amount().stripTrailingZeros().scale() > 0
                || order.amount().compareTo(new BigDecimal("999999999999")) > 0
                || order.orderCode() == null || order.orderCode().isBlank() || order.orderCode().length() > 40
                || !(cashAmount.signum() == 0 && "BANK_TRANSFER".equals(order.paymentMethod())
                    || cashAmount.signum() > 0 && "SPLIT".equals(order.paymentMethod()))
                || cashAmount.compareTo(order.amount()) >= 0) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn hàng POS không đủ điều kiện chuyển khoản SePay");
        }
        if (actor.role() != Role.ADMIN && !order.storeId().equals(actor.storeId())) {
            throw new AccessDeniedException("Store required");
        }
        BigDecimal bankAmount = order.amount().subtract(cashAmount);
        CounterPrep prep = inTx(() -> prepareCounterSession(orderId, order, cashAmount, bankAmount, requestKey));
        if (prep.existing() != null) {
            return prep.existing();
        }
        Session opened = counterOrderSession(orderId);
        if (opened == null || opened.orderId() == null || opened.orderId() != orderId
                || opened.customerId() != null || !order.storeId().equals(opened.storeId())
                || !order.orderCode().equals(opened.orderCode())
                || order.amount().compareTo(opened.amount()) != 0
                || !order.status().equals(opened.status()) || !order.paymentMethod().equals(opened.paymentMethod())
                || opened.expiresAt() == null || !opened.expiresAt().isAfter(Instant.now())) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Thông tin phiên POS đã thay đổi");
        }
        Context latest = context(orderId);
        if (!"PENDING".equals(latest.paymentStatus()) || !order.status().equals(latest.status())
                || !order.paymentMethod().equals(latest.paymentMethod())
                || order.amount().compareTo(latest.amount()) != 0
                || !order.orderCode().equals(latest.orderCode())
                || !opened.expiresAt().equals(latest.expiresAt())) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn POS đã thay đổi trong khi tạo QR");
        }
        // The Order DB claim serializes payment initiation with cashier method
        // changes, including when the two services use separate databases.
        claimCounterPayment(orderId, latest);
        return inTx(() -> {
            lockOrder(orderId);
            lockPosRequest(requestKey);
            var reusedKeys = jdbc.queryForList(
                    "SELECT order_id FROM payment_service.payments WHERE pos_request_key=?", Long.class, requestKey);
            if (reusedKeys.stream().anyMatch(id -> !Objects.equals(id, orderId))) {
                throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Idempotency-Key đã được dùng cho đơn POS khác");
            }
            List<Payment> existing = jdbc.query(
                    "SELECT * FROM payment_service.payments WHERE order_id=? AND live_payment", PAYMENT, orderId);
            if (!existing.isEmpty()) {
                Payment previous = existing.getFirst();
                authorize(previous);
                if (!matchesCounterSession(previous, order, bankAmount, cashAmount)) {
                    throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Yêu cầu chuyển khoản khác với phiên đã tạo");
                }
                return summarize(previous);
            }
            assertCounterEligibleInDb(orderId);
            lockStore(order.storeId());
            Bank bank = requireSingleCounterBank(order.storeId());
            for (int attempt = 0; attempt < 5; attempt++) {
                List<Payment> inserted = jdbc.query("INSERT INTO payment_service.payments("
                        + "order_id,order_code,method,amount,status,expires_at,customer_id,store_id,transfer_content,"
                        + "bank_name,bank_code,account_no,account_name,live_payment,pos_order,counter_cash_amount,pos_actor_id,pos_request_key) "
                        + "VALUES (?,?,'BANK_TRANSFER',?,'PENDING',?,NULL,?,?,?,?,?,?,true,true,?,?,?) "
                        + "ON CONFLICT (transfer_content) WHERE transfer_content IS NOT NULL DO NOTHING RETURNING *", PAYMENT,
                        orderId, order.orderCode(), bankAmount, Timestamp.from(opened.expiresAt()), order.storeId(),
                        TransferReference.create(order.storeId()), bank.bankName(), bank.bankCode(),
                        bank.accountNo(), bank.accountName(), cashAmount, actor.userId(), requestKey);
                if (!inserted.isEmpty()) return summarize(inserted.getFirst());
            }
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Không tạo được mã chuyển khoản duy nhất");
        });
    }

    private CounterPrep prepareCounterSession(long orderId, Context order, BigDecimal cashAmount,
            BigDecimal bankAmount, UUID requestKey) {
        lockOrder(orderId);
        // Serialize the same key even when misused for two different orders.
        lockPosRequest(requestKey);
        var reusedKeys = jdbc.queryForList(
                "SELECT order_id FROM payment_service.payments WHERE pos_request_key=?", Long.class, requestKey);
        if (reusedKeys.stream().anyMatch(id -> !Objects.equals(id, orderId))) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Idempotency-Key đã được dùng cho đơn POS khác");
        }
        List<Payment> existing = jdbc.query(
                "SELECT * FROM payment_service.payments WHERE order_id=? AND live_payment", PAYMENT, orderId);
        if (!existing.isEmpty()) {
            Payment previous = existing.getFirst();
            authorize(previous);
            boolean expiredUnfunded = previous.posOrder()
                    && "PENDING".equals(previous.status())
                    && previous.received().signum() == 0
                    && previous.expiresAt() != null
                    && !previous.expiresAt().isAfter(Instant.now());
            if (expiredUnfunded) {
                jdbc.update("UPDATE payment_service.payments SET live_payment=false,status='EXPIRED',closed_reason='EXPIRED',version=version+1 WHERE id=?",
                        previous.id());
            } else {
                if (!matchesCounterSession(previous, order, bankAmount, cashAmount)) {
                    throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Yêu cầu chuyển khoản khác với phiên đã tạo");
                }
                return new CounterPrep(summarize(previous), null);
            }
        }
        if (!configured || !counterEnabled) {
            throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE, "SePay POS chưa được bật hoặc cấu hình");
        }
        if (!"PENDING".equals(order.paymentStatus())
                || !Set.of("CONFIRMED", "PREPARING", "READY", "SHIPPING").contains(order.status())) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn POS không còn chờ thanh toán");
        }
        assertCounterEligibleInDb(orderId);
        lockStore(order.storeId());
        return new CounterPrep(null, requireSingleCounterBank(order.storeId()));
    }

    private boolean matchesCounterSession(Payment previous, Context order, BigDecimal bankAmount, BigDecimal cashAmount) {
        return previous.posOrder()
                && previous.orderCode().equals(order.orderCode())
                && previous.storeId() == order.storeId()
                && previous.customerId() == null
                && previous.amount().compareTo(bankAmount) == 0
                && previous.counterCashAmount().compareTo(cashAmount) == 0;
    }

    private void assertCounterEligibleInDb(long orderId) {
        if (!jdbc.queryForList("SELECT order_id FROM payment_service.order_snapshots "
                    + "WHERE order_id=? AND status='CANCELLED'", Long.class, orderId).isEmpty()
                || !jdbc.queryForList("SELECT id FROM payment_service.payments WHERE order_id=? "
                    + "AND (live_payment OR received_amount > 0 OR status IN ('PAID','COLLECTED','REFUNDED'))", Long.class, orderId).isEmpty()
                || !jdbc.queryForList("SELECT id FROM payment_service.collections WHERE order_id=? "
                    + "AND status IN ('PENDING','ACCEPTED')", java.util.UUID.class, orderId).isEmpty()
                || !jdbc.queryForList("SELECT id FROM payment_service.counter_payment_receipts WHERE order_id=? "
                    + "AND status<>'VOIDED'", Long.class, orderId).isEmpty()) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT, "Đơn đã có thao tác thu tiền hoặc phiên chuyển khoản");
        }
    }

    private Bank requireSingleCounterBank(long storeId) {
        var banks = jdbc.query("SELECT account.* FROM payment_service.store_bank_accounts assignment "
                + "JOIN payment_service.bank_accounts_config account ON account.id=assignment.bank_account_id "
                + "WHERE assignment.store_id=? AND account.is_active AND account.bank_code IS NOT NULL "
                + "AND account.account_no IS NOT NULL AND account.account_name IS NOT NULL "
                + "ORDER BY account.id FOR SHARE OF account",
                (row, index) -> new Bank(row.getString("bank_name"), row.getString("bank_code"),
                    row.getString("account_no"), row.getString("account_name")), storeId);
        if (banks.size() != 1 || banks.getFirst().bankCode().isBlank()
                || banks.getFirst().accountNo().isBlank() || banks.getFirst().accountName().isBlank()) {
            throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE, "Chi nhánh chưa có một tài khoản nhận SePay hợp lệ");
        }
        return banks.getFirst();
    }

    private Session counterOrderSession(long orderId) {
        var instances = discovery.getInstances("cart-order-service");
        if (instances.isEmpty()) throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        try {
            return client.post().uri(instances.getFirst().getUri().resolve(
                            "/api/orders/" + orderId + "/counter-payment-session"))
                    .headers(headers -> headers.setBearerAuth(orderCredential.token()))
                    .retrieve().body(Session.class);
        } catch (RestClientResponseException failure) {
            throw new ApiException(failure.getStatusCode().is4xxClientError()
                ? ErrorCode.fromStatus(failure.getStatusCode().value()) : ErrorCode.DEPENDENCY_UNAVAILABLE);
        } catch (RestClientException failure) {
            throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        }
    }

    @Transactional(readOnly = true)
    public Summary get(long orderId) {
        var live = jdbc.query("SELECT * FROM payment_service.payments WHERE order_id=? AND live_payment", PAYMENT, orderId);
        if (live.isEmpty()) {
            Context order = context(orderId);
            var rows = jdbc.queryForList("SELECT * FROM payment_service.payments WHERE order_id=? ORDER BY id DESC", orderId);
            if (rows.isEmpty()) throw new ApiException(ErrorCode.RESOURCE_NOT_FOUND);
            if (rows.size() != 1) throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
            var legacy = rows.getFirst();
            if (!order.orderCode().equals(legacy.get("order_code")) || order.amount().compareTo((BigDecimal) legacy.get("amount")) != 0) throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
            Timestamp expires = (Timestamp) legacy.get("expires_at");
            BigDecimal received = (BigDecimal) legacy.get("received_amount");
            return new Summary(legacy.get("id").toString(), orderId, order.orderCode(), legacy.get("status").toString(),
                    expires == null ? null : expires.toInstant(), null, null, order.amount().toPlainString(), received.toPlainString(),
                    order.amount().subtract(received).max(BigDecimal.ZERO).toPlainString(), received.subtract(order.amount()).max(BigDecimal.ZERO).toPlainString(), false, false,
                    "COLLECTED".equals(legacy.get("status")) ? null : "LEGACY_REVIEW");
        }
        Payment payment = live.getFirst();
        authorize(payment);
        return summarize(payment);
    }

    private void authorize(Payment payment) {
        CurrentActor actor = CurrentActor.require();
        if (actor.role() == Role.ADMIN || actor.role() == Role.CUSTOMER && actor.userId().equals(payment.customerId())
                || (actor.role() == Role.STAFF || actor.role() == Role.STORE_MANAGER) && actor.storeId() != null && actor.storeId() == payment.storeId()) return;
        throw new AccessDeniedException("Access denied");
    }

    private Session orderSession(long orderId, boolean open) {
        var instances = discovery.getInstances("cart-order-service");
        if (instances.isEmpty()) throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        var token = (JwtAuthenticationToken) SecurityContextHolder.getContext().getAuthentication();
        try {
            return client.method(open ? org.springframework.http.HttpMethod.POST : org.springframework.http.HttpMethod.GET)
                    .uri(instances.getFirst().getUri().resolve("/api/orders/" + orderId + "/payment-session"))
                    .headers(headers -> headers.setBearerAuth(token.getToken().getTokenValue())).retrieve().body(Session.class);
        } catch (RestClientResponseException failure) {
            throw new ApiException(failure.getStatusCode().is4xxClientError() ? ErrorCode.fromStatus(failure.getStatusCode().value()) : ErrorCode.DEPENDENCY_UNAVAILABLE);
        } catch (RestClientException failure) { throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE); }
    }

    public Context context(long orderId) {
        var instances = discovery.getInstances("cart-order-service");
        if (instances.isEmpty()) throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        var token = (JwtAuthenticationToken) SecurityContextHolder.getContext().getAuthentication();
        try {
            var request = client.get()
                    .uri(instances.getFirst().getUri().resolve("/api/orders/" + orderId + "/payment-context"))
                    .headers(headers -> headers.setBearerAuth(token.getToken().getTokenValue()));
            Context result = request.retrieve().body(Context.class);
            if (result == null || result.orderId() != orderId || result.storeId() == null
                    || result.customerId() == null && !"COUNTER".equals(result.orderSource())
                    || result.version() == null || result.amount() == null) throw new ApiException(ErrorCode.UPSTREAM_ERROR);
            return result;
        } catch (RestClientResponseException failure) {
            throw new ApiException(failure.getStatusCode().is4xxClientError() ? ErrorCode.fromStatus(failure.getStatusCode().value()) : ErrorCode.DEPENDENCY_UNAVAILABLE);
        } catch (RestClientException failure) { throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE); }
    }

    private record CounterPaymentClaimRequest(Long storeId, String orderCode, String paymentMethod,
            BigDecimal totalAmount) {}

    /** Must be called before committing any POS payment/collection to payment-service. */
    public void claimCounterPayment(long orderId, Context order) {
        if (!"COUNTER".equals(order.orderSource())) {
            throw new ApiException(ErrorCode.RESOURCE_CONFLICT);
        }
        var instances = discovery.getInstances("cart-order-service");
        if (instances.isEmpty()) throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        try {
            client.post().uri(instances.getFirst().getUri().resolve(
                            "/api/orders/" + orderId + "/counter-payment-claim"))
                    .headers(headers -> headers.setBearerAuth(orderCredential.token()))
                    .contentType(MediaType.APPLICATION_JSON)
                    .body(new CounterPaymentClaimRequest(order.storeId(), order.orderCode(),
                            order.paymentMethod(), order.amount()))
                    .retrieve().toBodilessEntity();
        } catch (RestClientResponseException failure) {
            throw new ApiException(failure.getStatusCode().is4xxClientError()
                    ? ErrorCode.fromStatus(failure.getStatusCode().value())
                    : ErrorCode.DEPENDENCY_UNAVAILABLE);
        } catch (RestClientException failure) {
            throw new ApiException(ErrorCode.DEPENDENCY_UNAVAILABLE);
        }
    }

    @Transactional
    public void reconcile(long paymentId) {
        Long orderId = jdbc.queryForObject("SELECT order_id FROM payment_service.payments WHERE id=?", Long.class, paymentId);
        lockOrder(orderId);
        Payment payment = jdbc.query(
                "SELECT * FROM payment_service.payments "
                        + "WHERE id=? AND (live_payment OR (pos_order AND closed_reason='EXPIRED' AND NOT live_payment)) FOR UPDATE",
                PAYMENT, paymentId)
                .stream().findFirst().orElse(null);
        if (payment == null) return;
        boolean closed = !payment.livePayment() || payment.closedReason() != null
                || !Set.of("PAID","COLLECTED").contains(payment.status()) && !payment.expiresAt().isAfter(Instant.now());
        int allocated = jdbc.update("UPDATE payment_service.bank_transactions SET payment_id=?,store_id=?,matched_order_code=?,status=?,reason=? "
                + "WHERE candidate_payment_id=? AND payment_id IS NULL AND collection_id IS NULL AND transfer_direction='in' AND status='PENDING_RECONCILIATION' AND webhook_fingerprint IS NOT NULL AND conflict_count=0",
                payment.id(), payment.storeId(), payment.orderCode(), closed ? "LATE_RECEIPT" : "MATCHED", closed ? "ORDER_CLOSED" : "ALLOCATED",
                payment.id());
        BigDecimal received = jdbc.queryForObject("SELECT coalesce(sum(amount),0) FROM payment_service.bank_transactions WHERE payment_id=? AND transfer_direction='in' AND (conflict_count=0 OR conflict_reviewed)", BigDecimal.class, paymentId);
        if (allocated != 0 || received.compareTo(payment.received()) != 0) jdbc.update("UPDATE payment_service.payments SET received_amount=? WHERE id=?", received, paymentId);
        linkCollection(payment.orderId());
        boolean collectionPending = !jdbc.queryForList("SELECT id FROM payment_service.collections WHERE order_id=? AND status IN ('PENDING','ACCEPTED')",
                UUID.class, payment.orderId()).isEmpty();
        if (!closed && !collectionPending && !payment.proposed() && received.compareTo(payment.amount()) >= 0 && "PENDING".equals(payment.status())) {
            jdbc.update("UPDATE payment_service.payments SET receipt_proposed=true WHERE id=?", paymentId);
            var payload = mapper.createObjectNode().put("paymentId", paymentId).put("orderId", payment.orderId())
                    .put("orderCode", payment.orderCode()).put("storeId", payment.storeId())
                    .put("amount", payment.amount()).put("receivedAmount", received).put("expiresAt", payment.expiresAt().toString());
            if (payment.posOrder()) {
                payload.put("orderSource", "COUNTER").put("cashAmount", payment.counterCashAmount())
                        .put("totalAmount", payment.amount().add(payment.counterCashAmount()));
            } else {
                payload.put("customerId", payment.customerId());
            }
            enqueue("payment.received", payment.orderId(), payload);
        }
    }

    @Transactional
    public void orderEvent(DomainEvent event) {
        if (!"cart-order-service".equals(event.sourceService())) throw new IllegalArgumentException("Unexpected order event source");
        var payload = event.payload();
        long orderId = payload.path("orderId").asLong();
        if (orderId <= 0) throw new IllegalArgumentException("Invalid order event");
        lockOrder(orderId);
        if (jdbc.update("INSERT INTO payment_service.processed_events(event_id) VALUES (?) ON CONFLICT DO NOTHING", event.eventId()) == 0) return;
        List<Payment> matches = jdbc.query("SELECT * FROM payment_service.payments WHERE order_id=? AND live_payment FOR UPDATE", PAYMENT, orderId);
        if ("order.cancelled".equals(event.eventType())) {
            jdbc.update("INSERT INTO payment_service.order_snapshots(order_id,status,updated_at) VALUES (?,'CANCELLED',?) "
                    + "ON CONFLICT(order_id) DO UPDATE SET status='CANCELLED',updated_at=EXCLUDED.updated_at", orderId, Timestamp.from(event.occurredAt()));
            if (!matches.isEmpty()) {
                boolean alreadyPaidOnOrder = Set.of("PAID", "COLLECTED", "REFUNDED").contains(payload.path("paymentStatus").asText());
                String reason = payload.path("paymentExpired").asBoolean(false) ? "EXPIRED" : "CANCELLED";
                if (!alreadyPaidOnOrder) {
                    jdbc.update("UPDATE payment_service.payments SET closed_reason=?,status=CASE WHEN status IN ('PAID','COLLECTED','REFUNDED') THEN status ELSE ? END WHERE id=?",
                            reason, reason, matches.getFirst().id());
                    if (!matches.getFirst().posOrder() && "PENDING".equals(matches.getFirst().status())) {
                        failed(matches.getFirst(), reason);
                    }
                }
            }
            return;
        }
        if (!"order.payment-resolved".equals(event.eventType()) || matches.size() != 1) throw new IllegalArgumentException("Payment decision target missing");
        Payment payment = matches.getFirst();
        String decision = payload.path("decision").asText();
        boolean matchingRecipient = payment.posOrder()
                ? "COUNTER".equals(payload.path("orderSource").asText())
                    && (payload.path("customerId").isMissingNode() || payload.path("customerId").isNull())
                : payload.path("customerId").isIntegralNumber()
                    && payment.customerId() != null && payment.customerId().equals(payload.path("customerId").asLong());
        if (!Set.of("ACCEPTED", "EXPIRED", "CANCELLED", "SUPERSEDED").contains(decision) || payload.path("paymentId").asLong() != payment.id()
                || !matchingRecipient || payload.path("storeId").asLong() != payment.storeId()
                || !payment.orderCode().equals(payload.path("orderCode").asText()) || !payment.proposed()) {
            throw new IllegalArgumentException("Payment decision mismatch");
        }
        if ("ACCEPTED".equals(decision)) {
            if (jdbc.update("UPDATE payment_service.payments SET status='PAID',paid_at=now(),closed_reason=NULL WHERE id=? AND paid_at IS NULL AND status IN ('PENDING','CANCELLED') AND status<>'REFUNDED'", payment.id()) > 0) {
                BigDecimal excess = payment.received().subtract(payment.amount()).max(BigDecimal.ZERO);
                var notification = mapper.createObjectNode().put("paymentId", payment.id()).put("orderId", orderId)
                        .put("orderCode", payment.orderCode()).put("storeId", payment.storeId())
                        .put("amount", payment.amount().add(payment.counterCashAmount()))
                        .put("totalAmount", payment.amount().add(payment.counterCashAmount()))
                        .put("receivedAmount", payment.received())
                        .put("excessAmount", excess)
                        .put("reconciliationStatus", "RECONCILED")
                        .put("status", payment.counterCashAmount().signum() > 0 ? "COLLECTED" : "PAID");
                if (payment.posOrder()) {
                    notification.put("orderSource", "COUNTER").put("bankAmount", payment.amount())
                            .put("cashAmount", payment.counterCashAmount());
                } else {
                    notification.put("customerId", payment.customerId());
                }
                notification.put("paymentMethod", payment.counterCashAmount().signum() > 0 ? "MIXED" : "BANK_TRANSFER")
                        .put("outcome", "CONFIRMED");
                enqueue("payment.confirmed", orderId, notification);
            }
        } else {
            if ("SUPERSEDED".equals(decision)) jdbc.update("UPDATE payment_service.payments SET status='COLLECTED' WHERE id=? AND paid_at IS NULL AND status<>'REFUNDED'",payment.id());
            else if (!"COLLECTED".equals(payment.status()) && jdbc.update("UPDATE payment_service.payments SET status=?,closed_reason=? WHERE id=? AND paid_at IS NULL AND status<>'REFUNDED'",decision,decision,payment.id())>0
                    && !payment.posOrder()) failed(payment,decision);
        }
    }

    private void failed(Payment payment, String reason) {
        if (jdbc.update("UPDATE payment_service.payments SET failed_event_sent=true WHERE id=? AND NOT failed_event_sent AND paid_at IS NULL", payment.id()) == 0) return;
        enqueue("payment.failed", payment.orderId(), mapper.createObjectNode().put("paymentId", payment.id()).put("orderId", payment.orderId())
                .put("orderCode", payment.orderCode()).put("customerId", payment.customerId()).put("storeId", payment.storeId())
                .put("amount", payment.amount()).put("reason", reason).put("outcome", "FAILED").put("orderDecisionFinal", true));
    }

    void linkCollection(long orderId) {
        var collections=jdbc.queryForList("SELECT * FROM payment_service.collections WHERE order_id=? AND status='ACCEPTED' AND transfer_amount>0 FOR UPDATE",orderId);
        if(collections.size()!=1)return;
        var collection=collections.getFirst();
        if(jdbc.queryForObject("SELECT count(*) FROM payment_service.bank_transactions WHERE collection_id=?",Long.class,collection.get("id"))!=0L)return;
        var receipts=jdbc.queryForList("SELECT receipt.* FROM payment_service.bank_transactions receipt JOIN payment_service.payments payment ON payment.id=receipt.payment_id "
                + "WHERE payment.order_id=? AND receipt.collection_id IS NULL AND receipt.conflict_count=0 AND receipt.transfer_direction='in' "
                + "AND receipt.candidate_payment_id=receipt.payment_id AND receipt.reason='ALLOCATED' FOR UPDATE OF receipt",orderId);
        if(receipts.size()!=1)return;
        var receipt=receipts.getFirst();
        String gateway=TransferReference.normalize((String)receipt.get("bank_gateway"));
        if (gateway.isEmpty() || !(gateway.equals(TransferReference.normalize((String)collection.get("bank_name")))
                || gateway.equals(TransferReference.normalize((String)collection.get("bank_code"))))) return;
        if(!java.util.Objects.equals(collection.get("account_no"),receipt.get("bank_account")) || collection.get("account_no")==null
                || ((BigDecimal)collection.get("transfer_amount")).compareTo((BigDecimal)receipt.get("amount"))!=0)return;
        jdbc.update("UPDATE payment_service.bank_transactions SET collection_id=?,reason='COLLECTION_EVIDENCE' WHERE id=?",collection.get("id"),receipt.get("id"));
        jdbc.update("UPDATE payment_service.counter_payment_receipts SET bank_tx_id=?,bank_amount_reconciled=?,status='RECONCILED',"
                + "discrepancy_amount=0,version=version+1,updated_at=now() WHERE collection_id=? AND status='PENDING_RECONCILIATION' AND bank_tx_id IS NULL",
                receipt.get("bank_tx_id"), receipt.get("amount"), collection.get("id"));
        jdbc.update("UPDATE payment_service.collections SET version=version+1 WHERE id=?",collection.get("id"));
        BigDecimal cashAmt = collection.get("cash_amount") instanceof BigDecimal c ? c : BigDecimal.ZERO;
        BigDecimal transferAmt = (BigDecimal) receipt.get("amount");
        var reconciledEvent = mapper.createObjectNode()
                .put("orderId", orderId)
                .put("orderCode", String.valueOf(collection.get("order_code")))
                .put("storeId", ((Number) collection.get("store_id")).longValue())
                .put("amount", cashAmt.add(transferAmt))
                .put("totalAmount", cashAmt.add(transferAmt))
                .put("cashAmount", cashAmt)
                .put("bankAmount", transferAmt)
                .put("reconciliationStatus", "RECONCILED")
                .put("reconciled", true)
                .put("paymentMethod", cashAmt.signum() > 0 ? "MIXED" : "BANK_TRANSFER")
                .put("outcome", "RECONCILED");
        if (collection.get("customer_id") instanceof Number cid) {
            reconciledEvent.put("customerId", cid.longValue());
        }
        enqueue("payment.confirmed", orderId, reconciledEvent);
    }

    private void lockOrder(long orderId) { jdbc.queryForObject("SELECT pg_advisory_xact_lock(hashtextextended(?,0))", Object.class, "payment-order:" + orderId); }
    private void lockStore(long storeId) { jdbc.queryForObject("SELECT pg_advisory_xact_lock(hashtextextended(?,0))", Object.class, "payment-store:" + storeId); }
    private void lockPosRequest(UUID requestKey) { jdbc.queryForObject("SELECT pg_advisory_xact_lock(hashtextextended(?,0))", Object.class, "payment-pos-request:" + requestKey); }

    public void enqueue(String topic, long orderId, com.fasterxml.jackson.databind.node.ObjectNode payload) {
        String eventId = UUID.randomUUID().toString();
        String correlation = MDC.get("correlationId");
        if (correlation == null || !correlation.matches("[A-Za-z0-9._-]{1,128}")) correlation = eventId;
        String json = events.toJson(new DomainEvent(eventId, correlation, topic, "payment-service", Instant.now(), payload));
        jdbc.update("INSERT INTO payment_service.payment_outbox(event_id,order_id,topic,payload,live_dispatch) VALUES (?,?,?,?::jsonb,true)", eventId, orderId, topic, json);
    }

    private Summary summarize(Payment payment) {
        boolean collection = !jdbc.queryForList("SELECT id FROM payment_service.collections WHERE order_id=? AND status IN ('PENDING','ACCEPTED')", UUID.class, payment.orderId()).isEmpty();
        BigDecimal missing = payment.amount().subtract(payment.received()).max(BigDecimal.ZERO);
        BigDecimal excess = payment.received().subtract(payment.amount()).max(BigDecimal.ZERO);
        String status = "PENDING".equals(payment.status()) && !payment.expiresAt().isAfter(Instant.now()) ? "EXPIRED" : payment.status();
        return new Summary(Long.toString(payment.id()), payment.orderId(), payment.orderCode(), status, payment.expiresAt(), payment.reference(),
                payment.bank(), payment.amount().toPlainString(), payment.received().toPlainString(), missing.toPlainString(), excess.toPlainString(),
                payment.proposed() && "PENDING".equals(status) && payment.closedReason() == null,
                configured && (!payment.posOrder() || counterEnabled) && !collection && "PENDING".equals(status)
                    && payment.closedReason() == null && missing.signum() > 0, payment.closedReason());
    }
}
