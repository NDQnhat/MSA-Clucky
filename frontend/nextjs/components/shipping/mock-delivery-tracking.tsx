"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { MapPin } from "lucide-react";
import { request } from "@/lib/api";
import styles from "./mock-delivery-tracking.module.css";

const MockDeliveryMap = dynamic(() => import("./mock-delivery-map"), { ssr: false });
type Coordinate = [number, number];

export interface TrackingResponse {
  orderId: number;
  status: "CREATED" | "ASSIGNED" | "PICKED_UP" | "SHIPPING" | "DELIVERED" | "FAILED" | "CANCELLED";
  phase?: string | null;
  simulationMode?: string;
  serverNow: string;
  attemptNumber?: number;
  assignedAt?: string | null;
  deliveryStartedAt?: string | null;
  deliveryDueAt?: string | null;
  failedAt?: string | null;
  routeGeometry?: { type: "LineString"; coordinates: Coordinate[] } | null;
  proof?: { kind?: string; capturedAt?: string; imageDataUrl?: string } | null;
  failureCode?: string | null;
  resolution?: string | null;
  paymentMethod?: string;
  codAmount?: number | null;
  merchantPaymentStatus?: "AWAITING_RIDER_ADVANCE" | "PAID_SIMULATED" | "ADVANCE_RETURNED" | "PAID_REAL_PROCESSOR" | "NO_PAYMENT" | null;
}

export function MockDeliveryTracking({ orderId, active, onTrackingUpdate }: {
  orderId: string;
  active: boolean;
  onTrackingUpdate?: (tracking: TrackingResponse) => void;
}) {
  const t = useTranslations();
  const [tracking, setTracking] = useState<TrackingResponse | null>(null);
  const [error, setError] = useState("");
  const [clock, setClock] = useState(() => Date.now());
  const [serverOffset, setServerOffset] = useState(0);

  useEffect(() => {
    if (!active) return;
    let mounted = true;
    const controller = new AbortController();
    let pollTimer: number | undefined;
    let inFlight = false;
    let stopped = false;
    let failures = 0;

    const schedule = (delay: number) => {
      if (!mounted || stopped || document.hidden) return;
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
      pollTimer = window.setTimeout(() => void load(), delay);
    };

    const load = async () => {
      if (!mounted || stopped || inFlight || document.hidden) return;
      inFlight = true;
      let nextDelay = 1500;
      try {
        const response = await request<TrackingResponse>(
          `/api/shipping/shipments/${encodeURIComponent(orderId)}/tracking`,
          { signal: controller.signal },
        );
        if (!mounted) return;
        failures = 0;
        setTracking(response);
        onTrackingUpdate?.(response);
        if (Number.isFinite(Date.parse(response.serverNow))) {
          setServerOffset(Date.parse(response.serverNow) - Date.now());
        }
        setError("");
        const terminal = response.status === "DELIVERED"
          || response.status === "CANCELLED"
          || (response.status === "FAILED" && response.resolution === "CLOSED_UNDELIVERABLE");
        if (terminal) stopped = true;
      } catch (caught) {
        if (!mounted || controller.signal.aborted) return;
        const status = (caught as { status?: number }).status;
        if (status === 401 || status === 403 || status === 404) {
          stopped = true;
          if (status !== 404) setError(t("shipping.tracking.progressUnavailable"));
        } else {
          failures += 1;
          nextDelay = Math.min(30_000, 1500 * 2 ** failures);
          setError(t("shipping.tracking.progressUnavailable"));
        }
      } finally {
        inFlight = false;
        schedule(nextDelay);
      }
    };

    const handleVisibility = () => {
      if (document.hidden) {
        if (pollTimer !== undefined) {
          window.clearTimeout(pollTimer);
          pollTimer = undefined;
        }
      } else if (!stopped && !inFlight) {
        void load();
      }
    };

    document.addEventListener("visibilitychange", handleVisibility);
    if (!document.hidden) void load();
    return () => {
      mounted = false;
      stopped = true;
      document.removeEventListener("visibilitychange", handleVisibility);
      controller.abort();
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
    };
  }, [active, orderId, t, onTrackingUpdate]);

  useEffect(() => {
    if (!active) return;
    const ticker = window.setInterval(() => {
      if (!document.hidden) setClock(Date.now());
    }, 100);
    return () => window.clearInterval(ticker);
  }, [active]);

  const start = tracking?.deliveryStartedAt ? Date.parse(tracking.deliveryStartedAt) : NaN;
  const due = tracking?.deliveryDueAt ? Date.parse(tracking.deliveryDueAt) : NaN;
  const failed = tracking?.failedAt ? Date.parse(tracking.failedAt) : NaN;
  const now = clock + serverOffset;
  const duration = Number.isFinite(due - start) && due > start ? due - start : 20_000;
  const effectiveTime = tracking?.status === "FAILED" && Number.isFinite(failed) ? failed : now;
  const progress = tracking?.status === "DELIVERED" ? 1
    : Number.isFinite(start) ? Math.max(0, Math.min(1, (effectiveTime - start) / duration)) : 0;
  const coordinates = useMemo(() => tracking?.routeGeometry?.type === "LineString" && Array.isArray(tracking.routeGeometry.coordinates)
    ? tracking.routeGeometry.coordinates.filter((p): p is Coordinate => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))
    : [], [tracking?.routeGeometry]);

  // Keep listening for payment/status updates after delivery, but only show the
  // map while the actual order is in its shipping step.
  if (!active) return null;

  return (
    <section className={styles.panel} aria-label={t("shipping.tracking.deliveryMap")}>
      <div className={styles.map}>
        {coordinates.length >= 2 ? (
          <MockDeliveryMap route={coordinates} progress={progress} />
        ) : (
          <p className={styles.mapPlaceholder}><MapPin size={19} aria-hidden /> {t("shipping.tracking.loadingRoute")}</p>
        )}
      </div>
      <div className={styles.footer} role="status">
        <span className={styles.trackingLabel}>
          <span className={styles.trackingDot} />
          {tracking?.status === "FAILED"
            ? t("shipping.tracking.deliveryFailed")
            : t("shipping.tracking.estimatedPosition")}
        </span>
      </div>
      {error && <p className={styles.failure} role="status">{error}</p>}
    </section>
  );
}
