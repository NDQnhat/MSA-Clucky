import * as SecureStore from 'expo-secure-store';
import type {
  AvailableOrderSummary,
  CodSummary,
  DriverProfile,
  DriverShipment,
  DriverUser,
  TokenResponse,
} from './types';

const ACCESS_KEY = 'clucky.driver.accessToken';
const REFRESH_KEY = 'clucky.driver.refreshToken';
const API_URL_KEY = 'clucky.driver.apiUrl';

const DEFAULT_API_URL = (process.env.EXPO_PUBLIC_API_URL || 'http://10.0.2.2:8080').replace(/\/+$/, '');

let currentApiUrl = DEFAULT_API_URL;
let accessTokenMem: string | null = null;
let refreshTokenMem: string | null = null;
let refreshInFlight: Promise<boolean> | null = null;
let unauthorizedHandler: (() => void) | null = null;

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function setUnauthorizedHandler(handler: (() => void) | null) {
  unauthorizedHandler = handler;
}

export function getApiUrl(): string {
  return currentApiUrl;
}

export async function initStorage(): Promise<{ accessToken: string | null; refreshToken: string | null; apiUrl: string }> {
  const [savedUrl, access, refresh] = await Promise.all([
    SecureStore.getItemAsync(API_URL_KEY),
    SecureStore.getItemAsync(ACCESS_KEY),
    SecureStore.getItemAsync(REFRESH_KEY),
  ]);
  currentApiUrl = (savedUrl && savedUrl.trim() ? savedUrl.trim() : DEFAULT_API_URL).replace(/\/+$/, '');
  accessTokenMem = access;
  refreshTokenMem = refresh;
  return { accessToken: access, refreshToken: refresh, apiUrl: currentApiUrl };
}

export async function saveApiUrl(url: string): Promise<string> {
  const clean = url.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/.+/.test(clean)) {
    throw new Error('URL phải bắt đầu bằng http:// hoặc https://');
  }
  currentApiUrl = clean;
  await SecureStore.setItemAsync(API_URL_KEY, clean);
  return clean;
}

export async function saveTokens(accessToken: string, refreshToken: string): Promise<void> {
  accessTokenMem = accessToken;
  refreshTokenMem = refreshToken;
  await Promise.all([
    SecureStore.setItemAsync(ACCESS_KEY, accessToken),
    SecureStore.setItemAsync(REFRESH_KEY, refreshToken),
  ]);
}

export async function clearTokens(): Promise<void> {
  accessTokenMem = null;
  refreshTokenMem = null;
  await Promise.all([
    SecureStore.deleteItemAsync(ACCESS_KEY),
    SecureStore.deleteItemAsync(REFRESH_KEY),
  ]);
}

export function getRefreshToken(): string | null {
  return refreshTokenMem;
}

export function createIdempotencyKey(prefix = 'drv'): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function parseError(res: Response): Promise<ApiError> {
  let code: string | undefined;
  let message = `Yêu cầu thất bại (${res.status})`;
  try {
    const body = await res.json();
    if (body && typeof body === 'object') {
      code = typeof body.code === 'string' ? body.code : undefined;
      if (typeof body.message === 'string' && body.message.trim()) {
        message = body.message;
      }
    }
  } catch {
    // Keep fallback status message.
  }
  return new ApiError(res.status, message, code);
}

async function refreshSession(): Promise<boolean> {
  if (!refreshTokenMem) return false;
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const res = await fetch(`${currentApiUrl}/api/auth/driver/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: refreshTokenMem }),
      });
      if (!res.ok) {
        await clearTokens();
        return false;
      }
      const data = (await res.json()) as TokenResponse;
      await saveTokens(data.accessToken, data.refreshToken);
      return true;
    } catch {
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

async function request<T>(
  path: string,
  options: RequestInit & { auth?: boolean; retry?: boolean } = {},
): Promise<T> {
  const { auth = true, retry = true, headers, ...rest } = options;
  const finalHeaders: Record<string, string> = {
    'Accept-Language': 'vi',
    ...(headers as Record<string, string> | undefined),
  };
  if (!(rest.body instanceof FormData) && !finalHeaders['Content-Type']) {
    finalHeaders['Content-Type'] = 'application/json';
  }
  if (auth && accessTokenMem) {
    finalHeaders.Authorization = `Bearer ${accessTokenMem}`;
  }

  const res = await fetch(`${currentApiUrl}${path}`, {
    ...rest,
    headers: finalHeaders,
  });

  if (res.status === 401 && auth && retry && refreshTokenMem) {
    const refreshed = await refreshSession();
    if (refreshed) {
      return request<T>(path, { ...options, retry: false });
    }
    unauthorizedHandler?.();
  }

  if (!res.ok) {
    throw await parseError(res);
  }
  if (res.status === 204) {
    return undefined as T;
  }
  const text = await res.text();
  return text ? (JSON.parse(text) as T) : (undefined as T);
}

export const driverAuthApi = {
  login: (email: string, password: string) =>
    request<TokenResponse>('/api/auth/driver/login', {
      method: 'POST',
      auth: false,
      body: JSON.stringify({ email: email.trim(), password }),
    }),
  session: () => request<DriverUser>('/api/auth/driver/session'),
  logout: (refreshToken: string | null) =>
    request<{ message: string }>('/api/auth/driver/logout', {
      method: 'POST',
      auth: false,
      body: JSON.stringify({ refreshToken }),
    }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ message: string }>('/api/auth/driver/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
};

export const driverShippingApi = {
  profile: () => request<DriverProfile>('/api/shipping/driver/profile'),
  updateProfile: (payload: { fullName?: string; phone?: string; vehicleType?: string; vehiclePlate?: string }) =>
    request<DriverProfile>('/api/shipping/driver/profile', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  setStatus: (onlineStatus: 'OFFLINE' | 'AVAILABLE' | 'BUSY', lat?: number, lng?: number) =>
    request<DriverProfile>('/api/shipping/driver/status', {
      method: 'POST',
      body: JSON.stringify({ onlineStatus, lat, lng }),
    }),
  availableOrders: () => request<AvailableOrderSummary[]>('/api/shipping/driver/orders/available'),
  activeShipments: () => request<DriverShipment[]>('/api/shipping/driver/shipments/active'),
  history: (limit = 30) => request<DriverShipment[]>(`/api/shipping/driver/shipments/history?limit=${limit}`),
  shipment: (orderId: number) => request<DriverShipment>(`/api/shipping/driver/shipments/${orderId}`),
  accept: (orderId: number) =>
    request<DriverShipment>(`/api/shipping/driver/shipments/${orderId}/accept`, {
      method: 'POST',
      headers: { 'Idempotency-Key': createIdempotencyKey(`accept-${orderId}`) },
    }),
  arrivedStore: (orderId: number, version: number, lat?: number, lng?: number) =>
    request<DriverShipment>(`/api/shipping/driver/shipments/${orderId}/arrived-store`, {
      method: 'POST',
      headers: { 'Idempotency-Key': createIdempotencyKey(`arrived-${orderId}`) },
      body: JSON.stringify({ version, lat, lng }),
    }),
  pickup: (orderId: number, version: number, lat?: number, lng?: number) =>
    request<DriverShipment>(`/api/shipping/driver/shipments/${orderId}/pickup`, {
      method: 'POST',
      headers: { 'Idempotency-Key': createIdempotencyKey(`pickup-${orderId}`) },
      body: JSON.stringify({ version, lat, lng }),
    }),
  uploadProof: (orderId: number, uri: string, mimeType: string, fileName: string, lat?: number, lng?: number) => {
    const form = new FormData();
    form.append('file', { uri, type: mimeType, name: fileName } as unknown as Blob);
    const params = new URLSearchParams();
    if (typeof lat === 'number' && Number.isFinite(lat)) params.set('lat', String(lat));
    if (typeof lng === 'number' && Number.isFinite(lng)) params.set('lng', String(lng));
    const qs = params.toString() ? `?${params.toString()}` : '';
    return request<{ orderId: number; imageUrl: string; publicId: string; capturedAt: string; distanceMeters?: number }>(
      `/api/shipping/driver/shipments/${orderId}/proof${qs}`,
      { method: 'POST', body: form },
    );
  },
  deliver: (orderId: number, version: number, codCollectedAmount?: number, lat?: number, lng?: number) =>
    request<DriverShipment>(`/api/shipping/driver/shipments/${orderId}/deliver`, {
      method: 'POST',
      headers: { 'Idempotency-Key': createIdempotencyKey(`deliver-${orderId}`) },
      body: JSON.stringify({ version, codCollectedAmount, lat, lng }),
    }),
  fail: (orderId: number, version: number, reasonCode: string, note?: string, lat?: number, lng?: number) =>
    request<DriverShipment>(`/api/shipping/driver/shipments/${orderId}/fail`, {
      method: 'POST',
      headers: { 'Idempotency-Key': createIdempotencyKey(`fail-${orderId}`) },
      body: JSON.stringify({ version, reasonCode, note, lat, lng }),
    }),
  sendLocation: (payload: {
    orderId?: number;
    lat: number;
    lng: number;
    heading?: number | null;
    speedMps?: number | null;
    accuracyM?: number | null;
    clientRecordedAt?: string;
  }) =>
    request<{ accepted: boolean; reason: string }>('/api/shipping/driver/location', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  codSettlements: () => request<CodSummary>('/api/shipping/driver/cod-settlements'),
};
