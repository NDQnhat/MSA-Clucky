"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import mapboxgl from "mapbox-gl";

type Point = [number, number];

export interface LiveMarkerLocation {
  lat: number;
  lng: number;
  heading?: number | null;
  stale?: boolean;
}

function positionAlongRoute(route: Point[], progress: number): Point {
  if (route.length < 2) return route[0] ?? [0, 0];
  const distance = (a: Point, b: Point): number => {
    const lat1 = a[1] * Math.PI / 180;
    const lat2 = b[1] * Math.PI / 180;
    const dy = lat2 - lat1;
    const dx = (b[0] - a[0]) * Math.PI / 180;
    const h = Math.sin(dy / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dx / 2) ** 2;
    return 12742000 * Math.asin(Math.min(1, Math.sqrt(h)));
  };
  const lengths: number[] = [];
  let total = 0;
  for (let i = 1; i < route.length; i++) {
    total += distance(route[i - 1], route[i]);
    lengths.push(total);
  }
  const target = total * Math.min(1, Math.max(0, progress));
  const nextIndex = lengths.findIndex(length => length >= target);
  if (nextIndex < 0) return route[route.length - 1];
  const before = nextIndex === 0 ? 0 : lengths[nextIndex - 1];
  const segment = lengths[nextIndex] - before;
  const t = segment === 0 ? 0 : (target - before) / segment;
  return [
    route[nextIndex][0] + (route[nextIndex + 1][0] - route[nextIndex][0]) * t,
    route[nextIndex][1] + (route[nextIndex + 1][1] - route[nextIndex][1]) * t,
  ];
}

export default function MockDeliveryMap({
  route,
  progress,
  liveLocation,
  storeLocation,
  customerLocation,
}: {
  route: Point[];
  progress: number;
  liveLocation?: LiveMarkerLocation | null;
  storeLocation?: { lat: number; lng: number } | null;
  customerLocation?: { lat: number; lng: number } | null;
}) {
  const t = useTranslations();
  const container = useRef<HTMLDivElement | null>(null);
  const rider = useRef<mapboxgl.Marker | null>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const [problem, setProblem] = useState("");
  const routeKey = JSON.stringify(route);
  const endpointKey = JSON.stringify([storeLocation ?? null, customerLocation ?? null]);

  useEffect(() => {
    if (!container.current) return;
    const points: Point[] = JSON.parse(routeKey);
    const [startPt, endPt] = JSON.parse(endpointKey) as [
      { lat: number; lng: number } | null,
      { lat: number; lng: number } | null,
    ];
    const token = process.env.NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN ?? "";
    if (!token.startsWith("pk.")) {
      setProblem(t("shipping.tracking.mapTokenMissing"));
      return;
    }
    if (!mapboxgl.supported()) {
      setProblem(t("shipping.tracking.mapUnsupported"));
      return;
    }
    const anchor: Point = points[0]
      ?? (startPt ? [startPt.lng, startPt.lat] : null)
      ?? (liveLocation ? [liveLocation.lng, liveLocation.lat] : null)
      ?? (endPt ? [endPt.lng, endPt.lat] : [106.7009, 10.7769]);

    let map: mapboxgl.Map;
    try {
      map = new mapboxgl.Map({
        container: container.current,
        accessToken: token,
        style: "mapbox://styles/mapbox/streets-v12",
        center: anchor,
        zoom: 13,
        attributionControl: false,
        cooperativeGestures: true,
      });
    } catch {
      setProblem(t("shipping.tracking.mapInitializationFailed"));
      return;
    }
    mapRef.current = map;

    map.addControl(new mapboxgl.AttributionControl({ compact: true }), "bottom-right");
    map.on("load", () => {
      const bounds = new mapboxgl.LngLatBounds();
      let hasBounds = false;

      if (points.length >= 2) {
        map.addSource("delivery-route", {
          type: "geojson",
          data: { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: points } },
        });
        map.addLayer({
          id: "delivery-route-line",
          type: "line",
          source: "delivery-route",
          paint: { "line-color": "#8F1216", "line-width": 5, "line-opacity": 0.85 },
        });
        points.forEach(point => { bounds.extend(point); hasBounds = true; });
      }

      const storeCoord: Point | null = startPt ? [startPt.lng, startPt.lat] : (points[0] ?? null);
      const custCoord: Point | null = endPt ? [endPt.lng, endPt.lat] : (points.length >= 2 ? points[points.length - 1] : null);
      if (storeCoord) {
        new mapboxgl.Marker({ color: "#1E7A46" }).setLngLat(storeCoord).addTo(map);
        bounds.extend(storeCoord);
        hasBounds = true;
      }
      if (custCoord) {
        new mapboxgl.Marker({ color: "#C9A227" }).setLngLat(custCoord).addTo(map);
        bounds.extend(custCoord);
        hasBounds = true;
      }

      const initialRiderPos: Point = liveLocation
        ? [liveLocation.lng, liveLocation.lat]
        : points.length >= 2
          ? positionAlongRoute(points, progress)
          : anchor;
      rider.current = new mapboxgl.Marker({ color: "#8F1216", scale: 1.2 })
        .setLngLat(initialRiderPos)
        .addTo(map);
      rider.current.getElement().title = t("shipping.tracking.routePosition");
      if (liveLocation) {
        bounds.extend([liveLocation.lng, liveLocation.lat]);
        hasBounds = true;
      }
      if (hasBounds) {
        map.fitBounds(bounds, { padding: 40, maxZoom: 15, duration: 0 });
      }
      setProblem("");
    });
    map.on("error", () => setProblem(t("shipping.tracking.mapLoadingFailed")));
    const observer = new ResizeObserver(() => map.resize());
    observer.observe(container.current);
    return () => {
      observer.disconnect();
      rider.current = null;
      mapRef.current = null;
      map.remove();
    };
    // Rebuild map only when route geometry or endpoints change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeKey, endpointKey, t]);

  useEffect(() => {
    if (!rider.current) return;
    if (liveLocation && Number.isFinite(liveLocation.lat) && Number.isFinite(liveLocation.lng)) {
      rider.current.setLngLat([liveLocation.lng, liveLocation.lat]);
      if (typeof liveLocation.heading === "number" && Number.isFinite(liveLocation.heading)) {
        rider.current.setRotation(liveLocation.heading);
      }
    } else if (route.length >= 2) {
      rider.current.setLngLat(positionAlongRoute(route, progress));
    }
  }, [route, progress, liveLocation]);

  return (
    <div style={{ position: "relative", width: "100%", height: 240 }}>
      <div ref={container} style={{ width: "100%", height: "100%", borderRadius: 12 }} aria-label={t("shipping.tracking.routeMap")} />
      {problem && <p role="status" style={{ position: "absolute", bottom: 4, left: 8, right: 8, background: "#fff8f0", padding: 8, borderRadius: 8 }}>{problem}</p>}
    </div>
  );
}
