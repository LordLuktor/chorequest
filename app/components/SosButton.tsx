import { useState } from 'react';
import { Alert, DeviceEventEmitter, Platform, Pressable, Text, View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldAlert } from 'lucide-react-native';
import { getSOSAlerts, resolveSOS, triggerSOS } from '../lib/api';
import { SOS_RAISED_EVENT } from '../hooks/useLocationTracking';
import { useAuth } from '../providers/AuthProvider';

function confirm(title: string, message: string, action: string, onYes: () => void) {
  if (Platform.OS === 'web') { // Alert does nothing in a browser
    if (window.confirm(`${title}\n\n${message}`)) onYes();
    return;
  }
  Alert.alert(title, message, [
    { text: 'Cancel', style: 'cancel' },
    { text: action, style: 'destructive', onPress: onYes },
  ]);
}

async function browserPosition(): Promise<{ latitude?: number; longitude?: number }> {
  if (Platform.OS !== 'web' || !navigator.geolocation) return {};
  return new Promise((resolve) => navigator.geolocation.getCurrentPosition(
    (p) => resolve({ latitude: p.coords.latitude, longitude: p.coords.longitude }),
    () => resolve({}),
    { timeout: 5000 },
  ));
}

/** Sends an SOS, then stays in alert mode as a Resolve button until it is over. */
export function SosButton() {
  const { member } = useAuth();
  const queryClient = useQueryClient();
  const [justSent, setJustSent] = useState<number | null>(null);
  // If this can't be loaded the button stays an SOS button: sending must always be possible
  const { data: alerts } = useQuery({ queryKey: ['sosAlerts'], queryFn: getSOSAlerts, refetchInterval: 30_000 });
  const mine = (alerts ?? []).filter(a => a.member_id === member?.id);
  const open = mine.filter(a => !a.is_resolved).map(a => a.id);
  if (justSent !== null && !mine.some(a => a.id === justSent)) open.push(justSent); // list not refreshed yet
  const active = open.length > 0;

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['sosAlerts'] });
  const send = useMutation({
    mutationFn: async () => triggerSOS(await browserPosition()),
    onSuccess: (alert) => {
      setJustSent(alert.id);
      DeviceEventEmitter.emit(SOS_RAISED_EVENT); // start live tracking on this phone
    },
    onError: (err: Error) => Alert.alert('SOS not sent', err.message || 'Please try again, or call.'),
    onSettled: refresh,
  });
  const resolve = useMutation({
    mutationFn: () => Promise.all(open.map(resolveSOS)),
    onSuccess: () => setJustSent(null),
    onError: (err: Error) => Alert.alert('Still active', err.message || 'Could not resolve the SOS. Please try again.'),
    onSettled: refresh,
  });
  const busy = send.isPending || resolve.isPending;

  const onPress = () => active
    ? confirm('Resolve SOS', 'Is everything OK? This tells your family it is over and stops sharing your live location.', 'Resolve', () => resolve.mutate())
    : confirm('Send SOS Alert', 'This will alert everyone in your family and share your live location. Are you sure?', 'Send SOS', () => send.mutate());

  const button = (
    <Pressable
      onPress={onPress}
      disabled={busy}
      accessibilityRole="button"
      style={{
        flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10,
        backgroundColor: active ? '#15803d' : '#dc2626', borderRadius: 12, paddingVertical: 14, opacity: busy ? 0.6 : 1,
      }}
    >
      <ShieldAlert size={22} color="#ffffff" />
      <Text style={{ color: '#ffffff', fontSize: 16, fontWeight: '700', letterSpacing: 1 }}>
        {send.isPending ? 'Sending...' : resolve.isPending ? 'Resolving...' : active ? 'Resolve SOS' : 'SOS'}
      </Text>
    </Pressable>
  );
  if (!active) return <View style={{ marginBottom: 16 }}>{button}</View>;

  return (
    <View style={{ marginBottom: 16, padding: 14, gap: 12, borderRadius: 14, borderWidth: 2, borderColor: '#ef4444', backgroundColor: '#450a0a' }}>
      <View style={{ alignItems: 'center', gap: 4 }}>
        <Text style={{ color: '#ffffff', fontSize: 18, fontWeight: '700' }}>SOS ACTIVE</Text>
        <Text style={{ color: '#fecaca', fontSize: 14, textAlign: 'center' }}>Your family can see where you are.</Text>
      </View>
      {button}
    </View>
  );
}
