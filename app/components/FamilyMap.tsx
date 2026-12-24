import { View } from 'react-native';
import { useEffect, useRef } from 'react';
import { buildMapUpdate, MAP_HTML, sizeStyle, type FamilyMapProps } from './FamilyMap.helpers';

export function FamilyMap({ locations, members, height = 300, fill = false, focusMemberId = null, history }: FamilyMapProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const update = buildMapUpdate({ locations, members, focusMemberId, history });
  const push = () => { (frameRef.current?.contentWindow as any)?.eval?.(update); };
  useEffect(push, [update]);

  if (locations.length === 0) return null;

  return (
    <View style={{ ...sizeStyle(fill, height), overflow: 'hidden', borderWidth: 1, borderColor: '#312e5a' }}>
      <iframe
        ref={frameRef}
        srcDoc={MAP_HTML}
        onLoad={push}
        style={{ width: '100%', height: '100%', border: 'none' } as any}
      />
    </View>
  );
}
