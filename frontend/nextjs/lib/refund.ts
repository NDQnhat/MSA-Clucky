/**
 * Client-side refund eligibility matching cart-order-service RefundRequestService.java.
 * Final eligibility and refundable balance are always enforced on the backend.
 */
export interface RefundEligibilityOrder {
  status: string;
  type: string;
  paymentMethod: string;
  paymentStatus: string;
  collectionMethod?: string | null;
  refundStatus?: string | null;
  timeline?: ReadonlyArray<{ status: string }>;
}

const POST_PREPARATION_STATUSES = new Set([
  "PREPARING",
  "READY",
  "SHIPPING",
  "COMPLETED",
]);

export function canRequestRefund(
  order: RefundEligibilityOrder | null | undefined,
  activeRefundStatus?: string | null,
): boolean {
  if (!order) return false;
  const currentRefundStatus = activeRefundStatus || order.refundStatus || null;
  if (currentRefundStatus && currentRefundStatus !== "REJECTED") {
    return false;
  }

  if (order.status === "DELIVERY_FAILED") {
    return (
      order.type === "DELIVERY" &&
      order.paymentMethod === "BANK_TRANSFER" &&
      order.paymentStatus === "PAID"
    );
  }

  if (order.status === "CANCELLED") {
    const allowedMethod =
      order.paymentMethod === "BANK_TRANSFER" || order.paymentMethod === "SPLIT";
    const allowedCollection =
      order.collectionMethod == null ||
      order.collectionMethod === "BANK_TRANSFER" ||
      order.collectionMethod === "MIXED";
    const reachedPreparing = (order.timeline ?? []).some((entry) =>
      POST_PREPARATION_STATUSES.has(entry.status),
    );
    return (
      allowedMethod &&
      allowedCollection &&
      !reachedPreparing &&
      order.paymentStatus !== "REFUNDED"
    );
  }

  return false;
}
