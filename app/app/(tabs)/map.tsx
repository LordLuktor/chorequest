import { View, Text, Pressable, ScrollView, Platform, AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useState, useCallback, useEffect, useRef } from 'react';
import { MapPin, RefreshCw, Navigation } from 'lucide-react-native';
import { answerLocationRequest, askForLocation, getLocations, getLocationHistory, getLocationShares, getMembers, requestLocations, type MemberLocation, type Member } from '../../lib/api';
import { useAuth } from '../../providers/AuthProvider';
import { FamilyMap } from '../../components/FamilyMap';
import { useTabBarPadding } from '../../hooks/useTabBarPadding';

const C = {
  bg: '#0f0e1a', card: '#1a1830', border: '#312e5a', surface3: '#252244',
  primary: '#6366f1', primaryLight: '#818cf8',
  text: '#e0e7ff', muted: '#94a3b8', dim: '#5c6278',
  success: '#22c55e', danger: '#ef4444', warning: '#f59e0b',
};

const PING_EVERY_MS = 30 * 1000;           // while the map is open
const LIVE_MS = 75 * 1000;                 // newer than this counts as live (allows one missed ping)
const ANSWER_WITHIN_MS = 45 * 1000;        // then say the phone isn't answering
const PAUSE_AFTER_MS = 60 * 60 * 1000;     // a forgotten open map shouldn't drain everyone's battery

const HISTORY_RANGES = [{ days: 1, label: '24 hours' }, { days: 7, label: '7 days' }, { days: 30, label: '30 days' }] as const;

function formatAge(diff: number): string {
  if (diff < 5_000) return 'just now';
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  const min = Math.floor(diff / 60000);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

export default function MapScreen() {
  const tabBarPadding = useTabBarPadding();
  const { member } = useAuth();
  const queryClient = useQueryClient();
  const [focusedId, setFocusedId] = useState<number | null>(null);
  const [historyDays, setHistoryDays] = useState<1 | 7 | 30>(1);
  const [checkFailed, setCheckFailed] = useState(false);
  const [watchingSince, setWatchingSince] = useState<number | null>(null); // null = map not open
  const [paused, setPaused] = useState(false);
  const [now, setNow] = useState(Date.now());
  const clockOffsetRef = useRef(0); // server clock minus this device's

  const isParent = member?.role === 'parent';
  // Children see themselves and whoever said yes to them; the server enforces it
  const canView = isParent || member?.role === 'child';

  const { data: locations = [] } = useQuery({
    queryKey: ['locations'],
    queryFn: getLocations,
    enabled: canView,
    refetchInterval: watchingSince !== null && !paused ? 5_000 : false,
  });
  const { data: history } = useQuery({
    queryKey: ['locationHistory', focusedId, historyDays],
    queryFn: () => getLocationHistory(focusedId!, historyDays),
    enabled: isParent && focusedId !== null,
    refetchInterval: watchingSince !== null && !paused ? 30_000 : false,
  });
  const { data: members = [] } = useQuery({
    queryKey: ['members'],
    queryFn: getMembers,
    enabled: canView,
  });

  const { data: shares } = useQuery({
    queryKey: ['locationShares'],
    queryFn: getLocationShares,
    enabled: canView,
    refetchInterval: watchingSince !== null ? 10_000 : false,
  });
  const [askingId, setAskingId] = useState<number | null>(null); // child: whom to ask
  const askMut = useMutation({
    mutationFn: askForLocation,
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['locationShares'] }),
  });
  const stopMut = useMutation({
    mutationFn: (id: number) => answerLocationRequest(id, false),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['locationShares'] }),
  });
  const shareStatus = (id: number) => shares?.outgoing.find(o => o.member_id === id)?.status;
  const approvedKey = (shares?.outgoing ?? []).filter(o => o.status === 'approved').map(o => o.member_id).sort().join();

  // Wake everyone's phone for a fresh position
  const check = useCallback(async () => {
    try {
      const { now: serverNow } = await requestLocations();
      clockOffsetRef.current = serverNow - Date.now();
      setCheckFailed(false);
    } catch {
      setCheckFailed(true);
    }
  }, []);

  const resume = useCallback(() => {
    setPaused(false);
    setNow(Date.now());
    setWatchingSince(Date.now());
    queryClient.invalidateQueries({ queryKey: ['locations'] });
  }, [queryClient]);

  // Watching = this screen is showing and the app (or browser tab) is in front
  useFocusEffect(useCallback(() => {
    if (!canView) return;
    if (AppState.currentState === 'active') resume();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') resume();
      else setWatchingSince(null);
    });
    return () => { sub.remove(); setWatchingSince(null); };
  }, [canView, resume]));

  // While watching: ping every phone now and every 30 seconds
  useEffect(() => {
    if (watchingSince === null || paused) return;
    check();
    const ping = setInterval(() => {
      if (Date.now() - watchingSince >= PAUSE_AFTER_MS) setPaused(true);
      else check();
    }, PING_EVERY_MS);
    return () => clearInterval(ping);
  }, [watchingSince, paused, check, approvedKey]); // someone said yes: ask their phone right away

  // Keep the ages on screen counting
  useEffect(() => {
    if (watchingSince === null) return;
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(tick);
  }, [watchingSince]);

  const ageOf = (loc: MemberLocation) => Math.max(0, now + clockOffsetRef.current - new Date(loc.updated_at).getTime());
  const waiting = watchingSince !== null && now - watchingSince < ANSWER_WITHIN_MS;
  const statusOf = (loc: MemberLocation): string => {
    const age = formatAge(ageOf(loc));
    if (paused || ageOf(loc) < LIVE_MS) return age;
    return waiting ? `${age} · checking…` : `${age} · not answering`;
  };

  if (!canView) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: C.bg }} edges={['top']}>
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <MapPin size={32} color={C.muted} />
          <Text style={{ color: C.muted, fontSize: 14, marginTop: 12, textAlign: 'center' }}>
            The family map isn't available on this device.
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  const sharedMembers = members.filter((m: Member) => m.role !== 'display');

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: C.bg }} edges={['top']}>
      <View style={{ paddingHorizontal: 20, paddingTop: 16, paddingBottom: 12, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <MapPin size={18} color={C.primaryLight} />
          <Text style={{ fontSize: 18, fontWeight: '600', color: C.text }}>Family Map</Text>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <Text style={{ fontSize: 11, color: checkFailed || paused ? C.warning : C.success }}>
            {checkFailed ? "Can't reach the server" : paused ? 'Paused · tap to resume' : 'Updating every 30s'}
          </Text>
          <Pressable
            onPress={resume}
            accessibilityLabel="Check everyone's location now"
            style={{ padding: 6, borderRadius: 8, backgroundColor: C.surface3 }}
          >
            <RefreshCw size={14} color={C.primaryLight} />
          </Pressable>
        </View>
      </View>

      {/* Map fills the space above the member list */}
      <View style={{ flex: 1, marginHorizontal: Platform.OS === 'web' ? 20 : 0, marginBottom: 12, overflow: 'hidden', borderRadius: Platform.OS === 'web' ? 12 : 0 }}>
        {locations.length === 0 ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 12 }}>
            <Navigation size={28} color={C.muted} />
            <Text style={{ color: C.muted, fontSize: 14, marginTop: 12, textAlign: 'center' }}>
              No locations shared yet.
            </Text>
            <Text style={{ color: C.dim, fontSize: 12, marginTop: 4, textAlign: 'center' }}>
              Family members need location permission and the app open at least once for their position to appear here.
            </Text>
          </View>
        ) : (
          <FamilyMap locations={locations} members={members} fill focusMemberId={focusedId} history={isParent && focusedId !== null ? history : undefined} />
        )}
      </View>

      {isParent && focusedId !== null && (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingBottom: 10 }}>
          <Text style={{ color: C.muted, fontSize: 12 }}>History</Text>
          {HISTORY_RANGES.map(r => (
            <Pressable
              key={r.days}
              onPress={() => setHistoryDays(r.days)}
              style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: historyDays === r.days ? C.primary : C.surface3 }}
            >
              <Text style={{ color: historyDays === r.days ? '#fff' : C.text, fontSize: 12 }}>{r.label}</Text>
            </Pressable>
          ))}
        </View>
      )}

      {(shares?.incoming ?? []).filter(i => i.status === 'approved').map(i => (
        <View key={i.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingBottom: 10 }}>
          <Text style={{ flex: 1, color: C.muted, fontSize: 12 }}>
            {i.name} can see you until {new Date(i.expires_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
          </Text>
          <Pressable onPress={() => stopMut.mutate(i.id)} style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, backgroundColor: C.surface3 }}>
            <Text style={{ color: C.text, fontSize: 12 }}>Stop sharing</Text>
          </Pressable>
        </View>
      ))}

      {askingId !== null && !locations.some((l: MemberLocation) => l.member_id === askingId) && (() => {
        const name = members.find((m: Member) => m.id === askingId)?.name ?? '';
        const status = shareStatus(askingId);
        const text = askMut.isError ? (askMut.error as Error).message
          : status === 'denied' ? `${name} said no. You can ask again in a few minutes.`
          : status === 'approved' ? `${name} said yes. Finding them…`
          : askMut.isSuccess && !askMut.data.delivered ? `${name}'s phone can't get alerts yet. They'll see your request when they open ChoreQuest.`
          : status === 'pending' ? `Waiting for ${name} to answer…`
          : `Ask ${name} to share their location with you?`;
        return (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingBottom: 10 }}>
            <Text style={{ flex: 1, color: C.text, fontSize: 13 }}>{text}</Text>
            {status !== 'denied' && status !== 'approved' && (
              <Pressable
                onPress={() => askMut.mutate(askingId)}
                disabled={askMut.isPending}
                style={{ paddingHorizontal: 16, paddingVertical: 10, borderRadius: 8, backgroundColor: C.primary, opacity: askMut.isPending ? 0.5 : 1 }}
              >
                <Text style={{ color: '#fff', fontSize: 13, fontWeight: '600' }}>{status === 'pending' ? 'Ask again' : 'Ask'}</Text>
              </Pressable>
            )}
          </View>
        );
      })()}

      {/* Member chip list */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 12, gap: 8 }}
        style={{ flexGrow: 0 }}
      >
        {sharedMembers.map((m: Member) => {
          const loc = locations.find((l: MemberLocation) => l.member_id === m.id);
          const isStale = loc ? ageOf(loc) >= LIVE_MS : true;
          const isFocused = focusedId === m.id;
          return (
            <Pressable
              key={m.id}
              onPress={() => {
                if (!isParent && !loc && m.id !== member?.id) {
                  askMut.reset();
                  setAskingId(askingId === m.id ? null : m.id);
                  return;
                }
                if (isFocused) { setFocusedId(null); return; }
                if (loc) setFocusedId(m.id);
                resume(); // pings right away
              }}
              style={{
                flexDirection: 'row', alignItems: 'center', gap: 8,
                paddingHorizontal: 12, paddingVertical: 8, borderRadius: 999,
                backgroundColor: isFocused ? C.primary : C.card,
                borderWidth: 1, borderColor: isFocused ? C.primary : C.border,
                opacity: loc ? 1 : 0.5,
              }}
            >
              <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: m.avatar_color, alignItems: 'center', justifyContent: 'center', position: 'relative' }}>
                <Text style={{ color: '#fff', fontWeight: '700', fontSize: 11 }}>{m.name.charAt(0).toUpperCase()}</Text>
                {loc && (
                  <View style={{
                    position: 'absolute', bottom: -2, right: -2, width: 9, height: 9, borderRadius: 4.5,
                    backgroundColor: isStale ? C.warning : C.success,
                    borderWidth: 1.5, borderColor: isFocused ? C.primary : C.card,
                  }} />
                )}
              </View>
              <View>
                <Text style={{ color: isFocused ? '#fff' : C.text, fontSize: 13, fontWeight: '500' }}>{m.name}</Text>
                <Text style={{ color: isFocused ? 'rgba(255,255,255,0.7)' : C.dim, fontSize: 10 }}>
                  {loc ? statusOf(loc)
                    : isParent || m.id === member?.id ? 'not sharing'
                    : { pending: 'asked…', approved: 'said yes', denied: 'said no', none: 'tap to ask' }[shareStatus(m.id) ?? 'none']}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </ScrollView>

      {/* Reserve room for the tab bar at the very bottom */}
      <View style={{ height: tabBarPadding - 12 }} />
    </SafeAreaView>
  );
}
