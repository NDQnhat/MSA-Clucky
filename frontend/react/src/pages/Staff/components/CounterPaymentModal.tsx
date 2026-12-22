import i18n from "../../../i18n/index.ts";
import React, { useState, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  X,
  Wallet,
  QrCode,
  Layers,
  CheckCircle2,
  AlertTriangle,
  Copy,
  Check,
  ArrowRight,
} from "lucide-react";
import { message } from "../../../components/feedback";
import type { PaymentMethod, StaffOrder } from "../../../mocks/mockStaffOrders";
import styles from "./counter-payment.module.css";
import { getErrorMessage, ordersApi, paymentsApi, type BackendOrder, type CounterSepaySession } from "../../../lib/api";
import { buildVietQrUrl } from "../../../lib/vietqr";
import { canReopenCounterSepay, initialSplitCash, roundCashTotal } from "../../../lib/counter-payment-utils";
import { CodEvidencePanel } from "../../Orders/components/CodEvidencePanel";

interface CounterPaymentModalProps {
  open: boolean;
  order: StaffOrder | null;
  onClose: () => void;
  onConfirmPayment: (data: {
    orderId: string;
    method: PaymentMethod;
    cashTendered: number;
    cashChange: number;
    bankDeclaredAmount: number;
    manualReason?: string;
    refCode?: string;
  }) => Promise<boolean>;
  onTransferConfirmed?: (confirmedOrder: BackendOrder) => void | Promise<void>;
  onChangeMethod?: (method: 'CASH' | 'BANK_TRANSFER' | 'SPLIT') => Promise<void>;
}

const formatVnd = (val: number) => {
  return `${new Intl.NumberFormat(i18n.language?.startsWith("en") ? "en-US" : "vi-VN").format(val)} ${i18n.t("common:currency")}`;
};


export const CounterPaymentModal: React.FC<CounterPaymentModalProps> = ({
  open,
  order,
  onClose,
  onConfirmPayment,
  onTransferConfirmed,
  onChangeMethod,
}) => {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<PaymentMethod>("CASH");

  // Tab 1: CASH state
  const [cashTendered, setCashTendered] = useState<number>(0);

  // SePay transfer state. Never accept a cashier's verbal/manual confirmation.
  const [copiedText, setCopiedText] = useState<string>("");

  // Tab 3: SPLIT state
  const [splitCash, setSplitCash] = useState<number>(0);
  const [clock, setClock] = useState<number>(() => Date.now());
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isChangingMethod, setIsChangingMethod] = useState(false);
  const changeMethodRequestRef = useRef(0);
  const [sepaySession, setSepaySession] = useState<CounterSepaySession | null>(null);
  const [bankError, setBankError] = useState("");
  const [createError, setCreateError] = useState("");
  const [bankLoading, setBankLoading] = useState(false);
  const [bankCreating, setBankCreating] = useState(false);
  const [qrFailed, setQrFailed] = useState(false);
  const transferAttemptRef = useRef<{ orderId: string; cashAmount: number; key: string } | null>(null);
  const notifiedTransferRef = useRef<string | null>(null);
  const sessionResolvedRef = useRef(false);
  const knownSessionRef = useRef<CounterSepaySession | null>(null);
  const transferConfirmedRef = useRef(onTransferConfirmed);
  transferConfirmedRef.current = onTransferConfirmed;
  const createSePayRef = useRef<(cashOverride?: number) => Promise<void>>(async () => {});
  const translateRef = useRef(t);
  translateRef.current = t;
  const orderId = order?.id;
  const activeOrderRef = useRef<string | undefined>(undefined);
  activeOrderRef.current = open ? orderId : undefined;

  useEffect(() => {
    // A method change from a closed/replaced dialog must not update the next one.
    changeMethodRequestRef.current++;
    setIsChangingMethod(false);
  }, [open, orderId]);
  const orderTotal = order?.total;
  const orderPaymentMethod = order?.paymentMethod;
  const isWebCod = order?.orderSource === "WEB" && order.paymentMethod === "COD";
  const isWebBank = order?.orderSource === "WEB" && order.paymentMethod === "BANK_TRANSFER";

  useEffect(() => {
    if (!open || sepaySession?.status !== "PENDING") return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, sepaySession?.status, sepaySession?.expiresAt]);

  useEffect(() => {
    setSepaySession(null); setBankError(""); setCreateError(""); setQrFailed(false);
    setBankCreating(false);
    setBankLoading(false);
    transferAttemptRef.current = null;
    notifiedTransferRef.current = null;
    sessionResolvedRef.current = false;
    knownSessionRef.current = null;
    if (!open || !orderId || !Number.isSafeInteger(Number(orderId)) || Number(order?.total) <= 0) return;
    const controller = new AbortController();
    setBankLoading(true);
    let pending = false;
    const refresh = async (firstRead = false) => {
      if (pending) return;
      pending = true;
      try {
        const result = await paymentsApi.readSepay(Number(orderId), controller.signal);
        if (controller.signal.aborted) return;
        if (result.orderId !== Number(orderId) || result.orderCode !== order?.orderCode) {
          setBankError(translateRef.current('business:counterPayment.sepaySessionMismatch'));
          setSepaySession(null);
          knownSessionRef.current = null;
          return;
        }
        // Keep the same QR DOM node across status polls when nothing changed.
        if (JSON.stringify(knownSessionRef.current) !== JSON.stringify(result)) {
          knownSessionRef.current = result;
          setSepaySession(result);
        }
        setBankError("");
        setCreateError("");
        if (!sessionResolvedRef.current && order?.orderSource === 'COUNTER') {
          const bankPart = Number(result.amount);
          if (Number.isSafeInteger(bankPart) && bankPart > 0 && bankPart <= Number(order.total)) {
            const cashPart = Number(order.total) - bankPart;
            setSplitCash(cashPart);
            setActiveTab(cashPart > 0 ? 'SPLIT' : 'BANK_TRANSFER');
            sessionResolvedRef.current = true;
          }
        }
        if (result.status === 'PAID' && notifiedTransferRef.current !== String(orderId)) {
          // Verify the Order Service's own status before reporting success to POS.
          const confirmedOrder = await ordersApi.getById(Number(orderId), controller.signal);
          if (!controller.signal.aborted && confirmedOrder.orderCode === order?.orderCode
              && Number(confirmedOrder.storeId) === Number(order?.storeId)
              && ['PAID', 'COLLECTED'].includes(confirmedOrder.paymentStatus ?? '')) {
            notifiedTransferRef.current = String(orderId);
            await transferConfirmedRef.current?.(confirmedOrder);
          }
        }
      } catch (failure) {
        if (!controller.signal.aborted) {
          if ((failure as { response?: { status?: number }; status?: number }).response?.status === 404
              || (failure as { status?: number }).status === 404) {
            if (!knownSessionRef.current) {
              setBankError("");
              // POS bank transfers have a fixed amount. Open their first
              // session automatically, but never create a second session on
              // subsequent polls or for SPLIT (cash amount must be chosen).
              if (firstRead && order?.orderSource === 'COUNTER'
                  && order.paymentMethod === 'BANK_TRANSFER' && order.paymentStatus === 'PENDING') {
                await createSePayRef.current(0);
              }
            }
          } else if (!knownSessionRef.current) setBankError(getErrorMessage(failure));
        }
      } finally { pending = false; if (!controller.signal.aborted) setBankLoading(false); }
    };
    void refresh(true);
    // Webhook settles payment on the server. The browser only reads that
    // result; avoid frequent image churn and also recheck when staff returns.
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 6000);
    const onVisible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { controller.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, [open, orderId, order?.orderCode, order?.storeId, order?.total, order?.orderSource, order?.paymentMethod, order?.paymentStatus]);

  // Reset when order changes or modal opens
  useEffect(() => {
    if (open && orderId) {
      const total = orderTotal || 0;
      const roundedCash = roundCashTotal(total);
      setActiveTab(orderPaymentMethod === "SPLIT" ? "SPLIT" : orderPaymentMethod === "BANK_TRANSFER" ? "BANK_TRANSFER" : "CASH");
      setCashTendered(roundedCash);
      setSplitCash(initialSplitCash(total));
      setClock(Date.now());
    }
  }, [open, orderId, orderTotal, orderPaymentMethod]);

  const totalDue = order?.total || 0;
  const roundedCashDue = roundCashTotal(totalDue);

  // CASH calculations (aligned with backend HALF_UP 1,000 VND rounding; < 500 stays unrounded)
  const cashChange = Math.max(0, cashTendered - roundedCashDue);
  const isCashSufficient = cashTendered >= roundedCashDue;

  // Server atomically binds the cash portion and bank remainder for SPLIT.
  const splitBank = Math.max(0, totalDue - splitCash);
  const bankInfo = sepaySession?.bankInfo;
  const reference = sepaySession?.reference ?? "";
  const bankAmountDue = Number(sepaySession?.missingAmount ?? 0);
  const sessionBankAmount = Number(sepaySession?.amount ?? 0);
  const transferSessionMatches = sepaySession?.orderId === Number(order?.id)
    && sepaySession?.orderCode === order?.orderCode
    && Number.isSafeInteger(sessionBankAmount)
    && sessionBankAmount > 0
    && (activeTab === 'SPLIT' ? sessionBankAmount === splitBank : sessionBankAmount === totalDue);
  const canTransfer = transferSessionMatches && sepaySession?.status === 'PENDING'
    && sepaySession.canTransfer && Number.isSafeInteger(bankAmountDue) && bankAmountDue > 0
    && Boolean(sepaySession.expiresAt && Date.parse(sepaySession.expiresAt) > clock);
  const canReopen = canReopenCounterSepay({
    orderSource: order?.orderSource,
    paymentStatus: order?.paymentStatus,
    session: sepaySession,
    nowMs: clock,
  });
  const transferQr = useMemo(() => canTransfer && !createError
    ? buildVietQrUrl(bankInfo, bankAmountDue, reference) : null,
    [canTransfer, createError, bankInfo, bankAmountDue, reference]);

  async function createSePay(cashOverride?: number, forceReopen = false) {
    if (!order || isWebBank || order.orderSource !== 'COUNTER'
        || bankCreating || totalDue <= 0 || !Number.isSafeInteger(totalDue)) return;
    const method = cashOverride === 0 ? 'BANK_TRANSFER' : activeTab;
    const cashAmount = cashOverride ?? (activeTab === 'SPLIT' ? splitCash : 0);
    const bankAmount = totalDue - cashAmount;
    if (forceReopen) {
      knownSessionRef.current = null;
      transferAttemptRef.current = { orderId: order.id, cashAmount, key: crypto.randomUUID() };
    }
    if (!['BANK_TRANSFER', 'SPLIT'].includes(method) || knownSessionRef.current
        || (method === 'SPLIT' && (!Number.isSafeInteger(cashAmount) || cashAmount <= 0 || bankAmount <= 0))) return;
    const previous = transferAttemptRef.current;
    if (!previous || previous.orderId !== order.id || previous.cashAmount !== cashAmount) {
      transferAttemptRef.current = { orderId: order.id, cashAmount, key: crypto.randomUUID() };
    }
    const attempt = transferAttemptRef.current;
    if (!attempt) return;
    setBankCreating(true);
    setCreateError('');
    try {
      const session = await paymentsApi.initializeCounterSepay(Number(order.id), cashAmount, attempt.key);
      // Closing the modal or switching orders must not display an older
      // request's bank details in a different order's payment dialog.
      if (activeOrderRef.current !== order.id) return;
      if (session.orderId !== Number(order.id) || session.orderCode !== order.orderCode
          || Number(session.amount) !== totalDue - cashAmount) {
        throw new Error(t('business:counterPayment.sepayAmountMismatch'));
      }
      knownSessionRef.current = session;
      setSepaySession(session);
      setClock(Date.now());
      setBankError('');
      setQrFailed(false);
    } catch (error) {
      if (activeOrderRef.current !== order.id) return;
      // Polling GET returns 404 until a session exists. Keep errors from the
      // POST separate so a subsequent 404 cannot hide a failed initialization.
      const status = (error as { response?: { status?: number }; status?: number })?.response?.status
        ?? (error as { status?: number })?.status;
      setCreateError(status === 503 ? t('business:counterPayment.sepaySetupUnavailable') : getErrorMessage(error));
    } finally {
      if (activeOrderRef.current === order.id) setBankCreating(false);
    }
  }
  createSePayRef.current = createSePay;

  useEffect(() => { setQrFailed(false); }, [transferQr]);

  // Quick cash bill suggestions
  const quickBills = useMemo(() => {
    if (!order) return [];
    const list: { label: string; value: number }[] = [];
    list.push({ label: t("business:counterPayment.exactAmount", { amount: formatVnd(roundedCashDue) }), value: roundedCashDue });

    const presets = [50000, 100000, 200000, 500000];
    presets.forEach((val) => {
      if (val >= roundedCashDue && val !== roundedCashDue) {
        list.push({ label: formatVnd(val), value: val });
      }
    });

    // In case totalDue is large (e.g. 520k)
    if (roundedCashDue > 500000) {
      list.push({ label: formatVnd(Math.ceil(roundedCashDue / 100000) * 100000), value: Math.ceil(roundedCashDue / 100000) * 100000 });
      list.push({ label: formatVnd(1000000), value: 1000000 });
    }

    return list;
  }, [order, roundedCashDue, t]);

  if (!open || !order) return null;

  const handleCopy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedText(label);
      message.success(t("business:counterPayment.copiedLabel", { label }));
      setTimeout(() => setCopiedText(""), 2000);
    } catch (failure) { message.error(getErrorMessage(failure)); }
  };

  const handleConfirm = async () => {
    if (isSubmitting || isWebBank || activeTab !== 'CASH'
        || !isCashSufficient || totalDue <= 0 || sepaySession) return false;

    setIsSubmitting(true);
    try {
      return await onConfirmPayment({
        orderId: order.id,
        method: 'CASH',
        cashTendered,
        cashChange,
        bankDeclaredAmount: 0,
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const changeMethod = async (method: 'CASH' | 'BANK_TRANSFER' | 'SPLIT') => {
    if (method === activeTab || !order || !onChangeMethod || isChangingMethod || bankLoading || sepaySession
        || order.orderSource !== 'COUNTER' || order.paymentStatus !== 'PENDING') return;
    const request = ++changeMethodRequestRef.current;
    setIsChangingMethod(true);
    try {
      await onChangeMethod(method);
      if (request !== changeMethodRequestRef.current || activeOrderRef.current !== order.id) return;
      setBankError('');
      setActiveTab(method);
    } catch (failure) {
      if (request === changeMethodRequestRef.current && activeOrderRef.current === order.id) {
        message.error(getErrorMessage(failure));
      }
    } finally {
      if (request === changeMethodRequestRef.current) setIsChangingMethod(false);
    }
  };

  const formattedQueue = `#${String(order.queueNumber).padStart(3, "0")}`;

  return (
    <div className={styles.modalOverlay} role="dialog" aria-modal="true" aria-label={t("business:counterPayment.dialogAria")}>
      <div className={styles.modalWindow}>
        {/* Header */}
        <div className={styles.modalHeader}>
          <div className={styles.headerLeft}>
            <div className={styles.queueBadgeRow}>
              <span className={styles.queueNumber}>{formattedQueue}</span>
              <span className={styles.orderCode}>{order.orderCode}</span>
              <span className={styles.diningBadge}>
                {order.orderType === 'DELIVERY' ? i18n.t("shipping:ui.delivery2") : order.diningOption === "DINE_IN" ? i18n.t("shipping:ui.dineIn") : order.diningOption === 'TAKE_AWAY' ? i18n.t("shipping:ui.takeAway2") : i18n.t("shipping:ui.storePickup2")}
              </span>
            </div>
            <span style={{ fontSize: 13, color: "#6b6259" }}>
              {t("business:counterPayment.customerLabel")} <strong>{order.customerName || t("business:counterPayment.walkInCustomer")}</strong>
            </span>
          </div>

          <div style={{ display: "flex", alignItems: "center" }}>
            <div className={styles.headerTotalDue}>
              <div className={styles.dueLabel}>{t("business:counterPayment.amountDueLabel")}</div>
              <div className={styles.dueAmount}>{formatVnd(totalDue)}</div>
            </div>
            <button
              type="button"
              className={styles.closeBtn}
              onClick={onClose}
              aria-label={t("common:close")}
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* 3 Tabs Navigation */}
        <div className={styles.tabNav} role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "CASH"}
            disabled={isWebBank || bankLoading || isChangingMethod || Boolean(sepaySession) || totalDue <= 0 || order.paymentStatus !== 'PENDING'}
            className={`${styles.tabBtn} ${
              activeTab === "CASH" ? styles.tabBtnActive : ""
            }`}
            onClick={() => void changeMethod('CASH')}
          >
            <Wallet size={16} />
            <span>{t("business:counterPayment.cashTab")}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "BANK_TRANSFER"}
            disabled={isSubmitting || isChangingMethod || totalDue <= 0 || (order.orderSource !== 'COUNTER' && !isWebBank)
              || (Boolean(sepaySession) && sessionBankAmount !== totalDue)
              || order.paymentStatus !== 'PENDING' || (bankLoading && !sepaySession)}
            className={`${styles.tabBtn} ${
              activeTab === "BANK_TRANSFER" ? styles.tabBtnActive : ""
            }`}
            onClick={() => { if (!sepaySession) void changeMethod('BANK_TRANSFER'); else setActiveTab('BANK_TRANSFER'); }}
          >
            <QrCode size={16} />
            <span>SePay (VietQR)</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "SPLIT"}
            disabled={isSubmitting || isChangingMethod || totalDue <= 0 || order.orderSource !== 'COUNTER'
              || (Boolean(sepaySession) && sessionBankAmount === totalDue)
              || order.paymentStatus !== 'PENDING' || (bankLoading && !sepaySession)}
            className={`${styles.tabBtn} ${
              activeTab === "SPLIT" ? styles.tabBtnActive : ""
            }`}
            onClick={() => { if (!sepaySession) void changeMethod('SPLIT'); else setActiveTab('SPLIT'); }}
          >
            <Layers size={16} />
            <span>{t("business:counterPayment.splitTab")}</span>
          </button>
        </div>

        {order.orderSource === 'COUNTER' && sepaySession && order.paymentStatus === 'PENDING' && (
          <p role="status" className={styles.methodLockHint}>
            {t('business:counterPayment.methodLockedAfterQr')}
          </p>
        )}

        {/* Modal Body */}
        <div className={styles.modalBody}>
          {activeTab === "CASH" && (
            <div className={styles.cashSection}>
              <div className={styles.fieldLabel}>
                <Wallet size={16} color="#8f1216" />
                <span>{t("business:counterPayment.cashTenderedLabel")}</span>
              </div>

              <div className={styles.cashInputWrapper}>
                <input
                  type="number"
                  step="1000"
                  className={styles.cashInput}
                  value={cashTendered || ""}
                  onChange={(e) => {
                    const num = parseInt(e.target.value, 10);
                    setCashTendered(isNaN(num) ? 0 : num);
                  }}
                  autoFocus
                />
                <span className={styles.currencyUnit}>{t("common:currency")}</span>
              </div>

              <div>
                <span style={{ fontSize: 12, fontWeight: 700, color: "#6b6259", marginBottom: 6, display: "block" }}>
                  {t("business:counterPayment.quickDenominations")}
                </span>
                <div className={styles.quickCashGrid}>
                  {quickBills.map((bill, idx) => (
                    <button
                      key={idx}
                      type="button"
                      className={`${styles.quickCashBtn} ${
                        cashTendered === bill.value ? styles.quickCashBtnExact : ""
                      }`}
                      onClick={() => setCashTendered(bill.value)}
                    >
                      {bill.label}
                    </button>
                  ))}
                </div>
              </div>

              {isCashSufficient ? (
                <div className={styles.changeResultBox}>
                  <div className={styles.changeLabel}>
                    <CheckCircle2 size={20} />
                    <span>{t("business:counterPayment.changeLabel")}</span>
                  </div>
                  <div className={styles.changeAmount}>
                    {formatVnd(cashChange)}
                  </div>
                </div>
              ) : (
                <div className={styles.shortageBox}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 700 }}>
                    <AlertTriangle size={18} />
                    <span>{t("business:counterPayment.insufficientCashLabel")}</span>
                  </div>
                  <strong style={{ fontSize: 18 }}>
                    {t("business:counterPayment.shortAmount", { amount: formatVnd(Math.max(0, roundedCashDue - cashTendered)) })}
                  </strong>
                </div>
              )}

              {isWebCod && <CodEvidencePanel orderId={order.id} onCollect={handleConfirm} />}
            </div>
          )}

          {/* TAB 2: SePay webhook-verified bank transfer. No manual receipts. */}
          {activeTab === "BANK_TRANSFER" && (
            <div className={styles.bankSection}>
              {sepaySession?.status === 'PAID' ? (
                <p role="status" className={styles.bankUnavailable}>
                  {t('business:counterPayment.sepayPaidSyncing')}
                </p>
              ) : sepaySession && sepaySession.status !== 'PENDING' ? (
                <p role="alert" className={styles.bankUnavailable}>
                  {t('business:counterPayment.sepayInactiveStatus', { status: sepaySession.status })}
                </p>
              ) : null}
              {!sepaySession && order.orderSource === 'COUNTER' && order.paymentStatus === 'PENDING' && (
                <button type="button" className={styles.confirmButton} disabled={bankCreating || bankLoading || totalDue <= 0}
                  onClick={() => void createSePay()}>
                  {t(bankCreating ? 'business:counterPayment.sepayBusy' : 'business:counterPayment.sepayCreateQr')}
                </button>
              )}
              {!transferQr || qrFailed ? sepaySession?.status !== 'PAID' && <p role="status" className={createError || bankError || qrFailed ? styles.bankUnavailable : styles.bankHint}>
                {createError || bankError || (bankLoading ? t("business:counterPayment.loadingBank") : t(!sepaySession
                  ? 'business:counterPayment.sepayCreateHint' : 'business:counterPayment.sepayNotReady'))}
              </p> :
              <div className={styles.qrContainer}>
                <div className={styles.qrImageFrame}>
                  <img
                    src={transferQr}
                    alt={t("business:counterPayment.vietQrAlt")}
                    className={styles.qrImg}
                    onError={() => setQrFailed(true)}
                  />
                </div>

                <div className={styles.bankDetails}>
                  <div className={styles.bankDetailRow}>
                    <span className={styles.bankDetailLabel}>{t("business:counterPayment.bankNameLabel")}</span>
                    <span className={styles.bankDetailValue}>{bankInfo?.bankName}</span>
                    <span>{bankInfo?.accountName}</span>
                  </div>

                  <div className={styles.bankDetailRow}>
                    <span className={styles.bankDetailLabel}>{t("business:counterPayment.accountNumberLabel")}</span>
                    <div className={styles.bankDetailValue}>
                      <span>{bankInfo?.accountNo}</span>
                      <button
                        type="button"
                        className={styles.copyBtn}
                        aria-label={t("business:financeModal.copyAccount")}
                        onClick={() => handleCopy(bankInfo?.accountNo ?? "", t("business:counterPayment.accountNoKey"))}
                      >
                        {copiedText === t("business:counterPayment.accountNoKey") ? <Check size={14} color="#1e7a46" /> : <Copy size={14} />}
                      </button>
                    </div>
                  </div>

                  <div className={styles.bankDetailRow}>
                    <span className={styles.bankDetailLabel}>{t("business:counterPayment.transferContentLabel")}</span>
                    <div className={styles.bankDetailValue}>
                      <span style={{ color: "#8f1216" }}>{reference}</span>
                      <button
                        type="button"
                        className={styles.copyBtn}
                        aria-label={t("business:financeModal.copyTransferReference")}
                        onClick={() => handleCopy(reference, t("business:counterPayment.transferContentKey"))}
                      >
                        {copiedText === t("business:counterPayment.transferContentKey") ? <Check size={14} color="#1e7a46" /> : <Copy size={14} />}
                      </button>
                    </div>
                  </div>

                  <div className={styles.bankDetailRow}>
                    <span className={styles.bankDetailLabel}>{t("business:counterPayment.transferAmountLabel")}</span>
                    <span style={{ fontSize: 16, fontWeight: 800, color: "#1e7a46" }}>
                      {formatVnd(bankAmountDue)}
                    </span>
                  </div>
                </div>
              </div>

              }
              <p role="status" className={styles.manualSection}>
                {t('business:counterPayment.sepayWebhookOnly')}
                {sepaySession?.status === 'PENDING' && Number(sepaySession.receivedAmount) > 0
                  ? ` ${t('business:counterPayment.sepayPartialReceived', {
                    received: formatVnd(Number(sepaySession.receivedAmount)), missing: formatVnd(bankAmountDue),
                  })}` : ''}
              </p>
              {canReopen && (
                <button
                  type="button"
                  className={styles.confirmButton}
                  disabled={bankCreating}
                  onClick={() => void createSePay(0, true)}
                >
                  {t(bankCreating ? 'business:counterPayment.sepayBusy' : 'business:counterPayment.sepayLockCreate')}
                </button>
              )}
            </div>
          )}

          {activeTab === "SPLIT" && (
            <div className={styles.splitSection}>
              <div className={styles.splitGrid}>
                <div className={styles.splitBox}>
                  <div className={styles.fieldLabel}><Wallet size={15} color="#8f1216" />
                    <span>{t('business:counterPayment.sepaySplitCashLabel')}</span></div>
                  <input type="number" step="1000" min={1} max={totalDue - 1}
                    className={styles.cashInput} value={splitCash || ''} disabled={Boolean(sepaySession) || bankCreating}
                    onChange={event => {
                      const amount = Number(event.target.value);
                      setSplitCash(Number.isSafeInteger(amount) ? Math.max(0, Math.min(totalDue, amount)) : 0);
                    }} />
                  <div style={{ fontSize: 12, color: '#6b6259' }}>
                    {t(sepaySession ? 'business:counterPayment.sepayCashLocked'
                      : 'business:counterPayment.sepayCashLockNote')}
                  </div>
                </div>
                <div className={styles.splitBox}>
                  <div className={styles.fieldLabel}><QrCode size={15} color="#22577a" />
                    <span>{t('business:counterPayment.sepaySplitBankLabel')}</span></div>
                  <div style={{ fontSize: 20, fontWeight: 800, color: '#22577a' }}>{formatVnd(splitBank)}</div>
                  <p style={{ fontSize: 12, color: '#6b6259' }}>
                    {t('business:counterPayment.sepaySplitPending')}
                  </p>
                </div>
              </div>
              {!sepaySession && order.paymentStatus === 'PENDING' && (
                <button type="button" className={styles.confirmButton}
                  disabled={bankCreating || bankLoading || !Number.isSafeInteger(splitCash)
                    || splitCash <= 0 || splitBank <= 0}
                  onClick={() => void createSePay()}>
                  {t(bankCreating ? 'business:counterPayment.sepayBusy' : 'business:counterPayment.sepayLockCreate')}
                </button>
              )}
              {sepaySession?.status === 'PAID' ? (
                <p role="status" className={styles.manualSection}>{t('business:counterPayment.sepaySplitPaidSync')}</p>
              ) : sepaySession && sepaySession.status !== 'PENDING' ? (
                <p role="alert" className={styles.bankUnavailable}>
                  {t('business:counterPayment.sepaySplitClosedStatus', { status: sepaySession.status })}
                </p>
              ) : null}
              {transferQr && !qrFailed ? (
                <div className={styles.qrContainer}>
                  <div className={styles.qrImageFrame}>
                    <img src={transferQr} alt={t('business:counterPayment.sepaySplitQrAlt')}
                      className={styles.qrImg} onError={() => setQrFailed(true)} />
                  </div>
                  <div className={styles.bankDetails}>
                    <strong>{bankInfo?.bankName}</strong>
                    <span>{bankInfo?.accountName} · {bankInfo?.accountNo}</span>
                    <span>{t('business:counterPayment.sepayBankAmountLabel')} <strong>{formatVnd(bankAmountDue)}</strong></span>
                    <span>{t('business:counterPayment.sepayExactReference')} <code>{reference}</code></span>
                    <button type="button" className={styles.copyBtn}
                      onClick={() => void handleCopy(reference, t('business:counterPayment.sepayContentCopy'))}>
                      <Copy size={14} /> {t('business:counterPayment.sepayCopyContent')}</button>
                  </div>
                </div>
              ) : <p role="status" className={createError || bankError || qrFailed ? styles.bankUnavailable : styles.bankHint}>
                {createError || bankError || t(bankLoading ? 'business:counterPayment.sepayLoadingStatus'
                  : sepaySession ? 'business:counterPayment.sepayNotTransferable'
                    : 'business:counterPayment.sepaySplitMissingSession')}
              </p>}
              <p role="status" className={styles.manualSection}>
                {t('business:counterPayment.sepayNoManualSplit')}
              </p>
              {canReopen && (
                <button
                  type="button"
                  className={styles.confirmButton}
                  disabled={bankCreating || !Number.isSafeInteger(splitCash) || splitCash <= 0 || splitBank <= 0}
                  onClick={() => void createSePay(splitCash, true)}
                >
                  {t(bankCreating ? 'business:counterPayment.sepayBusy' : 'business:counterPayment.sepayLockCreate')}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className={styles.modalFooter}>
          <div className={styles.footerHint}>
            {activeTab === "CASH" && (
              <span>{t("business:counterPayment.cashFooterHint")}</span>
            )}
            {activeTab === "BANK_TRANSFER" && (
              <span>{t('business:counterPayment.sepayAwaitWebhook')}</span>
            )}
            {activeTab === "SPLIT" && (
              <span>{t('business:counterPayment.sepaySplitSummary', { cash: formatVnd(splitCash), bank: formatVnd(splitBank) })}</span>
            )}
          </div>

          {activeTab === 'CASH' && !isWebCod && !isWebBank && !sepaySession && totalDue > 0 && <button
            type="button"
            className={styles.confirmButton}
            disabled={!isCashSufficient || isSubmitting}
            onClick={() => void handleConfirm().catch(failure => message.error(getErrorMessage(failure)))}
          >
            <span>{t(isSubmitting ? "business:staffactions.processing" : "business:staffactions.confirmCollection")}</span>
            <ArrowRight size={18} />
          </button>}
        </div>
      </div>
    </div>
  );
};
