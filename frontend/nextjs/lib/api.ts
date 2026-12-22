/**
 * Thin API client for the Clucky customer app.
 *
 * All requests go through the API Gateway (`NEXT_PUBLIC_API_URL`,
 * same-origin when empty) — never directly to a business service.
 */
import { sessionRequest, signIn, endSession, loadSession, refreshSession, getSessionState, type SessionUser } from "./session";
import type { Order } from "./types/order";

export { getErrorMessage } from "./i18n/core";
import { getBrowserLocale, normalizeLocale } from "./i18n/core";
import type { LocalizedText } from "./bilingual";

export interface ApiError {
  status: number;
  code?: string;
  message?: string;
  fieldErrors?: Record<string, string>;
}

export function getGuestSessionId(): string {
  if (typeof window === "undefined" || typeof localStorage === "undefined") return "ssr-session";
  let sessionId = localStorage.getItem("clucky_guest_session_id");
  if (!sessionId) {
    sessionId = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `guest-${Date.now()}`;
    localStorage.setItem("clucky_guest_session_id", sessionId);
  }
  return sessionId;
}

export async function request<T>(
  path: string,
  options: RequestInit & { lang?: string } = {}
): Promise<T> {
  const { lang, ...fetchOptions } = options;
  const resolvedLang = lang ? normalizeLocale(lang) : getBrowserLocale();
  const headers = new Headers(fetchOptions.headers);
  if (!headers.has("Accept-Language")) {
    headers.set("Accept-Language", resolvedLang);
  }
  if (typeof window !== "undefined" && (path.startsWith("/api/cart") || path.startsWith("/api/orders") || path.startsWith("/api/assistant"))) {
    const guestSession = getSessionState().user ? localStorage.getItem("clucky_guest_session_id") : getGuestSessionId();
    if (guestSession) {
      if (!headers.has("X-Guest-Session-Id")) headers.set("X-Guest-Session-Id", guestSession);
      if (!headers.has("X-Session-Id")) headers.set("X-Session-Id", guestSession);
    }
  }
  return sessionRequest<T>(path, { ...fetchOptions, headers });
}

/* ---------- Auth ---------- */
export interface LoginPayload {
  email: string;
  password: string;
}
export interface RegisterPayload {
  fullName: string;
  phone: string;
  password: string;
  /** Omitted when the admin has not published any legal document. */
  consent?: LegalConsentInput;
}
export type LegalType = "TERMS_OF_SERVICE" | "PRIVACY_POLICY";
export interface PublicLegalDocument {
  type: LegalType;
  version: number;
  titleVi: string;
  titleEn: string;
  htmlVi: string;
  htmlEn: string;
  publishedAt: string;
}
export interface PublicLegalStatus {
  consentRequired: boolean;
  termsPublished: boolean;
  privacyPublished: boolean;
  /** Compatibility field retained by some backend versions. */
  documentsPublished?: boolean;
}
export interface LegalConsentInput {
  accepted: true;
  termsVersion?: number;
  privacyVersion?: number;
}
export const legalApi = {
  status: () => request<PublicLegalStatus>('/api/legal/public/status'),
  published: (type: LegalType) => request<PublicLegalDocument>(`/api/legal/public/${type}`),
};
export interface AuthChallenge { challengeId?: string; message?: string }
export interface VerifyOtpPayload {
  phone: string;
  otp: string;
  challengeId: string;
}
export type OtpChannel = "SMS" | "EMAIL";
export type RecoveryContact = { channel: "SMS"; phone: string; email?: never } | { channel: "EMAIL"; email: string; phone?: never };
export type ForgotPasswordPayload = RecoveryContact;
export type ResetPasswordPayload = RecoveryContact & {
  otp: string;
  newPassword: string;
  challengeId?: string;
};
export type AuthTokens = SessionUser;
export type GoogleAuthResult =
  AuthTokens | { status: "REQUIRES_PASSWORD"; pendingToken: string };

export const authApi = {
  google: (idToken: string) =>
    signIn<GoogleAuthResult>("/api/auth/google", { idToken }),
  completeGoogle: (pendingToken: string, password: string, consent?: LegalConsentInput) =>
    signIn<AuthTokens>("/api/auth/google/complete", { pendingToken, password, consent }),
  login: (body: LoginPayload) =>
    signIn<AuthTokens>("/api/auth/login", body),
  register: (body: RegisterPayload) =>
    request<AuthChallenge>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  resendOtp: (phone: string) =>
    request<AuthChallenge>("/api/auth/resend-otp", {
      method: "POST",
      body: JSON.stringify({ phone }),
    }),
  verifyOtp: (body: VerifyOtpPayload) =>
    signIn<AuthTokens>("/api/auth/verify-otp", body),
  session: loadSession,
  refresh: refreshSession,
  logout: () => endSession(),
  forgotPassword: (body: ForgotPasswordPayload) =>
    request<AuthChallenge>("/api/auth/forgot-password", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  resetPassword: (body: ResetPasswordPayload) =>
    endSession("/api/auth/reset-password", body),
};

/* ---------- BE-18: self profile + address book ---------- */
export interface ProfileResponse {
  id: number;
  email: string | null;
  phone: string | null;
  fullName: string;
  avatarUrl: string | null;
  role: string;
  storeId: number | null;
  status: string;
  emailVerified: boolean;
  phoneVerified: boolean;
}
export interface AddressResponse {
  id: number;
  userId: number;
  receiverName: string;
  phone: string;
  province: string;
  district: string;
  ward: string;
  detail: string;
  isDefault: boolean;
}
export interface AddressPayload {
  receiverName: string;
  phone: string;
  province: string;
  district: string;
  ward: string;
  detail: string;
  isDefault: boolean;
}

export interface GuestPointsClaim {
  phonePoints: number;
  emailPoints: number;
  currentPoints: number;
  totalPoints: number;
  pending: boolean;
}

export const guestPointsApi = {
  preview: () => request<GuestPointsClaim>("/api/loyalty/claims/me"),
  confirm: () => request<GuestPointsClaim & { pointsTransferred: number }>("/api/loyalty/claims/me/confirm", {
    method: "POST",
    body: JSON.stringify({ confirmed: true }),
  }),
};


export const profileApi = {
  get: () => request<ProfileResponse>("/api/users/me"),
  update: (body: { fullName: string }) =>
    request<ProfileResponse>("/api/users/me", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  requestEmailOtp: (email: string) => request<AuthChallenge>("/api/users/me/email/request", {
    method: "POST", body: JSON.stringify({ email }),
  }),
  confirmEmail: (body: { email: string; otp: string; challengeId: string; currentPassword: string }) => request<ProfileResponse>("/api/users/me/email/verify", {
    method: "POST", body: JSON.stringify(body),
  }),
  requestPhoneOtp: (phone: string) => request<AuthChallenge>("/api/users/me/phone/request", {
    method: "POST", body: JSON.stringify({ phone }),
  }),
  confirmPhone: (body: { phone: string; otp: string; challengeId: string; currentPassword: string }) => request<ProfileResponse>("/api/users/me/phone/verify", {
    method: "POST", body: JSON.stringify(body),
  }),
  requestPasswordOtp: (channel: OtpChannel) => request<AuthChallenge>("/api/auth/change-password/request", {
    method: "POST", body: JSON.stringify({ channel }),
  }),
  confirmPassword: (body: { channel: OtpChannel; otp: string; newPassword: string; challengeId?: string }) => request<{ message?: string }>("/api/auth/change-password/confirm", {
    method: "POST", body: JSON.stringify(body),
  }),
  listAddresses: () => request<AddressResponse[]>("/api/users/me/addresses"),
  createAddress: (body: AddressPayload) =>
    request<AddressResponse>("/api/users/me/addresses", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateAddress: (id: number, body: AddressPayload) =>
    request<AddressResponse>(`/api/users/me/addresses/${id}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  deleteAddress: (id: number) =>
    request<void>(`/api/users/me/addresses/${id}`, { method: "DELETE" }),
};

/* ---------- Cart ---------- */
export interface BackendCartItem {
  itemKey: string;
  productId?: number;
  comboId?: number;
  storeId?: number;
  itemName: string;
  itemNameI18n?: LocalizedText | null;
  unitPrice: number;
  quantity: number;
  optionIds?: number[];
  toppingIds?: number[];
  comboSelections?: { comboItemId: number; optionIds: number[]; toppingIds: number[] }[];
  optionsSnapshot?: unknown;
  toppingsSnapshot?: unknown;
  note?: string;
  lineTotal: number;
}

export interface BackendCartDto {
  items: BackendCartItem[];
  subtotal: number;
  itemCount: number;
}

export interface CartItemPayload {
  productId?: number;
  comboId?: number;
  storeId?: number | null;
  itemName: string;
  itemNameI18n?: LocalizedText | null;
  unitPrice?: number;
  quantity: number;
  optionIds?: number[];
  toppingIds?: number[];
  comboSelections?: { comboItemId: number; optionIds: number[]; toppingIds: number[] }[];
  optionsSnapshot?: unknown;
  toppingsSnapshot?: unknown;
  note?: string;
}

export const cartApi = {
  getCart: () => request<BackendCartDto>("/api/cart"),
  addItem: (payload: CartItemPayload) =>
    request<BackendCartDto>("/api/cart/items", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateItem: (itemKey: string, quantity: number, note?: string) =>
    request<BackendCartDto>(`/api/cart/items/${encodeURIComponent(itemKey)}`, {
      method: "PUT",
      body: JSON.stringify({ quantity, note }),
    }),
  removeItem: (itemKey: string) =>
    request<BackendCartDto>(`/api/cart/items/${encodeURIComponent(itemKey)}`, {
      method: "DELETE",
    }),
  clearCart: () =>
    request<BackendCartDto>("/api/cart", {
      method: "DELETE",
    }),
  mergeCart: (guestSessionId: string) =>
    request<BackendCartDto>("/api/cart/merge", {
      method: "POST",
      body: JSON.stringify({ sessionId: guestSessionId, guestSessionId }),
    }),
};

/* ---------- Order ---------- */
export interface OrderPreviewPayload {
  latitude?: number;
  longitude?: number;
  storeId?: number;
  type: "DELIVERY" | "PICKUP";
  items: CartItemPayload[];
  voucherCode?: string;
  voucherInstanceId?: string;
  pointsUsed?: number;
  receiverAddress?: string;
}

export interface OrderPreviewResult {
  shipping?: ShippingQuote;
  orderValid?: boolean;
  tierDiscount?: number;
  storeId?: number;
  type: string;
  subtotal: number;
  discountAmount: number;
  pointsUsed: number;
  pointsAmount: number;
  shippingFee: number | null;
  totalAmount: number | null;
  voucherCode?: string;
  valid?: boolean;
  message?: string;
  voucherValid?: boolean;
  voucherMessage?: string;
}

export type ShippingQuote = {
  available: boolean;
  fee: number | null;
  reason: 'OK' | 'PICKUP' | 'LOCATION_REQUIRED' | 'STORE_LOCATION_MISSING' | 'RADIUS_NOT_CONFIGURED' | 'OUT_OF_RANGE' | 'FEE_NOT_CONFIGURED' | 'UNAVAILABLE';
  distanceKm: number | null;
  radiusKm: number | null;
  policyVersion: number | null;
};

export interface CreateOrderPayload {
  expectedTotal?: number;
  latitude?: number;
  longitude?: number;
  storeId: number;
  type: "DELIVERY" | "PICKUP";
  paymentMethod: "COD" | "BANK_TRANSFER";
  items: CartItemPayload[];
  voucherCode?: string;
  voucherInstanceId?: string;
  pointsUsed?: number;
  receiverName: string;
  receiverPhone: string;
  deliveryAddress?: string;
  note?: string;
  scheduledAt?: string;
}

export interface BackendOrderItem {
  id: number;
  imageUrl?: string | null;
  itemType: "PRODUCT" | "COMBO";
  productId?: number;
  comboId?: number;
  itemName: string;
  itemNameI18n?: LocalizedText | null;
  unitPrice: number;
  quantity: number;
  optionsSnapshot?: unknown;
  toppingsSnapshot?: unknown;
  note?: string;
  lineTotal: number;
}

export interface BackendOrderStatusHistory {
  id: number;
  fromStatus?: string;
  toStatus: string;
  changedBy?: number;
  changedRole?: string;
  reason?: string;
  createdAt: string;
}

export interface BackendOrder {
  id: number;
  orderCode: string;
  customerId: number;
  storeId: number;
  type: "DELIVERY" | "PICKUP";
  status: string;
  paymentMethod?: string;
  collectionMethod?: 'NO_PAYMENT' | 'CASH' | 'BANK_TRANSFER' | 'MIXED' | 'UNVERIFIED' | null;
  paymentStatus?: 'PENDING' | 'PAID' | 'COLLECTED' | 'REFUNDED';
  merchantPaymentStatus?: Order['merchantPaymentStatus'];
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
  scheduledAt?: string;
  createdAt: string;
  updatedAt: string;
  items?: BackendOrderItem[];
  timeline?: BackendOrderStatusHistory[];
}

export interface PageResponse<T> {
  content: T[];
  page: number;
  size: number;
  totalElements: number;
  totalPages: number;
}

export const orderApi = {
  preview: (payload: OrderPreviewPayload) =>
    request<OrderPreviewResult>("/api/orders/preview", {
      method: "POST",
      body: JSON.stringify(payload),
    }).then((res) => ({
      ...res,
      valid: res.valid ?? res.voucherValid ?? false,
      message: res.message ?? res.voucherMessage,
    })),
  create: (payload: CreateOrderPayload, idempotencyKey: string) =>
    request<BackendOrder>("/api/orders", {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body: JSON.stringify(payload),
    }),
  getMyOrders: (page = 0, size = 20) =>
    request<PageResponse<BackendOrder>>(`/api/orders/my?page=${page}&size=${size}`),
  getById: (id: string | number) =>
    request<BackendOrder>(`/api/orders/${id}`),
  getByCode: (orderCode: string) =>
    request<BackendOrder>(`/api/orders/code/${encodeURIComponent(orderCode)}`),
  cancel: (id: string | number, reason: string) =>
    request<BackendOrder>(`/api/orders/${id}/cancel`, {
      method: "PUT",
      body: JSON.stringify({ reason }),
    }),
  reorder: (id: string | number) =>
    request<BackendCartDto>(`/api/orders/${id}/reorder`, {
      method: "POST",
    }),
};


/* ---------- Refund Request ---------- */
export interface RefundResult {
  id: number;
  orderId: number;
  customerId?: number;
  amount: number;
  reason: string;
  status: string;
  bankName?: string;
  bankBin?: string;
  bankAccountNo?: string;
  bankAccountName?: string;
  accountNumber?: string;
  accountHolderName?: string;
  bankDetailsVersion?: number;
  reviewNote?: string;
  reviewedBy?: number;
  reviewedAt?: string;
  evidencePublicId?: string;
  updatedAt?: string;
}

export interface VietQrBank {
  bin: string;
  shortName?: string;
  name?: string;
  logo?: string;
}

export const vietQrApi = {
  banks: () => request<VietQrBank[]>("/api/payments/banks"),
};

export const refundApi = {
  create: (
    dataOrOrderId:
      | { orderId: number; reason: string; bankBin: string; bankName?: string; bankAccountNo: string; bankAccountName: string }
      | number,
    amountOrReason?: number | string,
    legacyReason?: string
  ) => {
    let payload: { orderId: number; reason: string; bankBin?: string; bankName?: string; bankAccountNo?: string; bankAccountName?: string };
    if (typeof dataOrOrderId === "object") {
      payload = dataOrOrderId;
    } else {
      payload = {
        orderId: dataOrOrderId,
        reason: legacyReason || (typeof amountOrReason === "string" ? amountOrReason : ""),
      };
    }
    return request<RefundResult>("/api/refund-requests", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  get: (id: number) =>
    request<RefundResult>(`/api/refund-requests/${id}`),
  list: async (params?: { orderId?: number; status?: string }) => {
    const qs = new URLSearchParams();
    if (params?.orderId) qs.set("orderId", String(params.orderId));
    if (params?.status) qs.set("status", params.status);
    const res = await request<any>(`/api/refund-requests${qs.toString() ? `?${qs.toString()}` : ""}`);
    if (Array.isArray(res)) return res as RefundResult[];
    if (res && Array.isArray(res.content)) return res.content as RefundResult[];
    return [];
  },
  getEvidence: (id: number) =>
    request<{ accessUrl: string; expiresInSeconds?: number }>(`/api/refund-requests/${id}/evidence`),
  updateBankDetails: (id: number, data: { bankBin: string; bankName?: string; bankAccountNo: string; bankAccountName: string; expectedBankDetailsVersion?: number }) =>
    request<RefundResult>(`/api/refund-requests/${id}/bank-details`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
};

/* ---------- Catalog & Stores ---------- */
import type { StoreStatus } from "./types/store";

export interface StoreItem {
  deliveryRadiusKm?: number | null;
  isOpenNow?: boolean;
  latitude?: number | null;
  longitude?: number | null;
  id: number;
  name: string;
  nameI18n?: LocalizedText | null;
  address: string;
  district?: string | null;
  districtI18n?: LocalizedText | null;
  city?: string | null;
  cityI18n?: LocalizedText | null;
  phone: string;
  openTime: string;
  closeTime: string;
  status: StoreStatus;
  deliveryArea: string;
  deliveryAreaI18n?: LocalizedText | null;
  managerName?: string;
}

export interface CategoryItem {
  id: number;
  name: string;
  nameI18n?: LocalizedText | null;
  imageUrl?: string;
  sortOrder: number;
  isActive: boolean;
}

export interface ProductItem {
  id: number;
  slug: string;
  name: string;
  nameI18n?: LocalizedText | null;
  categoryId?: number;
  categoryName?: string;
  categoryNameI18n?: LocalizedText | null;
  category?: string;
  description: string;
  descriptionI18n?: LocalizedText | null;
  basePrice: number;
  price: number;
  imageUrl?: string | null;
  image?: string | null;
  alt?: string;
  kcal?: number | null;
  spicyLevel?: number | null;
  isActive: boolean;
  isAvailable?: boolean | null;
  isSoldOut?: boolean | null;
  isBestSeller?: boolean | null;
  rating?: number | null;
  reviewCount?: number | null;
  options?: {
    id: string;
    name: string;
    nameI18n?: LocalizedText | null;
    required: boolean;
    choices: { id: string; name: string; nameI18n?: LocalizedText | null; priceAdjustment: number }[];
  }[];
  toppings?: { id: string; name: string; nameI18n?: LocalizedText | null; price: number }[];
  comboItems?: ComboItem['items'];
}

export interface ComboItem {
  id: number;
  name: string;
  nameI18n?: LocalizedText | null;
  slug: string;
  description: string;
  descriptionI18n?: LocalizedText | null;
  comboPrice: number;
  imageUrl?: string | null;
  startAt?: string;
  endAt?: string;
  isActive: boolean;
  isAvailable?: boolean | null;
  isSoldOut?: boolean | null;
  items: {
    id?: number;
    productId: number;
    productName: string;
    productNameI18n?: LocalizedText | null;
    quantity: number;
    optionId?: number | null;
  }[];
}

function comboAsProduct(combo: ComboItem): ProductItem {
  return {
    id: combo.id,
    slug: `combo-${combo.id}`,
    name: combo.name,
    nameI18n: combo.nameI18n,
    categoryName: 'Combo',
    categoryNameI18n: { vi: 'Combo', en: 'Combos' },
    category: 'Combo',
    description: combo.description,
    descriptionI18n: combo.descriptionI18n,
    basePrice: combo.comboPrice,
    price: combo.comboPrice,
    imageUrl: combo.imageUrl,
    image: combo.imageUrl,
    alt: combo.name,
    isActive: combo.isActive,
    isAvailable: combo.isAvailable,
    isSoldOut: combo.isSoldOut,
    options: [],
    toppings: [],
    comboItems: combo.items,
  };
}

export const catalogApi = {
  getStores: (activeOnly = false, lang?: string) =>
    request<StoreItem[]>(`/api/stores?activeOnly=${activeOnly}${lang ? `&lang=${encodeURIComponent(lang)}` : ''}`, { lang }),
  getStoreById: (id: number, lang?: string) =>
    request<StoreItem>(`/api/stores/${id}${lang ? `?lang=${encodeURIComponent(lang)}` : ''}`, { lang }),
  getCategories: (activeOnly = true, lang?: string) =>
    request<CategoryItem[]>(`/api/catalog/categories?activeOnly=${activeOnly}${lang ? `&lang=${encodeURIComponent(lang)}` : ''}`, { lang }),
  getProducts: async (params?: { storeId?: number; categoryId?: number; keyword?: string; spicyLevel?: number; activeOnly?: boolean; page?: number; size?: number; lang?: string }): Promise<ProductItem[]> => {
    const query = new URLSearchParams();
    if (params?.storeId) query.set('storeId', String(params.storeId));
    if (params?.categoryId) query.set('categoryId', String(params.categoryId));
    if (params?.keyword) query.set('keyword', params.keyword);
    if (params?.spicyLevel !== undefined) query.set('spicyLevel', String(params.spicyLevel));
    if (params?.activeOnly !== undefined) query.set('activeOnly', String(params.activeOnly));
    if (params?.page !== undefined) query.set('page', String(params.page));
    if (params?.size !== undefined) query.set('size', String(params.size));
    if (params?.lang) query.set('lang', params.lang);
    const qs = query.toString();

    const response = await request<ProductItem[] | { content: ProductItem[] }>(`/api/catalog/products${qs ? `?${qs}` : ''}`, { lang: params?.lang });
    const products = Array.isArray(response) ? response : response.content;
    if (params?.categoryId !== undefined || params?.page !== undefined || params?.size !== undefined) return products;

    const comboQuery = new URLSearchParams();
    if (params?.storeId) comboQuery.set('storeId', String(params.storeId));
    comboQuery.set('activeOnly', String(params?.activeOnly ?? true));
    if (params?.lang) comboQuery.set('lang', params.lang);
    const combos = await request<ComboItem[]>(`/api/catalog/combos?${comboQuery.toString()}`, { lang: params?.lang });
    const mappedCombos = combos.map(comboAsProduct);
    const keyword = params?.keyword?.toLocaleLowerCase();
    const filteredCombos = keyword
      ? mappedCombos.filter((combo) =>
          [combo.name, combo.nameI18n?.vi, combo.nameI18n?.en, combo.description, combo.descriptionI18n?.vi, combo.descriptionI18n?.en]
            .some((part) => part?.toLocaleLowerCase().includes(keyword))
        )
      : mappedCombos;

    return [...products, ...filteredCombos];
  },
  getProductById: async (id: number, storeId?: number, lang?: string): Promise<ProductItem> => {
    const query = new URLSearchParams();
    if (storeId) query.set('storeId', String(storeId));
    if (lang) query.set('lang', lang);
    const qs = query.toString();
    return request<ProductItem>(`/api/catalog/products/${id}${qs ? `?${qs}` : ''}`, { lang });
  },
  getComboProductById: async (id: number, storeId?: number, lang?: string): Promise<ProductItem> =>
    comboAsProduct(await catalogApi.getComboById(id, storeId, lang)),
  getCombos: (storeId?: number, activeOnly = true, lang?: string) => {
    const query = new URLSearchParams({ activeOnly: String(activeOnly) });
    if (storeId) query.set('storeId', String(storeId));
    if (lang) query.set('lang', lang);
    return request<ComboItem[]>(`/api/catalog/combos?${query.toString()}`, { lang });
  },
  getComboById: (id: number, storeId?: number, lang?: string) => {
    const query = new URLSearchParams();
    if (storeId) query.set('storeId', String(storeId));
    if (lang) query.set('lang', lang);
    const qs = query.toString();
    return request<ComboItem>(`/api/catalog/combos/${id}${qs ? `?${qs}` : ''}`, { lang });
  },
}

/* ---------- Promotions & Loyalty ---------- */
export const promotionApi = {
  getActiveBanners: (position?: import("./types/promotion").BannerPosition, lang?: string) => {
    const query = new URLSearchParams();
    if (position) query.set("position", position);
    if (lang) query.set("lang", lang);
    const qs = query.toString();
    return request<import("./types/promotion").PromoBanner[]>(`/api/promotions/banners${qs ? `?${qs}` : ""}`, { lang });
  },

  getAvailableVouchers: (lang?: string) =>
    request<import("./types/promotion").Voucher[]>(`/api/promotions/vouchers/available${lang ? `?lang=${encodeURIComponent(lang)}` : ""}`, { lang }),
  validateVoucher: (body: {
    code: string;
    orderAmount: number;
    storeId?: string | number | null;
  }) =>
    request<import("./promotion").VoucherValidationResult>(
      "/api/promotions/vouchers/validate",
      {
        method: "POST",
        body: JSON.stringify(body),
      }
    ),
  getMyLoyalty: () => {
    return request<{
      points: import("./types/promotion").MemberPoints;
      transactions: import("./types/promotion").PointTransaction[];
    }>("/api/loyalty/me");
  },
};

/* ---------- Reviews ---------- */
export type ReviewStatus = "VISIBLE" | "HIDDEN" | "DELETED";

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
  version?: number;
  createdAt: string;
  updatedAt?: string | null;
  deletedAt?: string | null;
  replies: ReviewReplyDto[];
}

export interface PublicReviewDto extends Omit<ReviewDto, "customerId" | "orderId"> {
  customerId: number | null;
  orderId: number | null;
}

export interface ProductReviewSummaryDto {
  productId: number;
  averageRating: number;
  totalReviews: number;
  reviews: PublicReviewDto[];
}

export interface CreateReviewPayload {
  orderId: number;
  productId: number;
  rating: number;
  comment: string;
}

export interface UpdateReviewPayload {
  rating: number;
  comment: string;
  version?: number;
}

function withIdempotencyHeaders(idempotencyKey?: string): Record<string, string> | undefined {
  return idempotencyKey ? { "Idempotency-Key": idempotencyKey } : undefined;
}

export const reviewApi = {
  getProductReviews: (productId: number) =>
    request<ProductReviewSummaryDto>(`/api/reviews/products/${productId}`),
  getMyReviews: () =>
    request<ReviewDto[]>("/api/reviews/my"),
  create: (payload: CreateReviewPayload, idempotencyKey?: string) =>
    request<ReviewDto>("/api/reviews", {
      method: "POST",
      headers: withIdempotencyHeaders(idempotencyKey),
      body: JSON.stringify(payload),
    }),
  update: (id: number, payload: UpdateReviewPayload, idempotencyKey?: string) =>
    request<ReviewDto>(`/api/reviews/${id}`, {
      method: "PUT",
      headers: withIdempotencyHeaders(idempotencyKey),
      body: JSON.stringify(payload),
    }),
  remove: (id: number) =>
    request<void>(`/api/reviews/${id}`, {
      method: "DELETE",
    }),
};

export interface PublicProductRatingSummary {
  averageRating: number;
  reviewCount: number;
}

export interface PublicItemHighlightsResponse {
  topProductIds: number[];
  topComboIds: number[];
  ratings: Record<string, PublicProductRatingSummary>;
}

export const reportPublicApi = {
  getHighlights: () =>
    request<PublicItemHighlightsResponse>("/api/reports/public/highlights"),
};

export interface AssistantProductCard {
  id: number;
  itemType: "PRODUCT" | "COMBO";
  slug: string;
  name: string;
  price: number;
  imageUrl?: string | null;
  isSoldOut?: boolean;
  kcal?: number | null;
  spicyLevel?: number | null;
  tags?: string[];
  rating?: number | null;
  reviewCount?: number | null;
  quantitySold?: number | null;
  storeId?: number | null;
}

export interface AssistantChatResponse {
  sessionId: string;
  reply: string;
  locale: "vi" | "en";
  blocked: boolean;
  reason?: string | null;
  recommendations: AssistantProductCard[];
  suggestions: string[];
  fallback?: boolean;
}

export interface AssistantHistoryMessage {
  role: "user" | "assistant";
  content: string;
  recommendations?: AssistantProductCard[];
  timestamp: string;
}

export interface AssistantHistoryResponse {
  sessionId: string;
  messages: AssistantHistoryMessage[];
}

export const assistantApi = {
  chat: (payload: { message: string; sessionId?: string; storeId?: number; locale?: "vi" | "en" }) =>
    request<AssistantChatResponse>("/api/assistant/chat", {
      method: "POST",
      lang: payload.locale,
      body: JSON.stringify(payload),
    }),
  getHistory: (sessionId: string, lang?: string) =>
    request<AssistantHistoryResponse>(`/api/assistant/history?sessionId=${encodeURIComponent(sessionId)}`, { lang }),
  clearHistory: (sessionId: string, lang?: string) =>
    request<{ cleared: boolean }>(`/api/assistant/history?sessionId=${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      lang,
    }),
};

export default request;
