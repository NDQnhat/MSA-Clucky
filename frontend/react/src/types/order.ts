import type { BackendRefund, MerchantPaymentStatus } from "../lib/api";

export type AdminOrderStatus =
  | "PENDING_PAYMENT"
  | "CONFIRMED"
  | "PREPARING"
  | "READY"
  | "SHIPPING"
  | "COMPLETED"
  | "DELIVERY_FAILED"
  | "CANCELLED";

export type AdminPaymentMethod = "COD" | "BANK_TRANSFER" | "SPLIT";
export type AdminPaymentStatus = "PENDING" | "PAID" | "FAILED" | "COLLECTED" | "REFUNDED" | "UNKNOWN";

export interface AdminOrderItem {
  id: string;
  itemName: string;
  quantity: number;
  unitPrice: number;
  options?: string;
  lineTotal: number;
  image?: string;
  note?: string;
}

export interface AdminOrder {
  id: string;
  orderCode: string;
  queueNumber?: number;
  customerName: string;
  customerPhone: string;
  storeId: string;
  storeName: string;
  orderType: "DELIVERY" | "PICKUP";
  diningOption?: "DINE_IN" | "TAKE_AWAY";
  orderSource?: "WEB" | "COUNTER";
  deliveryAddress?: string;
  status: AdminOrderStatus;
  paymentMethod: AdminPaymentMethod;
  paymentStatus: AdminPaymentStatus;
  merchantPaymentStatus?: MerchantPaymentStatus | null;
  items: AdminOrderItem[];
  subtotal: number;
  discount: number;
  shippingFee: number;
  total: number;
  note?: string;
  time: string;
  createdAt: string;
  hasRefundRequest?: boolean;
  refundRequestId?: number;
  refundReason?: string;
  refundAmount?: number;
  refundStatus?: "PENDING" | "APPROVED" | "REJECTED" | "REFUNDED" | "PROCESSING" | "WAITING_BANK_DETAILS";
  refundData?: BackendRefund;
  updatedAt?: string;
  version?: number;
  timeline?: {
    status: AdminOrderStatus;
    title: string;
    description: string;
    time: string;
    actor?: string;
  }[];
}
