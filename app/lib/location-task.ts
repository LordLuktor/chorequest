/**
 * Background location work: answering the server's wake-ups, and live tracking
 * during an SOS. Outside an SOS nothing here runs until the server asks.
 *
 * Imported from index.js so the tasks are defined whenever Android starts the JS
 * bundle, including headless starts where no screen (and so no route module) is
 * ever loaded.
 *
 * No setTimeout/setInterval in this file: React Native freezes JS timers while the
 * app is in the background, so anything waiting on one would hang.
 */
import { AppState, Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { getAccessToken, loadTokens, refreshAccessToken } from './api';
import { API_BASE } from './constants';

// Name is kept from older versions so an upgraded phone finds and stops their
// always-on tracking.
export const SOS_LOCATION_TASK = 'background-location-task';
export const WAKE_TASK = 'location-wake-task';

const SOS_INTERVAL_MS = 10 * 1000;
const PRECISE_METERS = 25;
const RECENT_FIX_MS = 15 * 1000; // an open map asks every 30 s

// While someone watches the map, pings come every 30 s: keep the service up between them
// so GPS stays warm, and let it end by itself soon after they stop.
const WATCHED_MS = 45 * 1000;
const SINGLE_CHECK_MS = 35 * 1000;

// Our own module (modules/location-boost): without it Android hands a closed app old positions
const LocationBoost = Platform.OS === 'android'
  ? requireOptionalNativeModule<{ start(durationMs: number): Promise<boolean>; stop(): Promise<void> }>('LocationBoost')
  : null;

let sosStartedAt = 0;

type Fix = { coords: { latitude: number; longitude: number; accuracy: number | null }; timestamp: number };

async function authedFetch(path: string, method: string, body: unknown): Promise<Response | null> {
  // A headless start never runs AuthProvider, so load the saved session here.
  if (!getAccessToken()) await loadTokens();
  const token = getAccessToken();
  if (!token) return null; // signed out
  const send = (t: string) => fetch(`${API_BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` },
    body: JSON.stringify(body),
  });
  const res = await send(token);
  if (res.status !== 401) return res;
  // Access tokens last 15 minutes, so this is the normal path in the background.
  const fresh = await refreshAccessToken();
  return fresh ? send(fresh) : null;
}

/** Returns whether this member has an SOS running, or null if we couldn't find out. */
async function report(fix: Fix): Promise<boolean | null> {
  const sentAt = Date.now();
  try {
    const { latitude, longitude, accuracy } = fix.coords;
    const res = await authedFetch('/locations', 'POST', {
      latitude, longitude, accuracy: accuracy ?? undefined, ageMs: Math.max(0, sentAt - fix.timestamp),
    });
    if (!res?.ok) return null;
    const { sosActive } = await res.json();
    if (typeof sosActive !== 'boolean') return null;
    // A reply to something sent before the SOS button was pressed says nothing about it
    return !sosActive && sosStartedAt >= sentAt ? null : sosActive;
  } catch {
    return null; // offline
  }
}

/**
 * Report where this phone is: first the last position Android already has (instant,
 * and it renews the login even if no new position can be found), then a new one.
 */
export async function checkIn(precise = false): Promise<boolean | null> {
  if (!getAccessToken()) await loadTokens();
  if (!getAccessToken()) return null;

  let sos: boolean | null = null;
  const last = await Location.getLastKnownPositionAsync().catch(() => null);
  if (last) sos = await report(last);
  else await refreshAccessToken().catch(() => null);
  const goodEnough = !precise || (last?.coords.accuracy ?? Infinity) <= PRECISE_METERS;
  if (last && goodEnough && Date.now() - last.timestamp < RECENT_FIX_MS) return sos;

  const fresh = await Location.getCurrentPositionAsync({
    accuracy: precise ? Location.Accuracy.High : Location.Accuracy.Balanced,
  }).catch(() => null);
  return (fresh && await report(fresh)) ?? sos;
}

/** Live tracking. Android only allows starting this while the app is open. */
export async function startSosTracking(): Promise<void> {
  sosStartedAt = Date.now();
  await Location.startLocationUpdatesAsync(SOS_LOCATION_TASK, {
    accuracy: Location.Accuracy.High,
    timeInterval: SOS_INTERVAL_MS,
    distanceInterval: 0,
    foregroundService: {
      notificationTitle: 'ChoreQuest',
      notificationBody: 'SOS active — sharing live location',
      notificationColor: '#6366f1',
    },
  });
}

export async function stopSosTracking(): Promise<void> {
  if (await Location.hasStartedLocationUpdatesAsync(SOS_LOCATION_TASK).catch(() => false)) {
    await Location.stopLocationUpdatesAsync(SOS_LOCATION_TASK).catch(() => {});
  }
}

let registeredToken: string | null = null;

/** Tell the server how to wake this phone. */
export async function registerDevice(): Promise<void> {
  const { data } = await require('expo-notifications').getDevicePushTokenAsync();
  const res = await authedFetch('/locations/device', 'POST', { token: data });
  if (res?.ok) registeredToken = data;
}

/** Call while still signed in. */
export async function unregisterDevice(): Promise<void> {
  if (Platform.OS !== 'android' || !registeredToken) return;
  await authedFetch('/locations/device', 'DELETE', { token: registeredToken });
  registeredToken = null;
}

const ALLOW = 'location-allow';
const DENY = 'location-deny';

/** Handles a tap on Yes or No. Safe to run twice: the server only accepts the first answer. */
export async function answerFromNotification(response: any): Promise<void> {
  const { actionIdentifier, notification } = response;
  if (actionIdentifier !== ALLOW && actionIdentifier !== DENY) return;
  const shareId = notification?.request?.content?.data?.shareId;
  if (!Number.isSafeInteger(shareId)) return;
  const res = await authedFetch(`/locations/shares/${shareId}`, 'PUT', { allow: actionIdentifier === ALLOW }).catch(() => null);
  // Leave the notification up if the answer didn't get through, so it can be tapped again
  if (res && (res.ok || res.status === 409)) {
    await require('expo-notifications').dismissNotificationAsync(notification.request.identifier).catch(() => {});
  }
}

if (Platform.OS === 'android') {
  TaskManager.defineTask(SOS_LOCATION_TASK, async ({ data, error }: any) => {
    if (error || !data?.locations?.length) return;
    // Batches are ordered oldest to newest; only the newest is worth reporting.
    if (await report(data.locations[data.locations.length - 1]) === false) await stopSosTracking();
  });

  TaskManager.defineTask(WAKE_TASK, async ({ data }: any) => {
    if (data?.actionIdentifier) return answerFromNotification(data); // Yes / No, app closed
    if (data?.data?.type !== 'locate') return;
    // Someone has the map open: they may be trying to find this person
    const precise = data?.data?.precise === '1';
    if (!getAccessToken()) await loadTokens();
    if (!getAccessToken()) return; // signed out: don't even start the service
    const boosted = AppState.currentState !== 'active'
      && await LocationBoost?.start(precise ? WATCHED_MS : SINGLE_CHECK_MS).catch(() => false);
    try {
      if (await checkIn(precise) === false) await stopSosTracking();
    } finally {
      if (boosted && !precise) await LocationBoost?.stop().catch(() => {});
    }
  });

  const Notifications = require('expo-notifications');
  const setup = async () => {
    await Notifications.registerTaskAsync(WAKE_TASK);
    // Sound, vibration and pop-up are fixed by Android when the channel is first created
    await Notifications.setNotificationChannelAsync('location-requests', {
      name: 'Location requests',
      importance: Notifications.AndroidImportance.MAX,
      sound: 'default',
      enableVibrate: true,
      vibrationPattern: [0, 400, 200, 400, 200, 400],
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    });
    // Plays as an alarm, so a phone with its ringer off can still be heard
    await Notifications.setNotificationChannelAsync('sos-alerts', {
      name: 'SOS alerts',
      importance: Notifications.AndroidImportance.MAX,
      sound: 'default',
      audioAttributes: {
        usage: Notifications.AndroidAudioUsage.ALARM,
        contentType: Notifications.AndroidAudioContentType.SONIFICATION,
      },
      enableVibrate: true,
      vibrationPattern: [0, 800, 300, 800, 300, 800, 300, 800, 300, 800],
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    });
    await Notifications.setNotificationCategoryAsync('location-request', [
      { identifier: ALLOW, buttonTitle: 'Yes', options: { opensAppToForeground: false } },
      { identifier: DENY, buttonTitle: 'No', options: { opensAppToForeground: false } },
    ]);
  };
  setup().catch((err: unknown) => console.warn('Could not set up location notifications:', err));

  // Same alert while the app is open; silent wake-ups have no title and stay silent
  Notifications.setNotificationHandler({
    handleNotification: async (n: any) => {
      const show = !!n.request.content.title;
      return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
    },
  });
}
