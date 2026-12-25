import axios, { AxiosError } from 'axios';
import { signIn, endSession, loadSession, refreshSession, expireSession, isSessionExpired, getSessionState, type SessionUser } from './session';
import { getBrowserLocale, getErrorMessage as resolveError, getTranslator } from '../i18n/core';
import type { LocalizedText } from './bilingual';
import type { StoreStatus } from '../types/store';
import type {
  AdminVoucher,
  BannerPayload,
  CreatePrintBatchPayload,
  PromoBanner,
  VoucherPayload,
  VoucherPrintBatch,
  VoucherPrintQuota,
} from '../types/promotion';

export interface ProductOptionGroup {
  id: string;
  name: string;
  nameI18n?: LocalizedText;
  required: boolean;
  choices: { id: string; name: string; nameI18n?: LocalizedText; priceAdjustment: number }[];
}

export interface ProductTopping {
  id: string;
  name: string;
  nameI18n?: LocalizedText;
  price: number;
}

export interface Product {
  version?: number;
  imagePublicId?: string | null;
  id: number;
  slug: string;
  name: string;
  nameI18n?: LocalizedText;
  categoryId: number;
  categoryName: string;
  categoryNameI18n?: LocalizedText;
  description: string;
  descriptionI18n?: LocalizedText;
  basePrice: number;
  imageUrl?: string | null;
  kcal?: number | null;
  spicyLevel?: number | null;
  isActive: boolean;
  tags?: string[];
  isAvailable?: boolean | null;
  isSoldOut?: boolean | null;
  isBestSeller?: boolean | null;
  rating?: number | null;
  reviewCount?: number | null;
  options?: ProductOptionGroup[];
  toppings?: ProductTopping[];
}

export interface Combo {
  version?: number;
  imagePublicId?: string | null;
  id: number;
  name: string;
  nameI18n?: LocalizedText;
  slug: string;
  description: string;
  descriptionI18n?: LocalizedText;
  comboPrice: number;
  imageUrl?: string | null;
  startAt?: string | null;
  endAt?: string | null;
  isActive: boolean;
  items: { id?: number; productId: number; productName: string; productNameI18n?: LocalizedText; quantity: number; optionId?: number | null }[];
}

export interface Store {
  deliveryRadiusKm?: number | null;
  version?: number;
  accountReadiness?: 'UNPROVISIONED' | 'PENDING' | 'PROVISIONED' | 'READY';
  recoveryEmail?: string;
  latitude?: number | null;
  longitude?: number | null;
  id: number;
  name: string;
  nameI18n?: LocalizedText;
  address: string;
  district?: string | null;
  districtI18n?: LocalizedText | null;
  city?: string | null;
  cityI18n?: LocalizedText | null;
  phone: string;
  openTime: string;
  closeTime: string;
  status: StoreStatus;
  deliveryArea?: string | null;
  deliveryAreaI18n?: LocalizedText | null;
  managerId?: number;
  managerName?: string;
  isOpenNow?: boolean;
  lowStockThreshold?: number;
}

export interface InventoryItem {
  version: number;
  availabilityVersion: number;
  storeId: number;
  productId: number;
  productName: string;
  productNameI18n?: LocalizedText;
  categoryName: string;
  categoryNameI18n?: LocalizedText;
  imageUrl?: string | null;
  quantityAvailable: number;
  lowStockThreshold: number;
  isSoldOut: boolean;
  basePrice?: number;
  storePrice?: number | null;
  effectivePrice?: number;
  updatedAt?: string | null;
  updatedBy?: string | null;
}

export interface CatalogCategory {
  version?: number;
  id: number;
  name: string;
  nameI18n?: LocalizedText;
  imageUrl?: string;
  sortOrder: number;
  isActive: boolean;
}

/**
 * Axios client for the Clucky staff/admin app.
 * All requests go through the API Gateway (`VITE_API_URL`, same-origin when empty).
 */
export const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL ?? '',
  headers: { 'Content-Type': 'application/json' },
  withCredentials: true,
  timeout: 15000,
});

api.interceptors.request.use((config) => {
  config.headers.delete('Authorization');
  config.headers['X-Clucky-Client'] = 'admin';
  const scoped = config as typeof config & { sessionRevision?: number };
  scoped.sessionRevision ??= getSessionState().revision;
  config.headers['Accept-Language'] = getBrowserLocale();
  return config;
});

// Branch management endpoints live under /api/auth, but require the admin
// session cookie. Treat them like authenticated business APIs when refreshing
// an expired access cookie; public login/OTP endpoints must never be retried.
function isPublicAuthEndpoint(path: string | undefined) {
  return !path || (path.startsWith('/api/auth/') &&
    path !== '/api/auth/sessions' &&
    !path.startsWith('/api/auth/sessions/') &&
    !path.startsWith('/api/auth/branch/accounts/') &&
    !path.startsWith('/api/auth/branch/stores/') &&
    path !== '/api/auth/branch/management/finish' &&
    !path.startsWith('/api/auth/branch/change-password/'));
}

api.interceptors.response.use(response => {
  const config = response.config as typeof response.config & { sessionRevision?: number };
  if (config.sessionRevision !== getSessionState().revision) throw new axios.CanceledError('Session changed');
  return response;
}, async (error: AxiosError) => {
  const config = error.config as (NonNullable<AxiosError['config']> & { retried?: boolean; sessionRevision?: number }) | undefined;
  const authFailure = { status: error.response?.status, code: (error.response?.data as { code?: string } | undefined)?.code };
  // A 403 may mean a real store/role denial OR a session cookie rejected by
  // the gateway. Probe the identity session once instead of guessing or
  // immediately signing out a legitimate branch user.
  const forbidden = authFailure.status === 403 && !isSessionExpired(authFailure);
  if ((!isSessionExpired(authFailure) && !forbidden) || !config || isPublicAuthEndpoint(config.url)) throw error;
  if (config.sessionRevision !== getSessionState().revision) throw new axios.CanceledError('Session changed');
  if (forbidden) {
    if (config.retried) throw error;
    config.retried = true;
    const userId = getSessionState().user?.userId;
    const currentUser = await loadSession(true);
    if (!currentUser || (userId && userId !== currentUser.userId)) throw error;
    config.sessionRevision = getSessionState().revision;
    // Exactly one retry. Persistent business 403 remains a denial, never a
    // reason to clear an otherwise valid authenticated session.
    return api.request(config);
  }
  if (config.retried) {
    expireSession();
    throw error;
  }
  config.retried = true;
  const userId = getSessionState().user?.userId;
  const user = await refreshSession();
  if (userId && userId !== user.userId) throw error;
  config.sessionRevision = getSessionState().revision;
  return api.request(config);
});

export function getErrorMessage(err: unknown, _fallback?: string): string {
  return resolveError(err);
}

/* ---------- Auth ---------- */
export interface LoginPayload { email: string; password: string }
export interface ForgotPasswordPayload { email: string }
export interface ResetPasswordPayload { email: string; otp: string; newPassword: string }
export type AuthTokens = SessionUser;

export const authApi = {
  login: (body: LoginPayload) => signIn<AuthTokens>('/api/auth/login', body),
  session: loadSession,
  refresh: refreshSession,
  logout: () => endSession(),
  forgotPassword: (body: ForgotPasswordPayload) => api.post('/api/auth/forgot-password', body).then((r) => r.data),
  resetPassword: (body: ResetPasswordPayload) => endSession('/api/auth/reset-password', body),
};

/* ---------- Admin users ---------- */
export interface AdminUser {
  id: number;
  fullName: string;
  email: string;
  phone?: string;
  role: 'ADMIN' | 'STORE_MANAGER' | 'STAFF' | 'CUSTOMER' | 'SHIPPER';
  storeId?: number;
  storeName?: string;
  status: 'ACTIVE' | 'LOCKED';
}

export const usersApi = {
  list: (
    params?: { role?: string; storeId?: number; keyword?: string; page?: number; size?: number },
    signal?: AbortSignal
  ) =>
    api
      .get<AdminUser[]>('/api/users', { params, signal })
      .then((r) => r.data),
  assignStore: (id: number, storeId: number, signal?: AbortSignal) =>
    api
      .put(`/api/users/${id}/assign-store`, { storeId }, { signal })
      .then((r) => r.data),
  lock: (id: number, signal?: AbortSignal) =>
    api.put(`/api/users/${id}/lock`, undefined, { signal }).then((r) => r.data),
  unlock: (id: number, signal?: AbortSignal) =>
    api
      .put(`/api/users/${id}/unlock`, undefined, { signal })
      .then((r) => r.data),
};

/* ---------- Orders (cart-order-service) ---------- */
export interface BackendOrderItem {
  id: number;
  itemType: 'PRODUCT' | 'COMBO';
  productId?: number;
  comboId?: number;
  itemName: string;
  itemNameI18n?: LocalizedText;
  unitPrice: number;
  quantity: number;
  optionsSnapshot?: unknown;
  toppingsSnapshot?: unknown;
  note?: string;
  lineTotal: number;
}

export interface BackendOrder {
  id: number;
  orderCode: string;
  customerId?: number | null;
  storeId: number;
  storeName?: string;
  type: 'DELIVERY' | 'PICKUP';
  status: string;
  paymentMethod?: string;
  collectionMethod?: 'NO_PAYMENT' | 'CASH' | 'BANK_TRANSFER' | 'MIXED' | 'UNVERIFIED' | null;
  paymentStatus?: 'PENDING' | 'PAID' | 'COLLECTED' | 'REFUNDED';
  merchantPaymentStatus?: MerchantPaymentStatus | null;
  subtotal: number;
  discountAmount: number;
  pointsUsed: number;
  pointsAmount: number;
  shippingFee: number;
  totalAmount: number;
  voucherCode?: string;
  receiverName: string;
  receiverPhone: string;
  deliveryAddress?: string;
  note?: string;
  createdAt: string;
  updatedAt: string;
  items?: BackendOrderItem[];
  timeline?: Array<{
    id: number;
    fromStatus?: string;
    toStatus: string;
    changedBy?: number;
    changedRole?: string;
    reason?: string;
    createdAt: string;
  }>;
  orderSource?: 'WEB' | 'COUNTER';
  diningOption?: 'DINE_IN' | 'TAKE_AWAY';
  queueNumber?: number;
  version?: number;
}

export type ShipmentSimulationTracking = {
  orderId: number;
  shipmentId?: number;
  storeId?: number;
  status: string;
  phase?: string | null;
  deliveryMode?: 'LIVE' | 'MOCK' | string | null;
  simulationMode?: string | null;
  version?: number;
  serverNow?: string;
  attemptNumber?: number;
  maxAttempts?: number;
  assignedAt?: string | null;
  arrivedStoreAt?: string | null;
  pickedUpAt?: string | null;
  riderArrivalDueAt?: string | null;
  deliveryStartedAt?: string | null;
  deliveryDueAt?: string | null;
  completedAt?: string | null;
  failedAt?: string | null;
  returnedAt?: string | null;
  routeGeometry?: { type: 'LineString'; coordinates: [number, number][] } | null;
  routeIsFallback?: boolean;
  proof?: { kind?: string; capturedAt?: string; imageDataUrl?: string; imageUrl?: string; distanceMeters?: number | null } | null;
  failureCode?: string | null;
  failureNote?: string | null;
  resolution?: string | null;
  customerName?: string | null;
  phone?: string | null;
  address?: string | null;
  storeLocation?: { lat: number; lng: number } | null;
  customerLocation?: { lat: number; lng: number } | null;
  driver?: {
    userId: number;
    storeId: number;
    fullName: string;
    phone?: string | null;
    vehicleType?: string | null;
    vehiclePlate?: string | null;
  } | null;
  currentLocation?: {
    lat: number;
    lng: number;
    heading?: number | null;
    speedMps?: number | null;
    accuracyM?: number | null;
    updatedAt?: string;
    stale?: boolean;
  } | null;
  codSettlement?: CodSettlementItem | null;
  codAmount?: number | null;
  fee?: number | null;
  advanceAmount?: number | null;
  paymentMethod?: string | null;
  simulatedCollectionConfirmed?: boolean;
  originalPaymentStatus?: string | null;
  merchantPaymentStatus?: string | null;
  customerCollectionStatus?: string | null;
};

export interface DriverProfileItem {
  userId: number;
  storeId: number;
  fullName: string;
  phone?: string | null;
  vehicleType?: string | null;
  vehiclePlate?: string | null;
  onlineStatus: 'OFFLINE' | 'AVAILABLE' | 'BUSY' | string;
  maxConcurrentOrders: number;
  activeOrderCount: number;
  lastSeenAt?: string | null;
  currentLocation?: {
    lat: number;
    lng: number;
    heading?: number | null;
    updatedAt?: string;
    stale?: boolean;
  } | null;
}

export interface CodSettlementItem {
  id: number;
  orderId: number;
  shipmentId: number;
  storeId: number;
  shipperId: number;
  shipperName: string;
  expectedAmount: number;
  collectedAmount: number;
  remittedAmount?: number | null;
  varianceAmount?: number | null;
  status: 'COLLECTED_BY_RIDER' | 'REMITTED_TO_STORE' | 'DISCREPANCY' | string;
  note?: string | null;
  collectedAt: string;
  remittedAt?: string | null;
  verifiedBy?: number | null;
}

export interface CodSettlementSummary {
  totalPendingAmount: number;
  totalRemittedAmount: number;
  pendingCount: number;
  items: CodSettlementItem[];
}

function simulationOperationKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `shipping-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

type ShipmentAttemptMutation = { note?: string; attemptNumber?: number; version?: number };

export const liveShippingApi = {
  tracking: (orderId: string | number, signal?: AbortSignal) =>
    api.get<ShipmentSimulationTracking>(`/api/shipping/shipments/${orderId}/tracking`, { signal }).then(r => r.data),
  assign: (orderId: string | number, payload: { shipperId: number; version?: number }) =>
    api.post(`/api/shipping/shipments/${orderId}/assign`, payload, {
      headers: { 'Idempotency-Key': simulationOperationKey() },
    }).then(r => r.data),
  returnToStore: (orderId: string | number, payload: ShipmentAttemptMutation) =>
    api.post<ShipmentSimulationTracking>(`/api/shipping/shipments/${orderId}/return`, payload, {
      headers: { 'Idempotency-Key': simulationOperationKey() },
    }).then(r => r.data),
  retry: (orderId: string | number, payload: ShipmentAttemptMutation) =>
    api.post<ShipmentSimulationTracking>(`/api/shipping/shipments/${orderId}/retry`, payload, {
      headers: { 'Idempotency-Key': simulationOperationKey() },
    }).then(r => r.data),
  close: (orderId: string | number, payload: ShipmentAttemptMutation) =>
    api.post<ShipmentSimulationTracking>(`/api/shipping/shipments/${orderId}/close`, payload, {
      headers: { 'Idempotency-Key': simulationOperationKey() },
    }).then(r => r.data),
  branchDrivers: (storeId?: number) =>
    api.get<{ storeId: number | null; drivers: DriverProfileItem[] }>('/api/shipping/drivers/branch', {
      params: storeId ? { storeId } : undefined,
    }).then(r => r.data),
  codSettlements: (params?: { storeId?: number; status?: string }) =>
    api.get<CodSettlementSummary>('/api/shipping/cod-settlements', { params }).then(r => r.data),
  remitCod: (orderId: string | number, payload: { remittedAmount: number; note?: string }) =>
    api.post<CodSettlementItem>(`/api/shipping/cod-settlements/${orderId}/remit`, payload, {
      headers: { 'Idempotency-Key': simulationOperationKey() },
    }).then(r => r.data),
};

export const shipperAdminApi = {
  list: (params?: { storeId?: number; keyword?: string }) =>
    api.get<Array<{ id: number; fullName: string; email: string; phone?: string | null; role: string; storeId: number; status: string }>>('/api/users', {
      params: { role: 'SHIPPER', ...params, size: 200 },
    }).then(r => r.data),
  create: (payload: { fullName: string; email: string; phone: string; password: string; storeId?: number }) =>
    api.post('/api/users/shippers', payload).then(r => r.data),
  setStatus: (id: number, payload: { locked: boolean; reason?: string }) =>
    api.put(`/api/users/shippers/${id}/status`, payload).then(r => r.data),
  resetPassword: (id: number, newPassword: string) =>
    api.put(`/api/users/shippers/${id}/reset-password`, { newPassword }).then(r => r.data),
};

export const shipmentSimulationApi = {
  tracking: liveShippingApi.tracking,
  fail: (orderId: string | number, payload: { reasonCode: string; note?: string; attemptNumber: number; version: number }) =>
    api.post<ShipmentSimulationTracking>(`/api/shipping/shipments/${orderId}/simulation/fail`, payload, {
      headers: { 'Idempotency-Key': simulationOperationKey() },
    }).then(r => r.data),
  returnToStore: liveShippingApi.returnToStore,
  retry: liveShippingApi.retry,
  close: liveShippingApi.close,
};

export interface CounterOrderItemPayload {
  productId?: number;
  comboId?: number;
  quantity: number;
  optionIds?: number[];
  toppingIds?: number[];
  options?: any[];
  note?: string;
}

export interface CreateCounterOrderPayload {
  storeId?: number;
  diningOption?: 'DINE_IN' | 'TAKE_AWAY' | string;
  paymentMethod?: string;
  note?: string;
  items: CounterOrderItemPayload[];
  loyaltySubject?: string;
  loyaltyScanProof?: string;
  pointsUsed?: number;
  voucherCode?: string;
}

export type CounterLoyaltyLookupKind = 'PHONE' | 'EMAIL' | 'LOYALTY_TEXT_CODE';

export interface CounterLoyaltyLookup {
  loyaltySubject: string;
  redeemAllowed: false;
  maskedAccount?: string | null;
}

export interface CounterLoyaltyScan {
  scanProof: string;
  expiresAt: string;
  loyaltySubject: string;
  redeemAllowed: true;
}

export interface CounterOrderPreview {
  draftHash: string;
  subtotal: number;
  voucherDiscount: number;
  tierDiscount: number;
  pointsUsed: number;
  pointsAmount: number;
  pointsToEarn: number;
  availablePoints: number;
  maxRedeemablePoints: number;
  totalAmount: number;
  redeemAllowed: boolean;
  voucherValid: boolean;
  voucherMessage?: string | null;
}

export const counterLoyaltyApi = {
  lookup: (data: { kind: CounterLoyaltyLookupKind; value: string; storeId: number }, signal?: AbortSignal) =>
    api.post<CounterLoyaltyLookup>('/api/loyalty/counter/lookup', data, { signal }).then(r => r.data),
  scan: (data: { qrToken: string; storeId: number; draftHash: string }, signal?: AbortSignal) =>
    api.post<CounterLoyaltyScan>('/api/loyalty/counter/loyalty/scan', data, { signal }).then(r => r.data),
};

export interface PageResponse<T> {
  content: T[];
  page: number;
  size: number;
  totalElements: number;
  totalPages: number;
}

export type MerchantPaymentStatus = 'PAID_SIMULATED' | 'ADVANCE_RETURNED';

export const ordersApi = {
  counterDraftHash: (payload: CreateCounterOrderPayload, signal?: AbortSignal) =>
    api.post<{ draftHash: string }>('/api/orders/counter/draft-hash', payload, { signal }).then(r => r.data),
  previewCounterOrder: (payload: CreateCounterOrderPayload, signal?: AbortSignal) =>
    api.post<CounterOrderPreview>('/api/orders/counter/preview', payload, { signal }).then(r => r.data),
  list: (
    params?: { storeId?: number; status?: string; date?: string; queueNumber?: number; page?: number; size?: number },
    signal?: AbortSignal
  ) =>
    api
      .get<any>('/api/orders', { params, signal })
      .then((r) => {
        if (r.data && Array.isArray(r.data.content)) {
          return r.data.content as BackendOrder[];
        }
        if (Array.isArray(r.data)) return r.data as BackendOrder[];
        throw { code: 'UPSTREAM_ERROR' };
      }),
  getById: (id: string | number, signal?: AbortSignal) =>
    api.get<BackendOrder>(`/api/orders/${id}`, { signal }).then((r) => r.data),
  getDashboardSummary: (storeId?: number, signal?: AbortSignal) =>
    api
      .get<{
        todayOrderCount: number;
        activeKitchenCount: number;
        todayCancelledCount: number;
        openRefundRequestCount: number;
        recentOrders: BackendOrder[];
      }>('/api/orders/dashboard-summary', {
        params: storeId ? { storeId } : undefined,
        signal,
      })
      .then((r) => r.data),
  changeCounterPaymentMethod: (id: string | number, paymentMethod: 'CASH' | 'BANK_TRANSFER' | 'SPLIT', version?: number) =>
    api.put<BackendOrder>(`/api/orders/${id}/counter/payment-method`, { paymentMethod, version }).then((r) => r.data),
  createCounterOrder: (
    payload: CreateCounterOrderPayload,
    idempotencyKey: string,
    signal?: AbortSignal
  ) => {
    if (!idempotencyKey.trim()) throw new Error('Idempotency-Key is required');
    return api
      .post<BackendOrder>('/api/orders/counter', payload, {
        headers: { 'Idempotency-Key': idempotencyKey },
        signal,
      })
      .then((r) => r.data);
  },
  updateStatus: (
    id: string | number,
    statusOrPayload:
      | string
      | { status: string; note?: string; version?: number; paymentStatus?: string },
    reason?: string | AbortSignal,
    paymentStatus?: string,
    signal?: AbortSignal
  ) => {
    let payload: { status: string; note?: string; version?: number; paymentStatus?: string };
    let sig: AbortSignal | undefined = signal;
    if (typeof statusOrPayload === 'object' && statusOrPayload !== null) {
      payload = statusOrPayload;
      if (reason && typeof reason === 'object' && 'aborted' in reason) {
        sig = reason as AbortSignal;
      }
    } else {
      payload = {
        status: statusOrPayload,
        note: typeof reason === 'string' ? reason : undefined,
        paymentStatus,
      };
    }
    return api
      .put<BackendOrder>(`/api/orders/${id}/status`, payload, { signal: sig })
      .then((r) => r.data);
  },
  cancel: (id: string | number, reason: string, signal?: AbortSignal) =>
    api
      .put<BackendOrder>(`/api/orders/${id}/cancel`, { reason }, { signal })
      .then((r) => r.data),
};

/* ---------- Refunds ---------- */
export interface BackendRefundAttempt {
  createdBy?: number;
  id: number;
  refundRequestId: number;
  attemptNumber: number;
  attemptId: string;
  bankName?: string;
  bankBin?: string;
  bankAccountNo?: string;
  accountNumber?: string;
  bankAccountName?: string;
  accountHolderName?: string;
  amount: number;
  status: string;
  failureReason?: string;
  evidencePublicId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BackendRefund {
  paymentOperation?: 'RESERVE' | 'CONFIRM' | 'RELEASE' | null;
  paymentError?: string | null;
  id: number;
  orderId: number;
  orderCode?: string;
  storeId?: number;
  customerId?: number;
  amount: number;
  reason: string;
  status: 'PENDING' | 'APPROVED' | 'PROCESSING' | 'WAITING_BANK_DETAILS' | 'REFUNDED' | 'REJECTED';
  reviewedBy?: number;
  reviewedAt?: string;
  reviewNote?: string;
  bankName?: string;
  bankBin?: string;
  bankAccountNo?: string;
  accountNumber?: string;
  bankAccountName?: string;
  accountHolderName?: string;
  bankDetailsVersion?: number;
  attemptCount?: number;
  currentAttemptId?: string;
  evidencePublicId?: string;
  confirmedAt?: string;
  confirmedBy?: number;
  createdAt?: string;
  updatedAt?: string;
  attempts?: BackendRefundAttempt[];
}

export const refundsApi = {
  create: (
    data: { orderId: number; reason: string; bankBin: string; bankName?: string; bankAccountNo: string; bankAccountName: string },
    signal?: AbortSignal
  ) =>
    api.post<BackendRefund>('/api/refund-requests', data, { signal }).then((r) => r.data),
  list: (
    params?: { storeId?: number; status?: string; page?: number; size?: number },
    signal?: AbortSignal
  ) =>
    api
      .get<any>('/api/refund-requests', { params, signal })
      .then((r) => {
        if (r.data && Array.isArray(r.data.content)) {
          return r.data.content as BackendRefund[];
        }
        if (Array.isArray(r.data)) return r.data as BackendRefund[];
        throw { code: 'UPSTREAM_ERROR' };
      }),
  getById: (id: string | number, signal?: AbortSignal) =>
    api.get<BackendRefund>(`/api/refund-requests/${id}`, { signal }).then((r) => r.data),
  get: (id: string | number, signal?: AbortSignal) =>
    api.get<BackendRefund>(`/api/refund-requests/${id}`, { signal }).then((r) => r.data),
  review: (
    id: string | number,
    action: 'APPROVE' | 'REJECT',
    note?: string,
    signal?: AbortSignal
  ) => {
    const endpoint = action === 'APPROVE' ? 'approve' : 'reject';
    return api
      .put<BackendRefund>(
        `/api/refund-requests/${id}/${endpoint}`,
        { reason: note, note: note },
        { signal }
      )
      .then((r) => r.data);
  },
  claimProcessing: (id: string | number, signal?: AbortSignal) =>
    api.put<BackendRefund>(`/api/refund-requests/${id}/claim-processing`, {}, { signal }).then((r) => r.data),
  requestBankDetails: (id: string | number, reason: string, transferNotCompleted = false, signal?: AbortSignal) =>
    api.put<BackendRefund>(`/api/refund-requests/${id}/request-bank-details`, { reason, transferNotCompleted }, { signal }).then((r) => r.data),
  updateBankDetails: (
    id: string | number,
    data: { bankBin: string; bankName?: string; bankAccountNo: string; bankAccountName: string; expectedBankDetailsVersion?: number },
    signal?: AbortSignal
  ) =>
    api.put<BackendRefund>(`/api/refund-requests/${id}/bank-details`, {
      bankBin: data.bankBin,
      bankName: data.bankName,
      bankAccountNo: data.bankAccountNo,
      bankAccountName: data.bankAccountName,
      expectedBankDetailsVersion: data.expectedBankDetailsVersion,
    }, { signal }).then((r) => r.data),
  uploadEvidence: (id: string | number, file: File, signal?: AbortSignal) => {
    const formData = new FormData();
    formData.append('file', file);
    return api
      .post<BackendRefund>(`/api/refund-requests/${id}/evidence`, formData, {
        signal,
        headers: { 'Content-Type': 'multipart/form-data' },
      })
      .then((r) => r.data);
  },
  getEvidenceAccess: (id: string | number, signal?: AbortSignal) =>
    api.get<{ accessUrl: string; expiresInSeconds: number }>(`/api/refund-requests/${id}/evidence`, { signal }).then((r) => r.data),
  confirmRefund: (id: string | number, note?: string, signal?: AbortSignal) =>
    api.put<BackendRefund>(`/api/refund-requests/${id}/confirm-refund`, { note }, { signal }).then((r) => r.data),
};

export interface VietQrBank {
  bin: string;
  shortName?: string;
  name?: string;
  logo?: string;
}

export const vietQrApi = {
  banks: (signal?: AbortSignal) =>
    api.get<VietQrBank[]>('/api/payments/banks', { signal }).then((r) => r.data),
};


/* ---------- Promotions & Vouchers ---------- */
export const promotionsApi = {
  listVouchers: (params?: { scope?: string; storeId?: number; status?: string; keyword?: string }, signal?: AbortSignal) =>
    api.get<AdminVoucher[]>('/api/promotions/vouchers', { params, signal }).then((r) => r.data),
  getVoucher: (id: number | string, signal?: AbortSignal) =>
    api.get<AdminVoucher>(`/api/promotions/vouchers/${id}`, { signal }).then((r) => r.data),
  createVoucher: (data: VoucherPayload, signal?: AbortSignal) =>
    api.post<AdminVoucher>('/api/promotions/vouchers', data, { signal }).then((r) => r.data),
  createStoreProposal: (data: VoucherPayload, signal?: AbortSignal) =>
    api.post<AdminVoucher>('/api/promotions/vouchers/store-proposals', data, { signal }).then(response => response.data),
  approveVoucher: (id: number | string, signal?: AbortSignal) =>
    api.put<AdminVoucher>(`/api/promotions/vouchers/${id}/approve`, undefined, { signal }).then(response => response.data),
  rejectVoucher: (id: number | string, reason: string, version: number | undefined, signal?: AbortSignal) =>
    api.put<AdminVoucher>(`/api/promotions/vouchers/${id}/reject`, { reason, version }, { signal }).then(response => response.data),
  updateVoucher: (id: number | string, data: VoucherPayload, signal?: AbortSignal) =>
    api.put<AdminVoucher>(`/api/promotions/vouchers/${id}`, data, { signal }).then((r) => r.data),
  deleteVoucher: (id: number | string, signal?: AbortSignal) =>
    api.delete(`/api/promotions/vouchers/${id}`, { signal }).then((r) => r.data),
  getPrintQuota: (campaignId: number | string, storeId?: number | null, signal?: AbortSignal) =>
    api.get<VoucherPrintQuota>(`/api/promotions/vouchers/${campaignId}/print-quota`, {
      params: storeId ? { storeId } : undefined,
      signal,
    }).then((r) => r.data),
  createPrintBatch: (campaignId: number | string, data: CreatePrintBatchPayload, signal?: AbortSignal) =>
    api.post<VoucherPrintBatch>(`/api/promotions/vouchers/${campaignId}/print-batches`, data, { signal }).then((r) => r.data),
  listPrintBatches: (
    params?: { campaignId?: number; storeId?: number; status?: string; lang?: string },
    signal?: AbortSignal
  ) => api.get<VoucherPrintBatch[]>('/api/promotions/vouchers/print-batches', { params, signal }).then((r) => r.data),
  revokePrintBatch: (batchId: number | string, reason?: string, signal?: AbortSignal) =>
    api.post<VoucherPrintBatch>(`/api/promotions/vouchers/print-batches/${batchId}/revoke`, { reason }, { signal }).then((r) => r.data),
  downloadPrintBatchPdf: async (batchId: number | string, signal?: AbortSignal): Promise<ReportExportResult> => {
    try {
      const response = await api.get<Blob>(`/api/promotions/vouchers/print-batches/${batchId}/pdf`, {
        signal,
        responseType: 'blob',
        timeout: 30000,
      });
      const blob = response.data;
      const headers = response.headers as Record<string, unknown> | undefined;
      const rawContentType = String(headers?.['content-type'] ?? blob?.type ?? '').toLowerCase();
      if (!blob || blob.size === 0) {
        throw { code: 'UPSTREAM_ERROR' };
      }
      if (rawContentType.includes('application/json')) {
        try {
          const parsed = JSON.parse(await blob.text());
          throw { response: { status: response.status, data: parsed } };
        } catch (jsonErr) {
          if ((jsonErr as { response?: unknown })?.response) throw jsonErr;
          throw { code: 'UPSTREAM_ERROR' };
        }
      }
      const filename = parseDownloadFilename(
        headers?.['content-disposition'],
        `clucky-vouchers-batch-${batchId}.pdf`
      );
      return {
        blob,
        filename,
        contentType: rawContentType || 'application/pdf',
      };
    } catch (error) {
      return decodeBlobError(error);
    }
  },
  listBanners: (
    params?: { position?: string; isActive?: boolean; keyword?: string },
    signal?: AbortSignal
  ) => api.get<PromoBanner[]>('/api/promotions/banners/admin', { params, signal }).then((r) => r.data),
  getBanner: (id: number | string, signal?: AbortSignal) =>
    api.get<PromoBanner>(`/api/promotions/banners/${id}`, { signal }).then((r) => r.data),
  createBanner: (
    data: BannerPayload,
    file: File,
    onProgress?: (percent: number) => void,
    signal?: AbortSignal
  ) => {
    const body = new FormData();
    body.append('file', file);
    body.append('data', new Blob([JSON.stringify(data)], { type: 'application/json' }));
    return api
      .post<PromoBanner>('/api/promotions/banners', body, {
        headers: { 'Content-Type': 'multipart/form-data' },
        signal,
        onUploadProgress: (event) => {
          if (event.total) onProgress?.(Math.round((event.loaded / event.total) * 100));
        },
      })
      .then((r) => r.data);
  },
  updateBanner: (id: number | string, data: BannerPayload, signal?: AbortSignal) =>
    api.put<PromoBanner>(`/api/promotions/banners/${id}`, data, { signal }).then((r) => r.data),
  uploadBannerImage: (
    id: number | string,
    expectedVersion: number,
    file: File,
    onProgress?: (percent: number) => void,
    signal?: AbortSignal
  ) => {
    const body = new FormData();
    body.append('file', file);
    return api
      .post<PromoBanner>(`/api/promotions/banners/${id}/image`, body, {
        headers: { 'Content-Type': 'multipart/form-data' },
        params: { expectedVersion },
        signal,
        onUploadProgress: (event) => {
          if (event.total) onProgress?.(Math.round((event.loaded / event.total) * 100));
        },
      })
      .then((r) => r.data);
  },
  deleteBanner: (id: number | string, expectedVersion?: number, signal?: AbortSignal) =>
    api
      .delete(`/api/promotions/banners/${id}`, {
        params: expectedVersion !== undefined ? { expectedVersion } : undefined,
        signal,
      })
      .then((r) => r.data),
};

/* ---------- Catalog & Products ---------- */
export const catalogApi = {
  listProducts: (params?: { storeId?: number; categoryId?: number; keyword?: string; activeOnly?: boolean }, signal?: AbortSignal) =>
    api.get<Product[]>('/api/catalog/products', { params, signal }).then((r) => r.data),
  getProduct: (id: number, storeId?: number) =>
    api.get<Product>(`/api/catalog/products/${id}`, { params: { storeId } }).then((r) => r.data),
  createProduct: (data: Partial<Product>) =>
    api.post<Product>('/api/catalog/products', data).then((r) => r.data),
  updateProduct: (id: number, data: Partial<Product>) =>
    api.put<Product>(`/api/catalog/products/${id}`, data).then((r) => r.data),
  updateProductStatus: (id: number, isActive: boolean) =>
    api.put<Product>(`/api/catalog/products/${id}/status?active=${isActive}`).then((r) => r.data),
  deleteProduct: (id: number) =>
    api.delete(`/api/catalog/products/${id}`).then((r) => r.data),
  uploadProductImage: (id: number, file: File, onProgress?: (percent: number) => void) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post<Product>(`/api/catalog/products/${id}/image`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress: (progressEvent) => {
        if (progressEvent.total && onProgress) {
          const percent = Math.round((progressEvent.loaded * 100) / progressEvent.total);
          onProgress(percent);
        }
      },
    }).then((r) => r.data);
  },
  listCategories: () =>
    api.get<CatalogCategory[]>('/api/catalog/categories').then((r) => r.data),
  listCombos: (activeOnly?: boolean, signal?: AbortSignal, storeId?: number) =>
    api.get<Combo[]>('/api/catalog/combos', { params: { activeOnly, ...(storeId ? { storeId } : {}) }, signal }).then((r) => r.data),
  createCombo: (data: Partial<Combo>) =>
    api.post<Combo>('/api/catalog/combos', data).then((r) => r.data),
  updateCombo: (id: number, data: Partial<Combo>) =>
    api.put<Combo>(`/api/catalog/combos/${id}`, data).then((r) => r.data),
  updateComboStatus: (id: number, isActive: boolean) =>
    api.put<Combo>(`/api/catalog/combos/${id}/status?active=${isActive}`).then((r) => r.data),
  deleteCombo: (id: number) =>
    api.delete(`/api/catalog/combos/${id}`).then((r) => r.data),
  uploadComboImage: (id: number, file: File, onProgress?: (percent: number) => void) => {
    const formData = new FormData();
    formData.append('file', file);
    return api.post<Combo>(`/api/catalog/combos/${id}/image`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress: (progressEvent) => {
        if (progressEvent.total && onProgress) {
          const percent = Math.round((progressEvent.loaded * 100) / progressEvent.total);
          onProgress(percent);
        }
      },
    }).then((r) => r.data);
  },
};

/* ---------- Stores ---------- */
export const storesApi = {
  updateDeliverySettings: (id: number, radiusKm: number | null, version: number) =>
    api.put<Store>(`/api/stores/${id}/delivery-settings`, { radiusKm, version }).then(response => response.data),
  updateLocation: (id: number, point: { latitude: number | null; longitude: number | null }) =>
    api.put<Store>('/api/stores/' + id + '/location', point).then(response => response.data),
  list: (activeOnly?: boolean, signal?: AbortSignal) =>
    api.get<Store[]>('/api/stores', { params: { activeOnly }, signal }).then((r) => r.data),
  get: (id: number) =>
    api.get<Store>(`/api/stores/${id}`).then((r) => r.data),
  create: (data: Partial<Store> | Record<string, unknown>, idempotencyKey: string) =>
    api.post<Store>('/api/stores', data, { headers: { 'Idempotency-Key': idempotencyKey } }).then((r) => r.data),
  update: (id: number, data: Partial<Store> | Record<string, unknown>) =>
    api.put<Store>(`/api/stores/${id}`, data).then((r) => r.data),
  delete: (id: number) =>
    api.delete(`/api/stores/${id}`).then((r) => r.data),
  updateOperation: (id: number, data: { expectedVersion?: number; openTime?: string; closeTime?: string; status?: string; phone?: string; latitude?: number | null; longitude?: number | null; deliveryArea?: string | LocalizedText; lowStockThreshold?: number }) =>
    api.put<Store>(`/api/stores/${id}/operation`, data).then((r) => r.data),
};

/* ---------- Inventory & Availability ---------- */
export interface InventoryAlertItem {
  storeId: number;
  storeName: string;
  storeNameI18n?: LocalizedText | null;
  productId: number;
  productName: string;
  productNameI18n?: LocalizedText | null;
  quantityAvailable: number;
  lowStockThreshold: number;
  isSoldOut: boolean;
}

export interface InventoryAlertSummaryResponse {
  lowStockCount: number;
  outOfStockCount: number;
  alerts: InventoryAlertItem[];
}

export const inventoryApi = {
  getStoreInventory: (storeId: number) =>
    api.get<InventoryItem[]>(`/api/stores/${storeId}/inventory`).then((r) => r.data),
  getAlerts: (storeId?: number, signal?: AbortSignal) =>
    api
      .get<InventoryAlertSummaryResponse>('/api/stores/inventory/alerts', {
        params: storeId ? { storeId } : undefined,
        signal,
      })
      .then((r) => r.data),
  updateInventory: (storeId: number, productId: number, data: { quantityAvailable?: number; isSoldOut?: boolean; expectedVersion?: number }) =>
    api.put<InventoryItem>(`/api/stores/${storeId}/inventory/${productId}`, data).then((r) => r.data),
  updateStoreThreshold: (storeId: number, threshold: number, expectedVersion?: number) =>
    api.put<{ storeId: number; lowStockThreshold: number; threshold: number; version: number }>(`/api/stores/${storeId}/threshold`, { threshold, lowStockThreshold: threshold, expectedVersion }).then((r) => r.data),
  updateAvailability: (storeId: number, productId: number, data: { isAvailable?: boolean; isSoldOut?: boolean; storePrice?: number | null; clearStorePrice?: boolean; expectedVersion?: number }) =>
    api.put(`/api/stores/${storeId}/products/${productId}/availability`, data).then((r) => r.data),
};

/* ---------- Payments (payment-service) ---------- */
export interface BackendBankTransaction {
  id: number;
  bankTxId: string;
  bankAccount: string;
  bank?: string;
  status?: string;
  direction?: string;
  amount: number;
  content: string;
  receivedAt: string;
  matchedOrderCode?: string | null;
}

export interface BackendCounterReceipt {
  id: number;
  receiptCode: string;
  orderId: number;
  orderCode: string;
  queueNumber?: number;
  storeId: number;
  method: 'CASH' | 'BANK_TRANSFER' | 'SPLIT';
  totalDue: number;
  cashAmount: number;
  cashTendered: number;
  cashChange: number;
  roundingDifference: number;
  bankAmountDeclared: number;
  bankAmountReconciled: number;
  bankRefCode?: string;
  bankTxId?: string;
  collectionId?: string;
  collectionStatus: 'PENDING' | 'ACCEPTED' | 'CANCELLED' | 'EXPIRED' | 'SUPERSEDED' | 'STALE_VERSION' | 'LEGACY';
  status: 'PENDING_RECONCILIATION' | 'RECONCILED' | 'DISCREPANCY' | 'VOIDED';
  manualAcceptance: boolean;
  exceptionReason?: string;
  staffId: number;
  staffName: string;
  printCount: number;
  createdAt: string;
}

export interface CounterCollectionPayload {
  orderId: number;
  orderCode: string;
  queueNumber?: number;
  storeId: number;
  totalDue: number;
  method: 'CASH' | 'BANK_TRANSFER' | 'SPLIT' | string;
  cashAmount?: number;
  cashTendered?: number;
  bankAmount?: number;
  bankRefCode?: string;
  manualAcceptance?: boolean;
  exceptionReason?: string;
  staffNotes?: string;
}

/** Payment Service owns the SePay reference and bank account. Only the
 * authenticated SePay webhook may mark this session PAID. */
export interface CounterSepaySession {
  id: string;
  orderId: number;
  orderCode: string;
  status: 'PENDING' | 'PAID' | 'EXPIRED' | 'CANCELLED' | 'PARTIAL' | 'CLOSED' | string;
  expiresAt: string | null;
  reference: string | null;
  bankInfo: { bankName: string; bankCode: string; accountNo: string; accountName: string } | null;
  amount: string;
  receivedAmount: string;
  missingAmount: string;
  excessAmount: string;
  confirmationPending: boolean;
  canTransfer: boolean;
  closedReason: string | null;
  cashAmount?: string | number;
}

export interface ShiftSummaryData {
  storeId: number;
  date: string;
  totalCashCollected: number;
  totalCashChangeGiven: number;
  netCashInDrawer: number;
  totalBankReconciled: number;
  totalBankPending: number;
  totalDiscrepancy: number;
  transactionCount: number;
}

export const paymentsApi = {
  // Authoritative server-created SePay sessions. These routes MUST reject
  // invalid store scope, zero amount, and conflicting split cash values.
  initializeCounterSepay: (orderId: number, cashAmount: number, idempotencyKey: string, signal?: AbortSignal) =>
    api.post<CounterSepaySession>(`/api/payments/${orderId}/counter-bank-transfer`,
      { cashAmount }, { headers: { 'Idempotency-Key': idempotencyKey }, signal }).then(r => r.data),
  readSepay: (orderId: number, signal?: AbortSignal) =>
    api.get<CounterSepaySession>(`/api/payments/${orderId}`, { signal }).then(r => r.data),
  getCodEvidence: (orderId: string | number, signal?: AbortSignal) => api.get<{
    status: 'MISSING' | 'PENDING' | 'APPROVED' | 'REJECTED';
    uploaded_by?: number; reviewed_by?: number; review_reason?: string;
  }>(`/api/payments/${orderId}/operations/cod-evidence`, { signal }).then((r) => r.data),
  getCodEvidenceImage: (orderId: string | number) => api.get<Blob>(
    `/api/payments/${orderId}/operations/cod-evidence/image`, { responseType: 'blob' },
  ).then((r) => r.data),
  uploadCodEvidence: (orderId: string | number, file: File) => {
    const form = new FormData();
    form.append('file', file);
    return api.post(`/api/payments/${orderId}/operations/cod-evidence`, form, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }).then((r) => r.data);
  },
  approveCodEvidence: (orderId: string | number) => api.post(
    `/api/payments/${orderId}/operations/cod-evidence/approve`, {},
  ).then((r) => r.data),
  rejectCodEvidence: (orderId: string | number, reason: string) => api.post(
    `/api/payments/${orderId}/operations/cod-evidence/reject`, { reason },
  ).then((r) => r.data),
  collectCod: async (orderId: string | number) => {
    const { data } = await api.get<{ order: { version: string; amount: number | string; paymentStatus: string } }>(
      `/api/payments/${orderId}/operations`,
    );
    if (data.order.paymentStatus !== 'PENDING') throw new Error(getTranslator(getBrowserLocale())('business:orderdemo.codNotPending'));
    const amount = Number(data.order.amount);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error(getTranslator(getBrowserLocale())('business:orderdemo.invalidOrderTotal'));
    return api.post(
      `/api/payments/${orderId}/operations/collection`,
      { orderVersion: data.order.version, cashAmount: amount, transferAmount: 0,
        cashTendered: amount, cashChange: 0, reason: 'COD collection confirmed' },
      { headers: { 'Idempotency-Key': crypto.randomUUID() } },
    ).then((r) => r.data);
  },
  collectCounter: (
    payload: CounterCollectionPayload,
    idempotencyKey?: string,
    signal?: AbortSignal
  ) => {
    const key =
      idempotencyKey ||
      (typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `pay-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    return api
      .post<BackendCounterReceipt>('/api/payments/counter-collection', payload, {
        headers: { 'Idempotency-Key': key },
        signal,
      })
      .then((r) => r.data);
  },
  voidReceipt: (id: string | number, reason?: string, signal?: AbortSignal) =>
    api
      .post<BackendCounterReceipt>(
        `/api/payments/receipts/${id}/void`,
        reason ? { reason } : {},
        { signal }
      )
      .then((r) => r.data),
  trackPrint: (id: string | number, signal?: AbortSignal) =>
    api
      .post<BackendCounterReceipt>(`/api/payments/receipts/${id}/print`, {}, { signal })
      .then((r) => r.data),
  getShiftSummary: (storeId?: number, date?: string, signal?: AbortSignal) =>
    api
      .get<ShiftSummaryData>('/api/payments/shift-summary', {
        params: { storeId, date },
        signal,
      })
      .then((r) => r.data),
  listBankTransactions: async (storeId?: number, date?: string, signal?: AbortSignal) => {
    const start = date ? new Date(`${date}T00:00:00+07:00`) : null;
    const end = start ? new Date(start.getTime() + 86_400_000) : null;
    type Row = { id: string; transactionId: string; maskedAccount: string; bank?: string; status?: string; direction?: string;
      amount: number; content: string; receivedAt: string; matchedOrderCode?: string | null };
    const rows: Row[] = [];
    for (let page = 0; ; page++) {
      const response = await api.get<{ page: { content: Row[]; totalPages: number } }>(
        '/api/payments/transactions', { params: { storeId, from: start?.toISOString(), to: end?.toISOString(), page, size: 100 }, signal });
      rows.push(...response.data.page.content);
      if (page + 1 >= response.data.page.totalPages || response.data.page.content.length === 0) break;
    }
    return rows.map(row => ({ id: Number(row.id), bankTxId: row.transactionId,
      bankAccount: row.maskedAccount, bank: row.bank, status: row.status, direction: row.direction,
      amount: row.amount, content: row.content,
      receivedAt: row.receivedAt, matchedOrderCode: row.matchedOrderCode }));
  },
  listReceipts: (storeId?: number, signal?: AbortSignal) =>
    api
      .get<BackendCounterReceipt[]>('/api/payments/receipts', {
        params: storeId ? { storeId } : undefined,
        signal,
      })
      .then((r) => r.data),
  getReceiptByOrderCode: (orderCode: string, signal?: AbortSignal) =>
    api
      .get<BackendCounterReceipt>(`/api/payments/receipts/order/${orderCode}`, {
        signal,
      })
      .then((r) => r.data),
};

/* ---------- Reviews ---------- */
export type ReviewStatus = 'VISIBLE' | 'HIDDEN' | 'DELETED';

export interface ReviewReplyDto {
  id: number;
  responderId: number;
  responderRole: string;
  content: string;
  createdAt: string;
}

export interface ReviewDto {
  id: number;
  customerId: number;
  productId: number;
  orderId: number;
  storeId?: number | null;
  rating: number;
  comment: string;
  status: ReviewStatus;
  version: number;
  createdAt: string;
  updatedAt?: string | null;
  deletedAt?: string | null;
  replies: ReviewReplyDto[];
}

export interface ReviewModerationSummaryDto {
  totalReviews: number;
  visibleCount: number;
  averageRating: number;
  unrepliedVisibleCount: number;
  hiddenCount: number;
  deletedCount: number;
}

export interface ModerationReviewListParams {
  storeId?: number;
  status?: ReviewStatus;
  rating?: number;
  productId?: number;
  hasReply?: boolean;
  q?: string;
  page?: number;
  size?: number;
}

export const reviewsApi = {
  listModeration: (params?: ModerationReviewListParams, signal?: AbortSignal) =>
    api.get<PageResponse<ReviewDto>>('/api/reviews/moderation', { params, signal }).then((r) => r.data),
  summaryModeration: (storeId?: number, signal?: AbortSignal) =>
    api
      .get<ReviewModerationSummaryDto>('/api/reviews/moderation/summary', {
        params: storeId ? { storeId } : undefined,
        signal,
      })
      .then((r) => r.data),
  reply: (id: number, content: string, idempotencyKey?: string) =>
    api
      .post<ReviewReplyDto>(
        `/api/reviews/${id}/replies`,
        { content },
        idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : undefined
      )
      .then((r) => r.data),
  hide: (id: number, payload: { reason?: string; version?: number }, idempotencyKey?: string) =>
    api
      .put<ReviewDto>(
        `/api/reviews/${id}/hide`,
        payload,
        idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : undefined
      )
      .then((r) => r.data),
  softDelete: (id: number, payload: { reason?: string; version?: number }, idempotencyKey?: string) =>
    api
      .delete<ReviewDto>(`/api/reviews/${id}/moderation`, {
        data: payload,
        ...(idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : {}),
      })
      .then((r) => r.data),
};

/* ---------- Reports & Dashboard (review-report-service) ---------- */
export interface DailyStoreStatsItem {
  id: number;
  storeId: number;
  statDate: string;
  orderCount: number;
  revenue: number;
  codAmount: number;
  transferAmount: number;
  reconciledTransferAmount?: number;
  pendingReconciliationAmount?: number;
  excessAmount?: number;
  expiredReceiptAmount?: number;
  updatedAt?: string | null;
}

export interface DashboardReportResponse {
  scope: 'CHAIN' | 'STORE' | string;
  storeId: number | null;
  from: string;
  to: string;
  todayRevenue: number;
  todayOrderCount: number;
  todayCodAmount: number;
  todayTransferAmount: number;
  periodRevenue: number;
  periodOrderCount: number;
  todayReconciledTransferAmount?: number;
  todayPendingReconciliationAmount?: number;
  todayExcessAmount?: number;
  todayExpiredReceiptAmount?: number;
  periodCodAmount?: number;
  periodTransferAmount?: number;
  periodReconciledTransferAmount?: number;
  periodPendingReconciliationAmount?: number;
  periodExcessAmount?: number;
  periodExpiredReceiptAmount?: number;
  projectionActive?: boolean;
  revenueEventPolicy?: string;
  lastUpdatedAt?: string | null;
  generatedAt: string;
  previousPeriodRevenue?: number;
  previousPeriodOrderCount?: number;
  periodDiscountAmount?: number;
  periodPointsAmount?: number;
  periodCancelledOrderCount?: number;
  periodCancelledAmount?: number;
  periodDeliveryOrderCount?: number;
  periodPickupOrderCount?: number;
  periodWebOrderCount?: number;
  periodCounterOrderCount?: number;
}

export interface ItemRevenueEntry {
  itemType: 'PRODUCT' | 'COMBO' | string;
  itemRefId: number;
  itemName: string;
  itemNameI18n?: LocalizedText | null;
  quantitySold: number;
  orderCount: number;
  grossRevenue: number;
  allocatedNetRevenue: number;
  revenueSharePct: number;
  storeCount: number;
}

export interface ItemRevenueReportResponse {
  storeId: number | null;
  from: string;
  to: string;
  itemTypeFilter: string;
  sortBy: string;
  totalGrossRevenue: number;
  totalAllocatedNetRevenue: number;
  totalQuantitySold: number;
  totalDistinctItems: number;
  items: ItemRevenueEntry[];
}

export interface StoreItemMetric {
  storeId: number;
  quantitySold: number;
  orderCount: number;
  grossRevenue: number;
  allocatedNetRevenue: number;
  sharePct: number;
}

export interface ItemStoreComparisonResponse {
  itemType: 'PRODUCT' | 'COMBO' | string;
  itemRefId: number;
  itemName: string;
  itemNameI18n?: LocalizedText | null;
  from: string;
  to: string;
  totalQuantitySold: number;
  totalGrossRevenue: number;
  totalAllocatedNetRevenue: number;
  stores: StoreItemMetric[];
}

export interface RevenueReportResponse {
  storeId: number | null;
  from: string;
  to: string;
  totalRevenue: number;
  totalOrderCount: number;
  totalCodAmount: number;
  totalTransferAmount: number;
  totalReconciledTransferAmount?: number;
  totalPendingReconciliationAmount?: number;
  totalExcessAmount?: number;
  totalExpiredReceiptAmount?: number;
  projectionActive?: boolean;
  revenueEventPolicy?: string;
  lastUpdatedAt?: string | null;
  items: DailyStoreStatsItem[];
}

export interface ReportExportResult {
  blob: Blob;
  filename: string;
  contentType: string;
}

function parseDownloadFilename(headerValue: unknown, fallback: string): string {
  if (typeof headerValue !== 'string') return fallback;
  const match = headerValue.match(/filename\*?=(?:UTF-8''|")?([^\";]+)/i);
  if (!match?.[1]) return fallback;
  const cleaned = match[1].replace(/"/g, '').replace(/[^A-Za-z0-9._-]/g, '_');
  return cleaned || fallback;
}

async function decodeBlobError(error: unknown): Promise<never> {
  const axiosError = error as AxiosError<Blob>;
  const response = axiosError?.response;
  const data = response?.data;
  if (response && data && typeof (data as Blob).text === 'function') {
    try {
      const text = await (data as Blob).text();
      const parsed = JSON.parse(text);
      (response as { data: unknown }).data = parsed;
    } catch {
      // Keep original HTTP status error mapping if payload is not JSON
    }
  }
  throw error;
}

async function downloadBlobReport(
  endpoint: string,
  params: Record<string, unknown>,
  format: 'xlsx' | 'pdf',
  fallbackFilename: string,
  signal?: AbortSignal
): Promise<ReportExportResult> {
  try {
    const response = await api.get<Blob>(endpoint, {
      params,
      signal,
      responseType: 'blob',
      timeout: 30000,
    });
    const blob = response.data;
    const headers = response.headers as Record<string, unknown> | undefined;
    const rawContentType = String(
      headers?.['content-type'] ?? blob?.type ?? ''
    ).toLowerCase();
    const expectedPrefix =
      format === 'xlsx'
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : 'application/pdf';

    if (!blob || blob.size === 0) {
      throw { code: 'UPSTREAM_ERROR' };
    }

    if (rawContentType.includes('application/json')) {
      try {
        const parsed = JSON.parse(await blob.text());
        throw { response: { status: response.status, data: parsed } };
      } catch (jsonErr) {
        if ((jsonErr as { response?: unknown })?.response) throw jsonErr;
        throw { code: 'UPSTREAM_ERROR' };
      }
    }

    if (
      rawContentType &&
      !rawContentType.includes(expectedPrefix) &&
      !rawContentType.includes('application/octet-stream')
    ) {
      throw { code: 'UPSTREAM_ERROR' };
    }

    const filename = parseDownloadFilename(
      headers?.['content-disposition'],
      fallbackFilename
    );

    return {
      blob,
      filename,
      contentType: rawContentType || expectedPrefix,
    };
  } catch (error) {
    return decodeBlobError(error);
  }
}

export const reportsApi = {
  getDashboard: (
    params?: { storeId?: number; from?: string; to?: string },
    signal?: AbortSignal
  ) =>
    api
      .get<DashboardReportResponse>('/api/reports/dashboard', { params, signal })
      .then((r) => r.data),
  getRevenue: (
    params?: { storeId?: number; from?: string; to?: string },
    signal?: AbortSignal
  ) =>
    api
      .get<RevenueReportResponse>('/api/reports/revenue', { params, signal })
      .then((r) => r.data),
  getItemRevenue: (
    params?: {
      storeId?: number;
      from?: string;
      to?: string;
      itemType?: 'ALL' | 'PRODUCT' | 'COMBO';
      sortBy?: 'revenue' | 'quantity';
      limit?: number;
    },
    signal?: AbortSignal
  ) =>
    api
      .get<ItemRevenueReportResponse>('/api/reports/items', { params, signal })
      .then((r) => r.data),
  getItemStoreComparison: (
    itemType: 'PRODUCT' | 'COMBO' | string,
    itemRefId: number,
    params?: { storeId?: number; from?: string; to?: string },
    signal?: AbortSignal
  ) =>
    api
      .get<ItemStoreComparisonResponse>(
        `/api/reports/items/${encodeURIComponent(itemType)}/${itemRefId}/stores`,
        { params, signal }
      )
      .then((r) => r.data),
  backfillItems: () =>
    api.post<{ processedOrders: number }>('/api/reports/items/backfill').then((r) => r.data),
  exportReport: async (
    params: { format: 'xlsx' | 'pdf'; storeId?: number; from?: string; to?: string },
    signal?: AbortSignal
  ): Promise<ReportExportResult> => {
    const storePart = params.storeId ? `store${params.storeId}` : 'all-stores';
    const fallbackFilename = `revenue-report-${storePart}-${params.from ?? 'start'}-${params.to ?? 'end'}.${params.format}`;
    return downloadBlobReport('/api/reports/export', params, params.format, fallbackFilename, signal);
  },
  exportItemReport: async (
    params: {
      format: 'xlsx' | 'pdf';
      storeId?: number;
      from?: string;
      to?: string;
      itemType?: 'ALL' | 'PRODUCT' | 'COMBO';
    },
    signal?: AbortSignal
  ): Promise<ReportExportResult> => {
    const storePart = params.storeId ? `store${params.storeId}` : 'all-stores';
    const fallbackFilename = `item-revenue-report-${storePart}-${params.from ?? 'start'}-${params.to ?? 'end'}.${params.format}`;
    return downloadBlobReport('/api/reports/items/export', params, params.format, fallbackFilename, signal);
  },
};

export default api;
