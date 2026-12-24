/**
 * Background location task.
 *
 * Imported from index.js so the task is defined whenever Android starts the JS
 * bundle, including headless starts where no screen (and so no route module)
 * is ever loaded. Defining it only inside a screen/hook would drop those fixes.
 */
import * as TaskManager from 'expo-task-manager';
import { getAccessToken, loadTokens, refreshAccessToken } from './api';
import { API_BASE } from './constants';

// Defensive require: APKs built before @react-native-async-storage was added
// (v1.0.0) can still load this bundle. Falls back to an in-memory map.
let _storage: any = null;
try {
  _storage = require('@react-native-async-storage/async-storage').default;
} catch {}
const _memStore: Record<string, string> = {};
export async function safeSet(key: string, value: string): Promise<void> {
  if (_storage) {
    try { await _storage.setItem(key, value); return; } catch {}
  }
  _memStore[key] = value;
}
export async function safeGet(key: string): Promise<string | null> {
  if (_storage) {
    try { return await _storage.getItem(key); } catch {}
  }
  return _memStore[key] ?? null;
}

export const BACKGROUND_LOCATION_TASK = 'background-location-task';
export const KEY_LAST_SPEED = 'cq.tracking.lastSpeed';
export const KEY_LAST_SPEED_AT = 'cq.tracking.lastSpeedAt';

// Hard floor between background posts, independent of the configured cadence.
// Android can deliver a backlog of queued fixes as a burst of task invocations
// after the app has been suspended; without this each one fires its own POST.
const MIN_POST_INTERVAL_MS = 3 * 1000;
let lastPostAt = 0;

// The phone takes a fix every 5 minutes; that's how it notices it has moved. A fix is
// reported if the phone moved since the last report, otherwise only every 20 minutes.
// (Slowing the location service itself down while parked isn't an option: Android 12+
// won't reliably let a backgrounded app restart it at the faster rate.)
// One minute of slack because fixes don't land exactly on the interval.
const STATIONARY_REPORT_MS = 19 * 60 * 1000;
const MOVED_METERS = 100;
const KEY_LAST_REPORT = 'cq.tracking.lastReport';
export const KEY_MODE = 'cq.tracking.mode';

function metersBetween(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2
    + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

async function isWorthReporting(latitude: number, longitude: number, accuracy: number | null | undefined, now: number): Promise<boolean> {
  const mode = await safeGet(KEY_MODE);
  if (mode === 'sos' || mode === 'sos_fast') return true; // never hold back during an SOS
  try {
    const last = JSON.parse((await safeGet(KEY_LAST_REPORT)) ?? 'null');
    if (!last || now < last.at || now - last.at >= STATIONARY_REPORT_MS) return true;
    // Ignore "movement" smaller than the error margin of the fix
    return metersBetween(last.latitude, last.longitude, latitude, longitude) > Math.max(MOVED_METERS, accuracy ?? 0);
  } catch {
    return true;
  }
}

async function send(token: string, body: string): Promise<number> {
  const res = await fetch(`${API_BASE}/locations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body,
  });
  return res.status;
}

export async function postLocationSample(latitude: number, longitude: number, accuracy?: number | null): Promise<void> {
  const now = Date.now();
  if (now - lastPostAt < MIN_POST_INTERVAL_MS) return;
  if (!(await isWorthReporting(latitude, longitude, accuracy, now))) return;
  lastPostAt = now;

  try {
    // A headless start never runs AuthProvider, so load the saved session here.
    if (!getAccessToken()) await loadTokens();
    const token = getAccessToken();
    if (!token) return; // signed out

    const body = JSON.stringify({ latitude, longitude, accuracy: accuracy ?? undefined });
    let status = await send(token, body);
    if (status === 401) {
      // Access tokens last 15 minutes, so this is the normal path in the background.
      const fresh = await refreshAccessToken();
      if (!fresh) return;
      status = await send(fresh, body);
    }
    // Only a report the server accepted counts; otherwise try again on the next fix.
    if (status === 200) await safeSet(KEY_LAST_REPORT, JSON.stringify({ at: now, latitude, longitude }));
  } catch {
    // Offline — the next fix will try again
  }
}

try {
  TaskManager.defineTask(BACKGROUND_LOCATION_TASK, async ({ data, error }: any) => {
    if (error || !data?.locations?.length) return;
    // Batches are ordered oldest to newest; only the newest is worth reporting.
    const { latitude, longitude, accuracy, speed } = data.locations[data.locations.length - 1].coords;
    if (typeof speed === 'number' && speed >= 0) {
      await safeSet(KEY_LAST_SPEED, String(speed));
      await safeSet(KEY_LAST_SPEED_AT, String(Date.now()));
    }
    await postLocationSample(latitude, longitude, accuracy);
  });
} catch {
  // Task manager not available (web)
}
