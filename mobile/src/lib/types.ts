export interface DriverUser {
  id: number;
  role: 'SHIPPER';
  storeId: number;
  email: string;
  phone?: string | null;
  fullName: string;
  status: string;
}

export interface TokenResponse {
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  expiresIn: number;
  user: DriverUser;
}

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface DriverLocation {
  lat: number;
  lng: number;
  heading?: number | null;
  speedMps?: number | null;
  accuracyM?: number | null;
  updatedAt: string;
  stale: boolean;
}

export interface DriverProfile {
  userId: number;
  storeId: number;
  fullName: string;
  phone?: string | null;
  vehicleType: string;
  vehiclePlate?: string | null;
  onlineStatus: 'OFFLINE' | 'AVAILABLE' | 'BUSY';
  maxConcurrentOrders: number;
  activeOrderCount: number;
  lastSeenAt?: string | null;
  currentLocation?: DriverLocation | null;
}

export interface AvailableOrderSummary {
  orderId: number;
  orderCode?: string | null;
  storeId: number;
  maskedArea: string;
  distanceKm?: number | null;
  fee: number;
  codAmount: number;
  paymentMethod: string;
  paymentStatus: string;
  readyAt: string;
}

export interface ProofInfo {
  kind: string;
  capturedAt?: string | null;
  imageUrl?: string | null;
  distanceMeters?: number | null;
}

export interface RouteGeometry {
  type: 'LineString';
  coordinates: Array<[number, number]>;
}

export interface DriverShipment {
  orderId: number;
  shipmentId: number;
  storeId: number;
  shipperId?: number | null;
  status: 'CREATED' | 'ASSIGNED' | 'PICKED_UP' | 'SHIPPING' | 'DELIVERED' | 'FAILED' | 'CANCELLED';
  phase: string;
  version: number;
  attemptNumber: number;
  customerName: string;
  phone: string;
  address: string;
  customerLocation?: GeoPoint | null;
  storeLocation?: GeoPoint | null;
  routeGeometry?: RouteGeometry | null;
  routeIsFallback: boolean;
  distanceKm?: number | null;
  fee: number;
  codAmount: number;
  paymentMethod: string;
  paymentStatus: string;
  proof?: ProofInfo | null;
  assignedAt?: string | null;
  arrivedStoreAt?: string | null;
  pickedUpAt?: string | null;
  deliveredAt?: string | null;
  failedAt?: string | null;
  failureCode?: string | null;
  failureNote?: string | null;
  createdAt: string;
  updatedAt: string;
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
  status: 'COLLECTED_BY_RIDER' | 'REMITTED_TO_STORE' | 'DISCREPANCY';
  note?: string | null;
  collectedAt: string;
  remittedAt?: string | null;
}

export interface CodSummary {
  totalPendingAmount: number;
  totalRemittedAmount: number;
  pendingCount: number;
  items: CodSettlementItem[];
}
