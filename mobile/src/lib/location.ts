import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { driverShippingApi } from './api';

export const BACKGROUND_LOCATION_TASK = 'clucky-driver-bg-location';

export type SampleCoords = { lat: number; lng: number; heading?: number | null };

let activeOrderIdRef: number | undefined;
let foregroundSub: Location.LocationSubscription | null = null;
let activeSampleListener: ((coords: SampleCoords) => void) | null = null;
let lastSample: SampleCoords | null = null;
let trackingGen = 0;
let lastSentMs = 0;

export function setTrackedOrderId(orderId?: number) {
  activeOrderIdRef = orderId;
}

export function setSampleListener(listener: ((coords: SampleCoords) => void) | null) {
  activeSampleListener = listener;
}

async function sendSample(coords: Location.LocationObjectCoords, timestamp?: number) {
  const now = Date.now();
  if (now - lastSentMs < 2500) return;
  lastSentMs = now;
  try {
    await driverShippingApi.sendLocation({
      orderId: activeOrderIdRef,
      lat: coords.latitude,
      lng: coords.longitude,
      heading: coords.heading != null && coords.heading >= 0 ? coords.heading : null,
      speedMps: coords.speed != null && coords.speed >= 0 ? coords.speed : null,
      accuracyM: coords.accuracy != null && coords.accuracy >= 0 ? coords.accuracy : null,
      clientRecordedAt: new Date(timestamp ?? now).toISOString(),
    });
  } catch {
    // Transient network drops are tolerated; next GPS sample updates server immediately.
  }
}

if (!TaskManager.isTaskDefined(BACKGROUND_LOCATION_TASK)) {
  TaskManager.defineTask(BACKGROUND_LOCATION_TASK, async ({ data, error }) => {
    if (error || !data) return;
    const { locations } = data as { locations?: Location.LocationObject[] };
    const latest = locations?.[locations.length - 1];
    if (latest) {
      await sendSample(latest.coords, latest.timestamp);
    }
  });
}

async function ensureForegroundPermission(): Promise<boolean> {
  const existing = await Location.getForegroundPermissionsAsync();
  if (existing.status === 'granted') return true;
  if (!existing.canAskAgain) return false;
  const requested = await Location.requestForegroundPermissionsAsync();
  return requested.status === 'granted';
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, ms);
    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      },
    );
  });
}

export async function getCurrentFix(timeoutMs = 1500): Promise<{ lat: number; lng: number } | null> {
  try {
    const granted = await ensureForegroundPermission();
    if (!granted) return null;

    const cached = await withTimeout(
      Location.getLastKnownPositionAsync({ maxAge: 120_000 }),
      500,
    );
    if (cached?.coords) {
      const sample: SampleCoords = {
        lat: cached.coords.latitude,
        lng: cached.coords.longitude,
        heading: cached.coords.heading != null && cached.coords.heading >= 0 ? cached.coords.heading : null,
      };
      lastSample = sample;
      return { lat: sample.lat, lng: sample.lng };
    }

    const loc = await withTimeout(
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
      timeoutMs,
    );
    if (!loc?.coords) return null;
    const sample: SampleCoords = {
      lat: loc.coords.latitude,
      lng: loc.coords.longitude,
      heading: loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null,
    };
    lastSample = sample;
    return { lat: sample.lat, lng: sample.lng };
  } catch {
    return null;
  }
}

export async function startTracking(
  onSample?: (coords: SampleCoords) => void,
  options?: { requestBackground?: boolean },
): Promise<{ ok: boolean; background: boolean; message?: string }> {
  const gen = ++trackingGen;
  if (onSample !== undefined) {
    activeSampleListener = onSample;
    if (lastSample) {
      onSample(lastSample);
    }
  }

  let granted = false;
  try {
    granted = await ensureForegroundPermission();
  } catch {
    granted = false;
  }
  if (gen !== trackingGen) {
    return { ok: false, background: false };
  }
  if (!granted) {
    return { ok: false, background: false, message: 'Vui lòng cấp quyền vị trí để nhận và giao đơn.' };
  }

  if (!foregroundSub) {
    const sub = await Location.watchPositionAsync(
      {
        accuracy: Location.Accuracy.High,
        timeInterval: 3500,
        distanceInterval: 8,
      },
      (loc) => {
        const sample: SampleCoords = {
          lat: loc.coords.latitude,
          lng: loc.coords.longitude,
          heading: loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null,
        };
        lastSample = sample;
        activeSampleListener?.(sample);
        void sendSample(loc.coords, loc.timestamp);
      },
    );
    if (gen !== trackingGen) {
      sub.remove();
      return { ok: false, background: false };
    }
    foregroundSub = sub;
  }

  let background = false;
  try {
    let bgStatus = (await Location.getBackgroundPermissionsAsync()).status;
    if (gen !== trackingGen) {
      return { ok: false, background: false };
    }
    if (bgStatus !== 'granted' && options?.requestBackground) {
      bgStatus = (await Location.requestBackgroundPermissionsAsync()).status;
      if (gen !== trackingGen) {
        return { ok: false, background: false };
      }
    }
    if (bgStatus === 'granted') {
      const started = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
      if (gen !== trackingGen) {
        return { ok: false, background: false };
      }
      if (!started) {
        await Location.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK, {
          accuracy: Location.Accuracy.High,
          timeInterval: 5000,
          distanceInterval: 10,
          foregroundService: {
            notificationTitle: 'Clucky Driver đang hoạt động',
            notificationBody: 'Đang chia sẻ vị trí giao hàng thực tế',
            notificationColor: '#8F1216',
          },
          showsBackgroundLocationIndicator: true,
        });
      }
      background = true;
    }
  } catch {
    // Foreground tracking still works inside Expo Go / emulators where background service is restricted.
    background = false;
  }

  return { ok: true, background };
}

export async function stopTracking(): Promise<void> {
  trackingGen++;
  activeSampleListener = null;
  if (foregroundSub) {
    foregroundSub.remove();
    foregroundSub = null;
  }
  try {
    const started = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
    if (started) {
      await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
    }
  } catch {
    // Ignore when TaskManager is unavailable in Expo Go.
  }
}
