"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { Bike, MapPin, Phone } from "lucide-react";
import { request } from "@/lib/api";
import styles from "./mock-delivery-tracking.module.css";

const MockDeliveryMap = dynamic(() => import("./mock-delivery-map"), { ssr: false });
type Coordinate = [number, number];

export interface DriverLocation {
  lat: number;
  lng: number;
  heading?: number | null;
  speedMps?: number | null;
  accuracyM?: number | null;
  updatedAt?: string;
  stale?: boolean;
}

export interface TrackingResponse {
  orderId: number;
  status: "CREATED" | "ASSIGNED" | "PICKED_UP" | "SHIPPING" | "DELIVERED" | "FAILED" | "CANCELLED";
  phase?: string | null;
  deliveryMode?: "LIVE" | "MOCK" | string;
  simulationMode?: string;
  serverNow: string;
  attemptNumber?: number;
  assignedAt?: string | null;
  deliveryStartedAt?: string | null;
  deliveryDueAt?: string | null;
  failedAt?: string | null;
  routeGeometry?: { type: "LineString"; coordinates: Coordinate[] } | null;
  routeIsFallback?: boolean;
  proof?: { kind?: string; capturedAt?: string; imageDataUrl?: string; imageUrl?: string } | null;
  failureCode?: string | null;
  resolution?: string | null;
  paymentMethod?: string;
  codAmount?: number | null;
  merchantPaymentStatus?: string | null;
  storeLocation?: { lat: number; lng: number } | null;
  customerLocation?: { lat: number; lng: number } | null;
  driver?: {
    userId: number;
    fullName: string;
    phone?: string | null;
    vehicleType?: string | null;
    vehiclePlate?: string | null;
  } | null;
  currentLocation?: DriverLocation | null;
}

const API_BASE = (process.env.NEXT_PUBLIC_API_URL || "http://localhost:8080").replace(/\/+$/, "");

function isMockTracking(tracking?: Pick<TrackingResponse, "deliveryMode" | "simulationMode"> | null): boolean {
  return tracking?.deliveryMode === "MOCK"
    || (tracking?.simulationMode === "MOCK" && tracking?.deliveryMode !== "LIVE");
}

async function subscribeSse(
  url: string,
  signal: AbortSignal,
  onEvent: (event: string, data: string) => void,
) {
  const res = await fetch(url, {
    method: "GET",
    credentials: "include",
    headers: {
      Accept: "text/event-stream",
      "X-Clucky-Client": "customer",
    },
    signal,
  });
  if (!res.ok || !res.body) throw new Error("SSE unavailable");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "message";
  let dataLines: string[] = [];

  while (!signal.aborted) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (line.startsWith(":")) {
        // heartbeat comment
      } else if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trim());
      } else if (line === "") {
        if (dataLines.length > 0) {
          onEvent(eventName, dataLines.join("\n"));
          dataLines = [];
        }
        eventName = "message";
      }
      nl = buffer.indexOf("\n");
    }
  }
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
    let reconnectTimer: number | undefined;
    let stopped = false;

    const applySnapshot = (next: TrackingResponse) => {
      if (!mounted) return;
      setTracking(next);
      onTrackingUpdate?.(next);
      if (Number.isFinite(Date.parse(next.serverNow))) {
        setServerOffset(Date.parse(next.serverNow) - Date.now());
      }
      setError("");
      const terminal = next.status === "DELIVERED"
        || next.status === "CANCELLED"
        || (next.status === "FAILED" && next.resolution === "CLOSED_UNDELIVERABLE");
      if (terminal) stopped = true;
    };

    const loadSnapshot = async () => {
      try {
        const response = await request<TrackingResponse>(
          `/api/shipping/shipments/${encodeURIComponent(orderId)}/tracking`,
          { signal: controller.signal },
        );
        applySnapshot(response);
        return response;
      } catch (caught) {
        if (!mounted || controller.signal.aborted) return null;
        const status = (caught as { status?: number }).status;
        if (status === 401 || status === 403 || status === 404) {
          stopped = true;
          if (status !== 404) setError(t("shipping.tracking.progressUnavailable"));
        } else {
          setError(t("shipping.tracking.progressUnavailable"));
        }
        return null;
      }
    };

    const startPolling = () => {
      if (!mounted || stopped) return;
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
      pollTimer = window.setTimeout(async () => {
        if (!document.hidden && !stopped) await loadSnapshot();
        startPolling();
      }, 3000);
    };

    const runStream = async () => {
      const initial = await loadSnapshot();
      if (!mounted || stopped || !initial) return;
      if (isMockTracking(initial)) {
        startPolling();
        return;
      }
      try {
        await subscribeSse(
          `${API_BASE}/api/shipping/shipments/${encodeURIComponent(orderId)}/tracking/stream`,
          controller.signal,
          (eventName, raw) => {
            if (!mounted || stopped) return;
            try {
              const payload = JSON.parse(raw);
              if (eventName === "snapshot") {
                applySnapshot(payload as TrackingResponse);
              } else if (eventName === "location" && payload.location) {
                setTracking(prev => prev ? {
                  ...prev,
                  serverNow: payload.serverNow ?? prev.serverNow,
                  currentLocation: payload.location as DriverLocation,
                } : prev);
              } else if (eventName === "status") {
                void loadSnapshot();
              }
            } catch {
              // ignore malformed chunk
            }
          },
        );
      } catch {
        if (!mounted || stopped || controller.signal.aborted) return;
        startPolling();
        reconnectTimer = window.setTimeout(() => {
          if (pollTimer !== undefined) window.clearTimeout(pollTimer);
          void runStream();
        }, 12_000);
      }
    };

    void runStream();
    return () => {
      mounted = false;
      stopped = true;
      controller.abort();
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
    };
  }, [active, orderId, t, onTrackingUpdate]);

  const isMock = isMockTracking(tracking);

  useEffect(() => {
    if (!active || !isMock) return;
    const ticker = window.setInterval(() => {
      if (!document.hidden) setClock(Date.now());
    }, 100);
    return () => window.clearInterval(ticker);
  }, [active, isMock]);

  const isLive = !isMock;
  const start = tracking?.deliveryStartedAt ? Date.parse(tracking.deliveryStartedAt) : NaN;
  const due = tracking?.deliveryDueAt ? Date.parse(tracking.deliveryDueAt) : NaN;
  const failed = tracking?.failedAt ? Date.parse(tracking.failedAt) : NaN;
  const duration = Number.isFinite(due - start) && due > start ? due - start : 20_000;
  const effectiveTime = tracking?.status === "FAILED" && Number.isFinite(failed) ? failed : (clock + serverOffset);
  const mockProgress = tracking?.status === "DELIVERED" ? 1
    : Number.isFinite(start) ? Math.max(0, Math.min(1, (effectiveTime - start) / duration)) : 0;

  const coordinates = useMemo(() => tracking?.routeGeometry?.type === "LineString" && Array.isArray(tracking.routeGeometry.coordinates)
    ? tracking.routeGeometry.coordinates.filter((p): p is Coordinate => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))
    : [], [tracking?.routeGeometry]);

  const canRenderMap = coordinates.length >= 2 || Boolean(tracking?.currentLocation) || Boolean(tracking?.storeLocation);

  if (!active) return null;

  return (
    <section className={styles.panel} aria-label={t("shipping.tracking.deliveryMap")}>
      <div className={styles.map}>
        {canRenderMap ? (
          <MockDeliveryMap
            route={coordinates}
            progress={mockProgress}
            liveLocation={isLive ? tracking?.currentLocation : null}
            storeLocation={tracking?.storeLocation}
            customerLocation={tracking?.customerLocation}
          />
        ) : (
          <p className={styles.mapPlaceholder}><MapPin size={19} aria-hidden /> {t("shipping.tracking.loadingRoute")}</p>
        )}
      </div>

      {isLive && tracking?.driver && (
        <div className={styles.footer} style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 700 }}>
            <Bike size={16} aria-hidden />
            {tracking.driver.fullName}
            {tracking.driver.vehiclePlate ? ` · ${tracking.driver.vehiclePlate}` : ""}
          </span>
          {tracking.driver.phone && (
            <a href={`tel:${tracking.driver.phone}`} style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "#8F1216", fontWeight: 700 }}>
              <Phone size={14} aria-hidden /> {tracking.driver.phone}
            </a>
          )}
        </div>
      )}

      <div className={styles.footer} role="status">
        <span className={styles.trackingLabel}>
          <span className={styles.trackingDot} />
          {tracking?.status === "FAILED"
            ? t("shipping.tracking.deliveryFailed")
            : isLive
              ? tracking?.currentLocation?.stale
                ? t("shipping.tracking.gpsStale")
                : tracking?.currentLocation
                  ? t("shipping.tracking.liveGpsActive")
                  : t("shipping.tracking.waitingGps")
              : t("shipping.tracking.estimatedPosition")}
        </span>
      </div>

      {tracking?.proof?.imageUrl && (
        <div style={{ padding: "0 12px 12px" }}>
          <img
            src={tracking.proof.imageUrl}
            alt={t("shipping.tracking.proofImage")}
            style={{ width: "100%", maxHeight: 200, objectFit: "cover", borderRadius: 10 }}
          />
        </div>
      )}

      {error && <p className={styles.failure} role="status">{error}</p>}
    </section>
  );
}
