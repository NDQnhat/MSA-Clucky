import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Image,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Clucky } from '../theme/clucky';

const TILE_SIZE = 256;
const MIN_ZOOM = 3;
const MAX_ZOOM = 18;
const MAX_SEGMENTS = 120;
const FAR_DISTANCE_KM = 20;

// Direct property access so Expo/Metro statically inlines EXPO_PUBLIC_* from mobile/.env.
const MAPBOX_TOKEN = (process.env.EXPO_PUBLIC_MAPBOX_ACCESS_TOKEN || '').trim();
const HAS_MAPBOX_TOKEN = MAPBOX_TOKEN.startsWith('pk.');

export interface MapCoord {
  latitude: number;
  longitude: number;
}

interface DeliveryMapViewProps {
  storeLocation?: { lat: number; lng: number } | null;
  customerLocation?: { lat: number; lng: number } | null;
  driverLocation?: { lat: number; lng: number } | null;
  customerName?: string;
  routeCoords?: MapCoord[];
}

function isValidCoord(lat: unknown, lng: unknown): lat is number {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180
  );
}

function clampLat(lat: number): number {
  return Math.max(-85.05112878, Math.min(85.05112878, lat));
}

function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLng = (b.lng - a.lng) * toRad;
  const lat1 = a.lat * toRad;
  const lat2 = b.lat * toRad;
  const h =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
}

function latLngToWorld(lat: number, lng: number, zoom: number): { x: number; y: number } {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const x = ((lng + 180) / 360) * scale;
  const rad = (clampLat(lat) * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * scale;
  return { x, y };
}

function worldToLatLng(x: number, y: number, zoom: number): { lat: number; lng: number } {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const lng = (((x / scale) * 360 - 180 + 540) % 360) - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return { lat: clampLat(lat), lng };
}

function computeFitView(
  points: Array<{ lat: number; lng: number }>,
  width: number,
  height: number,
): { lat: number; lng: number; zoom: number } {
  if (points.length === 0) {
    return { lat: 10.7769, lng: 106.7009, zoom: 14 };
  }
  if (points.length === 1) {
    return { lat: points[0].lat, lng: points[0].lng, zoom: 15 };
  }
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  for (const p of points) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }
  const padW = Math.max(80, width - 80);
  const padH = Math.max(80, height - 72);
  let chosenZoom = 14;
  for (let z = MAX_ZOOM - 1; z >= MIN_ZOOM; z--) {
    const nw = latLngToWorld(maxLat, minLng, z);
    const se = latLngToWorld(minLat, maxLng, z);
    const spanX = Math.abs(se.x - nw.x);
    const spanY = Math.abs(se.y - nw.y);
    if (spanX <= padW && spanY <= padH) {
      chosenZoom = z;
      break;
    }
    chosenZoom = z;
  }
  const nw = latLngToWorld(maxLat, minLng, chosenZoom);
  const se = latLngToWorld(minLat, maxLng, chosenZoom);
  const center = worldToLatLng((nw.x + se.x) / 2, (nw.y + se.y) / 2, chosenZoom);
  return { lat: center.lat, lng: center.lng, zoom: chosenZoom };
}

function downsampleRoute(coords: MapCoord[]): MapCoord[] {
  if (coords.length <= MAX_SEGMENTS + 1) return coords;
  const step = (coords.length - 1) / MAX_SEGMENTS;
  const result: MapCoord[] = [];
  for (let i = 0; i < MAX_SEGMENTS; i++) {
    result.push(coords[Math.round(i * step)]);
  }
  result.push(coords[coords.length - 1]);
  return result;
}

export function DeliveryMapView({
  storeLocation,
  customerLocation,
  driverLocation,
  customerName,
  routeCoords = [],
}: DeliveryMapViewProps) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [view, setView] = useState<{ lat: number; lng: number; zoom: number }>({
    lat: 10.7769,
    lng: 106.7009,
    zoom: 14,
  });
  const [failedTiles, setFailedTiles] = useState<Record<string, boolean>>({});
  const userMovedRef = useRef(false);
  const viewRef = useRef(view);
  const dragStartWorldRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  const safeStore = useMemo(
    () =>
      storeLocation && isValidCoord(storeLocation.lat, storeLocation.lng)
        ? { lat: storeLocation.lat, lng: storeLocation.lng }
        : null,
    [storeLocation?.lat, storeLocation?.lng],
  );

  const safeCustomer = useMemo(
    () =>
      customerLocation && isValidCoord(customerLocation.lat, customerLocation.lng)
        ? { lat: customerLocation.lat, lng: customerLocation.lng }
        : null,
    [customerLocation?.lat, customerLocation?.lng],
  );

  const safeDriver = useMemo(
    () =>
      driverLocation && isValidCoord(driverLocation.lat, driverLocation.lng)
        ? { lat: driverLocation.lat, lng: driverLocation.lng }
        : null,
    [driverLocation?.lat, driverLocation?.lng],
  );

  const safeRoute = useMemo(
    () =>
      downsampleRoute(
        routeCoords.filter((p) => isValidCoord(p?.latitude, p?.longitude)),
      ),
    [routeCoords],
  );

  const routeAnchorPoints = useMemo(() => {
    const pts: Array<{ lat: number; lng: number }> = [];
    if (safeStore) pts.push(safeStore);
    if (safeCustomer) pts.push(safeCustomer);
    for (const r of safeRoute) pts.push({ lat: r.latitude, lng: r.longitude });
    return pts;
  }, [safeStore, safeCustomer, safeRoute]);

  const driverDistanceKm = useMemo(() => {
    if (!safeDriver) return null;
    const ref = safeStore ?? safeCustomer ?? (safeRoute[0] ? { lat: safeRoute[0].latitude, lng: safeRoute[0].longitude } : null);
    if (!ref) return null;
    return haversineKm(safeDriver, ref);
  }, [safeDriver, safeStore, safeCustomer, safeRoute]);

  const driverIsFar = driverDistanceKm !== null && driverDistanceKm > FAR_DISTANCE_KM;

  const fitPoints = useMemo(() => {
    const pts = [...routeAnchorPoints];
    if (safeDriver && !driverIsFar) {
      pts.push(safeDriver);
    }
    return pts.length > 0 ? pts : safeDriver ? [safeDriver] : [];
  }, [routeAnchorPoints, safeDriver, driverIsFar]);

  const fitAll = useCallback(() => {
    if (size.width <= 0 || size.height <= 0) return;
    userMovedRef.current = false;
    setView(computeFitView(fitPoints, size.width, size.height));
  }, [fitPoints, size.width, size.height]);

  const focusDriver = useCallback(() => {
    if (!safeDriver) return;
    userMovedRef.current = true;
    setView({ lat: safeDriver.lat, lng: safeDriver.lng, zoom: 15 });
  }, [safeDriver]);

  const fitKey = useMemo(() => {
    const first = safeRoute[0];
    const last = safeRoute[safeRoute.length - 1];
    return [
      safeStore ? `${safeStore.lat.toFixed(4)},${safeStore.lng.toFixed(4)}` : '',
      safeCustomer ? `${safeCustomer.lat.toFixed(4)},${safeCustomer.lng.toFixed(4)}` : '',
      first ? `${first.latitude.toFixed(4)},${first.longitude.toFixed(4)}` : '',
      last ? `${last.latitude.toFixed(4)},${last.longitude.toFixed(4)}` : '',
      safeDriver && !driverIsFar ? 'd-near' : 'd-far',
    ].join('|');
  }, [safeStore, safeCustomer, safeRoute, safeDriver, driverIsFar]);

  useEffect(() => {
    if (size.width <= 0 || size.height <= 0 || userMovedRef.current) return;
    setView(computeFitView(fitPoints, size.width, size.height));
  }, [size.width, size.height, fitKey]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_, gs) => Math.abs(gs.dx) > 4 || Math.abs(gs.dy) > 4,
        onPanResponderGrant: () => {
          const current = viewRef.current;
          dragStartWorldRef.current = latLngToWorld(current.lat, current.lng, current.zoom);
          userMovedRef.current = true;
        },
        onPanResponderMove: (_, gs) => {
          const start = dragStartWorldRef.current;
          if (!start) return;
          const zoom = viewRef.current.zoom;
          const next = worldToLatLng(start.x - gs.dx, start.y - gs.dy, zoom);
          setView({ lat: next.lat, lng: next.lng, zoom });
        },
        onPanResponderRelease: () => {
          dragStartWorldRef.current = null;
        },
        onPanResponderTerminate: () => {
          dragStartWorldRef.current = null;
        },
      }),
    [],
  );

  const onLayout = (e: LayoutChangeEvent) => {
    const { width, height } = e.nativeEvent.layout;
    if (width > 0 && height > 0) {
      setSize({ width, height });
    }
  };

  const changeZoom = (delta: number) => {
    userMovedRef.current = true;
    setView((prev) => ({
      ...prev,
      zoom: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, prev.zoom + delta)),
    }));
  };

  const centerWorld = latLngToWorld(view.lat, view.lng, view.zoom);
  const topLeftX = centerWorld.x - size.width / 2;
  const topLeftY = centerWorld.y - size.height / 2;
  const maxTileIndex = Math.pow(2, view.zoom);

  const toScreen = (lat: number, lng: number) => {
    const w = latLngToWorld(lat, lng, view.zoom);
    return { x: w.x - topLeftX, y: w.y - topLeftY };
  };

  const tiles: Array<{ key: string; url: string; left: number; top: number }> = [];
  if (HAS_MAPBOX_TOKEN && size.width > 0 && size.height > 0) {
    const minTileX = Math.floor(topLeftX / TILE_SIZE);
    const maxTileX = Math.floor((topLeftX + size.width) / TILE_SIZE);
    const minTileY = Math.max(0, Math.floor(topLeftY / TILE_SIZE));
    const maxTileY = Math.min(maxTileIndex - 1, Math.floor((topLeftY + size.height) / TILE_SIZE));

    for (let ty = minTileY; ty <= maxTileY; ty++) {
      for (let tx = minTileX; tx <= maxTileX; tx++) {
        const wrappedX = ((tx % maxTileIndex) + maxTileIndex) % maxTileIndex;
        const key = `${view.zoom}/${wrappedX}/${ty}`;
        tiles.push({
          key,
          url: `https://api.mapbox.com/styles/v1/mapbox/streets-v12/tiles/256/${view.zoom}/${wrappedX}/${ty}@2x?access_token=${encodeURIComponent(MAPBOX_TOKEN)}`,
          left: tx * TILE_SIZE - topLeftX,
          top: ty * TILE_SIZE - topLeftY,
        });
      }
    }
  }

  const segments: Array<{ key: string; left: number; top: number; width: number; angle: number }> = [];
  if (size.width > 0 && size.height > 0 && safeRoute.length >= 2) {
    for (let i = 1; i < safeRoute.length; i++) {
      const a = toScreen(safeRoute[i - 1].latitude, safeRoute[i - 1].longitude);
      const b = toScreen(safeRoute[i].latitude, safeRoute[i].longitude);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < 1) continue;
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      segments.push({
        key: `seg-${i}`,
        left: mx - len / 2,
        top: my - 2,
        width: len,
        angle: Math.atan2(dy, dx),
      });
    }
  }

  const storePt = safeStore ? toScreen(safeStore.lat, safeStore.lng) : null;
  const customerPt = safeCustomer ? toScreen(safeCustomer.lat, safeCustomer.lng) : null;
  const driverPt = safeDriver ? toScreen(safeDriver.lat, safeDriver.lng) : null;

  return (
    <View style={styles.container} onLayout={onLayout} {...panResponder.panHandlers}>
      {tiles.map((tile) =>
        failedTiles[tile.key] ? null : (
          <Image
            key={tile.key}
            source={{ uri: tile.url }}
            style={[styles.tile, { left: tile.left, top: tile.top }]}
            resizeMode="cover"
            onError={() =>
              setFailedTiles((prev) => (prev[tile.key] ? prev : { ...prev, [tile.key]: true }))
            }
          />
        ),
      )}

      {segments.map((seg) => (
        <View
          key={seg.key}
          pointerEvents="none"
          style={[
            styles.routeSeg,
            {
              left: seg.left,
              top: seg.top,
              width: seg.width,
              transform: [{ rotate: `${seg.angle}rad` }],
            },
          ]}
        />
      ))}

      {storePt && (
        <View pointerEvents="none" style={[styles.pinWrap, { left: storePt.x - 16, top: storePt.y - 32 }]}>
          <View style={[styles.pinCircle, { backgroundColor: Clucky.success }]}>
            <Ionicons name="storefront" size={14} color={Clucky.white} />
          </View>
          <View style={[styles.pinTail, { borderTopColor: Clucky.success }]} />
        </View>
      )}

      {customerPt && (
        <View pointerEvents="none" style={[styles.pinWrap, { left: customerPt.x - 16, top: customerPt.y - 32 }]}>
          <View style={[styles.pinCircle, { backgroundColor: Clucky.wineRed }]}>
            <Ionicons name="location" size={15} color={Clucky.white} />
          </View>
          <View style={[styles.pinTail, { borderTopColor: Clucky.wineRed }]} />
          {customerName ? (
            <View style={styles.markerLabelWrap}>
              <Text style={styles.markerLabel} numberOfLines={1}>
                {customerName}
              </Text>
            </View>
          ) : null}
        </View>
      )}

      {driverPt && (
        <View pointerEvents="none" style={[styles.driverDotOuter, { left: driverPt.x - 13, top: driverPt.y - 13 }]}>
          <View style={styles.driverDotInner} />
        </View>
      )}

      {!HAS_MAPBOX_TOKEN && (
        <View style={styles.warnBadge} pointerEvents="none">
          <Text style={styles.warnText}>Thiếu EXPO_PUBLIC_MAPBOX_ACCESS_TOKEN</Text>
        </View>
      )}

      {HAS_MAPBOX_TOKEN && fitPoints.length === 0 && (
        <View style={styles.emptyBadge} pointerEvents="none">
          <Text style={styles.emptyText}>Chưa có tọa độ giao hàng</Text>
        </View>
      )}

      {driverIsFar && driverDistanceKm !== null && (
        <Pressable style={styles.farBadge} onPress={focusDriver}>
          <Ionicons name="navigate-circle" size={14} color={Clucky.white} />
          <Text style={styles.farText}>
            GPS bạn cách tuyến ~{Math.round(driverDistanceKm)} km
          </Text>
        </Pressable>
      )}

      <View style={styles.controls}>
        <Pressable style={styles.ctrlBtn} onPress={() => changeZoom(1)} hitSlop={6}>
          <Ionicons name="add" size={18} color={Clucky.espresso} />
        </Pressable>
        <Pressable style={styles.ctrlBtn} onPress={() => changeZoom(-1)} hitSlop={6}>
          <Ionicons name="remove" size={18} color={Clucky.espresso} />
        </Pressable>
        <Pressable style={styles.ctrlBtn} onPress={fitAll} hitSlop={6}>
          <Ionicons name="scan" size={16} color={Clucky.wineRed} />
        </Pressable>
        {safeDriver && (
          <Pressable style={styles.ctrlBtn} onPress={focusDriver} hitSlop={6}>
            <Ionicons name="locate" size={16} color={Clucky.info} />
          </Pressable>
        )}
      </View>

      <View style={styles.attribution} pointerEvents="none">
        <Text style={styles.attrText}>
          {HAS_MAPBOX_TOKEN ? '© Mapbox · © OpenStreetMap' : '© OpenStreetMap'}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    overflow: 'hidden',
    backgroundColor: '#EFE7DA',
  },
  tile: {
    position: 'absolute',
    width: TILE_SIZE + 0.5,
    height: TILE_SIZE + 0.5,
  },
  routeSeg: {
    position: 'absolute',
    height: 4,
    backgroundColor: Clucky.wineRed,
    borderRadius: 2,
    opacity: 0.9,
  },
  pinWrap: {
    position: 'absolute',
    width: 32,
    alignItems: 'center',
  },
  pinCircle: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: Clucky.white,
    elevation: 3,
  },
  pinTail: {
    width: 0,
    height: 0,
    borderLeftWidth: 5,
    borderRightWidth: 5,
    borderTopWidth: 6,
    borderLeftColor: 'transparent',
    borderRightColor: 'transparent',
    marginTop: -1,
  },
  markerLabelWrap: {
    marginTop: 2,
    backgroundColor: 'rgba(22,16,13,0.78)',
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 6,
    maxWidth: 110,
  },
  markerLabel: {
    color: Clucky.white,
    fontSize: 10,
    fontWeight: '700',
  },
  driverDotOuter: {
    position: 'absolute',
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: 'rgba(37, 99, 235, 0.28)',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(37, 99, 235, 0.5)',
  },
  driverDotInner: {
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: Clucky.info,
    borderWidth: 2,
    borderColor: Clucky.white,
  },
  controls: {
    position: 'absolute',
    right: 10,
    top: 10,
    gap: 6,
  },
  ctrlBtn: {
    width: 32,
    height: 32,
    borderRadius: 10,
    backgroundColor: 'rgba(255,255,255,0.92)',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: Clucky.border,
  },
  attribution: {
    position: 'absolute',
    left: 8,
    bottom: 6,
    backgroundColor: 'rgba(255,255,255,0.82)',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  attrText: {
    fontSize: 9,
    color: Clucky.muted,
    fontWeight: '600',
  },
  farBadge: {
    position: 'absolute',
    left: 8,
    top: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: 'rgba(37, 99, 235, 0.9)',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  farText: {
    color: Clucky.white,
    fontSize: 11,
    fontWeight: '700',
  },
  warnBadge: {
    position: 'absolute',
    alignSelf: 'center',
    top: 10,
    backgroundColor: 'rgba(143, 18, 22, 0.9)',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 10,
  },
  warnText: {
    color: Clucky.white,
    fontSize: 11,
    fontWeight: '700',
  },
  emptyBadge: {
    position: 'absolute',
    alignSelf: 'center',
    top: '42%',
    backgroundColor: 'rgba(22,16,13,0.72)',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 12,
  },
  emptyText: {
    color: Clucky.creamLight,
    fontSize: 12,
    fontWeight: '700',
  },
});
