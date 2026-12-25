import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { driverShippingApi } from './api';

export const BACKGROUND_LOCATION_TASK = 'clucky-driver-bg-location';

let activeOrderIdRef: number | undefined;
let foregroundSub: Location.LocationSubscription | null = null;
let lastSentMs = 0;

export function setTrackedOrderId(orderId?: number) {
  activeOrderIdRef = orderId;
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

export async function getCurrentFix(): Promise<{ lat: number; lng: number } | null> {
  try {
    const perm = await Location.requestForegroundPermissionsAsync();
    if (perm.status !== 'granted') return null;
    const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
    return { lat: loc.coords.latitude, lng: loc.coords.longitude };
  } catch {
    return null;
  }
}

export async function startTracking(
  onSample?: (coords: { lat: number; lng: number; heading?: number | null }) => void,
): Promise<{ ok: boolean; background: boolean; message?: string }> {
  const fg = await Location.requestForegroundPermissionsAsync();
  if (fg.status !== 'granted') {
    return { ok: false, background: false, message: 'Vui lòng cấp quyền vị trí để nhận và giao đơn.' };
  }

  if (foregroundSub) {
    foregroundSub.remove();
    foregroundSub = null;
  }

  foregroundSub = await Location.watchPositionAsync(
    {
      accuracy: Location.Accuracy.High,
      timeInterval: 3500,
      distanceInterval: 8,
    },
    (loc) => {
      onSample?.({
        lat: loc.coords.latitude,
        lng: loc.coords.longitude,
        heading: loc.coords.heading != null && loc.coords.heading >= 0 ? loc.coords.heading : null,
      });
      void sendSample(loc.coords, loc.timestamp);
    },
  );

  let background = false;
  try {
    const bg = await Location.requestBackgroundPermissionsAsync();
    if (bg.status === 'granted') {
      const started = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK);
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
