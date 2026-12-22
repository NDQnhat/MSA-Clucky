import { getBrowserLocale } from "../i18n/locale";
import { useFeedback } from "../components/feedback";
import { getTranslator } from "../i18n/translator";
import { useTranslation } from "react-i18next";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { AdminOrder, AdminOrderStatus } from "../types/order";

import {

  orderStatusLabels,
  type AdminDemoAction,
} from "../lib/order-demo";
import { useAuthState } from "./AuthContext";
import { getSessionState } from "../lib/session";
import { loadOrderItemImages, orderItemImage, type OrderItemImages } from "../lib/order-item-images";
import {
  ordersApi,
  paymentsApi,
  getErrorMessage,
  refundsApi,
  storesApi,
  type BackendOrder,
  type BackendRefund,
  type Store,
} from "../lib/api";
import { pickLocalized } from "../lib/bilingual";

const ORDER_PAGE_SIZE = 200;
const MAX_ORDER_PAGES = 5;
const OPEN_REFUND_STATUSES = ["PENDING", "APPROVED", "PROCESSING", "WAITING_BANK_DETAILS"];

export interface StoreOpenState {
  isOpen: boolean;
  statusCode: "OPEN" | "OUTSIDE_HOURS" | "CLOSED_TEMP" | "CLOSED";
  statusLabel: string;
  bannerTitle: string;
  bannerDescription: string;
  openTime: string;
  closeTime: string;
  currentTimeVn: string;
}

function parseMinutes(hhmm?: string): number | null {
  if (!hhmm) return null;
  const parts = hhmm.trim().split(":");
  if (parts.length < 2) return null;
  const h = Number(parts[0]);
  const m = Number(parts[1]);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

function getCurrentVnMinutes(): { minutes: number; formatted: string } {
  const now = new Date();
  const formatted = new Intl.DateTimeFormat("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(now);
  const mins = parseMinutes(formatted);
  return {
    minutes: mins ?? now.getHours() * 60 + now.getMinutes(),
    formatted,
  };
}

export function evaluateStoreOpenState(store: Store | null | undefined): StoreOpenState {
  const t = getTranslator(getBrowserLocale());
  const { minutes: nowMins, formatted: currentTimeVn } = getCurrentVnMinutes();
  const openTime = (store?.openTime || "09:00").slice(0, 5);
  const closeTime = (store?.closeTime || "22:30").slice(0, 5);
  const storeName = pickLocalized(store?.nameI18n, store?.name, getBrowserLocale()) || "Clucky";

  if (!store) {
    return {
      isOpen: true,
      statusCode: "OPEN",
      statusLabel: t("business:storeStatus.openShiftLabel", { openTime, closeTime }),
      bannerTitle: t("business:storeStatus.openBannerTitle"),
      bannerDescription: "",
      openTime,
      closeTime,
      currentTimeVn,
    };
  }

  const rawStatus = String(store.status || "OPEN");
  if (rawStatus === "CLOSED_TEMP") {
    return {
      isOpen: false,
      statusCode: "CLOSED_TEMP",
      statusLabel: t("business:storeStatus.closedTempLabel", { openTime, closeTime }),
      bannerTitle: t("business:storeStatus.closedTempBannerTitle", { storeName }),
      bannerDescription: t("business:storeStatus.closedTempBannerDesc", { openTime, closeTime }),
      openTime,
      closeTime,
      currentTimeVn,
    };
  }

  if (rawStatus === "CLOSED" || rawStatus === "INACTIVE") {
    return {
      isOpen: false,
      statusCode: "CLOSED",
      statusLabel: t("business:storeStatus.closedLabel", { openTime, closeTime }),
      bannerTitle: t("business:storeStatus.closedBannerTitle", { storeName }),
      bannerDescription: t("business:storeStatus.closedBannerDesc", { openTime, closeTime }),
      openTime,
      closeTime,
      currentTimeVn,
    };
  }

  const openMins = parseMinutes(openTime);
  const closeMins = parseMinutes(closeTime);
  let withinHours = true;
  if (openMins !== null && closeMins !== null) {
    if (openMins <= closeMins) {
      withinHours = nowMins >= openMins && nowMins <= closeMins;
    } else {
      withinHours = nowMins >= openMins || nowMins <= closeMins;
    }
  }

  if (store.isOpenNow === false || !withinHours) {
    return {
      isOpen: false,
      statusCode: "OUTSIDE_HOURS",
      statusLabel: t("business:storeStatus.outsideHoursLabel", { openTime, closeTime }),
      bannerTitle: t("business:storeStatus.outsideHoursBannerTitle", { openTime, closeTime }),
      bannerDescription: t("business:storeStatus.outsideHoursBannerDesc", {
        currentTime: currentTimeVn,
        storeName,
        openTime,
        closeTime,
      }),
      openTime,
      closeTime,
      currentTimeVn,
    };
  }

  return {
    isOpen: true,
    statusCode: "OPEN",
    statusLabel: t("business:storeStatus.openShiftLabel", { openTime, closeTime }),
    bannerTitle: t("business:storeStatus.openBannerTitle"),
    bannerDescription: "",
    openTime,
    closeTime,
    currentTimeVn,
  };
}

const storageKey = "clucky-admin-orders-demo-v2";

export function mapBackendOrderToAdminOrder(be: BackendOrder, images: OrderItemImages = new Map()): AdminOrder {
  const statusMap: Record<string, AdminOrderStatus> = {
    PENDING_PAYMENT: "PENDING_PAYMENT",
    CONFIRMED: "CONFIRMED",
    PREPARING: "PREPARING",
    READY: "READY",
    SHIPPING: "SHIPPING",
    COMPLETED: "COMPLETED",
    DELIVERY_FAILED: "DELIVERY_FAILED",
    CANCELLED: "CANCELLED",
  };
  const status = statusMap[be.status] || "CONFIRMED";

  const items = (be.items || []).map((it) => ({
    id: String(it.id),
    itemName: it.itemName,
    quantity: it.quantity,
    unitPrice: Number(it.unitPrice),
    lineTotal: Number(it.lineTotal),
    options: it.optionsSnapshot ? JSON.stringify(it.optionsSnapshot) : undefined,
    image: orderItemImage(it, images),
    note: it.note,
  }));

  const timeline = (be.timeline && be.timeline.length > 0)
    ? be.timeline.map((tl) => ({
        status: statusMap[tl.toStatus] || "CONFIRMED",
        title: orderStatusLabels[statusMap[tl.toStatus] || "CONFIRMED"] || tl.toStatus,
        description: tl.reason || tl.toStatus,
        time: tl.createdAt,
        actor: tl.changedRole,
      }))
    : [
        {
          status,
          title: orderStatusLabels[status] || status,
          description: status,
          time: be.createdAt,
        },
      ];

  return {
    id: String(be.id),
    orderCode: be.orderCode,
    queueNumber: be.queueNumber ?? undefined,
    customerName: be.receiverName || `Customer #${be.customerId}`,
    customerPhone: be.receiverPhone || "",
    storeId: String(be.storeId),
    storeName: `Clucky #${be.storeId}`,
    orderType: be.type || "DELIVERY",
    diningOption: be.diningOption,
    orderSource: be.orderSource || (be.customerId ? 'WEB' : 'COUNTER'),
    status,
    paymentMethod: (be.paymentMethod as AdminOrder["paymentMethod"]) || (status === "PENDING_PAYMENT" ? "BANK_TRANSFER" : "COD"),
    paymentStatus: be.paymentStatus ?? "UNKNOWN",
    merchantPaymentStatus: be.merchantPaymentStatus,
    items,
    subtotal: Number(be.subtotal),
    discount: Number(be.discountAmount || 0),
    shippingFee: Number(be.shippingFee || 0),
    total: Number(be.totalAmount),
    deliveryAddress: be.deliveryAddress,
    note: be.note,
    time: be.createdAt,
    createdAt: be.createdAt,
    updatedAt: be.updatedAt,
    version: be.version,
    timeline,
  };
}

function initialOrders(): AdminOrder[] {
  return [];
}

interface OrderWorkspace {
  orders: AdminOrder[];
  stores: Store[];
  currentStore: Store | null;
  storeOpenState: StoreOpenState;
  loading: boolean;
  storageError: string;
  actionError: string;
  refundLoadError: string;
  ordersTruncated: boolean;
  updateStatus: (
    id: string,
    status: AdminOrderStatus,
    reason?: string,
  ) => Promise<boolean>;
  confirmCOD: (id: string) => Promise<boolean>;
  reviewRefund: (
    id: string,
    action: "APPROVED" | "REJECTED",
    note: string,
  ) => Promise<boolean>;
  createRefund: (data: {
    orderId: number;
    reason: string;
    bankBin: string;
    bankName?: string;
    bankAccountNo: string;
    bankAccountName: string;
  }) => Promise<boolean>;
  refreshOrders: () => Promise<void>;
  refreshStores: () => Promise<void>;
}

const OrderContext = createContext<OrderWorkspace | null>(null);

export function OrderProvider({ children }: { children: React.ReactNode }) {
  const [allOrders, setOrders] = useState<AdminOrder[]>(initialOrders);
  const [stores, setStores] = useState<Store[]>([]);
  const storesRef = useRef<Store[]>([]);
  storesRef.current = stores;
  const [clockTick, setClockTick] = useState(0);
  const latest = useRef(allOrders);
  const [loading, setLoading] = useState(true);
  const [loadedRevision, setLoadedRevision] = useState(-1);
  const [ordersTruncated, setOrdersTruncated] = useState(false);
  const [refundLoadError, setRefundLoadError] = useState("");

  const [actionError, setActionError] = useState("");
  useFeedback(actionError);
  const [loadError, setLoadError] = useState("");
  useFeedback(loadError);
  const storageError = loadError;
  const { user } = useAuthState();
  const { i18n } = useTranslation();
  const lang = i18n.resolvedLanguage || i18n.language || getBrowserLocale();
  const langRef = useRef(lang);
  langRef.current = lang;

  const fetchStores = useCallback(async (signal?: AbortSignal) => {
    if (!user) return;
    const revision = getSessionState().revision;
    try {
      const list = await storesApi.list(undefined, signal);
      if (signal?.aborted || revision !== getSessionState().revision) return;
      if (Array.isArray(list)) {
        setStores(list);
      }
    } catch {
      // Ignore background store fetch errors so no false toast pops up
    }
  }, [user]);

  const refreshStores = useCallback(() => fetchStores(), [fetchStores]);

  useEffect(() => {
    setStores([]);
    if (!user) {
      return;
    }
    const controller = new AbortController();
    void fetchStores(controller.signal);
    const timer = window.setInterval(() => {
      void fetchStores(controller.signal);
      setClockTick((t) => t + 1);
    }, 30000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [user, fetchStores]);

  const currentStore = useMemo(() => {
    if (!stores.length || !user?.storeId) return null;
    const targetStoreId = Number(user.storeId);
    return stores.find((s) => Number(s.id) === targetStoreId) || null;
  }, [stores, user?.storeId]);

  const storeOpenState = useMemo(() => {
    void clockTick;
    void lang;
    return evaluateStoreOpenState(currentStore);
  }, [currentStore, clockTick, lang]);

  useEffect(() => {
    if (!stores.length) return;
    setOrders((prev) => {
      let changed = false;
      const next = prev.map((order) => {
        const matched = stores.find((s) => Number(s.id) === Number(order.storeId));
        if (!matched) return order;
        const localized = pickLocalized(matched.nameI18n, matched.name, lang);
        if (!localized || localized === order.storeName) return order;
        changed = true;
        return { ...order, storeName: localized };
      });
      if (!changed) return prev;
      latest.current = next;
      return next;
    });
  }, [stores, lang]);

  const refreshOrders = useCallback(async () => {
    if (!user) return;
    const revision = getSessionState().revision;
    try {
      const storeIdParam =
        user?.role === "ADMIN" || !user?.storeId ? undefined : Number(user.storeId);
      const canReadRefunds = user?.role === "ADMIN" || user?.role === "STORE_MANAGER";

      const loadAllOrders = async (): Promise<{ rows: BackendOrder[]; truncated: boolean }> => {
        const rows: BackendOrder[] = [];
        let truncated = false;
        for (let page = 0; page < MAX_ORDER_PAGES; page++) {
          const batch = await ordersApi.list({ storeId: storeIdParam, page, size: ORDER_PAGE_SIZE });
          if (revision !== getSessionState().revision) return { rows: [], truncated: false };
          if (!Array.isArray(batch)) break;
          rows.push(...batch);
          if (batch.length < ORDER_PAGE_SIZE) return { rows, truncated: false };
          if (page === MAX_ORDER_PAGES - 1) truncated = true;
        }
        return { rows, truncated };
      };

      let refundErrorText = "";
      const [orderResult, remoteRefunds, images] = await Promise.all([
        loadAllOrders(),
        canReadRefunds
          ? refundsApi.list({ storeId: storeIdParam, size: ORDER_PAGE_SIZE }).catch((err) => {
              refundErrorText = getErrorMessage(err);
              return [] as BackendRefund[];
            })
          : Promise.resolve([] as BackendRefund[]),
        loadOrderItemImages(),
      ]);
      if (revision !== getSessionState().revision) return;
      const remoteOrders = orderResult.rows;
      setOrdersTruncated(orderResult.truncated);
      setRefundLoadError(refundErrorText);

      if (Array.isArray(remoteOrders)) {
        const refundByOrderId = new Map<number, BackendRefund>();
        if (Array.isArray(remoteRefunds)) {
          for (const ref of remoteRefunds) {
            if (ref.orderId != null) {
              refundByOrderId.set(Number(ref.orderId), ref);
            }
          }
        }
        const activeStores = storesRef.current;
        const activeLang = langRef.current;
        const mapped = remoteOrders.map((bo) => {
          const adminOrder = mapBackendOrderToAdminOrder(bo, images);
          const storeMatch = activeStores.find((s) => Number(s.id) === Number(bo.storeId));
          if (storeMatch) {
            const localizedStoreName = pickLocalized(storeMatch.nameI18n, storeMatch.name, activeLang);
            if (localizedStoreName) adminOrder.storeName = localizedStoreName;
          }
          const ref = refundByOrderId.get(Number(bo.id));
          if (ref) {
            adminOrder.hasRefundRequest = OPEN_REFUND_STATUSES.includes(ref.status);
            adminOrder.refundRequestId = ref.id;
            adminOrder.refundReason = ref.reason;
            adminOrder.refundAmount = Number(ref.amount);
            adminOrder.refundStatus = ref.status as AdminOrder["refundStatus"];
            adminOrder.refundData = ref;
          }
          return adminOrder;
        });
        latest.current = mapped;
        setOrders(mapped);
        setLoadedRevision(revision);
        setLoadError("");
      }
    } catch (error) {
      if (revision === getSessionState().revision) {
        latest.current = [];
        setOrders([]);
        setOrdersTruncated(false);
        setLoadError(getErrorMessage(error));
      }
    }
  }, [user]);

  useEffect(() => {
    latest.current = [];
    setOrders([]);
    setActionError("");
    setLoadError("");
    setRefundLoadError("");
    setOrdersTruncated(false);
    try { localStorage.removeItem(storageKey); } catch {}
    if (!user) { setLoading(false); return; }
    let cancelled = false;
    setLoading(true);
    void refreshOrders().finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [user, refreshOrders]);

  const orders = useMemo(
    () =>
      (loadedRevision === getSessionState().revision ? allOrders : []).filter(
        (order) =>
          user && (user.role === "ADMIN" || order.storeId === String(user.storeId)),
      ),
    [allOrders, user, loadedRevision],
  );

  const perform = useCallback(
    async (id: string, action: AdminDemoAction): Promise<boolean> => {
      if (!user) return false;
      const revision = getSessionState().revision;
      const order = latest.current.find((entry) => entry.id === id);
      const translate = getTranslator(getBrowserLocale());
      if (!order) {
        setActionError(translate("errors:RESOURCE_NOT_FOUND"));
        return false;
      }
      setActionError("");
      try {
        if (action.type === "STATUS") {
          const saved = await ordersApi.updateStatus(id, {
            status: action.status,
            note: action.reason,
            version: order.version,
          });
          if (revision !== getSessionState().revision) return false;
          latest.current = latest.current.map((entry) => {
            if (entry.id !== id) return entry;
            const updated = mapBackendOrderToAdminOrder(saved);
            return {
              ...entry,
              ...updated,
              storeName: entry.storeName || updated.storeName,
              items: updated.items.map(item => ({
                ...item,
                image: entry.items.find(previous => previous.id === item.id)?.image ?? item.image,
              })),
            };
          });
        } else if (action.type === "COD") {
          await paymentsApi.collectCod(id);
          if (revision !== getSessionState().revision) return false;
          await refreshOrders();
          return true;
        } else {
          if (!order.refundRequestId) {
            setActionError(translate("errors:RESOURCE_NOT_FOUND"));
            return false;
          }
          const saved = await refundsApi.review(order.refundRequestId,
            action.decision === "APPROVED" ? "APPROVE" : "REJECT", action.note);
          if (revision !== getSessionState().revision) return false;
          latest.current = latest.current.map((entry) => entry.id === id
            ? {
                ...entry,
                refundStatus: saved.status,
                hasRefundRequest: OPEN_REFUND_STATUSES.includes(saved.status),
              }
            : entry);
        }
        setOrders(latest.current);
        return true;
      } catch (error) {
        if (revision !== getSessionState().revision) return false;
        setActionError(getErrorMessage(error));
        await refreshOrders();
        return false;
      }
    },
    [user, refreshOrders],
  );

  const updateStatus = useCallback(
    (id: string, status: AdminOrderStatus, reason?: string) =>
      perform(id, { type: "STATUS", status, reason }),
    [perform],
  );

  const confirmCOD = useCallback(
    (id: string) => perform(id, { type: "COD" }),
    [perform],
  );

  const reviewRefund = useCallback(
    (id: string, decision: "APPROVED" | "REJECTED", note: string) =>
      perform(id, { type: "REFUND", decision, note }),
    [perform],
  );

  const createRefund = useCallback(
    async (data: { orderId: number; reason: string; bankBin: string; bankName?: string; bankAccountNo: string; bankAccountName: string }) => {
      try {
        await refundsApi.create(data);
        await refreshOrders();
        return true;
      } catch (error) {
        setActionError(getErrorMessage(error));
        return false;
      }
    },
    [refreshOrders]
  );

  const value = useMemo(
    () => ({
      orders,
      stores,
      currentStore,
      storeOpenState,
      loading,
      storageError,
      actionError,
      refundLoadError,
      ordersTruncated,
      updateStatus,
      confirmCOD,
      reviewRefund,
      createRefund,
      refreshOrders,
      refreshStores,
    }),
    [
      orders,
      stores,
      currentStore,
      storeOpenState,
      loading,
      storageError,
      actionError,
      refundLoadError,
      ordersTruncated,
      updateStatus,
      confirmCOD,
      reviewRefund,
      createRefund,
      refreshOrders,
      refreshStores,
    ],
  );

  return (
    <OrderContext.Provider value={value}>{children}</OrderContext.Provider>
  );
}

export function useOrders() {
  const context = useContext(OrderContext);
  if (!context) throw new Error("useOrders requires OrderProvider");
  return context;
}
