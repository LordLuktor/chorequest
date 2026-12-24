import { useEffect, useRef } from 'react';
import { Platform, AppState, Alert, DeviceEventEmitter } from 'react-native';
import * as Location from 'expo-location';
import { answerFromNotification, checkIn, registerDevice, startSosTracking, stopSosTracking } from '../lib/location-task';

/** Emitted right after this phone raises an SOS. */
export const SOS_RAISED_EVENT = 'chorequest:sos-raised';

/**
 * Runs while the app is open: asks for permission, registers the phone so the server
 * can wake it (hourly, and when a parent looks at the map), and turns live tracking
 * on or off to match whether this member has an SOS running.
 */
export function useLocationTracking(isAuthenticated: boolean) {
  const busyRef = useRef(false);
  const askedBackgroundRef = useRef(false);

  useEffect(() => {
    if (Platform.OS !== 'android' || !isAuthenticated) return;

    const ensurePermission = async (): Promise<boolean> => {
      let fg = await Location.getForegroundPermissionsAsync();
      if (fg.status !== 'granted') fg = await Location.requestForegroundPermissionsAsync();
      if (fg.status !== 'granted') return false;

      const bg = await Location.getBackgroundPermissionsAsync();
      if (bg.status !== 'granted' && !askedBackgroundRef.current) {
        askedBackgroundRef.current = true; // once per launch, not on every return to the app
        await new Promise<void>((resolve) => {
          Alert.alert(
            'Background Location',
            'To share your location with family even when the app is closed, Android will open your Settings next.\n\nPlease select "Allow all the time" to enable background location sharing.',
            [{ text: 'Got it', onPress: () => resolve() }],
            { onDismiss: () => resolve() },
          );
        });
        await Location.requestBackgroundPermissionsAsync();
      }
      return true;
    };

    // Coming back from the permission screen also counts as "app became active", so
    // guard against a second run stacking its prompts on top of the first.
    const run = async () => {
      if (busyRef.current) return;
      busyRef.current = true;
      try {
        // Independent of permission: the wake-up also keeps the login alive
        registerDevice().catch((err) => console.warn('Could not register for wake-ups:', err));
        // For "wants to see your location" alerts; Android only shows this question once or twice
        const Notifications = require('expo-notifications');
        const notif = await Notifications.getPermissionsAsync();
        if (!notif.granted && notif.canAskAgain) await Notifications.requestPermissionsAsync();
        if (!(await ensurePermission())) return;
        const sos = await checkIn();
        if (sos === true) await startSosTracking();
        else if (sos === false) await stopSosTracking(); // also ends the always-on tracking of older versions
      } catch (err) {
        console.warn('Location setup failed:', err);
      } finally {
        busyRef.current = false;
      }
    };

    run();
    const appState = AppState.addEventListener('change', (state) => { if (state === 'active') run(); });
    // Don't wait for a round trip: Android won't allow starting this once the app is closed
    const sosRaised = DeviceEventEmitter.addListener(SOS_RAISED_EVENT, () => {
      startSosTracking().catch((err) => console.warn('Could not start SOS tracking:', err));
    });
    const answered = require('expo-notifications').addNotificationResponseReceivedListener(answerFromNotification);
    return () => { answered.remove(); appState.remove(); sosRaised.remove(); };
  }, [isAuthenticated]);
}
