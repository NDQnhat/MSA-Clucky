import i18n from "../../i18n/index.ts";
import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { getBrowserLocale } from "../../i18n/locale";
import { getTranslator } from "../../i18n/translator";
import {
  Store,
  Search,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  Sparkles,
  Calendar,
  ChevronLeft,
  ChevronRight,
  FileSpreadsheet,
  Clock,
  Lock,
} from "lucide-react";
import { message } from "../../components/feedback";
import { useAuth } from "../../context/AuthContext";
import { useOrders } from "../../context/OrderContext";
import {
  ordersApi,
  paymentsApi,
  type BackendOrder,
  type BackendCounterReceipt,
  type CounterCollectionPayload,
  type Store as StoreModel,
  shipmentSimulationApi,
  type ShipmentSimulationTracking,
  getErrorMessage,
} from "../../lib/api";
import {
  exportStaffDailyOrdersExcel,
  formatDateLabelVn,
  shiftDateYmd,
} from "../../utils/orderExcelExport";
import {
  type StaffOrder,
  type StaffOrderItem,
  type PaymentMethod,
  type OrderSource,
  type DiningOption,
  type PaymentStatus,
} from "../../mocks/mockStaffOrders";
import type { AdminOrder, AdminOrderStatus } from "../../types/order";
import { OrderCard } from "./components/OrderCard";
import { OrderDetailDrawer } from "../Orders/components/OrderDetailDrawer";
import { CounterOrderModal } from "./components/CounterOrderModal";
import { CounterPaymentModal } from "./components/CounterPaymentModal";
import { ReceiptBillModal } from "./components/ReceiptBillModal";
import styles from "./staff-orders.module.css";
import { loadOrderItemImages, orderItemImage, type OrderItemImages } from "../../lib/order-item-images";
import { pickLocalized } from "../../lib/bilingual";
import { useOrderAlerts } from "../../hooks/useOrderAlerts";
import { OrderSoundButton } from "../../components/ui/OrderSoundButton";

type WorkQueueKey =
  | "PENDING_PAYMENT"
  | "CONFIRMED"
  | "PREPARING"
  | "READY"
  | "SHIPPING"
  | "NEEDS_RESOLUTION"
  | "DELIVERY_FAILED"
  | "COMPLETED";

const businessDate = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });

async function loadStoreDayOrders(storeId: number, date: string): Promise<BackendOrder[]> {
  const result: BackendOrder[] = [];
  for (let page = 0; ; page++) {
    const batch = await ordersApi.list({ storeId, date, page, size: 200 });
    result.push(...batch);
    if (batch.length < 200) return result;
  }
}

export function fromBackendOrderToStaffOrder(
  bo: BackendOrder,
  images: OrderItemImages = new Map(),
  storesList: StoreModel[] = [],
  fallbackDailyQueue?: number,
): StaffOrder {
  const qNum = bo.queueNumber && bo.queueNumber > 0 ? bo.queueNumber : (fallbackDailyQueue ?? 1);
  const createdDate = bo.createdAt ? new Date(bo.createdAt) : new Date();
  const timeStr = createdDate.toLocaleTimeString("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const lang = getBrowserLocale();

  const staffItems: StaffOrderItem[] = (bo.items || []).map((item, idx) => {
    let optionsStr: string | undefined = undefined;
    if (item.optionsSnapshot) {
      if (typeof item.optionsSnapshot === "string") {
        optionsStr = item.optionsSnapshot;
      } else if (Array.isArray(item.optionsSnapshot)) {
        optionsStr = (item.optionsSnapshot as any[])
          .map((opt: any) =>
            pickLocalized(opt.nameI18n, opt.name, lang) ||
            pickLocalized(opt.groupNameI18n, opt.groupName, lang)
          )
          .filter(Boolean)
          .join(", ");
      } else {
        optionsStr = JSON.stringify(item.optionsSnapshot);
      }
    }
    return {
      id: `item-${bo.id}-${item.id || idx}`,
      itemName: pickLocalized(item.itemNameI18n, item.itemName, lang),
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      lineTotal: item.lineTotal,
      note: item.note,
      options: optionsStr,
      image: orderItemImage(item, images),
    };
  });

  const tr = getTranslator(lang);
  const orderSrc: OrderSource =
    bo.orderSource === "COUNTER" || !bo.customerId ? "COUNTER" : "WEB";
  const diningOpt: DiningOption | undefined =
    bo.diningOption === "TAKE_AWAY" || bo.diningOption === "DINE_IN"
      ? bo.diningOption
      : undefined;
  const matchedStore = storesList.find((s) => Number(s.id) === Number(bo.storeId));

  return {
    id: String(bo.id),
    orderCode: bo.orderCode,
    queueNumber: qNum,
    orderSource: orderSrc,
    diningOption: diningOpt,
    customerName:
      bo.receiverName ||
      (bo.customerId
        ? tr("business:stafforderspage.registeredCustomerFallback", { id: bo.customerId })
        : tr("business:stafforderspage.counterCustomerFallback", { queue: qNum })),
    customerPhone: bo.receiverPhone || "",
    storeId: String(bo.storeId),
    storeName:
      pickLocalized(matchedStore?.nameI18n, matchedStore?.name, lang) ||
      bo.storeName ||
      tr("business:stafforderspage.branchFallback", { id: bo.storeId }),
    orderType: bo.type === "DELIVERY" ? "DELIVERY" : "PICKUP",
    deliveryAddress: bo.deliveryAddress,
    status: (bo.status as AdminOrderStatus) || "CONFIRMED",
    paymentMethod: (bo.paymentMethod || "CASH") as PaymentMethod,
    collectionMethod: bo.collectionMethod,
    paymentStatus: (bo.paymentStatus || "PENDING") as PaymentStatus,
    merchantPaymentStatus: bo.merchantPaymentStatus,
    items: staffItems,
    subtotal: bo.subtotal || bo.totalAmount || 0,
    discount: bo.discountAmount || 0,
    shippingFee: bo.shippingFee || 0,
    total: bo.totalAmount || 0,
    note: bo.note,
    time: timeStr,
    createdAt: bo.createdAt || new Date().toISOString(),
    updatedAt: bo.updatedAt,
    version: bo.version ?? 0,
    printCount: 0,
  };
}

function mapDailyStaffOrders(
  backendList: BackendOrder[],
  images: OrderItemImages,
  storesList: StoreModel[],
): StaffOrder[] {
  const sortedAsc = [...backendList].sort(
    (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime() || Number(a.id) - Number(b.id),
  );
  const dailyIdxById = new Map<number, number>();
  sortedAsc.forEach((bo, idx) => {
    dailyIdxById.set(Number(bo.id), (idx % 999) + 1);
  });
  return backendList.map((order) =>
    fromBackendOrderToStaffOrder(order, images, storesList, dailyIdxById.get(Number(order.id))),
  );
}

export function StaffOrdersPage() {
  const { t, i18n } = useTranslation();
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const linkedOrderId = searchParams.get("orderId");
  const { stores, currentStore, storeOpenState, refreshStores } = useOrders();
  const storesRef = useRef<StoreModel[]>(stores);
  storesRef.current = stores;
  const [isExportingExcel, setIsExportingExcel] = useState(false);

  const alerts = useOrderAlerts();
  const { observe } = alerts;

  // 2. Data Layer: Khởi tạo danh sách đơn hàng (trống ban đầu, load từ backend API)
  const [orders, setOrders] = useState<StaffOrder[]>([]);
  const [trackingById, setTrackingById] = useState<Record<string, ShipmentSimulationTracking>>({});
  const completedTrackingReadRef = useRef(new Map<string, number>());
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [fetchError, setFetchError] = useState<string>("");
  const [selectedDate, setSelectedDate] = useState(businessDate);
  const imageMapRef = useRef<OrderItemImages | null>(null);
  const todayRef = useRef(businessDate());
  const fetchRevisionRef = useRef(0);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const today = businessDate();
      if (today !== todayRef.current) {
        const previous = todayRef.current;
        todayRef.current = today;
        setSelectedDate(date => date === previous ? today : date);
      }
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const isFirstLoadDoneRef = useRef<boolean>(false);

  // Hàm load danh sách đơn từ backend API
  const fetchOrders = useCallback(async (isSilent = false) => {
    const revision = ++fetchRevisionRef.current;
    const storeIdNum = Number(user?.storeId || currentStore?.id || 0);
    if (!storeIdNum || storeIdNum <= 0) {
      setOrders([]);
      setFetchError(t("business:posUi.noBranch"));
      if (!isSilent) setIsLoading(false);
      return;
    }
    if (!isSilent) setIsLoading(true);
    try {
      const [backendList, images] = await Promise.all([
        loadStoreDayOrders(storeIdNum, selectedDate),
        imageMapRef.current ? Promise.resolve(imageMapRef.current) : loadOrderItemImages(),
      ]);
      if (revision !== fetchRevisionRef.current) return;
      imageMapRef.current = images;
      const converted = mapDailyStaffOrders(backendList || [], images, storesRef.current);
      setOrders(converted);
      setFetchError("");
      observe(converted, `${storeIdNum}:${selectedDate}`, selectedDate === businessDate());
      isFirstLoadDoneRef.current = true;
    } catch (err) {
      if (revision !== fetchRevisionRef.current) return;
      console.warn("Lỗi tải danh sách đơn hàng từ backend cart-order-service:", err);
      setFetchError(getErrorMessage(err));
    } finally {
      if (!isSilent && revision === fetchRevisionRef.current) setIsLoading(false);
    }
  }, [user?.storeId, currentStore?.id, selectedDate, observe, t]);

  // Sync localized branch name when stores list or UI language updates
  const lang = i18n.resolvedLanguage || i18n.language || "vi";
  useEffect(() => {
    if (!stores.length) return;
    setOrders((prev) =>
      prev.map((o) => {
        const matched = stores.find((s) => Number(s.id) === Number(o.storeId));
        const localizedName = matched ? pickLocalized(matched.nameI18n, matched.name, lang) : "";
        return localizedName && localizedName !== o.storeName
          ? { ...o, storeName: localizedName }
          : o;
      }),
    );
  }, [stores, lang]);

  useEffect(() => {
    fetchOrders(false);
  }, [fetchOrders, lang]);

  // Shipping Service owns the attempt state. Keep failed shipments visible even
  // while the corresponding Order remains SHIPPING pending manager resolution.
  const trackedOrderIds = useMemo(() => orders
    .filter(order => order.orderType === 'DELIVERY' && ['READY', 'SHIPPING', 'DELIVERY_FAILED', 'COMPLETED'].includes(order.status))
    .map(order => order.id).sort().join(','), [orders]);
  const completedOrderIds = useMemo(() => orders
    .filter(order => order.orderType === 'DELIVERY' && order.status === 'COMPLETED')
    .map(order => order.id).sort().join(','), [orders]);

  useEffect(() => {
    if (!trackedOrderIds) { setTrackingById({}); return; }
    const controller = new AbortController();
    const ids = trackedOrderIds.split(',');
    const trackedIds = new Set(ids);
    const completedIds = new Set(completedOrderIds ? completedOrderIds.split(',') : []);
    for (const id of completedTrackingReadRef.current.keys()) {
      if (!trackedIds.has(id)) completedTrackingReadRef.current.delete(id);
    }
    setTrackingById(previous => {
      if (Object.keys(previous).every(id => trackedIds.has(id))) return previous;
      return Object.fromEntries(Object.entries(previous).filter(([id]) => trackedIds.has(id)));
    });
    let fetching = false;
    const load = async () => {
      if (fetching) return;
      // Completed delivery details are terminal. Read once per order; retry
      // failures after a minute instead of polling every historical delivery.
      const now = Date.now();
      const idsToRead = ids.filter(id => {
        if (!completedIds.has(id)) return true;
        const previousRead = completedTrackingReadRef.current.get(id);
        return previousRead === undefined || (Number.isFinite(previousRead) && now - previousRead >= 60_000);
      });
      if (!idsToRead.length) return;
      fetching = true;
      try {
        const results = await Promise.all(idsToRead.map(async id => {
          try { return [id, await shipmentSimulationApi.tracking(id, controller.signal)] as const; }
          catch { return null; }
        }));
        if (!controller.signal.aborted) {
          results.forEach((result, index) => {
            const id = idsToRead[index];
            if (completedIds.has(id)) completedTrackingReadRef.current.set(id, result ? Infinity : now);
          });
          setTrackingById(previous => {
            const next = { ...previous };
            for (const id of Object.keys(next)) if (!trackedIds.has(id)) delete next[id];
            for (const result of results) if (result) next[result[0]] = result[1];
            return next;
          });
        }
      } finally { fetching = false; }
    };
    void load();
    const interval = window.setInterval(() => { if (!document.hidden) void load(); }, 2500);
    return () => { controller.abort(); window.clearInterval(interval); };
  }, [trackedOrderIds, completedOrderIds]);

  // 3. Tab công việc hiện tại (Mặc định vào tab 'CONFIRMED' - Mới xác nhận)
  const [activeTab, setActiveTab] = useState<WorkQueueKey>("CONFIRMED");
  const awaitingAutoCashCollectionIdsRef = useRef(new Set<string>());

  useEffect(() => {
    let collectionSettled = false;
    for (const pendingId of awaitingAutoCashCollectionIdsRef.current) {
      const latest = orders.find(order => order.id === pendingId);
      if (!latest) continue;
      if (['COLLECTED', 'PAID'].includes(latest.paymentStatus)) {
        awaitingAutoCashCollectionIdsRef.current.delete(pendingId);
        collectionSettled = true;
      } else if (['CANCELLED', 'DELIVERY_FAILED'].includes(latest.status)) {
        awaitingAutoCashCollectionIdsRef.current.delete(pendingId);
      }
    }
    if (collectionSettled) {
      setActiveTab(current => current === 'PENDING_PAYMENT' ? 'CONFIRMED' : current);
    }
  }, [orders]);

  // 4. Tìm kiếm & Sắp xếp
  const [searchQuery, setSearchQuery] = useState("");
  const [sortOrder, setSortOrder] = useState<"NEWEST" | "OLDEST">("NEWEST");

  // 5. Drawer chi tiết đơn
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [linkedOrder, setLinkedOrder] = useState<StaffOrder | null>(null);

  useEffect(() => {
    if (linkedOrderId === null) return;
    const controller = new AbortController();
    setSelectedOrderId(null);
    setLinkedOrder(null);

    // Staff must use the store bound to their authenticated account. The
    // backend also checks this scope in GET /api/orders/{id}.
    const storeId = Number(user?.storeId);
    const numericId = Number(linkedOrderId);
    if (!/^[1-9]\d*$/.test(linkedOrderId) || !Number.isSafeInteger(numericId)
        || !Number.isSafeInteger(storeId) || storeId <= 0) {
      message.warning(t('business:counterPayment.sepayInvalidOrderLink'));
      return () => controller.abort();
    }

    void ordersApi.getById(numericId, controller.signal).then((backendOrder) => {
      if (controller.signal.aborted) return;
      if (Number(backendOrder.id) !== numericId || Number(backendOrder.storeId) !== storeId) {
        message.error(t('business:counterPayment.sepayNoOrderScope'));
        return;
      }
      setLinkedOrder(fromBackendOrderToStaffOrder(
        backendOrder, imageMapRef.current ?? new Map(), storesRef.current,
      ));
      setSelectedOrderId(String(backendOrder.id));
    }).catch((error) => {
      if (!controller.signal.aborted) message.error(getErrorMessage(error));
    });
    return () => controller.abort();
  }, [linkedOrderId, user?.storeId, user?.id, t]);

  const closeOrderDetails = () => {
    setSelectedOrderId(null);
    setLinkedOrder(null);
    if (linkedOrderId !== null) {
      const updatedParams = new URLSearchParams(searchParams);
      updatedParams.delete("orderId");
      setSearchParams(updatedParams, { replace: true });
    }
  };

  // Phase 2: POS Order Modal, Payment Modal, Receipt Bill Modal
  const [isPosModalOpen, setIsPosModalOpen] = useState(false);
  const [paymentModalOrder, setPaymentModalOrder] = useState<StaffOrder | null>(null);
  const collectionAttempt = useRef<{ signature: string; key: string } | null>(null);
  const [receiptModalOrder, setReceiptModalOrder] = useState<StaffOrder | null>(null);
  const [receiptInitialMode, setReceiptInitialMode] = useState<"RECEIPT" | "KOT">("RECEIPT");

  // 7. Auto-polling ngầm (5s khi active, 15s khi background) đồng bộ với backend DB
  useEffect(() => {
    const pollIntervalTime = document.hidden ? 15000 : 5000;
    let active = true;
    let polling = false;

    const intervalId = window.setInterval(async () => {
      if (!isFirstLoadDoneRef.current || polling) return;
      polling = true;
      const revision = fetchRevisionRef.current;
      try {
        const storeIdNum = Number(user?.storeId || currentStore?.id || 0);
        if (!storeIdNum || storeIdNum <= 0) return;
        const backendList = await loadStoreDayOrders(storeIdNum, selectedDate);
        if (active && revision === fetchRevisionRef.current && backendList) {
          const converted = mapDailyStaffOrders(backendList, imageMapRef.current ?? new Map(), storesRef.current);

          observe(converted, `${storeIdNum}:${selectedDate}`, selectedDate === businessDate());
          setOrders(converted);
          setFetchError("");
        }
      } catch {
        // Bỏ qua lỗi kết nối tạm thời khi polling chạy ngầm
      } finally {
        polling = false;
      }
    }, pollIntervalTime);

    return () => {
      active = false;
      window.clearInterval(intervalId);
    };
  }, [observe, user?.storeId, currentStore?.id, selectedDate]);

  // 8. Lắng nghe phím tắt toàn cục: F1 (Nhập đơn nhanh)
  const handleOpenPOS = useCallback(() => {
    if (!storeOpenState.isOpen) {
      return;
    }
    setIsPosModalOpen(true);
  }, [storeOpenState.isOpen]);

  // Xử lý tạo đơn quầy mới từ CounterOrderModal
  const handleCounterOrderSuccess = async (created?: BackendOrder, result?: { cashCollectionNeedsSync: boolean }) => {
    const today = businessDate();
    if (result?.cashCollectionNeedsSync && created?.id) {
      awaitingAutoCashCollectionIdsRef.current.add(String(created.id));
    }
    if (created?.id) {
      const mapped = fromBackendOrderToStaffOrder(
        created,
        imageMapRef.current ?? new Map(),
        storesRef.current,
      );
      setOrders((prev) =>
        prev.some((o) => o.id === mapped.id) ? prev : [mapped, ...prev],
      );
      if (mapped.paymentStatus === "PENDING" && ["BANK_TRANSFER", "SPLIT"].includes(mapped.paymentMethod)) {
        setPaymentModalOrder(mapped);
      }
    }
    if (selectedDate !== today) {
      setSelectedDate(today);
    }
    setActiveTab(created?.paymentStatus === 'PENDING' && created?.orderSource === 'COUNTER'
      ? 'PENDING_PAYMENT' : 'CONFIRMED');
    await fetchOrders(false);
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "F1") {
        event.preventDefault();
        if (storeOpenState.isOpen) {
          handleOpenPOS();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [handleOpenPOS, storeOpenState.isOpen]);

  // 9. Nút làm mới dữ liệu từ backend DB & Xuất Excel theo ngày
  const handleRefresh = () => {
    fetchOrders(false);
    void refreshStores();
    message.success(t("admin:system.refreshed"));
  };

  const handleExportDailyExcel = async () => {
    if (isExportingExcel) return;
    const storeIdNum = Number(user?.storeId || currentStore?.id || 0);
    if (!storeIdNum || storeIdNum <= 0) {
      message.error(t("business:posUi.noBranch"));
      return;
    }
    setIsExportingExcel(true);
    try {
      let receipts: BackendCounterReceipt[];
      try {
        receipts = await paymentsApi.listReceipts(storeIdNum);
      } catch (receiptErr) {
        message.error(t("admin:ui.receiptsLoadErrorExport", { detail: getErrorMessage(receiptErr) }));
        return;
      }
      const receiptsByCode: Record<string, BackendCounterReceipt> = {};
      if (Array.isArray(receipts)) {
        for (const r of receipts) {
          if (r.orderCode && !receiptsByCode[r.orderCode]) {
            receiptsByCode[r.orderCode] = r;
          }
        }
      }
      const branchLabel =
        pickLocalized(currentStore?.nameI18n, currentStore?.name, lang) ||
        user?.storeName ||
        t("business:stafforderspage.branchFallback", { id: storeIdNum });
      const staffLabel = user?.fullName || t("business:stafforderspage.shiftStaffDefault");
      exportStaffDailyOrdersExcel({
        date: selectedDate,
        storeName: branchLabel,
        staffName: staffLabel,
        orders,
        receiptsByCode,
      });
      message.success(t("business:dateFilter.exportSuccess", { count: orders.length }));
    } catch (err) {
      message.error(getErrorMessage(err));
    } finally {
      setIsExportingExcel(false);
    }
  };

  // 10. Chuyển trạng thái đơn (đồng bộ cập nhật về backend cart-order-service)
  const handleStatusChange = async (
    orderId: string,
    nextStatus: AdminOrderStatus,
    reason?: string,
  ) => {
    const numericId = Number(orderId);
    const targetOrder = (linkedOrder?.id === orderId ? linkedOrder : undefined)
      ?? orders.find((o) => o.id === orderId);

    if (nextStatus === 'COMPLETED' && targetOrder?.orderType === 'DELIVERY') {
      message.warning(i18n.t("shipping:ui.aDeliveryOrderCompletesAutomaticallyOnlyAfterShippingServiceConfirmsDelivery"));
      return false;
    }

    if (reason === "COLLECT_COD") {
      if (!Number.isNaN(numericId) && numericId > 0) {
        try {
          await paymentsApi.collectCod(numericId);
          await fetchOrders(false);
          message.success(t("business:pickupFlow.collectionRecorded"));
          return true;
        } catch (err: any) {
          if (
            err?.response?.status === 409 ||
            err?.response?.data?.code === "RESOURCE_CONFLICT" ||
            err?.response?.data?.code === "CONCURRENCY_CONFLICT"
          ) {
            message.warning(t("business:staffactions.orderChanged"));
            await fetchOrders(false);
            return false;
          }
          message.error(t("business:orderdemo.codCollectionError", { error: getErrorMessage(err) }));
          return false;
        }
      }
      return false;
    }

    if (!Number.isNaN(numericId) && numericId > 0) {
      try {
        const updatedBackend = await ordersApi.updateStatus(numericId, {
          status: nextStatus,
          note: reason,
          version: targetOrder?.version,
        });

        const mappedFromBackend = fromBackendOrderToStaffOrder(
          updatedBackend,
          imageMapRef.current ?? new Map(),
          storesRef.current,
          targetOrder?.queueNumber,
        );
        const updatedOrder: StaffOrder = targetOrder
          ? {
              ...targetOrder,
              status: nextStatus,
              version: updatedBackend.version ?? ((targetOrder.version ?? 0) + 1),
              updatedAt: new Date().toISOString(),
            }
          : mappedFromBackend;

        setOrders((prev) =>
          prev.map((order) => {
            if (order.id !== orderId) return order;
            return {
              ...order,
              status: nextStatus,
              version: updatedBackend.version ?? ((order.version ?? 0) + 1),
              updatedAt: new Date().toISOString(),
            };
          }),
        );
        if (linkedOrder?.id === orderId) setLinkedOrder(mappedFromBackend);

        if (nextStatus === "PREPARING") {
          closeOrderDetails();
          setReceiptInitialMode("KOT");
          setReceiptModalOrder(updatedOrder);
          const qFormatted = `#${String(updatedOrder.queueNumber || 1).padStart(3, "0")}`;
          message.success({
            content: t("business:staffactions.kotOpened", {
              queue: qFormatted,
              code: updatedOrder.orderCode,
            }),
            key: `kot-${orderId}-${Date.now()}`,
          });
          return true;
        }

        const statusLabels: Record<string, string> = {
          PREPARING: t("business:staffactions.kitchenAccepted"),
          READY: t("business:staffactions.mealReady"),
          COMPLETED: targetOrder
            ? t("business:staffactions.orderHandedOver", { queue: String(targetOrder.queueNumber).padStart(3, "0") })
            : t("business:staffactions.handedOver"),
        };

        message.success(statusLabels[nextStatus] || t("business:staffactions.statusUpdated"));
        return true;
      } catch (err: any) {
        if (
          err?.response?.status === 409 ||
          err?.response?.data?.code === "RESOURCE_CONFLICT" ||
          err?.response?.data?.code === "CONCURRENCY_CONFLICT"
        ) {
          message.warning(t("business:staffactions.orderChanged"));
          await fetchOrders(false);
          return false;
        }
        console.warn("order status synchronization failed:", err);
        message.error(t("business:staffactions.statusUpdateFailed", { detail: getErrorMessage(err) }));
        return false;
      }
    }
    return false;
  };

  // Thu tiền quầy / đơn tự đặt: luôn mở CounterPaymentModal (Tiền mặt - QR - Mặt + QR)
  const handlePaymentCollect = (order: StaffOrder) => {
    setPaymentModalOrder(order);
  };

  // Xác nhận thu tiền trong CounterPaymentModal (Cơ chế 2 Pha an toàn)
  const handleConfirmPayment = async (data: {
    orderId: string;
    method: PaymentMethod;
    cashTendered: number;
    cashChange: number;
    bankDeclaredAmount: number;
    manualReason?: string;
    refCode?: string;
  }) => {
    // The counter-collection endpoint is reserved for REAL CASH only.
    // BANK_TRANSFER/SPLIT must settle via the SePay webhook-backed session.
    if (data.method !== 'CASH' || data.bankDeclaredAmount !== 0 || data.manualReason || data.refCode) {
      message.error(t('business:counterPayment.sepayNoManual'));
      return false;
    }
    const order =
      paymentModalOrder?.id === data.orderId
        ? paymentModalOrder
        : orders.find((o) => o.id === data.orderId);
    if (!order || order.total <= 0 || order.paymentStatus !== 'PENDING') return false;

    const numericId = Number(order.id);
    const totalDue = order.total;


    const resolvedStoreId = Number(order.storeId || user?.storeId || 0);
    if (!resolvedStoreId || resolvedStoreId <= 0) {
      message.error(t("business:posUi.noBranch"));
      return false;
    }

    const collectionPayload: CounterCollectionPayload = {
      orderId: numericId,
      orderCode: order.orderCode,
      queueNumber: order.queueNumber,
      storeId: resolvedStoreId,
      totalDue,
      method: 'CASH',
      cashAmount: totalDue,
      cashTendered: data.cashTendered,
      bankAmount: 0,
      manualAcceptance: false,
    };

    // Pha 1: Ghi nhận thu tiền tại quầy qua payment-service
    const signature = JSON.stringify(collectionPayload);
    if (collectionAttempt.current?.signature !== signature) {
      collectionAttempt.current = { signature, key: crypto.randomUUID() };
    }
    const receipt = await paymentsApi.collectCounter(collectionPayload, collectionAttempt.current.key);

    // Pha 1 thành công (HTTP 201)
    setPaymentModalOrder(null);
    const collectionAccepted = receipt.collectionStatus === "ACCEPTED";
    const collectedOrder: StaffOrder = {
      ...order,
      paymentStatus: collectionAccepted ? "COLLECTED" : order.paymentStatus,
      paymentMethod: data.method,
      receiptId: receipt.id,
      receiptCode: receipt.receiptCode,
      cashTendered: data.cashTendered,
      cashChange: receipt.cashChange ?? data.cashChange,
      bankDeclaredAmount: data.bankDeclaredAmount,
      bankRefCode: receipt.bankRefCode || data.refCode,
      manualAcceptanceReason: data.manualReason,
      cashierName: receipt.staffName || user?.fullName || t("business:staffactions.cashier"),
      printCount: receipt.printCount ?? 0,
      updatedAt: new Date().toISOString(),
    };

    // Chỉ hiển thị đã thu khi Order Service đã chấp nhận collection qua event.
    setOrders((prev) =>
      prev.map((o) => (o.id === order.id ? collectedOrder : o)),
    );

    // Tự động bật Modal Bill K80 cho thu ngân in bill
    setReceiptModalOrder(collectedOrder);
    setReceiptInitialMode("RECEIPT");

    if (receipt.collectionStatus === "PENDING") {
      message.info(t("business:staffactions.collectionRecordedForOrder", {
        queue: String(order.queueNumber).padStart(3, "0"),
      }));
      await fetchOrders(true);
      return true;
    }

    if (collectionAccepted) {
      message.success(
        t("business:staffactions.collectionRecordedForOrder", {
          queue: String(order.queueNumber).padStart(3, "0"),
        }),
      );
    } else {
      message.warning(t("business:staffactions.orderChanged"));
    }
    await fetchOrders(true);
    return collectionAccepted;
  };

  const handleSepayConfirmed = useCallback(async (confirmedOrder: BackendOrder) => {
    // Called ONLY after SePay reports PAID and Order Service confirms the
    // corresponding order state. Never infer success from displaying a QR.
    await fetchOrders(true);
    setPaymentModalOrder(null);
    setReceiptModalOrder(fromBackendOrderToStaffOrder(
      confirmedOrder, imageMapRef.current ?? new Map(), storesRef.current,
      paymentModalOrder?.queueNumber,
    ));
    setReceiptInitialMode('RECEIPT');
    message.success(t('business:counterPayment.sepayConfirmed'));
  }, [fetchOrders, paymentModalOrder?.queueNumber, t]);

  const handleChangeCounterPaymentMethod = async (method: 'CASH' | 'BANK_TRANSFER' | 'SPLIT') => {
    if (!paymentModalOrder) return;
    const originalOrder = paymentModalOrder;
    const updated = await ordersApi.changeCounterPaymentMethod(
      originalOrder.id, method, originalOrder.version,
    );
    const mapped = fromBackendOrderToStaffOrder(updated, imageMapRef.current ?? new Map(),
      storesRef.current, originalOrder.queueNumber);
    setPaymentModalOrder(current => current?.id === originalOrder.id ? mapped : current);
    setOrders((previous) => previous.map((order) => order.id === mapped.id ? mapped : order));
  };

  // Mở in lại hóa đơn
  const handleReprintOrder = (order: StaffOrder) => {
    setReceiptModalOrder(order);
    setReceiptInitialMode("RECEIPT");
  };

  // Cập nhật số lần in hóa đơn
  const handlePrintSuccess = (orderId: string, newPrintCount: number) => {
    setOrders((prev) =>
      prev.map((ord) => {
        if (ord.id !== orderId) return ord;
        return {
          ...ord,
          printCount: newPrintCount,
        };
      }),
    );
    setReceiptModalOrder((prev) =>
      prev && prev.id === orderId ? { ...prev, printCount: newPrintCount } : prev,
    );
  };

  // 11. Đếm số lượng đơn trên từng tab
  const queueCounts = useMemo(() => {
    return {
      PENDING_PAYMENT: orders.filter((o) => o.status === "PENDING_PAYMENT"
        || (o.orderSource === 'COUNTER' && o.paymentStatus === 'PENDING'
          && ['CONFIRMED', 'PREPARING', 'READY'].includes(o.status)))
        .length,
      CONFIRMED: orders.filter((o) => o.status === "CONFIRMED"
        && !(o.orderSource === 'COUNTER' && o.paymentStatus === 'PENDING')).length,
      PREPARING: orders.filter((o) => o.status === "PREPARING"
        && !(o.orderSource === 'COUNTER' && o.paymentStatus === 'PENDING')).length,
      READY: orders.filter((o) => o.status === "READY"
        && !(o.orderSource === 'COUNTER' && o.paymentStatus === 'PENDING')).length,
      SHIPPING: orders.filter((o) => o.status === 'SHIPPING' && trackingById[o.id]?.status !== 'FAILED').length,
      NEEDS_RESOLUTION: orders.filter(o => o.orderType === 'DELIVERY' && o.status === 'SHIPPING' && trackingById[o.id]?.status === 'FAILED' && trackingById[o.id]?.resolution !== 'CLOSED_UNDELIVERABLE').length,
      DELIVERY_FAILED: orders.filter(o => o.status === 'DELIVERY_FAILED' || (o.status === 'SHIPPING' && trackingById[o.id]?.status === 'FAILED' && trackingById[o.id]?.resolution === 'CLOSED_UNDELIVERABLE')).length,
      COMPLETED: orders.filter((o) => o.status === "COMPLETED").length,
    };
  }, [orders, trackingById]);

  // 12. Danh sách đơn hiển thị theo Tab & Bộ lọc tìm kiếm
  const visibleOrders = useMemo(() => {
    return orders
      .filter((order) => {
        const failedShipment = order.orderType === 'DELIVERY' && order.status === 'SHIPPING' && trackingById[order.id]?.status === 'FAILED';
        if (activeTab === 'NEEDS_RESOLUTION') {
          if (!failedShipment || trackingById[order.id]?.resolution === 'CLOSED_UNDELIVERABLE') return false;
        } else if (activeTab === 'DELIVERY_FAILED') {
          if (order.status !== 'DELIVERY_FAILED' && (!failedShipment || trackingById[order.id]?.resolution !== 'CLOSED_UNDELIVERABLE')) return false;
        } else if (activeTab === 'SHIPPING') {
          if (order.status !== 'SHIPPING' || failedShipment) return false;
        } else if (activeTab === 'PENDING_PAYMENT') {
          if (order.status !== 'PENDING_PAYMENT' && !(order.orderSource === 'COUNTER'
              && order.paymentStatus === 'PENDING'
              && ['CONFIRMED', 'PREPARING', 'READY'].includes(order.status))) return false;
        } else if (order.status !== activeTab || (order.orderSource === 'COUNTER'
            && order.paymentStatus === 'PENDING'
            && ['CONFIRMED', 'PREPARING', 'READY'].includes(order.status))) return false;

        if (searchQuery.trim()) {
          const q = searchQuery.toLowerCase().trim();
          const qNormalized = q.replace(/^#?0*/, "");
          const paddedQueue = `#${String(order.queueNumber || 0).padStart(3, "0")}`;
          const matchCode = order.orderCode.toLowerCase().includes(q);
          const matchQueue =
            String(order.queueNumber) === qNormalized ||
            paddedQueue.toLowerCase().includes(q);
          const matchName = (order.customerName || "").toLowerCase().includes(q);
          const matchPhone = (order.customerPhone || "").includes(q);
          if (!matchCode && !matchQueue && !matchName && !matchPhone) {
            return false;
          }
        }
        return true;
      })
      .sort((a, b) => {
        const timeA = new Date(a.createdAt).getTime();
        const timeB = new Date(b.createdAt).getTime();
        return sortOrder === "NEWEST" ? timeB - timeA : timeA - timeB;
      });
  }, [orders, trackingById, activeTab, searchQuery, sortOrder]);

  // Tab config
  const tabsConfig: { key: WorkQueueKey; label: string; count: number }[] = [
    {
      key: "PENDING_PAYMENT",
      label: t("business:stafforderspage.pendingPayment"),
      count: queueCounts.PENDING_PAYMENT,
    },
    {
      key: "CONFIRMED",
      label: t("business:stafforderspage.newConfirmed"),
      count: queueCounts.CONFIRMED,
    },
    {
      key: "PREPARING",
      label: t("business:stafforderspage.preparing"),
      count: queueCounts.PREPARING,
    },
    {
      key: "READY",
      label: t("business:stafforderspage.ready"),
      count: queueCounts.READY,
    },
    {
      key: 'SHIPPING',
      label: i18n.t("shipping:ui.deliveringSimulation2"),
      count: queueCounts.SHIPPING,
    },
    {
      key: 'NEEDS_RESOLUTION',
      label: i18n.t("shipping:ui.deliveryFailedActionRequired"),
      count: queueCounts.NEEDS_RESOLUTION,
    },
    {
      key: 'DELIVERY_FAILED',
      label: i18n.t("shipping:ui.deliveryUnsuccessful"),
      count: queueCounts.DELIVERY_FAILED,
    },
    {
      key: "COMPLETED",
      label: t("business:stafforderspage.completedLookup"),
      count: queueCounts.COMPLETED,
    },
  ];

  // Map order for detail drawer
  const selectedOrderForDrawer: AdminOrder | null = useMemo(() => {
    if (!selectedOrderId) return null;
    const found = (linkedOrder?.id === selectedOrderId ? linkedOrder : undefined)
      ?? orders.find((o) => o.id === selectedOrderId);
    if (!found) return null;

    return {
      id: found.id,
      orderCode: found.orderCode,
      customerName:
        found.customerName ||
        t("business:stafforderspage.counterCustomerFallback", { queue: found.queueNumber }),
      customerPhone: found.customerPhone || "",
      storeId: found.storeId,
      storeName:
        (() => {
          const matched = stores.find((s) => Number(s.id) === Number(found.storeId));
          return matched ? pickLocalized(matched.nameI18n, matched.name, lang) : found.storeName;
        })(),
      orderType: found.orderType,
      diningOption: found.diningOption,
      orderSource: found.orderSource,
      deliveryAddress: found.deliveryAddress,
      status: found.status,
      paymentMethod:
        found.paymentMethod === "CASH" || found.paymentMethod === "COD"
          ? "COD"
          : found.paymentMethod === "SPLIT" ? "SPLIT" : "BANK_TRANSFER",
      paymentStatus: found.paymentStatus,
      merchantPaymentStatus: found.merchantPaymentStatus,
      items: found.items.map((it) => ({
        id: it.id,
        itemName: it.itemName,
        quantity: it.quantity,
        unitPrice: it.unitPrice,
        options: it.options,
        lineTotal: it.lineTotal,
        image: it.image,
      })),
      subtotal: found.subtotal,
      discount: found.discount,
      shippingFee: found.shippingFee,
      total: found.total,
      note: found.note,
      time: found.time,
      createdAt: found.createdAt,
      updatedAt: found.updatedAt,
    };
  }, [selectedOrderId, orders, linkedOrder, stores, lang]);

  return (
    <div className={styles.staffContainer}>
      {/* 1. Header Trang */}
      <header className={styles.pageHeader}>
        <div className={styles.headerLeft}>
          <span className={styles.eyebrow}>
            <Sparkles size={13} />
            {t("business:stafforderspage.staffWorkspace")}
          </span>
          <h1>{t("business:stafforderspage.storeOrders")}</h1>
          <p className={styles.headerSubtitle}>
            {t("business:stafforderspage.acceptOrdersTrackProgressAndConfirmCashCollectionInOnePlace")}
          </p>
        </div>

        <div className={styles.headerActions}>
          {/* Badge Chi nhánh thực tế từ Store Context */}
          <div
            className={`${styles.branchChip} ${
              !storeOpenState.isOpen ? styles.branchChipClosed : ""
            }`}
            title={t("business:stafforderspage.currentStoreChipTitle")}
          >
            <Store size={20} />
            <div className={styles.branchInfo}>
              <span className={styles.branchName}>
                {pickLocalized(currentStore?.nameI18n, currentStore?.name, lang) ||
                  user?.storeName ||
                  (user?.storeId || currentStore?.id
                    ? t("business:stafforderspage.branchFallback", { id: user?.storeId || currentStore?.id })
                    : t("business:posUi.noBranch"))}
              </span>
              <span
                className={`${styles.branchStatus} ${
                  !storeOpenState.isOpen ? styles.branchStatusClosed : ""
                }`}
              >
                {storeOpenState.statusLabel}
              </span>
            </div>
          </div>

          {/* Nút Toggle Chuông âm thanh (Lưu localStorage) */}
          <OrderSoundButton alerts={alerts} className={`${styles.soundButton} ${alerts.soundOn ? styles.soundEnabled : ""}`} />

          {/* Nút Đỏ Nổi Bật: Nhập đơn nhanh (F1) - Khóa khi cửa hàng chưa mở cửa */}
          <button
            type="button"
            disabled={!storeOpenState.isOpen}
            className={`${styles.posQuickButton} ${
              !storeOpenState.isOpen ? styles.posQuickButtonDisabled : ""
            }`}
            onClick={handleOpenPOS}
            title={
              storeOpenState.isOpen
                ? t("business:stafforderspage.quickOrder")
                : `${storeOpenState.bannerTitle} — ${t("business:storeStatus.lockedActionBadge")}`
            }
          >
            {!storeOpenState.isOpen ? (
              <>
                <Lock size={16} />
                <span>{t("business:storeStatus.closedNowChip")}</span>
              </>
            ) : (
              <>
                <span>{t("business:stafforderspage.quickOrder")}</span>
                <span className={styles.shortcutBadge}>F1</span>
              </>
            )}
          </button>
        </div>
      </header>

      {/* Banner cảnh báo & khóa đặt hàng khi cửa hàng chưa mở cửa / ngoài giờ phục vụ */}
      {!storeOpenState.isOpen && (
        <div className={styles.storeClosedBanner} role="status" aria-live="polite">
          <div className={styles.storeClosedIcon}>
            <Clock size={22} />
          </div>
          <div className={styles.storeClosedContent}>
            <div className={styles.storeClosedTitleRow}>
              <strong>{storeOpenState.bannerTitle}</strong>
              <span className={styles.storeClosedBadge}>
                <Lock size={12} /> {t("business:storeStatus.lockedActionBadge")}
              </span>
            </div>
            <p className={styles.storeClosedDesc}>
              {storeOpenState.bannerDescription}
            </p>
          </div>
          <div className={styles.storeClosedMeta}>
            <span>{t("business:storeStatus.operatingHours")}</span>
            <strong>
              {storeOpenState.openTime} – {storeOpenState.closeTime}
            </strong>
          </div>
        </div>
      )}

      {/* Thẻ lọc theo ngày UI đẹp & Xuất thống kê Excel theo ngày */}
      <div className={styles.dateFilterCard}>
        <div className={styles.dateFilterLeft}>
          <div className={styles.dateFilterIconBox}>
            <Calendar size={20} />
          </div>
          <div className={styles.dateFilterTitleGroup}>
            <span className={styles.dateFilterLabel}>
              {t("business:stafforderspage.filterOrderDate")}
            </span>
            <strong className={styles.dateFilterReadable}>
              {formatDateLabelVn(selectedDate, i18n.language)}
              {selectedDate === businessDate() && (
                <span className={styles.todayBadge}>{t("business:stafforderspage.today")}</span>
              )}
            </strong>
          </div>
        </div>

        <div className={styles.dateFilterControls}>
          <button
            type="button"
            className={styles.dateNavBtn}
            onClick={() => setSelectedDate((d) => shiftDateYmd(d, -1))}
            title={t("business:dateFilter.prevDay")}
          >
            <ChevronLeft size={16} />
            <span>{t("business:dateFilter.prevDay")}</span>
          </button>

          <div className={styles.dateInputWrap}>
            <input
              id="staff-order-date"
              type="date"
              className={styles.dateInputStyled}
              value={selectedDate}
              max={businessDate()}
              onChange={(event) => {
                if (event.target.value) setSelectedDate(event.target.value);
              }}
            />
          </div>

          <button
            type="button"
            className={styles.dateNavBtn}
            disabled={selectedDate >= businessDate()}
            onClick={() => setSelectedDate((d) => shiftDateYmd(d, 1))}
            title={t("business:dateFilter.nextDay")}
          >
            <span>{t("business:dateFilter.nextDay")}</span>
            <ChevronRight size={16} />
          </button>

          <button
            type="button"
            className={`${styles.dateTodayBtn} ${
              selectedDate === businessDate() ? styles.dateTodayBtnActive : ""
            }`}
            onClick={() => setSelectedDate(businessDate())}
          >
            {t("business:stafforderspage.today")}
          </button>
        </div>

        <div className={styles.dateStatsPills}>
          <div className={styles.dateStatPill}>
            <span>{t("business:dateFilter.totalDailyOrders")}</span>
            <strong>{t("business:dateFilter.ordersUnit", { count: orders.length })}</strong>
          </div>
          <div className={styles.dateStatPill}>
            <span>{t("business:dateFilter.completedLabel")}</span>
            <strong style={{ color: "#1e7a46" }}>
              {t("business:dateFilter.ordersUnit", {
                count: orders.filter((o) => o.status === "COMPLETED").length,
              })}
            </strong>
          </div>
          <div className={styles.dateStatPill}>
            <span>{t("business:dateFilter.collectedTodayLabel")}</span>
            <strong style={{ color: "#8f1216" }}>
              {t("business:stafforderspage.vndAmount", {
                amount: new Intl.NumberFormat(i18n.language === "en" ? "en-US" : "vi-VN").format(
                  orders
                    .filter((o) => ["PAID", "COLLECTED"].includes(o.paymentStatus))
                    .reduce((sum, o) => sum + (o.total || 0), 0)
                ),
              })}
            </strong>
          </div>
        </div>

        <div className={styles.dateFilterActions}>
          <button
            type="button"
            className={styles.exportExcelBtn}
            disabled={isExportingExcel}
            onClick={handleExportDailyExcel}
            title={t("business:dateFilter.exportExcel")}
          >
            <FileSpreadsheet size={16} />
            <span>
              {isExportingExcel
                ? t("business:dateFilter.exportingExcel")
                : t("business:dateFilter.exportExcel")}
            </span>
          </button>

          <button
            type="button"
            className={styles.refreshBtnStyled}
            onClick={handleRefresh}
            title={t("admin:system.refresh")}
          >
            <RefreshCw size={15} className={isLoading ? "animate-spin" : ""} />
            <span>{t("admin:system.refresh")}</span>
          </button>

          <span className={styles.autoRefreshTag}>
            ⏱️ {t("business:stafforderspage.autoRefresh")}: <strong>5s</strong>
          </span>
        </div>
      </div>

      {/* Cảnh báo lỗi kết nối backend */}
      {fetchError && (
        <div
          style={{
            margin: "0 0 16px 0",
            padding: "12px 18px",
            backgroundColor: "#FEF3F2",
            border: "1px solid #FECDCA",
            borderRadius: "12px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "10px",
              color: "#B42318",
              fontWeight: 600,
              fontSize: "14px",
            }}
          >
            <AlertCircle size={20} />
            <span>{fetchError}</span>
          </div>
          <button
            type="button"
            onClick={() => fetchOrders(false)}
            style={{
              padding: "6px 16px",
              backgroundColor: "#B42318",
              color: "#FFF",
              border: "none",
              borderRadius: "8px",
              fontWeight: 600,
              cursor: "pointer",
              fontSize: "13px",
            }}
          >
            {t("admin:system.retry")}
          </button>
        </div>
      )}

      {/* 2. Hệ Thống 5 Tab Công Việc (Work Queues) */}
      <nav
        className={styles.tabsContainer}
        role="tablist"
        aria-label={t("business:stafforderspage.workQueues")}
      >
        {tabsConfig.map((tab) => {
          const isActive = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              role="tab"
              aria-selected={isActive}
              tabIndex={0}
              className={`${styles.queueTab} ${
                isActive ? styles.queueTabActive : ""
              }`}
              onClick={() => setActiveTab(tab.key)}
            >
              <span>{tab.label}</span>
              <span
                className={`${styles.tabCount} ${
                  isActive ? styles.tabCountActive : ""
                }`}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </nav>

      {/* 3. Toolbar Tìm Kiếm & Sắp Xếp */}
      <section className={styles.toolbar} aria-label={t("business:stafforderspage.searchAndFilterShiftOrders")}>
        <div className={styles.searchBox}>
          <Search size={16} />
          <input
            type="text"
            className={styles.searchInput}
            aria-label={t("business:stafforderspage.searchShiftOrders")}
            placeholder={t("business:stafforderspage.orderCodeNameOrPhoneNumber")}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>

        <div className={styles.toolbarRight}>
          <span className={styles.queueInfo}>
            {visibleOrders.length} {t("business:stafforderspage.ordersInTab")}
          </span>
          <select
            className={styles.sortSelect}
            value={sortOrder}
            onChange={(e) =>
              setSortOrder(e.target.value as "NEWEST" | "OLDEST")
            }
            aria-label={t("business:stafforderspage.sortByTime")}
          >
            <option value="NEWEST">{t("business:stafforderspage.newestFirst")}</option>
            <option value="OLDEST">{t("business:stafforderspage.oldestFirst")}</option>
          </select>
        </div>
      </section>

      {/* 4. Danh Sách Thẻ Đơn Hàng (Cards Grid) */}
      {visibleOrders.length === 0 ? (
        <div className={styles.emptyState}>
          <CheckCircle2 size={48} />
          <h2 className={styles.emptyTitle}>{t("admin:system.emptyOrders")}</h2>
          <p className={styles.emptyText}>
            {t("business:stafforderspage.noOrdersInThisSection")}
          </p>
        </div>
      ) : (
        <div className={styles.cardsGrid} role="region" aria-label={t("business:stafforderspage.storeOrders")}>
          {visibleOrders.map((order) => (
            <OrderCard
              key={order.id}
              order={order}
              tracking={trackingById[order.id]}
              onStatusChange={handleStatusChange}
              onPaymentCollect={handlePaymentCollect}
              onViewDetails={(id) => {
                closeOrderDetails();
                setSelectedOrderId(id);
              }}
              onReprint={handleReprintOrder}
              onPrintKot={(ord) => {
                setReceiptInitialMode("KOT");
                setReceiptModalOrder(ord);
              }}
            />
          ))}
        </div>
      )}

      {/* Drawer Chi Tiết Đơn Hàng */}
      <OrderDetailDrawer
        order={selectedOrderForDrawer}
        tracking={selectedOrderId ? trackingById[selectedOrderId] : undefined}
        open={Boolean(selectedOrderId)}
        onClose={closeOrderDetails}
        onStatusChange={handleStatusChange}
        onChanged={() => {
          void fetchOrders(true);
          if (linkedOrder?.id === selectedOrderId) {
            const storeId = Number(user?.storeId);
            void ordersApi.getById(linkedOrder.id).then(order => {
              if (Number(order.storeId) === storeId) {
                setLinkedOrder(fromBackendOrderToStaffOrder(
                  order, imageMapRef.current ?? new Map(), storesRef.current,
                ));
              }
            }).catch((err) => { message.error(getErrorMessage(err)); });
          }
        }}
        onCollectCounter={(ord) => {
          const found = (linkedOrder?.id === ord.id ? linkedOrder : undefined)
            ?? orders.find((o) => o.id === ord.id);
          if (found) {
            closeOrderDetails();
            setPaymentModalOrder(found);
          }
        }}
      />

      {/* Phase 2: Modal Nhập Đơn Nhanh Quầy POS (F1) */}
      <CounterOrderModal
        open={isPosModalOpen}
        onClose={() => setIsPosModalOpen(false)}
        onSuccess={handleCounterOrderSuccess}
        existingOrderCount={orders.length}
      />

      {/* Phase 2: Modal Thu Tiền Đa Phương Thức */}
      <CounterPaymentModal
        open={Boolean(paymentModalOrder)}
        order={paymentModalOrder}
        onClose={() => setPaymentModalOrder(null)}
        onConfirmPayment={handleConfirmPayment}
        onTransferConfirmed={handleSepayConfirmed}
        onChangeMethod={handleChangeCounterPaymentMethod}
      />

      {/* Phase 2: Modal Xem & In Hóa Đơn K80 / Phiếu Bếp KOT */}
      <ReceiptBillModal
        key={receiptModalOrder ? `${receiptModalOrder.id}-${receiptInitialMode}` : "closed"}
        open={Boolean(receiptModalOrder)}
        order={receiptModalOrder}
        onClose={() => setReceiptModalOrder(null)}
        onPrintSuccess={handlePrintSuccess}
        initialMode={receiptInitialMode}
      />
    </div>
  );
}
export default StaffOrdersPage;
