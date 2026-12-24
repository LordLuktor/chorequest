import { Modal, Pressable, Text, View } from 'react-native';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { answerLocationRequest, getLocationShares } from '../lib/api';

/**
 * "Lexi wants to see your location" while the app is open. The same question also arrives
 * as a notification with Yes / No buttons; whichever is answered first counts.
 */
export function LocationRequestPrompt() {
  const queryClient = useQueryClient();
  const { data } = useQuery({ queryKey: ['locationShares'], queryFn: getLocationShares, refetchInterval: 30_000 });
  const answer = useMutation({
    mutationFn: ({ id, allow }: { id: number; allow: boolean }) => answerLocationRequest(id, allow),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['locationShares'] }),
  });

  const request = data?.incoming.find(i => i.status === 'pending' && new Date(i.expires_at).getTime() > Date.now());
  if (!request) return null;

  const button = (label: string, allow: boolean) => (
    <Pressable
      onPress={() => answer.mutate({ id: request.id, allow })}
      disabled={answer.isPending}
      accessibilityRole="button"
      style={{ flex: 1, alignItems: 'center', paddingVertical: 14, borderRadius: 10, backgroundColor: allow ? '#6366f1' : '#252244', opacity: answer.isPending ? 0.5 : 1 }}
    >
      <Text style={{ color: '#fff', fontSize: 16, fontWeight: '600' }}>{label}</Text>
    </Pressable>
  );

  return (
    <Modal transparent animationType="fade" onRequestClose={() => answer.mutate({ id: request.id, allow: false })}>
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, backgroundColor: 'rgba(0,0,0,0.7)' }}>
        <View style={{ width: '100%', maxWidth: 380, padding: 20, borderRadius: 14, backgroundColor: '#1a1830', borderWidth: 1, borderColor: '#312e5a' }}>
          <Text style={{ color: '#e0e7ff', fontSize: 18, fontWeight: '600' }}>{request.name} wants to see your location</Text>
          <Text style={{ color: '#94a3b8', fontSize: 14, marginTop: 8, marginBottom: 18 }}>
            Share it with them for 1 hour? You can stop any time from the map.
          </Text>
          <View style={{ flexDirection: 'row', gap: 10 }}>
            {button('No', false)}
            {button('Yes', true)}
          </View>
        </View>
      </View>
    </Modal>
  );
}
