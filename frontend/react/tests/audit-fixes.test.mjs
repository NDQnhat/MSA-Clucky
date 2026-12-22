import test from 'node:test';
import assert from 'node:assert/strict';
import {
  roundCashTotal,
  initialSplitCash,
  isSepaySessionExpired,
  canReopenCounterSepay,
  isSafeHttpUrl,
  canCreateOrderRefundRequest,
  isComboCategoryLike,
  classifyPosProductCategory,
} from '../src/lib/counter-payment-utils.ts';

test('roundCashTotal follows HALF_UP 1,000 VND rule and preserves positive sub-500 amounts', () => {
  assert.equal(roundCashTotal(0), 0);
  assert.equal(roundCashTotal(-5000), 0);
  assert.equal(roundCashTotal(Number.NaN), 0);
  assert.equal(roundCashTotal(300), 300);
  assert.equal(roundCashTotal(499.4), 499);
  assert.equal(roundCashTotal(500), 1000);
  assert.equal(roundCashTotal(1499), 1000);
  assert.equal(roundCashTotal(1500), 2000);
  assert.equal(roundCashTotal(45500), 46000);
  assert.equal(roundCashTotal(45400), 45000);
});

test('initialSplitCash splits total cleanly with positive cash and bank remainders', () => {
  assert.equal(initialSplitCash(0), 0);
  assert.equal(initialSplitCash(-1000), 0);
  assert.equal(initialSplitCash(Number.POSITIVE_INFINITY), 0);
  assert.equal(initialSplitCash(1500), 750);
  assert.equal(initialSplitCash(2000), 1000);
  assert.equal(initialSplitCash(3000), 2000);
  assert.equal(initialSplitCash(50000), 25000);
  assert.equal(initialSplitCash(101000), 51000);
  const split = initialSplitCash(2500);
  assert.ok(split >= 1000 && split <= 1500);
});

test('isSepaySessionExpired detects explicit EXPIRED status and past PENDING expiresAt', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  assert.equal(isSepaySessionExpired(null, now), false);
  assert.equal(isSepaySessionExpired(undefined, now), false);
  assert.equal(isSepaySessionExpired({ status: 'EXPIRED' }, now), true);
  assert.equal(
    isSepaySessionExpired({ status: 'PENDING', expiresAt: '2026-12-22T12:00:00Z' }, now),
    true,
  );
  assert.equal(
    isSepaySessionExpired({ status: 'PENDING', expiresAt: '2026-12-22T11:59:59Z' }, now),
    true,
  );
  assert.equal(
    isSepaySessionExpired({ status: 'PENDING', expiresAt: '2026-12-22T12:00:01Z' }, now),
    false,
  );
  assert.equal(
    isSepaySessionExpired({ status: 'PAID', expiresAt: '2026-12-22T11:00:00Z' }, now),
    false,
  );
});

test('canReopenCounterSepay allows reopen only for unpaid expired COUNTER orders with zero received', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const expiredZero = { status: 'EXPIRED', receivedAmount: 0 };

  assert.equal(
    canReopenCounterSepay({
      orderSource: 'COUNTER',
      paymentStatus: 'PENDING',
      session: expiredZero,
      nowMs: now,
    }),
    true,
  );
  assert.equal(
    canReopenCounterSepay({
      orderSource: 'WEB',
      paymentStatus: 'PENDING',
      session: expiredZero,
      nowMs: now,
    }),
    false,
  );
  assert.equal(
    canReopenCounterSepay({
      orderSource: 'COUNTER',
      paymentStatus: 'PAID',
      session: expiredZero,
      nowMs: now,
    }),
    false,
  );
  assert.equal(
    canReopenCounterSepay({
      orderSource: 'COUNTER',
      paymentStatus: 'PENDING',
      session: { status: 'EXPIRED', receivedAmount: 10000 },
      nowMs: now,
    }),
    false,
  );
  assert.equal(
    canReopenCounterSepay({
      orderSource: 'COUNTER',
      paymentStatus: 'PENDING',
      session: { status: 'PENDING', receivedAmount: 0, expiresAt: '2026-12-22T12:05:00Z' },
      nowMs: now,
    }),
    false,
  );
});

test('isSafeHttpUrl accepts only trimmed http/https URLs', () => {
  assert.equal(isSafeHttpUrl('https://clucky.vn/terms'), true);
  assert.equal(isSafeHttpUrl('  http://example.com/a?b=1  '), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl('data:text/html,<h1>hi</h1>'), false);
  assert.equal(isSafeHttpUrl('ftp://example.com/file'), false);
  assert.equal(isSafeHttpUrl('not a url'), false);
  assert.equal(isSafeHttpUrl('   '), false);
  assert.equal(isSafeHttpUrl(null), false);
});

test('canCreateOrderRefundRequest enforces role, payment, status, and timeline rules', () => {
  assert.equal(
    canCreateOrderRefundRequest(
      {
        status: 'DELIVERY_FAILED',
        orderType: 'DELIVERY',
        paymentMethod: 'BANK_TRANSFER',
        paymentStatus: 'PAID',
      },
      false,
    ),
    true,
  );
  assert.equal(
    canCreateOrderRefundRequest(
      {
        status: 'DELIVERY_FAILED',
        orderType: 'DELIVERY',
        paymentMethod: 'BANK_TRANSFER',
        paymentStatus: 'PAID',
      },
      true,
    ),
    false,
  );
  assert.equal(
    canCreateOrderRefundRequest(
      {
        status: 'CANCELLED',
        paymentMethod: 'SPLIT',
        paymentStatus: 'PAID',
        timeline: [{ status: 'PENDING_PAYMENT' }, { status: 'CONFIRMED' }],
      },
      false,
    ),
    true,
  );
  assert.equal(
    canCreateOrderRefundRequest(
      {
        status: 'CANCELLED',
        paymentMethod: 'BANK_TRANSFER',
        paymentStatus: 'PAID',
        timeline: [{ status: 'CONFIRMED' }, { status: 'PREPARING' }],
      },
      false,
    ),
    false,
  );
  assert.equal(
    canCreateOrderRefundRequest(
      {
        status: 'CANCELLED',
        paymentMethod: 'BANK_TRANSFER',
        paymentStatus: 'PAID',
        refundStatus: 'REJECTED',
      },
      false,
    ),
    true,
  );
  assert.equal(
    canCreateOrderRefundRequest(
      {
        status: 'CANCELLED',
        paymentMethod: 'BANK_TRANSFER',
        paymentStatus: 'PAID',
        hasRefundRequest: true,
      },
      false,
    ),
    false,
  );
});

test('isComboCategoryLike detects combos by type, slug, name, or bilingual names', () => {
  assert.equal(isComboCategoryLike({ categoryType: 'COMBO', name: 'Ưu đãi' }), true);
  assert.equal(isComboCategoryLike({ slug: 'family-combos', name: 'Gói gia đình' }), true);
  assert.equal(isComboCategoryLike({ name: 'Combo Tiết Kiệm' }), true);
  assert.equal(isComboCategoryLike({ name: 'Đồ ăn', nameI18n: { en: 'Value Combo' } }), true);
  assert.equal(isComboCategoryLike({ name: 'Gà rán', nameI18n: { vi: 'Gà rán', en: 'Fried Chicken' } }), false);
});

test('classifyPosProductCategory classifies known categories and returns OTHER when unmatched', () => {
  assert.equal(classifyPosProductCategory({ categoryType: 'COMBO' }), 'COMBO');
  assert.equal(classifyPosProductCategory({ categoryId: 1 }), 'CHICKEN');
  assert.equal(classifyPosProductCategory({ categoryId: 2 }), 'BURGER_RICE');
  assert.equal(classifyPosProductCategory({ categoryId: 4 }), 'DESSERT_DRINK');
  assert.equal(classifyPosProductCategory({ categoryId: 99, categoryNameNormalized: 'tra sua' }), 'DESSERT_DRINK');
  assert.equal(classifyPosProductCategory({ categoryId: 99, nameNormalized: 'burger bo' }), 'BURGER_RICE');
  assert.equal(classifyPosProductCategory({ categoryId: 99, nameNormalized: 'ga ran cay' }), 'CHICKEN');
  assert.equal(classifyPosProductCategory({ categoryId: 99, nameNormalized: 'phomai que' }), 'OTHER');
});
