export interface SepaySessionLike {
  status?: string | null;
  expiresAt?: string | null;
  receivedAmount?: string | number | null;
}

export interface RefundEligibilityOrder {
  status: string;
  orderType?: string;
  paymentMethod?: string;
  paymentStatus?: string;
  hasRefundRequest?: boolean;
  refundStatus?: string;
  timeline?: ReadonlyArray<{ status: string }>;
}

const PREPARED_OR_LATER_STATUSES = new Set(['PREPARING', 'READY', 'SHIPPING', 'COMPLETED']);

/**
 * Cash rounding aligned with CounterPaymentService HALF_UP 1,000 VND rule.
 * Positive amounts strictly below 500 VND stay unrounded instead of rounding to 0.
 */
export function roundCashTotal(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  if (amount < 500) return Math.round(amount);
  return Math.round(amount / 1000) * 1000;
}

/**
 * Default split cash portion rounded to nearest 1,000 VND and clamped to [1000, total - 1000]
 * when total >= 2,000 VND so both cash and bank remainders are positive.
 */
export function initialSplitCash(total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  if (total >= 2000) {
    const roundedHalf = Math.round(total / 2 / 1000) * 1000;
    return Math.min(total - 1000, Math.max(1000, roundedHalf));
  }
  return Math.floor(total / 2);
}

export function isSepaySessionExpired(
  session: SepaySessionLike | null | undefined,
  nowMs: number,
): boolean {
  if (!session) return false;
  if (session.status === 'EXPIRED') return true;
  if (session.status === 'PENDING' && session.expiresAt) {
    const expiresMs = Date.parse(session.expiresAt);
    return Number.isFinite(expiresMs) && expiresMs <= nowMs;
  }
  return false;
}

export function canReopenCounterSepay(params: {
  orderSource?: string;
  paymentStatus?: string;
  session: SepaySessionLike | null | undefined;
  nowMs: number;
}): boolean {
  const { orderSource, paymentStatus, session, nowMs } = params;
  return (
    orderSource === 'COUNTER' &&
    paymentStatus === 'PENDING' &&
    Boolean(session) &&
    Number(session?.receivedAmount) === 0 &&
    isSepaySessionExpired(session, nowMs)
  );
}

export function isSafeHttpUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Mirrors backend RefundRequestService eligibility rules for showing the
 * manager/admin "Create refund request" action.
 */
export function canCreateOrderRefundRequest(
  order: RefundEligibilityOrder,
  isStaff: boolean,
): boolean {
  if (isStaff) return false;
  if (order.hasRefundRequest) return false;
  if (order.refundStatus && order.refundStatus !== 'REJECTED') return false;
  if (order.paymentStatus !== 'PAID') return false;

  if (
    order.status === 'DELIVERY_FAILED' &&
    order.orderType === 'DELIVERY' &&
    order.paymentMethod === 'BANK_TRANSFER'
  ) {
    return true;
  }

  if (
    order.status === 'CANCELLED' &&
    (order.paymentMethod === 'BANK_TRANSFER' || order.paymentMethod === 'SPLIT')
  ) {
    const reachedPreparation = Boolean(
      order.timeline?.some((entry) => PREPARED_OR_LATER_STATUSES.has(entry.status)),
    );
    return !reachedPreparation;
  }

  return false;
}

export function isComboCategoryLike(category: {
  name?: string | null;
  nameI18n?: { vi?: string | null; en?: string | null } | null;
  slug?: string | null;
  categoryType?: string | null;
}): boolean {
  if (category.categoryType?.toUpperCase() === 'COMBO') return true;
  const candidates = [
    category.slug,
    category.name,
    category.nameI18n?.vi,
    category.nameI18n?.en,
  ];
  return candidates.some((value) =>
    typeof value === 'string' && /\bcombos?\b/i.test(value.trim()),
  );
}

export function classifyPosProductCategory(product: {
  categoryId?: number | null;
  categoryType?: string | null;
  categoryNameNormalized?: string;
  nameNormalized?: string;
}): 'CHICKEN' | 'BURGER_RICE' | 'COMBO' | 'DESSERT_DRINK' | 'OTHER' {
  const typeUpper = product.categoryType?.toUpperCase();
  if (typeUpper === 'COMBO') return 'COMBO';
  if (typeUpper === 'BURGER_RICE') return 'BURGER_RICE';
  if (typeUpper === 'DESSERT_DRINK') return 'DESSERT_DRINK';
  if (typeUpper === 'CHICKEN') return 'CHICKEN';

  if (product.categoryId === 2) return 'BURGER_RICE';
  if (product.categoryId === 4 || product.categoryId === 5) return 'DESSERT_DRINK';
  if (product.categoryId === 1) return 'CHICKEN';

  const catText = product.categoryNameNormalized ?? '';
  if (/\bcombos?\b/.test(catText)) return 'COMBO';
  if (/\b(burger|com|rice)\b/.test(catText)) return 'BURGER_RICE';
  if (/\b(nuoc|do uong|drink|drinks|beverage|trang mieng|dessert|mon phu|side|sides|snack|snacks|khoai tay|fries|kem|ice cream|tra|tea)\b/.test(catText)) {
    return 'DESSERT_DRINK';
  }
  if (/\b(ga|chicken)\b/.test(catText)) return 'CHICKEN';

  const nameText = product.nameNormalized ?? '';
  if (/\bcombos?\b/.test(nameText)) return 'COMBO';
  if (/\b(burger|com|rice)\b/.test(nameText)) return 'BURGER_RICE';
  if (/\b(nuoc|do uong|drink|drinks|beverage|trang mieng|dessert|khoai tay|fries|kem|ice cream|tra|tea)\b/.test(nameText)) {
    return 'DESSERT_DRINK';
  }
  if (/\b(ga|chicken)\b/.test(nameText)) return 'CHICKEN';

  return 'OTHER';
}
