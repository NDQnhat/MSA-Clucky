import assert from "node:assert/strict";
import test from "node:test";
import { canRequestRefund } from "../lib/refund.ts";
import { isSafeHttpUrl, sanitizeRedirect, withRedirect } from "../lib/url-safety.ts";
import { toCartPayload } from "../lib/cart.ts";

test("isSafeHttpUrl allows only http/https absolute URLs", () => {
  assert.equal(isSafeHttpUrl("https://cdn.example.com/proof.png"), "https://cdn.example.com/proof.png");
  assert.equal(isSafeHttpUrl("http://localhost:8080/a.png"), "http://localhost:8080/a.png");
  assert.equal(isSafeHttpUrl("javascript:alert(1)"), null);
  assert.equal(isSafeHttpUrl("data:text/html,<script>x</script>"), null);
  assert.equal(isSafeHttpUrl("//evil.example.com/a.png"), null);
  assert.equal(isSafeHttpUrl(""), null);
  assert.equal(isSafeHttpUrl(null), null);
});

test("sanitizeRedirect and withRedirect preserve only safe relative paths", () => {
  assert.equal(sanitizeRedirect("/checkout?storeId=2"), "/checkout?storeId=2");
  assert.equal(sanitizeRedirect("https://evil.com"), "/account");
  assert.equal(sanitizeRedirect("//evil.com"), "/account");
  assert.equal(sanitizeRedirect("/\\evil.com"), "/account");
  assert.equal(withRedirect("/register", "/checkout"), "/register?redirect=%2Fcheckout");
  assert.equal(withRedirect("/login", "https://evil.com"), "/login");
});

test("canRequestRefund mirrors backend RefundRequestService eligibility", () => {
  assert.equal(
    canRequestRefund({
      status: "DELIVERY_FAILED",
      type: "DELIVERY",
      paymentMethod: "BANK_TRANSFER",
      paymentStatus: "PAID",
    }),
    true,
  );
  assert.equal(
    canRequestRefund({
      status: "DELIVERY_FAILED",
      type: "DELIVERY",
      paymentMethod: "BANK_TRANSFER",
      paymentStatus: "PENDING",
    }),
    false,
  );
  assert.equal(
    canRequestRefund({
      status: "DELIVERY_FAILED",
      type: "PICKUP",
      paymentMethod: "BANK_TRANSFER",
      paymentStatus: "PAID",
    }),
    false,
  );
  assert.equal(
    canRequestRefund({
      status: "CANCELLED",
      type: "DELIVERY",
      paymentMethod: "SPLIT",
      paymentStatus: "PENDING",
      timeline: [{ status: "PENDING_PAYMENT" }],
    }),
    true,
  );
  assert.equal(
    canRequestRefund({
      status: "CANCELLED",
      type: "DELIVERY",
      paymentMethod: "BANK_TRANSFER",
      paymentStatus: "PAID",
      timeline: [{ status: "PREPARING" }],
    }),
    false,
  );
  assert.equal(
    canRequestRefund(
      {
        status: "CANCELLED",
        type: "DELIVERY",
        paymentMethod: "BANK_TRANSFER",
        paymentStatus: "PAID",
      },
      "REJECTED",
    ),
    true,
  );
  assert.equal(
    canRequestRefund(
      {
        status: "CANCELLED",
        type: "DELIVERY",
        paymentMethod: "BANK_TRANSFER",
        paymentStatus: "PAID",
      },
      "APPROVED",
    ),
    false,
  );
});

test("toCartPayload preserves storeId for branch isolation", () => {
  const payload = toCartPayload({
    id: "prod-1",
    productId: 10,
    itemType: "PRODUCT",
    name: "Crispy Chicken",
    unitPrice: 45000,
    quantity: 2,
    storeId: 3,
    optionIds: [1],
    toppingIds: [2],
  });
  assert.equal(payload.storeId, 3);
  assert.equal(payload.productId, 10);
  assert.equal(payload.quantity, 2);
});
