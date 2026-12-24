import { useEffect, useRef, useCallback } from 'react';
import { Platform, AppState, Alert } from 'react-native';
import * as Location from 'expo-location';
import { reportLocation, getAccessToken, refreshAccessToken } from '../lib/api';
import { API_BASE } from '../lib/constants';
import { BACKGROUND_LOCATION_TASK, KEY_LAST_SPEED, KEY_LAST_SPEED_AT, KEY_MODE, postLocationSample, safeGet, safeSet } from '../lib/location-task';
import { useAuth } from '../providers/AuthProvider';

// Cadence tiers (ms)
const INTERVAL_DEFAULT = 5 * 60 * 1000;   // 5 min; reported every 20 min while parked
const INTERVAL_SOS = 30 * 1000;            // 30s during active SOS
const INTERVAL_SOS_FAST = 5 * 1000;        // 5s during SOS while moving fast

// 15 mph ≈ 6.7 m/s (coords.speed is m/s)
const FAST_SPEED_M_S = 6.7;

type Mode = 'default' | 'sos' | 'sos_fast';

function intervalForMode(m: Mode): number {
  if (m === 'sos_fast') return INTERVAL_SOS_FAST;
  if (m === 'sos') return INTERVAL_SOS;
  return INTERVAL_DEFAULT;
}

// null = couldn't tell (offline, server error). Callers must not read that as "no SOS".
async function checkMyActiveSOS(memberId: number | undefined): Promise<boolean | null> {
  if (!memberId || !getAccessToken()) return null;
  try {
    const base = Platform.OS === 'web' ? '/api/v1' : API_BASE;
    const load = (token: string | null) => fetch(`${base}/safety/sos`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    let r = await load(getAccessToken());
    if (r.status === 401) {
      const fresh = await refreshAccessToken();
      if (!fresh) return null;
      r = await load(fresh);
    }
    if (!r.ok) return null;
    const alerts = await r.json() as Array<{ member_id: number; is_resolved: boolean }>;
    return alerts.some(a => a.member_id === memberId && !a.is_resolved);
  } catch {
    return null;
  }
}

async function startBackgroundTrackingAt(intervalMs: number): Promise<boolean> {
  try {
    const isStarted = await Location.hasStartedLocationUpdatesAsync(BACKGROUND_LOCATION_TASK).catch(() => false);
    if (isStarted) {
      await Location.stopLocationUpdatesAsync(BACKGROUND_LOCATION_TASK).catch(() => {});
    }
    await Location.startLocationUpdatesAsync(BACKGROUND_LOCATION_TASK, {
      accuracy: intervalMs <= INTERVAL_SOS_FAST ? Location.Accuracy.High : Location.Accuracy.Balanced,
      timeInterval: intervalMs,
      // 0 = deliver every fix; location-task decides which ones to report (moving: every
      // 5 min, parked: every 20)
      distanceInterval: 0,
      deferredUpdatesInterval: intervalMs,
      showsBackgroundLocationIndicator: false,
      foregroundService: {
        notificationTitle: 'ChoreQuest',
        notificationBody: intervalMs <= INTERVAL_SOS ? 'SOS active — sharing live location' : 'Sharing your location with family',
        notificationColor: '#6366f1',
      },
    });
    return true;
  } catch (err) {
    console.warn('Failed to start background location:', err);
    return false;
  }
}

export function useLocationTracking(isAuthenticated: boolean) {
  const { member } = useAuth();
  const memberIdRef = useRef<number | undefined>(undefined);
  memberIdRef.current = member?.id;

  const foregroundIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const modeRef = useRef<Mode>('default');
  // Mode the background service was actually started in; null until it has started.
  const startedModeRef = useRef<Mode | null>(null);
  const requestingRef = useRef(false);
  const askedBackgroundRef = useRef(false);
  const sosPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const applyMode = useCallback(async (next: Mode) => {
    modeRef.current = next;
    await safeSet(KEY_MODE, next); // the background task reads this
    if (Platform.OS === 'web' || startedModeRef.current === next) return;
    const previous = startedModeRef.current;
    startedModeRef.current = next; // claim first so overlapping calls don't double-start
    const bg = await Location.getBackgroundPermissionsAsync().catch(() => null);
    const started = bg?.status === 'granted' && await startBackgroundTrackingAt(intervalForMode(next));
    if (!started && startedModeRef.current === next) startedModeRef.current = bg?.status === 'granted' ? null : previous;
  }, []);

  // Recompute target mode from SOS state + last speed reading
  const recomputeMode = useCallback(async () => {
    const sosActive = await checkMyActiveSOS(memberIdRef.current);
    if (sosActive === null) {
      // Unknown: keep an SOS at its fast cadence, but never leave tracking unstarted
      await applyMode(modeRef.current);
      return;
    }
    if (!sosActive) {
      await applyMode('default');
      return;
    }
    // SOS active — decide between sos and sos_fast based on recent speed
    let isFast = false;
    try {
      const [s, t] = await Promise.all([
        safeGet(KEY_LAST_SPEED),
        safeGet(KEY_LAST_SPEED_AT),
      ]);
      const speed = s ? parseFloat(s) : 0;
      const at = t ? parseInt(t, 10) : 0;
      // Only trust speed readings from the last 2 minutes
      isFast = speed > FAST_SPEED_M_S && Date.now() - at < 120_000;
    } catch {}
    await applyMode(isFast ? 'sos_fast' : 'sos');
  }, [applyMode]);

  const startTracking = useCallback(async () => {
    const { status: currentFg } = await Location.getForegroundPermissionsAsync();
    if (currentFg !== 'granted') {
      const { status: fgStatus } = await Location.requestForegroundPermissionsAsync();
      if (fgStatus !== 'granted') return;
    }

    // Send an initial location right away. Not awaited: a slow GPS fix indoors must
    // not hold up starting the background service.
    (async () => {
      const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
      await reportLocation({
        latitude: loc.coords.latitude,
        longitude: loc.coords.longitude,
        accuracy: loc.coords.accuracy ?? undefined,
      });
      if (typeof loc.coords.speed === 'number' && loc.coords.speed >= 0) {
        try {
          await safeSet(KEY_LAST_SPEED, String(loc.coords.speed));
          await safeSet(KEY_LAST_SPEED_AT, String(Date.now()));
        } catch {}
      }
    })().catch(() => {});

    if (Platform.OS === 'android') {
      const { status: currentBg } = await Location.getBackgroundPermissionsAsync();

      if (currentBg !== 'granted' && !askedBackgroundRef.current) {
        askedBackgroundRef.current = true; // once per launch, not on every return to the app
        await new Promise<void>((resolve) => {
          Alert.alert(
            'Background Location',
            'To share your location with family even when the app is closed, Android will open your Settings next.\n\nPlease select "Allow all the time" to enable background location sharing.',
            [{ text: 'Got it', onPress: () => resolve() }],
          );
        });

        const { status: bgStatus } = await Location.requestBackgroundPermissionsAsync();
        if (bgStatus === 'granted') {
          await recomputeMode();
          return;
        }
      } else if (currentBg === 'granted') {
        if (foregroundIntervalRef.current) {
          clearInterval(foregroundIntervalRef.current);
          foregroundIntervalRef.current = null;
        }
        await recomputeMode();
        return;
      }
    }

    // Fallback: foreground polling at current target interval
    if (!foregroundIntervalRef.current) {
      const tick = async () => {
        if (AppState.currentState !== 'active') return;
        try {
          const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
          await postLocationSample(loc.coords.latitude, loc.coords.longitude, loc.coords.accuracy);
          if (typeof loc.coords.speed === 'number' && loc.coords.speed >= 0) {
            try {
              await safeSet(KEY_LAST_SPEED, String(loc.coords.speed));
              await safeSet(KEY_LAST_SPEED_AT, String(Date.now()));
            } catch {}
          }
        } catch {}
      };
      // Use a short heartbeat that compares against modeRef-derived interval
      let lastFired = 0;
      foregroundIntervalRef.current = setInterval(async () => {
        const target = intervalForMode(modeRef.current);
        if (Date.now() - lastFired >= target) {
          lastFired = Date.now();
          await tick();
        }
      }, 1000);
    }
  }, [recomputeMode]);

  // Coming back from the permission screen also counts as "app became active", so
  // guard against a second run stacking its prompts on top of the first.
  const requestAndStart = useCallback(async () => {
    if (!isAuthenticated || Platform.OS === 'web' || requestingRef.current) return;
    requestingRef.current = true;
    try {
      await startTracking();
    } catch (err) {
      console.warn('Location tracking setup failed:', err);
    } finally {
      requestingRef.current = false;
    }
  }, [isAuthenticated, startTracking]);

  useEffect(() => {
    if (Platform.OS === 'web') return;
    if (!isAuthenticated) return;

    requestAndStart();

    // Poll SOS state every 30s so we can up/down-shift cadence promptly when an
    // alert is raised or resolved. recomputeMode also reads recent speed.
    sosPollRef.current = setInterval(() => { recomputeMode(); }, 30_000);

    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        requestAndStart();
        recomputeMode();
      }
    });

    return () => {
      sub.remove();
      if (foregroundIntervalRef.current) {
        clearInterval(foregroundIntervalRef.current);
        foregroundIntervalRef.current = null;
      }
      if (sosPollRef.current) {
        clearInterval(sosPollRef.current);
        sosPollRef.current = null;
      }
    };
  }, [isAuthenticated, requestAndStart, recomputeMode]);
}
