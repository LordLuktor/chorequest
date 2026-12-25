import { useEffect, useRef } from 'react';
import { useRouter } from 'expo-router';
import { Platform } from 'react-native';

const Notifications = Platform.OS === 'android' ? require('expo-notifications') : null;

/** Tapping an SOS alert opens the map, also when that tap is what started the app. Android only. */
export function SosTap() {
  const router = useRouter();
  const response = Notifications.useLastNotificationResponse();
  const handled = useRef<string | null>(null);

  useEffect(() => {
    const request = response?.notification.request;
    if (!request?.content.data?.sos || handled.current === request.identifier) return;
    handled.current = request.identifier;
    Notifications.clearLastNotificationResponseAsync().catch(() => {});
    router.navigate('/map');
  }, [response, router]);

  return null;
}
