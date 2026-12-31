import i18n from "../i18n/index.ts";
import { formatMoney, normalizeLocale } from '../i18n/core';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Input, InputNumber, Modal, Select, Space, Tag } from 'antd';
import mapboxgl from 'mapbox-gl';
import 'mapbox-gl/dist/mapbox-gl.css';
import { useAuth } from '../context/AuthContext';
import { message } from './feedback';
import {
  getErrorMessage,
  liveShippingApi,
  shipperAdminApi,
  type ShipmentSimulationTracking,
} from '../lib/api';
import styles from './shipment-simulation.module.css';

type Action = 'assign' | 'return' | 'retry' | 'close' | 'remit';
type Point = [number, number];

const API_BASE = (import.meta.env.VITE_API_URL || 'http://localhost:8080').replace(/\/+$/, '');

function validRoute(data?: ShipmentSimulationTracking | null): Point[] {
  const geo = data?.routeGeometry;
  if (geo?.type !== 'LineString' || !Array.isArray(geo.coordinates)) return [];
  const points = geo.coordinates.filter((point): point is Point =>
    Array.isArray(point) && point.length >= 2 &&
    Number.isFinite(point[0]) && Number.isFinite(point[1]) &&
    Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90,
  );
  return points.length >= 2 ? points : [];
}

function vnd(v?: number | null) {
  return formatMoney(Math.round(Number(v ?? 0)), normalizeLocale(i18n.language));
}

async function subscribeAdminSse(
  url: string,
  signal: AbortSignal,
  onEvent: (event: string, data: string) => void,
) {
  const res = await fetch(url, {
    method: 'GET',
    credentials: 'include',
    headers: {
      Accept: 'text/event-stream',
      'X-Clucky-Client': 'admin',
    },
    signal,
  });
  if (!res.ok || !res.body) throw new Error('SSE unavailable');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName = 'message';
  let dataLines: string[] = [];
  while (!signal.aborted) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (line.startsWith(':')) {
        // heartbeat
      } else if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      } else if (line === '') {
        if (dataLines.length > 0) {
          onEvent(eventName, dataLines.join('\n'));
          dataLines = [];
        }
        eventName = 'message';
      }
      nl = buffer.indexOf('\n');
    }
  }
}

function ShipmentRouteMap({ tracking }: { tracking: ShipmentSimulationTracking }) {
  const holder = useRef<HTMLDivElement>(null);
  const driverMarkerRef = useRef<mapboxgl.Marker | null>(null);
  const routeKey = JSON.stringify(tracking.routeGeometry || null);
  const points = useMemo(() => validRoute({ routeGeometry: JSON.parse(routeKey) } as ShipmentSimulationTracking), [routeKey]);
  const [error, setError] = useState('');
  const token = import.meta.env.VITE_MAPBOX_ACCESS_TOKEN || '';
  const live = tracking.currentLocation;

  useEffect(() => {
    if (!holder.current) return;
    if (!token.startsWith('pk.')) { setError(i18n.t('shipping:ui.mapboxIsNotConfiguredForTheStaffApp')); return; }
    if (!mapboxgl.supported()) { setError(i18n.t('shipping:ui.thisBrowserDoesNotSupportMapboxMaps')); return; }

    const anchor: Point = points[0]
      ?? (tracking.storeLocation ? [tracking.storeLocation.lng, tracking.storeLocation.lat] : null)
      ?? (live ? [live.lng, live.lat] : null)
      ?? (tracking.customerLocation ? [tracking.customerLocation.lng, tracking.customerLocation.lat] : [106.7009, 10.7769]);

    let map: mapboxgl.Map;
    try {
      map = new mapboxgl.Map({
        container: holder.current,
        accessToken: token,
        style: 'mapbox://styles/mapbox/streets-v12',
        center: anchor,
        zoom: 13,
        attributionControl: false,
      });
    } catch {
      setError(i18n.t('shipping:ui.unableToInitializeTheMapboxMap'));
      return;
    }

    map.addControl(new mapboxgl.AttributionControl({ compact: true }), 'bottom-right');
    map.on('load', () => {
      const bounds = new mapboxgl.LngLatBounds();
      let hasBounds = false;
      if (points.length >= 2) {
        map.addSource('delivery-route', {
          type: 'geojson',
          data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: points } },
        });
        map.addLayer({ id: 'delivery-route-line', type: 'line', source: 'delivery-route', paint: { 'line-color': '#8f1216', 'line-width': 5, 'line-opacity': 0.85 } });
        points.forEach(p => { bounds.extend(p); hasBounds = true; });
      }
      const startPt: Point | null = tracking.storeLocation ? [tracking.storeLocation.lng, tracking.storeLocation.lat] : (points[0] ?? null);
      const endPt: Point | null = tracking.customerLocation ? [tracking.customerLocation.lng, tracking.customerLocation.lat] : (points.length >= 2 ? points[points.length - 1] : null);
      if (startPt) {
        new mapboxgl.Marker({ color: '#1e7a46', scale: 0.7 }).setLngLat(startPt).addTo(map);
        bounds.extend(startPt); hasBounds = true;
      }
      if (endPt) {
        new mapboxgl.Marker({ color: '#c9a227', scale: 0.75 }).setLngLat(endPt).addTo(map);
        bounds.extend(endPt); hasBounds = true;
      }
      const markerEl = document.createElement('div');
      markerEl.className = styles.riderMarker;
      markerEl.textContent = '🛵';
      const initialPos: Point = live ? [live.lng, live.lat] : anchor;
      driverMarkerRef.current = new mapboxgl.Marker({ element: markerEl }).setLngLat(initialPos).addTo(map);
      if (live) { bounds.extend([live.lng, live.lat]); hasBounds = true; }
      if (hasBounds) map.fitBounds(bounds, { padding: 45, maxZoom: 16, duration: 0 });
      setError('');
    });
    map.on('error', () => setError(i18n.t('shipping:ui.mapboxCouldNotLoadItsBaseMapShippingServiceStillStoresTheDeliveryRoute')));
    return () => {
      driverMarkerRef.current = null;
      map.remove();
    };
  // Rebuild only when route/endpoints change
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeKey, token]);

  useEffect(() => {
    if (driverMarkerRef.current && live && Number.isFinite(live.lat) && Number.isFinite(live.lng)) {
      driverMarkerRef.current.setLngLat([live.lng, live.lat]);
    }
  }, [live]);

  const hasData = points.length >= 2 || Boolean(live) || Boolean(tracking.storeLocation) || Boolean(tracking.customerLocation);
  if (!hasData) return <Alert type="info" showIcon message={i18n.t('shipping:ui.waitingForDriverGps')} />;
  return (
    <div className={styles.mapWrap}>
      <div ref={holder} className={styles.map} aria-label={i18n.t('shipping:ui.liveDeliveryTrackingMap')} role="region" />
      {error && <Alert type="warning" showIcon message={error} />}
    </div>
  );
}

export function ShipmentSimulationPanel({ orderId, onChanged }: { orderId: string | number; onChanged?: () => void }) {
  useTranslation();
  const { user } = useAuth();
  const manager = user.role === 'STORE_MANAGER' || user.role === 'ADMIN';
  const [tracking, setTracking] = useState<ShipmentSimulationTracking | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [action, setAction] = useState<Action | null>(null);
  const [note, setNote] = useState('');
  const [shipperId, setShipperId] = useState<number | undefined>();
  const [shippers, setShippers] = useState<Array<{ id: number; fullName: string; phone?: string | null }>>([]);
  const [remittedAmount, setRemittedAmount] = useState<number>(0);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const response = await liveShippingApi.tracking(orderId, signal);
    if (signal?.aborted) return;
    setTracking(response);
    setError('');
    return response;
  }, [orderId]);

  useEffect(() => {
    const controller = new AbortController();
    let pollTimer: number | undefined;
    let loaded = false;
    setLoading(true); setTracking(null); setError('');

    const startPolling = () => {
      if (controller.signal.aborted) return;
      pollTimer = window.setTimeout(async () => {
        if (!document.hidden && !controller.signal.aborted) {
          await refresh(controller.signal).catch(() => {});
        }
        startPolling();
      }, 3000);
    };

    (async () => {
      try {
        const initial = await refresh(controller.signal);
        if (controller.signal.aborted) return;
        loaded = Boolean(initial);
        setLoading(false);
        if (!initial || initial.deliveryMode === 'MOCK') {
          startPolling();
          return;
        }
        await subscribeAdminSse(
          `${API_BASE}/api/shipping/shipments/${orderId}/tracking/stream`,
          controller.signal,
          (eventName, raw) => {
            if (controller.signal.aborted) return;
            try {
              const payload = JSON.parse(raw);
              if (eventName === 'snapshot') {
                setTracking(payload as ShipmentSimulationTracking);
              } else if (eventName === 'location' && payload.location) {
                setTracking(prev => prev ? { ...prev, currentLocation: payload.location, serverNow: payload.serverNow ?? prev.serverNow } : prev);
              } else if (eventName === 'status') {
                void refresh(controller.signal).catch(() => {});
                onChanged?.();
              }
            } catch {
              // ignore malformed SSE chunk
            }
          },
        );
      } catch (e) {
        if (controller.signal.aborted) return;
        setLoading(false);
        if (!loaded) setError(getErrorMessage(e));
        startPolling();
      }
    })();

    return () => {
      controller.abort();
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId, refresh]);

  const openAction = async (next: Action) => {
    setNote('');
    setShipperId(undefined);
    if (next === 'assign' && tracking?.storeId) {
      const list = await shipperAdminApi.list({ storeId: tracking.storeId }).catch(() => []);
      setShippers(list.filter(s => s.status === 'ACTIVE'));
    }
    if (next === 'remit' && tracking?.codSettlement) {
      setRemittedAmount(Number(tracking.codSettlement.expectedAmount));
    }
    setAction(next);
  };

  const submit = async () => {
    if (!tracking || !action || busy) return;
    if (action === 'assign' && !shipperId) return;
    if (action === 'close' && !note.trim()) return;
    setBusy(true);
    try {
      if (action === 'assign') {
        await liveShippingApi.assign(orderId, { shipperId: shipperId!, version: tracking.version });
      } else if (action === 'return') {
        await liveShippingApi.returnToStore(orderId, { note: note.trim() || undefined, version: tracking.version, attemptNumber: tracking.attemptNumber });
      } else if (action === 'retry') {
        await liveShippingApi.retry(orderId, { note: note.trim() || undefined, version: tracking.version, attemptNumber: tracking.attemptNumber });
      } else if (action === 'close') {
        await liveShippingApi.close(orderId, { note: note.trim(), version: tracking.version, attemptNumber: tracking.attemptNumber });
      } else if (action === 'remit') {
        await liveShippingApi.remitCod(orderId, { remittedAmount, note: note.trim() || undefined });
      }
      setAction(null);
      message.success(i18n.t('shipping:ui.deliveryUpdated'));
      await refresh();
      onChanged?.();
    } catch (e) {
      message.error(getErrorMessage(e));
      await refresh().catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  const isLive = tracking?.deliveryMode !== 'MOCK';
  const failed = tracking?.status === 'FAILED';
  const returned = Boolean(tracking?.returnedAt) || tracking?.phase === 'RETURNED' || tracking?.resolution === 'RETURNED';
  const closed = tracking?.resolution === 'CLOSED_UNDELIVERABLE' || tracking?.phase === 'CLOSED';
  const proofUrl = tracking?.proof?.imageUrl || tracking?.proof?.imageDataUrl;
  const codPendingRemit = tracking?.codSettlement?.status === 'COLLECTED_BY_RIDER';

  return (
    <section className={styles.panel} aria-label={i18n.t('shipping:ui.trackDelivery')}>
      <div className={styles.titleRow}>
        <h3>{i18n.t('shipping:ui.trackDelivery')}</h3>
        <Tag color={isLive ? 'green' : 'orange'}>
          {isLive ? i18n.t('shipping:ui.liveGpsBranchDriver') : i18n.t('shipping:ui.historicalSimulationData')}
        </Tag>
      </div>
      {loading && !tracking && <p>{i18n.t('shipping:ui.loadingShipmentDetailsFromShippingService')}</p>}
      {error && (
        <Alert
          type="warning"
          showIcon
          message={i18n.t('shipping:ui.unableToLoadShipment')}
          description={error}
          action={<Button size="small" onClick={() => void refresh().catch(e => setError(getErrorMessage(e)))}>{i18n.t('shipping:ui.retry')}</Button>}
        />
      )}
      {tracking && (
        <>
          <div className={styles.status} role="status">
            <strong>{tracking.status} {tracking.phase && tracking.phase !== tracking.status ? `· ${tracking.phase}` : ''}</strong>
            <span>{i18n.t('shipping:ui.deliveryAttempt')}{tracking.attemptNumber || 0}</span>
          </div>
          <ShipmentRouteMap tracking={tracking} />
          <div className={styles.details}>
            <p><strong>{i18n.t('shipping:ui.recipient')}</strong> {tracking.customerName || '—'} {tracking.phone && <a href={`tel:${tracking.phone}`}>{tracking.phone}</a>}</p>
            <p><strong>{i18n.t('shipping:ui.address')}</strong> {tracking.address || '—'}</p>
            {tracking.driver && (
              <p><strong>{i18n.t('shipping:ui.driverLabel')}</strong> {tracking.driver.fullName} {tracking.driver.vehiclePlate ? `· ${tracking.driver.vehiclePlate}` : ''} {tracking.driver.phone && <a href={`tel:${tracking.driver.phone}`}>{tracking.driver.phone}</a>}</p>
            )}
            {isLive && ['ASSIGNED', 'PICKED_UP', 'SHIPPING'].includes(tracking.status) && (
              <p><strong>GPS:</strong> {tracking.currentLocation ? (tracking.currentLocation.stale ? i18n.t('shipping:ui.gpsSignalDelayed') : i18n.t('shipping:ui.gpsLiveCoords', { lat: tracking.currentLocation.lat.toFixed(5), lng: tracking.currentLocation.lng.toFixed(5) })) : i18n.t('shipping:ui.gpsWaitingSignal')}</p>
            )}
            <p><strong>COD:</strong> {tracking.codAmount && tracking.codAmount > 0 ? vnd(tracking.codAmount) : i18n.t('shipping:ui.prepaid')}</p>
            {tracking.codSettlement && (
              <p><strong>{i18n.t('shipping:ui.codReconciliationLabel')}</strong> <Tag color={tracking.codSettlement.status === 'REMITTED_TO_STORE' ? 'success' : tracking.codSettlement.status === 'DISCREPANCY' ? 'error' : 'warning'}>{tracking.codSettlement.status}</Tag> {i18n.t('shipping:ui.collectedAmount', { amount: vnd(tracking.codSettlement.collectedAmount) })}</p>
            )}
            {failed && (
              <p><strong>{i18n.t('shipping:ui.reason')}</strong> {tracking.failureCode || '—'} {tracking.failureNote && `· ${tracking.failureNote}`}</p>
            )}
          </div>
          {proofUrl && (
            <figure className={styles.proof}>
              <img src={proofUrl} alt={i18n.t('shipping:ui.deliveryProofAlt')} />
              <figcaption>{isLive ? i18n.t('shipping:ui.liveProofPrefix') : i18n.t('shipping:ui.historicalProofPrefix')}{tracking.proof?.capturedAt ? new Date(tracking.proof.capturedAt).toLocaleString('vi-VN') : ''}</figcaption>
            </figure>
          )}
          {isLive && (
            <Space wrap className={styles.actions}>
              {manager && tracking.status === 'CREATED' && (
                <Button type="primary" onClick={() => void openAction('assign')}>{i18n.t('shipping:ui.assignBranchDriver')}</Button>
              )}
              {codPendingRemit && (
                <Button type="primary" onClick={() => void openAction('remit')}>{i18n.t('shipping:ui.confirmDriverCodRemitted')}</Button>
              )}
              {failed && !closed && !returned && (
                <Button onClick={() => void openAction('return')}>{i18n.t('shipping:ui.confirmItemsReturned')}</Button>
              )}
              {manager && failed && !closed && returned && (tracking.attemptNumber ?? 1) < (tracking.maxAttempts ?? 3) && (
                <Button type="primary" onClick={() => void openAction('retry')}>{i18n.t('shipping:ui.dispatchRetryToDriver')}</Button>
              )}
              {manager && failed && !closed && returned && (
                <Button danger onClick={() => void openAction('close')}>{i18n.t('shipping:ui.closeCaseDeliveryUnsuccessful')}</Button>
              )}
            </Space>
          )}
        </>
      )}

      <Modal
        title={
          action === 'assign' ? i18n.t('shipping:ui.assignBranchDriver')
            : action === 'remit' ? i18n.t('shipping:ui.confirmDriverCodModalTitle')
              : action === 'return' ? i18n.t('shipping:ui.confirmItemsReturnedModalTitle')
                : action === 'retry' ? i18n.t('shipping:ui.retryAttemptModalTitle')
                  : i18n.t('shipping:ui.closeUnsuccessfulModalTitle')
        }
        open={Boolean(action)}
        onCancel={() => { if (!busy) setAction(null); }}
        onOk={() => void submit()}
        confirmLoading={busy}
        okButtonProps={{
          disabled: (action === 'assign' && !shipperId) || (action === 'close' && !note.trim()),
          danger: action === 'close',
        }}
        destroyOnHidden
      >
        {action === 'assign' && (
          <Select
            style={{ width: '100%' }}
            placeholder={i18n.t('shipping:ui.selectActiveBranchDriver')}
            value={shipperId}
            onChange={setShipperId}
            options={shippers.map(s => ({ value: s.id, label: `${s.fullName}${s.phone ? ` (${s.phone})` : ''}` }))}
          />
        )}
        {action === 'remit' && tracking?.codSettlement && (
          <div style={{ marginBottom: 12 }}>
            <p>{i18n.t('shipping:ui.expectedAmountLabel')} <strong>{vnd(tracking.codSettlement.expectedAmount)}</strong></p>
            <InputNumber min={0} value={remittedAmount} onChange={v => setRemittedAmount(Number(v ?? 0))} style={{ width: '100%' }} />
          </div>
        )}
        {action !== 'assign' && (
          <Input.TextArea
            value={note}
            onChange={e => setNote(e.target.value)}
            maxLength={1000}
            rows={3}
            placeholder={action === 'close' ? i18n.t('shipping:ui.noteRequired') : i18n.t('shipping:ui.noteOptional')}
          />
        )}
      </Modal>
    </section>
  );
}
