"use client";
import { notify, useFeedback } from "@/components/feedback";
import { useLocale, useTranslations } from "next-intl";
import { useLocaleTools } from "@/lib/i18n/hooks";

import { useEffect, useMemo, useRef, useState } from "react";
import { toCartPayload } from "@/lib/cart";
import { useNavigationRouter as useRouter } from "@/components/ui-loader/use-navigation-router";
import Link from "@/components/ui-loader/navigation-link";
import { Select } from "@base-ui/react/select";
import { catalogApi, type StoreItem } from "@/lib/api";
import { pickLocalized } from "@/lib/bilingual";
import { coordinates, emptyAddress, formatAddress, locationApi, profileApi, type Coordinates } from "@/lib/locations";
import { CheckoutAddress } from "@/components/maps/checkout-address";
import { BranchMap } from "@/components/maps/branch-map";
import { stores as FALLBACK_STORES } from "@/lib/products";
import { OrderType, PaymentMethod } from "@/lib/types/order";
import { FoodImage } from "@/components/order/food-image";
import styles from "./checkout.module.css";
import { useOrder } from "@/components/order/order-provider";
import { useSession } from "@/components/auth/use-session";
import { loyaltyApi } from "@/lib/loyalty";
import { personalVoucherApi, type PersonalVoucher } from "@/lib/personal-vouchers";
import { useNavigationTask } from "@/components/ui-loader";
import { OrderProgress } from "@/components/order/order-progress";
import { ShippingFeeCard } from "@/components/shipping";
import { DeliveryPanel } from "@/components/shipping/delivery-panel";
import {
  orderApi,
  getErrorMessage,
  type CreateOrderPayload,
  type OrderPreviewResult,
  type ShippingQuote,
} from "@/lib/api";
import {
  ShoppingBag,
  MapPin,
  Truck,
  Store,
  ChevronDown,
  Check,
  CircleAlert,
  RefreshCw,
  TicketPercent,
  Coins,
  X,
} from "lucide-react";

const checkoutAttemptStorage = "clucky:checkout-idempotency:v1";
const checkoutDraftStorage = "clucky:checkout-draft:v1";

export default function CheckoutPage() {
  const t = useTranslations();
  const locale = useLocale();
  const loyaltyText = useTranslations("loyalty");
  const vouchersText = useTranslations("personalVouchers");
  const shippingText = useTranslations("shipping");

  const { money: formatPrice } = useLocaleTools();
  const router = useRouter();
  const { items, subtotal, ready, cartPending, createOrder } = useOrder();
  const [stores, setStores] = useState<StoreItem[]>(FALLBACK_STORES as StoreItem[]);
  const [selectedStore, setSelectedStore] = useState<string>("");
  const [storesError, setStoresError] = useState(false);
  useFeedback(storesError && t("maps.storesError"));
  const [storesReload, setStoresReload] = useState(0);
  const [deliveryPoint, setDeliveryPoint] = useState<Coordinates | null>(null);
  const [geocodeError, setGeocodeError] = useState(false);
  const [geocodeReload, setGeocodeReload] = useState(0);

  const cartStoreId = useMemo(() => {
    const itemWithStore = items.find((it) => (it as { storeId?: number | string }).storeId != null);
    const val = (itemWithStore as { storeId?: number | string } | undefined)?.storeId;
    return val != null ? String(val) : null;
  }, [items]);

  const [urlStoreId, setUrlStoreId] = useState<string | null>(null);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const raw = new URLSearchParams(window.location.search).get("storeId");
    if (raw && /^\d+$/.test(raw)) {
      setUrlStoreId(raw);
    }
  }, []);

  useEffect(() => {
    let active = true;
    setStoresError(false);
    catalogApi.getStores(false, locale)
      .then((data) => {
        if (!active) return;
        if (Array.isArray(data) && data.length > 0) {
          setStores(data);
          setSelectedStore((prev) => {
            const preferred = cartStoreId || urlStoreId || prev;
            if (preferred && data.some((s) => String(s.id) === preferred)) return preferred;
            if (prev && data.some((s) => String(s.id) === prev)) return prev;
            return "";
          });
        }
      })
      .catch((err) => {
        console.warn("Could not load stores from API, using fallback:", err);
        if (active) setStoresError(true);
      });
    return () => { active = false; };
  }, [storesReload, cartStoreId, urlStoreId, locale]);

  useEffect(() => {
    const targetStore = cartStoreId || urlStoreId;
    if (targetStore) {
      setSelectedStore(targetStore);
    }
  }, [cartStoreId, urlStoreId]);

  const currentStoreObj = useMemo(
    () => stores.find((store) => String(store.id) === selectedStore) ?? null,
    [stores, selectedStore]
  );
  const storePoint = coordinates(currentStoreObj ?? undefined);

  const storeClosedReason = useMemo(() => {
    if (!currentStoreObj) return null;
    const localizedStoreName = pickLocalized(currentStoreObj.nameI18n, currentStoreObj.name, locale);
    const openTime = (currentStoreObj.openTime || "09:00").slice(0, 5);
    const closeTime = (currentStoreObj.closeTime || "22:30").slice(0, 5);
    if (currentStoreObj.status && currentStoreObj.status !== "OPEN") {
      return t("business.checkout.storeClosedTempBanner", {
        storeName: localizedStoreName,
        openTime,
        closeTime,
      });
    }
    const parseMins = (hhmm: string) => {
      const [h, m] = hhmm.split(":").map(Number);
      return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
    };
    const nowStr = new Intl.DateTimeFormat("vi-VN", {
      timeZone: "Asia/Ho_Chi_Minh",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date());
    const nowMins = parseMins(nowStr);
    const openMins = parseMins(openTime);
    const closeMins = parseMins(closeTime);
    let withinHours = true;
    if (nowMins !== null && openMins !== null && closeMins !== null) {
      withinHours =
        openMins <= closeMins
          ? nowMins >= openMins && nowMins <= closeMins
          : nowMins >= openMins || nowMins <= closeMins;
    }
    if (currentStoreObj.isOpenNow === false || !withinHours) {
      return t("business.checkout.storeClosedHoursBanner", {
        storeName: localizedStoreName,
        openTime,
        closeTime,
      });
    }
    return null;
  }, [currentStoreObj, t, locale]);

  const payloadItems = useMemo(() => {
    if (!items.length) return [];
    try {
      const sanitized = [];
      for (const item of items) {
        let prodId = item.productId;
        let comboId = item.comboId;
        if (prodId == null && comboId == null) {
          const numId = Number(item.id);
          if (Number.isSafeInteger(numId) && numId > 0) {
            if (item.itemType === "COMBO") comboId = numId;
            else prodId = numId;
          } else {
            return null;
          }
        }
        sanitized.push({
          ...item,
          productId: prodId,
          comboId: comboId,
          quantity: item.quantity > 0 ? item.quantity : 1,
          optionIds: (item.optionIds || []).filter((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0).map(Number),
          toppingIds: (item.toppingIds || []).filter((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0).map(Number),
        });
      }
      return sanitized.map(toCartPayload);
    } catch (err) {
      console.warn("Payload mapping error:", err);
      return null;
    }
  }, [items]);
  useNavigationTask(!ready);
  const submitLock = useRef(false);
  const checkoutAttempt = useRef<{ fingerprint: string; key: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  useFeedback(submitError);
  const session = useSession();
  const userId = session.user?.userId;
  const isAuthenticated = session.ready ? Boolean(session.user) : null;

  // Form states
  const [orderType, setOrderType] = useState<OrderType>("DELIVERY");
  const [receiverName, setReceiverName] = useState("");
  const [receiverPhone, setReceiverPhone] = useState("");
  const [deliveryAddress, setDeliveryAddress] = useState("");
  const [paymentMethod, setPaymentMethod] =
    useState<PaymentMethod>("BANK_TRANSFER");
  const [orderNote, setOrderNote] = useState("");
  const draftRestoredRef = useRef(false);

  useEffect(() => {
    if (draftRestoredRef.current || typeof window === "undefined") return;
    draftRestoredRef.current = true;
    try {
      const raw = window.sessionStorage.getItem(checkoutDraftStorage);
      if (!raw) return;
      const draft = JSON.parse(raw);
      if (draft?.orderType === "DELIVERY" || draft?.orderType === "PICKUP") setOrderType(draft.orderType);
      if (typeof draft?.receiverName === "string") setReceiverName(draft.receiverName);
      if (typeof draft?.receiverPhone === "string") setReceiverPhone(draft.receiverPhone);
      if (typeof draft?.deliveryAddress === "string") setDeliveryAddress(draft.deliveryAddress);
      if (draft?.paymentMethod === "BANK_TRANSFER" || draft?.paymentMethod === "COD") setPaymentMethod(draft.paymentMethod);
      if (typeof draft?.orderNote === "string") setOrderNote(draft.orderNote);
      window.sessionStorage.removeItem(checkoutDraftStorage);
    } catch { /* Ignore invalid sessionStorage draft */ }
  }, []);

  useEffect(() => {
    if (userId === undefined) return;
    let active = true;
    profileApi.get().then(profile => {
      if (!active) return;
      setReceiverName(current => current || profile.fullName || "");
      setReceiverPhone(current => current || profile.phone || "");
    }).catch(() => {});
    return () => { active = false; };
  }, [userId]);

  // Only owner-scoped personal voucher instances can be selected on Web.
  const [myVouchers, setMyVouchers] = useState<PersonalVoucher[]>([]);
  const [selectedVoucherId, setSelectedVoucherId] = useState("");
  const [voucherLoading, setVoucherLoading] = useState(false);
  const [voucherMsg, setVoucherMsg] = useState("");
  useFeedback(voucherMsg || null, "warning");
  const [usePoints, setUsePoints] = useState(false);
  const [requestedPoints, setRequestedPoints] = useState(0);
  const [loyaltyBalance, setLoyaltyBalance] = useState<{
    userId: number;
    available: number;
    tier: "MEMBER" | "SILVER" | "GOLD";
    pointValue: number;
    silverDiscount: number;
    goldDiscount: number;
  } | null>(null);
  const [loyaltyError, setLoyaltyError] = useState(false);
  useFeedback(loyaltyError && loyaltyText("error"));
  const [loyaltyReload, setLoyaltyReload] = useState(0);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewReload, setPreviewReload] = useState(0);
  const availablePoints = loyaltyBalance?.userId === session.user?.userId ? loyaltyBalance?.available : undefined;
  useEffect(() => {
    let active = true;
    setMyVouchers([]); setSelectedVoucherId(""); setVoucherMsg(""); setVoucherLoading(false);
    if (userId === undefined) return;
    setVoucherLoading(true);
    void personalVoucherApi.mine().then(result => {
      if (active) setMyVouchers(result);
    }).catch(failure => {
      if (active) setVoucherMsg(getErrorMessage(failure));
    }).finally(() => { if (active) setVoucherLoading(false); });
    return () => { active = false; };
  }, [userId]);
  const voucherOptions = useMemo(() => {
    const amount = Math.max(0, Number(subtotal) || 0);
    const now = Date.now();
    return myVouchers.filter(v => Boolean(v.campaign)).map(voucher => {
      const campaign = voucher.campaign;
      const minimum = Math.max(0, Number(campaign.minOrderAmount) || 0);
      const rawDiscount = campaign.type === "PERCENT"
        ? Math.round(amount * (Number(campaign.value) || 0) / 100)
        : Number(campaign.value) || 0;
      const maximum = Number(campaign.maxDiscount);
      const discount = Math.min(amount, Math.max(0,
        maximum > 0 ? Math.min(rawDiscount, maximum) : rawDiscount));
      let reason = "";
      if (voucher.state !== "ISSUED") reason = vouchersText(`state.${voucher.state}`);
      else if (voucher.expiresAt && Date.parse(voucher.expiresAt) <= now) reason = vouchersText("checkoutReasonExpired");
      else if (campaign.startAt && Date.parse(campaign.startAt) > now) reason = vouchersText("checkoutReasonUpcoming");
      else if (campaign.endAt && Date.parse(campaign.endAt) <= now) reason = vouchersText("checkoutReasonExpired");
      else if ((campaign.effectiveStatus ?? campaign.status) !== "ACTIVE") reason = vouchersText("checkoutReasonUnavailable");
      else if (campaign.applicability === "SELECTED"
        && !campaign.storeIds?.some(id => Number(id) === Number(selectedStore))) reason = vouchersText("checkoutReasonStore");
      else if (campaign.scope === "STORE" && campaign.storeId && Number(campaign.storeId) !== Number(selectedStore)) reason = vouchersText("checkoutReasonStore");
      else if (campaign.maxUsage != null && campaign.maxUsage > 0
        && (campaign.usage ?? 0) + (campaign.reservedCount ?? 0) >= campaign.maxUsage) reason = vouchersText("checkoutReasonExhausted");
      else if (amount < minimum) reason = vouchersText("checkoutReasonMinimum", { amount: formatPrice(minimum - amount) });
      return { voucher, discount, eligible: !reason, reason };
    }).sort((a, b) => Number(b.eligible) - Number(a.eligible)
      || b.discount - a.discount
      || pickLocalized(a.voucher.campaign.titleI18n, a.voucher.campaign.title, locale).localeCompare(
        pickLocalized(b.voucher.campaign.titleI18n, b.voucher.campaign.title, locale),
        locale
      ));
  }, [myVouchers, selectedStore, subtotal, formatPrice, vouchersText, locale]);
  const selectedVoucher = voucherOptions.find(option => option.eligible && option.voucher.instanceId === selectedVoucherId)?.voucher ?? null;
  const bestVoucherId = voucherOptions.find(option => option.eligible && option.discount > 0)?.voucher.instanceId;
  const estimatedVoucherDiscount = selectedVoucher ? (voucherOptions.find(option => option.voucher.instanceId === selectedVoucher.instanceId)?.discount ?? 0) : 0;
  const merchandiseAfterVoucher = Math.max(0, subtotal - estimatedVoucherDiscount);
  const tierDiscountRate = loyaltyBalance?.tier === "GOLD"
    ? loyaltyBalance.goldDiscount
    : loyaltyBalance?.tier === "SILVER" ? loyaltyBalance.silverDiscount : 0;
  const estimatedTierDiscount = Math.floor(merchandiseAfterVoucher * tierDiscountRate / 100);
  const pointValue = loyaltyBalance?.pointValue ?? 0;
  const maxPointsNeeded = pointValue > 0
    ? Math.floor(Math.max(0, merchandiseAfterVoucher - estimatedTierDiscount) / pointValue)
    : 0;
  const maxInputPoints = Math.min(availablePoints ?? 0, maxPointsNeeded);

  useEffect(() => {
    if (selectedVoucherId && !selectedVoucher) setSelectedVoucherId("");
  }, [selectedVoucherId, selectedVoucher]);

  useEffect(() => {
    if (maxInputPoints <= 0) {
      if (usePoints) setUsePoints(false);
      if (requestedPoints !== 0) setRequestedPoints(0);
    } else if (requestedPoints > maxInputPoints) {
      setRequestedPoints(maxInputPoints);
    }
  }, [maxInputPoints, requestedPoints, usePoints]);

  useEffect(() => {
    let active = true;
    setLoyaltyBalance(null); setLoyaltyError(false); setUsePoints(false); setRequestedPoints(0);
    if (userId !== undefined) {
      loyaltyApi.me().then(result => {
        if (active) setLoyaltyBalance({
          userId,
          available: result.points.availablePoints,
          tier: result.points.tier,
          pointValue: result.policy.pointValue,
          silverDiscount: result.policy.silverDiscount,
          goldDiscount: result.policy.goldDiscount,
        });
      }).catch(() => { if (active) setLoyaltyError(true); });
    }
    return () => { active = false; };
  }, [userId, loyaltyReload]);

  const effectiveDeliveryPoint = deliveryPoint;

  useEffect(() => {
    if (orderType !== "DELIVERY" || deliveryPoint || deliveryAddress.trim().length < 8) {
      setGeocodeError(false);
      return;
    }
    const controller = new AbortController();
    setGeocodeError(false);
    const timer = setTimeout(() => {
      locationApi
        .search(deliveryAddress.trim(), locale, controller.signal, storePoint)
        .then((places) => {
          if (controller.signal.aborted) return;
          const pt = places?.[0] ? coordinates(places[0]) : null;
          if (pt) {
            setDeliveryPoint(pt);
            setGeocodeError(false);
          } else {
            setGeocodeError(true);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) setGeocodeError(true);
        });
    }, 600);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [orderType, deliveryAddress, deliveryPoint, locale, storePoint, geocodeReload]);

  const previewPayload = useMemo(() => ({
    storeId: Number(selectedStore), type: orderType, items: payloadItems ?? [],
    voucherInstanceId: selectedVoucher?.instanceId,
    pointsUsed: usePoints ? Math.min(requestedPoints, maxInputPoints) : 0,
    receiverAddress: orderType === "DELIVERY" ? deliveryAddress.trim() : undefined,
    latitude: orderType === "DELIVERY" ? effectiveDeliveryPoint?.latitude : undefined,
    longitude: orderType === "DELIVERY" ? effectiveDeliveryPoint?.longitude : undefined,
  }), [selectedStore, orderType, payloadItems, selectedVoucher?.instanceId, usePoints, requestedPoints, deliveryAddress, effectiveDeliveryPoint, maxInputPoints]);
  const previewKey = JSON.stringify([userId, previewPayload, previewReload]);
  const [quote, setQuote] = useState<{ key: string; data: OrderPreviewResult } | null>(null);
  const [deliveryQuote, setDeliveryQuote] = useState<{ key: string; data: ShippingQuote } | null>(null);
  const deliveryCheck = deliveryQuote?.key === previewKey ? deliveryQuote.data : undefined;
  const previewData = quote?.key === previewKey ? quote.data : null;
  const shippingFee = orderType === "PICKUP" ? 0 : (previewData?.shippingFee ?? 0);
  const voucherDiscount = previewData ? Math.max(0, previewData.discountAmount - (previewData.tierDiscount ?? 0)) : estimatedVoucherDiscount;
  const tierDiscount = previewData?.tierDiscount ?? 0;
  const merchandiseRemaining = Math.max(0, subtotal - voucherDiscount - tierDiscount);
  const pointsDiscount = Math.min(previewData?.pointsAmount ?? 0, merchandiseRemaining);
  const merchandiseAfterPoints = Math.max(0, merchandiseRemaining - pointsDiscount);
  const calculatedTotal = merchandiseAfterPoints + shippingFee;
  const totalAmount = previewData?.totalAmount ?? (orderType === "PICKUP" ? calculatedTotal : null);
  const noPayment = previewData?.totalAmount === 0 || totalAmount === 0;
  const needsDeliveryAddress = orderType === "DELIVERY" && deliveryAddress.trim().length < 8;
  const needsDeliveryPoint = orderType === "DELIVERY" && !effectiveDeliveryPoint;
  const orderBlockReason = !ready || !session.ready ? loyaltyText("cartLoading")
    : cartPending ? loyaltyText("cartUpdating")
    : !payloadItems || !items.length ? loyaltyText("cartInvalid")
    : !selectedStore ? loyaltyText("storeRequired")
    : storeClosedReason ? storeClosedReason
    : needsDeliveryAddress ? loyaltyText("addressRequired")
    : needsDeliveryPoint ? shippingText("statuses.LOCATION_REQUIRED")
    : previewError ? previewError
    : previewLoading || !previewData ? loyaltyText("quoteLoading")
    : null;

  useEffect(() => {
    setPreviewError(null);
    if (!ready || !session.ready || !selectedStore || storeClosedReason || !payloadItems?.length || needsDeliveryAddress || needsDeliveryPoint) {
      setQuote(null); setPreviewLoading(false);
      return;
    }
    let active = true;
    setPreviewLoading(true);
    const timer = setTimeout(() => {
      orderApi.preview(previewPayload).then(result => {
        if (!active) return;
        setDeliveryQuote(result.shipping ? { key: previewKey, data: result.shipping } : null);
        if (result.orderValid === false || (previewPayload.voucherInstanceId && result.voucherValid === false)) {
          setPreviewError(result.message || getErrorMessage({ code: "RESOURCE_CONFLICT" }));
          return;
        }
        setQuote({ key: previewKey, data: result });
      }).catch(failure => {
        if (active) { setPreviewError(getErrorMessage(failure)); setQuote(null); }
      }).finally(() => { if (active) setPreviewLoading(false); });
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [ready, session.ready, selectedStore, storeClosedReason, payloadItems, needsDeliveryAddress, needsDeliveryPoint, previewKey, previewPayload]);

  const handleSubmitOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready || cartPending || !payloadItems || !items.length || !selectedStore || submitting || submitLock.current) return;
    if (needsDeliveryAddress) { setSubmitError(loyaltyText("addressRequired")); return; }
    submitLock.current = true;
    setSubmitting(true);
    setSubmitError(null);

    if (!isAuthenticated) {
      try {
        window.sessionStorage.setItem(checkoutDraftStorage, JSON.stringify({
          orderType,
          receiverName,
          receiverPhone,
          deliveryAddress,
          paymentMethod,
          orderNote,
        }));
      } catch { /* Storage may be disabled */ }
      submitLock.current = false;
      setSubmitting(false);
      setSubmitError(t("errors.UNAUTHENTICATED"));
      router.push("/login?redirect=/checkout");
      return;
    }


    const payload: CreateOrderPayload = {
      expectedTotal: totalAmount,
      storeId: Number(selectedStore),
      type: orderType,
      paymentMethod: paymentMethod,
      items: payloadItems,
      voucherInstanceId: selectedVoucher?.instanceId,
      pointsUsed: usePoints ? Math.min(requestedPoints, maxInputPoints) : 0,
      receiverName: receiverName.trim(),
      receiverPhone: receiverPhone.trim(),
      deliveryAddress:
        orderType === "DELIVERY" ? deliveryAddress.trim() : undefined,
      latitude: orderType === "DELIVERY" ? effectiveDeliveryPoint?.latitude : undefined,
      longitude: orderType === "DELIVERY" ? effectiveDeliveryPoint?.longitude : undefined,
      note: orderNote.trim() || undefined,
    };

    try {
      // Persist only a SHA-256 draft fingerprint and its random attempt key.
      // Retain both across timeout and reload; a changed draft gets a new key.
      const bytes = new TextEncoder().encode(JSON.stringify([userId, payload]));
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      let attempt = checkoutAttempt.current;
      if (!attempt) {
        try {
          const stored = JSON.parse(window.sessionStorage.getItem(checkoutAttemptStorage) || "null");
          if (typeof stored?.fingerprint === "string" && /^[a-f0-9]{64}$/.test(stored.fingerprint)
              && typeof stored.key === "string" && /^[0-9a-f-]{36}$/i.test(stored.key)) attempt = stored;
        } catch { /* Storage may be disabled. This tab still retains its key in memory. */ }
      }
      if (!attempt || attempt.fingerprint !== fingerprint) {
        attempt = { fingerprint, key: crypto.randomUUID() };
      }
      checkoutAttempt.current = attempt;
      try { window.sessionStorage.setItem(checkoutAttemptStorage, JSON.stringify(attempt)); } catch {}
      const backendOrder = await createOrder(payload, attempt.key);
      checkoutAttempt.current = null;
      try { window.sessionStorage.removeItem(checkoutAttemptStorage); } catch {}
      try { window.sessionStorage.removeItem(checkoutDraftStorage); } catch {}
      const targetId = String(backendOrder.id);
      notify.success(t("common.feedback.orderCreated"));
      router.push(`/orders/${targetId}`);
    } catch (err: any) {
      console.warn("Order creation failed:", err);
      setLoyaltyReload(value => value + 1);
      setPreviewReload(value => value + 1);
      submitLock.current = false;
      setSubmitting(false);
      if (err?.status === 401 || err?.code === "UNAUTHENTICATED") {
        setSubmitError(getErrorMessage(err));
        router.push("/login?redirect=/checkout");
        return;
      }
      const message = getErrorMessage(err);
      setSubmitError(message);
    }
  };

  return (
    <>
      <main className={`${styles.checkoutContainer} m3-page`}>
        <OrderProgress stage="checkout" />
        <div className={styles.checkoutHeading}>
          <span className={styles.eyebrow}>
            {t("business.checkout.completeYourOrder")}
          </span>
          <h1 className={styles.title}>
            {t("business.checkout.checkoutPlaceOrder")}
          </h1>
          <p className={styles.subtitle}>
            {t("business.checkout.checkYourDeliveryDetailsAndChooseAPaymentMethod")}
          </p>
        </div>

        {!ready ? (
          <div className="order-skeleton" aria-hidden="true" />
        ) : !items.length ? (
          <div className="order-empty">
            <ShoppingBag size={48} />
            <h2>{t("business.checkout.yourCartIsEmpty")}</h2>
            <p>
              {t("business.checkout.chooseYourDishesBeforeProceedingToCheckout")}
            </p>
            <Link className="btn-primary" href="/menu">
              {t("business.checkout.exploreTheMenu")}
            </Link>
          </div>
        ) : (
          <form
            id="checkout-order-form"
            onSubmit={handleSubmitOrder}
            className={styles.checkoutGrid}
          >
            <div className={styles.formSections}>
              {isAuthenticated === false && (
                <div
                  style={{
                    padding: "14px 18px",
                    borderRadius: "12px",
                    backgroundColor: "#fffbeb",
                    border: "1px solid #fde68a",
                    color: "#92400e",
                    marginBottom: "16px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "12px",
                    flexWrap: "wrap",
                  }}
                >
                  <span style={{ fontSize: "14px", fontWeight: 500 }}>
                    {t("errors.UNAUTHENTICATED")}
                  </span>
                  <Link
                    href="/login?redirect=/checkout"
                    style={{
                      fontWeight: 600,
                      color: "#b45309",
                      textDecoration: "underline",
                      fontSize: "14px",
                    }}
                  >
                    {t("auth.login.action")} &rarr;
                  </Link>
                </div>
              )}
              {/* Section 1: Delivery Mode & Receiver Info */}
              <section className={styles.sectionCard}>
                <div className={styles.sectionHeader}>
                  <span className={styles.stepNumber}>1</span>
                  <h2 className={styles.sectionTitle}>
                    {t("business.checkout.orderFulfilment")}
                  </h2>
                </div>

                <div className={styles.typeTabs}>
                  <button
                    type="button"
                    aria-pressed={orderType === "DELIVERY"}
                    className={`${styles.tabBtn} ${
                      orderType === "DELIVERY" ? styles.tabBtnActive : ""
                    }`}
                    onClick={() => setOrderType("DELIVERY")}
                  >
                    <Truck size={18} /> {t("business.checkout.homeDelivery")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={orderType === "PICKUP"}
                    className={`${styles.tabBtn} ${
                      orderType === "PICKUP" ? styles.tabBtnActive : ""
                    }`}
                    onClick={() => setOrderType("PICKUP")}
                  >
                    <Store size={18} /> {t("business.checkout.pickUpAtTheStore")}
                  </button>
                </div>

                <div className={styles.fieldGrid}>
                  <div className={styles.fieldGroup}>
                    <label htmlFor="receiverName" className={styles.fieldLabel}>
                      {t("business.checkout.recipientFullName")}
                    </label>
                    <input
                      autoComplete="name"
                      minLength={2}
                      id="receiverName"
                      type="text"
                      required
                      value={receiverName}
                      onChange={(e) => setReceiverName(e.target.value)}
                      className={styles.input}
                      placeholder="Nguyễn Văn A"
                    />
                  </div>

                  <div className={styles.fieldGroup}>
                    <label htmlFor="receiverPhone" className={styles.fieldLabel}>
                      {t("business.checkout.contactPhoneNumber")}
                    </label>
                    <input
                      autoComplete="tel"
                      pattern="[+0-9 ]{9,30}"
                      title={t(
                        "business.checkout.enterADigitPhoneNumberStartingWith",
                      )}
                      id="receiverPhone"
                      type="tel"
                      required
                      value={receiverPhone}
                      onChange={(e) => setReceiverPhone(e.target.value)}
                      className={styles.input}
                      placeholder="0901234567"
                    />
                  </div>
                </div>

                <div className={styles.fieldGroup}>
                  <label
                    htmlFor="fulfillmentStore"
                    className={styles.fieldLabel}
                  >
                    {t("business.checkout.preparingStore")}
                  </label>
                  <Select.Root
                    name="storeId"
                    value={selectedStore}
                    onValueChange={(value) => {
                      if (value !== null) setSelectedStore(value);
                    }}
                    items={stores.map((store) => ({
                      value: String(store.id),
                      label: pickLocalized(store.nameI18n, store.name, locale),
                    }))}
                  >
                    <Select.Trigger
                      id="fulfillmentStore"
                      type="button"
                      aria-describedby="fulfillmentStoreAddress"
                      className={styles.storeTrigger}
                    >
                      <span className={styles.storeTriggerIcon} aria-hidden="true">
                        <Store size={20} />
                      </span>
                      <Select.Value className={styles.storeValue} />
                      <Select.Icon className={styles.storeChevron}>
                        <ChevronDown size={18} />
                      </Select.Icon>
                    </Select.Trigger>
                    <Select.Portal>
                      <Select.Positioner
                        sideOffset={8}
                        align="start"
                        alignItemWithTrigger={false}
                        className={styles.storePositioner}
                      >
                        <Select.Popup className={styles.storePopup}>
                          <Select.List className={styles.storeList}>
                            {stores.map((store) => {
                              const storeName = pickLocalized(store.nameI18n, store.name, locale);
                              return (
                                <Select.Item
                                  key={store.id}
                                  value={String(store.id)}
                                  label={storeName}
                                  className={styles.storeOption}
                                >
                                  <span
                                    className={styles.storeOptionIcon}
                                    aria-hidden="true"
                                  >
                                    <Store size={19} />
                                  </span>
                                  <div className={styles.storeOptionContent}>
                                    <Select.ItemText
                                      className={styles.storeOptionName}
                                    >
                                      {storeName}
                                    </Select.ItemText>
                                    <span className={styles.storeOptionAddress}>
                                      {store.address}
                                    </span>
                                  </div>
                                  <Select.ItemIndicator
                                    className={styles.storeCheck}
                                  >
                                    <Check size={18} strokeWidth={2.5} />
                                  </Select.ItemIndicator>
                                </Select.Item>
                              );
                            })}
                          </Select.List>
                        </Select.Popup>
                      </Select.Positioner>
                    </Select.Portal>
                  </Select.Root>
                  <p id="fulfillmentStoreAddress" className={styles.storeHint}>
                    <MapPin size={14} />{" "}
                    {
                      stores.find((store) => String(store.id) === selectedStore)
                        ?.address
                    }
                  </p>
                  {storeClosedReason && (
                    <div
                      role="alert"
                      style={{
                        marginTop: 10,
                        padding: "12px 16px",
                        borderRadius: 12,
                        backgroundColor: "#FEF2F2",
                        border: "1px solid #FECACA",
                        color: "#991B1B",
                        fontSize: 13,
                        fontWeight: 600,
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                      }}
                    >
                      <CircleAlert size={18} style={{ flexShrink: 0 }} />
                      <span>{storeClosedReason}</span>
                    </div>
                  )}
                </div>
                {orderType === "DELIVERY" ? (
                  <div className={styles.fieldGroup}>
                    <CheckoutAddress value={{ ...emptyAddress, receiverName, phone: receiverPhone, detail: deliveryAddress, latitude: deliveryPoint?.latitude ?? null, longitude: deliveryPoint?.longitude ?? null }} onSelect={address => {
                      const formatted = formatAddress(address);
                      setReceiverName(address.receiverName); setReceiverPhone(address.phone); setDeliveryAddress(formatted);
                      // Saved pins are authoritative; otherwise the existing
                      // address lookup effect resolves a fresh coordinate.
                      setDeliveryPoint(coordinates(address));
                    }} />
                    <label
                      htmlFor="deliveryAddress"
                      className={styles.fieldLabel}
                    >
                      {t("business.checkout.fullDeliveryAddress")}
                    </label>
                    <input
                      autoComplete="street-address"
                      minLength={8}
                      id="deliveryAddress"
                      type="text"
                      required
                      value={deliveryAddress}
                      maxLength={600}
                      onChange={(e) => { setDeliveryAddress(e.target.value); setDeliveryPoint(null); }}
                      className={styles.input}
                      placeholder={t(
                        "business.checkout.houseNumberStreetWardDistrict",
                      )}
                    />
                    {geocodeError && orderType === "DELIVERY" && !deliveryPoint && deliveryAddress.trim().length >= 8 && (
                      <p role="status" style={{ fontSize: 13, color: "#92400e", marginTop: 6 }}>
                        {shippingText("statuses.LOCATION_REQUIRED")}{" "}
                        <button type="button" onClick={() => setGeocodeReload((v) => v + 1)} style={{ textDecoration: "underline", fontWeight: 600 }}>
                          {t("maps.retry")}
                        </button>
                      </p>
                    )}
                  </div>
                ) : null}
                {orderType === "DELIVERY" ? <DeliveryPanel store={stores.find(store => String(store.id) === selectedStore)} pin={effectiveDeliveryPoint}
                  quote={deliveryCheck} loading={previewLoading} error={Boolean(previewError)} onPickup={() => setOrderType("PICKUP")}
                  onRetry={() => { setPreviewReload(value => value + 1); setStoresReload(value => value + 1); }} />
                  : <><p className={styles.pickupHint}><Store size={17} aria-hidden="true" />{shippingText("pickupHint")}</p>
                    {storePoint && <div style={{ height: 240, marginBottom: 20 }}><BranchMap points={[{ ...storePoint, id: selectedStore, label: currentStoreObj ? pickLocalized(currentStoreObj.nameI18n, currentStoreObj.name, locale) : "Clucky" }]} selectedId={selectedStore} /></div>}</>}
                {storesError && <p role="alert">{t("maps.storesError")} <button type="button" onClick={() => setStoresReload(value => value + 1)}>{t("maps.retry")}</button></p>}
                {!selectedStore && <p role="status">{t("maps.pickStore")}</p>}

                <div className={styles.fieldGroup}>
                  <label htmlFor="orderNote" className={styles.fieldLabel}>
                    {t("business.checkout.orderNotes")}
                  </label>
                  <textarea
                    id="orderNote"
                    value={orderNote}
                    onChange={(e) => setOrderNote(e.target.value)}
                    className={styles.textarea}
                    placeholder={t(
                      "business.checkout.forExampleCallMinutesBeforeDeliveryLeaveAtTheDoor",
                    )}
                  />
                </div>
              </section>

              {/* Section 2: Promotions & Loyalty (M5 Slot) */}
              <section className={styles.sectionCard}>
                <div className={styles.sectionHeader}>
                  <span className={styles.stepNumber}>2</span>
                  <h2 className={styles.sectionTitle}>
                    {t("business.checkout.promotionsRewards")}
                  </h2>
                </div>

                <div className={styles.voucherCard}>
                  <div className={styles.voucherLabel}>
                    <TicketPercent size={20} aria-hidden="true" />
                    {vouchersText("checkoutLabel")}
                  </div>
                  <div className={styles.promoBlock}>
                  <Select.Root
                    value={selectedVoucher?.instanceId ?? "none"}
                    onValueChange={value => {
                      if (typeof value !== "string" || (value !== "none" && !voucherOptions.some(option => option.eligible && option.voucher.instanceId === value))) return;
                      setSelectedVoucherId(value === "none" ? "" : value);
                      setVoucherMsg("");
                    }}
                    disabled={!isAuthenticated || voucherLoading}
                  >
                    <Select.Trigger id="checkout-voucher" type="button" aria-label={vouchersText("checkoutLabel")} className={styles.voucherTrigger}>
                      <span className={styles.voucherTriggerIcon}><TicketPercent size={19} aria-hidden="true" /></span>
                      <Select.Value className={styles.voucherSelected}>
                        <span className={styles.voucherSelectedName}>
                          {selectedVoucher
                            ? pickLocalized(selectedVoucher.campaign.titleI18n, selectedVoucher.campaign.title, locale)
                            : vouchersText("checkoutNone")}
                        </span>
                        {selectedVoucher && <strong className={styles.voucherSelectedDiscount}>
                          −{formatPrice(voucherOptions.find(option => option.voucher.instanceId === selectedVoucherId)?.discount ?? 0)}
                        </strong>}
                      </Select.Value>
                      <Select.Icon className={styles.voucherChevron}><ChevronDown size={18} /></Select.Icon>
                    </Select.Trigger>
                    <Select.Portal>
                      <Select.Positioner sideOffset={8} align="start" alignItemWithTrigger={false} className={styles.voucherPositioner}>
                        <Select.Popup className={styles.voucherPopup}>
                          <Select.List className={styles.voucherList}>
                            {voucherOptions.map(option => {
                              const campaign = option.voucher.campaign;
                              const campaignTitle = pickLocalized(campaign.titleI18n, campaign.title, locale);
                              return <Select.Item key={option.voucher.instanceId} value={option.voucher.instanceId}
                                label={campaignTitle} disabled={!option.eligible} className={styles.voucherOption}>
                                <span className={styles.voucherOptionContent}>
                                  <Select.ItemText className={styles.voucherOptionTitle}>{campaignTitle}</Select.ItemText>
                                  <span className={styles.voucherOptionTerms}>
                                    {campaign.type === "PERCENT"
                                      ? vouchersText("checkoutPercentOff", { percent: campaign.value })
                                      : vouchersText("checkoutAmountOff", { amount: formatPrice(campaign.value) })}
                                    {campaign.minOrderAmount > 0 && ` · ${vouchersText("minimum", { amount: formatPrice(campaign.minOrderAmount) })}`}
                                  </span>
                                  {option.voucher.instanceId === bestVoucherId && <span className={styles.voucherBestBadge}>
                                    {vouchersText("checkoutBest")}
                                  </span>}
                                  {!option.eligible && <span className={styles.voucherOptionReason}>{option.reason}</span>}
                                </span>
                                <span className={styles.voucherOptionSavings}>
                                  <strong>−{formatPrice(option.discount)}</strong>
                                  <small>{vouchersText(option.eligible ? "checkoutSave" : "checkoutPotentialSave")}</small>
                                </span>
                                <Select.ItemIndicator className={styles.voucherOptionCheck}><Check size={16} /></Select.ItemIndicator>
                              </Select.Item>;
                            })}
                            <Select.Item value="none" label={vouchersText("checkoutNone")} className={styles.voucherNoneOption}>
                              <Select.ItemText>{vouchersText("checkoutNone")}</Select.ItemText>
                              <Select.ItemIndicator className={styles.voucherOptionCheck}><Check size={16} /></Select.ItemIndicator>
                            </Select.Item>
                          </Select.List>
                        </Select.Popup>
                      </Select.Positioner>
                    </Select.Portal>
                  </Select.Root>
                  </div>
                  {!voucherLoading && isAuthenticated && voucherOptions.length === 0 && (
                    <p className={styles.voucherFeedback}>{vouchersText("checkoutEmpty")} <Link href="/vouchers">{vouchersText("checkoutExplore")}</Link></p>
                  )}

                {voucherMsg && (
                  <p
                    id="checkout-voucher-feedback"
                    role="status"
                    className={styles.voucherFeedback}
                  >
                    {voucherMsg}
                  </p>
                )}
                {selectedVoucher && (
                  <div className={styles.appliedVoucher}>
                    <span><Check size={16} aria-hidden="true" />{vouchersText("checkoutApplied", { title: pickLocalized(selectedVoucher.campaign.titleI18n, selectedVoucher.campaign.title, locale) })}</span>
                  <button
                    type="button"
                    className={styles.removeVoucher}
                    aria-label={vouchersText("checkoutNone")}
                    title={vouchersText("checkoutNone")}
                    onClick={() => {
                      setSelectedVoucherId("");
                      setVoucherMsg("");
                    }}
                  >
                    <X size={17} aria-hidden="true" />
                  </button>
                  </div>
                )}
                </div>

                <div className={styles.loyaltyBox} data-active={usePoints}>
                  <div className={styles.loyaltyHeader}>
                    <span className={styles.loyaltyIcon}><Coins size={22} aria-hidden="true" /></span>
                    <div className={styles.loyaltyCopy}>
                      <label id="clucky-points-label" htmlFor="use-clucky-points" className={styles.loyaltyLabel}>
                        {loyaltyText("usePoints")}
                      </label>
                      <p id="clucky-points-balance" className={styles.loyaltyPoints} aria-live="polite">
                        {availablePoints !== undefined ? loyaltyText("availableCheckout", { points: availablePoints }) : loyaltyError ? loyaltyText("error") : loyaltyText("loading")}
                      </p>
                    </div>
                  <label className={styles.pointsToggle}>
                    <input
                      id="use-clucky-points"
                      type="checkbox"
                      role="switch"
                      aria-labelledby="clucky-points-label"
                      aria-describedby="clucky-points-balance"
                      checked={usePoints}
                      disabled={!maxInputPoints || loyaltyError}
                      onChange={(e) => { setUsePoints(e.target.checked); setRequestedPoints(e.target.checked ? maxInputPoints : 0); }}
                    />
                    <span aria-hidden="true" />
                  </label>
                  </div>
                  {merchandiseAfterVoucher <= 0 && selectedVoucher && (
                    <p className={styles.pointsHint} style={{ color: "#d97706", marginTop: 4 }}>
                      {loyaltyText("voucherCovered")}
                    </p>
                  )}
                  {loyaltyError && <button type="button" className={styles.loyaltyRetry} onClick={() => setLoyaltyReload(value => value + 1)}><RefreshCw size={15} aria-hidden="true" />{loyaltyText("retry")}</button>}
                  {usePoints && (
                    <div className={styles.pointsDetails}>
                      <div className={styles.pointsRow}>
                        <label htmlFor="points-to-use">{loyaltyText("pointsInput")}</label>
                        <div className={styles.pointsInput}>
                          <input
                            id="points-to-use"
                            type="number"
                            inputMode="numeric"
                            min={0}
                            max={maxInputPoints}
                            step={1}
                            value={requestedPoints}
                            aria-describedby="checkout-points-hint"
                            onChange={event => setRequestedPoints(Math.min(maxInputPoints, Math.max(0, Math.floor(Number(event.target.value) || 0))))}
                          />
                          <span aria-hidden="true">{loyaltyText("points")}</span>
                        </div>
                      </div>
                      <p id="checkout-points-hint" className={styles.pointsHint}>{loyaltyText("checkoutHint")}</p>
                      {previewData && (
                        <div className={styles.pointsApplied} role="status">
                          <span><Check size={16} aria-hidden="true" />{loyaltyText("applied", { points: previewData.pointsUsed ?? 0 })}</span>
                          {(previewData.pointsAmount ?? 0) > 0 && <strong>−{formatPrice(previewData.pointsAmount ?? 0)}</strong>}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </section>

              {/* Section 3: Payment Method */}
              <section className={styles.sectionCard}>
                <div className={styles.sectionHeader}>
                  <span className={styles.stepNumber}>3</span>
                  <h2 className={styles.sectionTitle}>
                    {t("business.checkout.paymentMethod")}
                  </h2>
                </div>

                {noPayment ? (
                  <p role="status" style={{ padding: "16px", borderRadius: "12px", background: "#f3f8f0", color: "#245533", fontWeight: 700 }}>
                    {t("business.checkout.noPaymentDescription")}
                  </p>
                ) : <div className={styles.paymentOptions}>
                  <label
                    className={`${styles.paymentCard} ${
                      paymentMethod === "BANK_TRANSFER"
                        ? styles.paymentCardActive
                        : ""
                    }`}
                  >
                    <div className={styles.paymentLeft}>
                      <input
                        type="radio"
                        name="paymentMethod"
                        value="BANK_TRANSFER"
                        checked={paymentMethod === "BANK_TRANSFER"}
                        onChange={() => setPaymentMethod("BANK_TRANSFER")}
                        className={styles.paymentRadio}
                      />
                      <div>
                        <p className={styles.paymentTitle}>
                          {t("business.checkout.automaticVietqrBankTransfer")}
                        </p>
                        <p className={styles.paymentDesc}>
                          {t(
                            "business.checkout.thePaymentCodeWillAppearWhenThePaymentServiceIsConnected",
                          )}
                        </p>
                      </div>
                    </div>
                    <span className={styles.paymentBadge}>
                      {t("business.checkout.recommended")}
                    </span>
                  </label>

                  <label
                    className={`${styles.paymentCard} ${
                      paymentMethod === "COD" ? styles.paymentCardActive : ""
                    }`}
                  >
                    <div className={styles.paymentLeft}>
                      <input
                        type="radio"
                        name="paymentMethod"
                        value="COD"
                        checked={paymentMethod === "COD"}
                        onChange={() => setPaymentMethod("COD")}
                        className={styles.paymentRadio}
                      />
                      <div>
                        <p className={styles.paymentTitle}>
                          {t(orderType === "DELIVERY"
                            ? "business.checkout.cashOnDeliveryCod"
                            : "business.checkout.cashAtStorePickup")}
                        </p>
                        <p className={styles.paymentDesc}>
                          {t(orderType === "DELIVERY"
                            ? "business.checkout.payCashToDeliveryRider"
                            : "business.checkout.payCashAtStorePickup")}
                        </p>
                      </div>
                    </div>
                  </label>
                </div>}
              </section>
            </div>

            {/* Right Column: Order Summary */}
            <aside className={styles.summaryBox}>
              <div className={styles.receiptLabel}>
                {t("business.checkout.oneLastCheck")}
              </div>
              <h2 className={styles.summaryTitle}>
                {t("business.checkout.yourMealIsAlmostReady")}
              </h2>

              <div className={styles.orderItemsList}>
                {items.map((item) => (
                  <div key={item.id} className={styles.miniItem}>
                    <FoodImage src={item.image} alt="" className={styles.miniImage} />
                    <div>
                      <div className={styles.miniItemName}>{pickLocalized(item.nameI18n, item.name, locale)}</div>
                      <div className={styles.miniItemQty}>
                        SL: {item.quantity} {t("business.cart.servings")}
                      </div>
                    </div>
                    <strong className={styles.miniItemPrice}>
                      {formatPrice(item.unitPrice * item.quantity)}
                    </strong>
                  </div>
                ))}
              </div>

              <div className={styles.costRow}>
                <span>{t("business.cart.subtotal")}</span>
                <strong>{formatPrice(previewData?.subtotal ?? subtotal)}</strong>
              </div>

              {orderType === "DELIVERY" && (
                <ShippingFeeCard fee={shippingFee} loading={previewLoading && !needsDeliveryAddress} />
              )}

              {voucherDiscount > 0 && (
                <div className={styles.costRow}>
                  <span>{t("business.checkout.voucherDiscount")}</span>
                  <strong className={styles.discountText}>
                    -{formatPrice(voucherDiscount)}
                  </strong>
                </div>
              )}

              {pointsDiscount > 0 && (
                <div className={styles.costRow}>
                  <span>{t("business.checkout.rewardPoints")}</span>
                  <strong className={styles.discountText}>
                    -{formatPrice(pointsDiscount)}
                  </strong>
                </div>
              )}

              {(previewData?.tierDiscount ?? 0) > 0 && <div className={styles.costRow}><span>{loyaltyText("tierSavings")}</span><strong className={styles.discountText}>-{formatPrice(previewData!.tierDiscount!)}</strong></div>}

              <hr className={styles.divider} />

              <div className={styles.totalRow}>
                <span>{t("business.checkout.totalDue")}</span>
                <strong className={styles.totalPrice}>
                  {totalAmount !== null ? formatPrice(totalAmount) : <span className={styles.quotePending}>{loyaltyText("quotePending")}</span>}
                </strong>
              </div>
              {noPayment && <p role="status" style={{ color: "#245533", fontWeight: 700, margin: "10px 0" }}>
                {t("business.checkout.noPaymentLabel")}
              </p>}

              <Link href="/cart" className={styles.editCart}>
                {t("business.checkout.editCart")}
              </Link>

              {submitError && (
                <div
                  role="alert"
                  style={{
                    padding: "12px 14px",
                    borderRadius: "12px",
                    background: "#fef3f2",
                    border: "1px solid #fecdca",
                    color: "#b42318",
                    fontSize: "13px",
                    fontWeight: 600,
                    margin: "12px 0",
                    lineHeight: 1.4,
                  }}
                >
                  {submitError}
                </div>
              )}

              {orderBlockReason && <div id="checkout-submit-status" className={styles.submitStatus + (previewError ? " " + styles.submitStatusError : "")} role={previewError ? "alert" : "status"}>
                <div><CircleAlert size={18} aria-hidden="true" /><span>{previewError ? <><strong>{loyaltyText("quoteFailedTitle")}</strong>{orderBlockReason}</> : orderBlockReason}</span></div>
                {previewError && !needsDeliveryAddress && <button type="button" className="btn-secondary" disabled={previewLoading} onClick={() => setPreviewReload(value => value + 1)}><RefreshCw size={15} aria-hidden="true" />{loyaltyText("retry")}</button>}
              </div>}

              <button
                type="submit"
                disabled={submitting || Boolean(orderBlockReason)}
                aria-describedby={orderBlockReason ? "checkout-submit-status" : undefined}
                className={styles.submitBtn}
              >
                {submitting
                  ? t("business.checkout.processingYourOrder")
                  : noPayment ? t("business.checkout.placeFreeOrder") : t("business.checkout.placeOrderNow")}
              </button>
            </aside>
          </form>
        )}
      </main>
    </>
  );
}
