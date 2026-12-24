import type { MemberLocation, Member, LocationPoint } from '../lib/api';

export interface FamilyMapProps {
  locations: MemberLocation[];
  members: Member[];
  height?: number;
  fill?: boolean;
  focusMemberId?: number | null;
  /** Breadcrumbs of the focused member, oldest first */
  history?: LocationPoint[];
}

// Escape "<" so a value can never close the <script> tag it ends up in.
function toScript(v: unknown): string {
  return JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

function safeColor(c: string | undefined): string {
  return /^#[0-9a-f]{3,8}$/i.test(c ?? '') ? c! : '#6366f1';
}

/**
 * Script that brings an already loaded map up to date. The page itself is only loaded
 * once, so pins move in place and the viewer's zoom and position are kept.
 */
export function buildMapUpdate({ locations, members, focusMemberId, history }: FamilyMapProps): string {
  const data = {
    focus: focusMemberId ?? null,
    pins: locations.map(l => ({
      id: l.member_id,
      name: l.member_name,
      color: safeColor(members.find(m => m.id === l.member_id)?.avatar_color),
      lat: Number(l.latitude),
      lng: Number(l.longitude),
      accuracy: l.accuracy ? Math.round(l.accuracy) : null,
      at: new Date(l.updated_at).getTime(),
    })),
    trail: focusMemberId ? (history ?? []).map(p => [Number(p.latitude), Number(p.longitude), new Date(p.recorded_at).getTime()]) : [],
  };
  return `window.updateFamilyMap && window.updateFamilyMap(${toScript(data)}); true;`;
}

const MAX_ZOOM = 21;
const MAX_NATIVE_ZOOM = 19;

export const MAP_HTML = `<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<style>
  * { margin: 0; padding: 0; }
  html, body, #map { width: 100%; height: 100%; background: #0f0e1a; }
  .pin { width: 32px; height: 32px; border-radius: 50%; border: 3px solid white; display: flex; align-items: center; justify-content: center; color: white; font: 700 14px sans-serif; box-shadow: 0 2px 6px rgba(0,0,0,0.4); transform: translate(-50%, -50%); }
  .leaflet-popup-content-wrapper { border-radius: 8px; }
  .leaflet-popup-content { font-family: -apple-system, sans-serif; font-size: 13px; }
  .leaflet-control-layers { background: #1a1830 !important; border: 1px solid #312e5a !important; border-radius: 8px !important; color: #e0e7ff !important; }
  .leaflet-control-layers label { color: #e0e7ff !important; font-size: 13px !important; margin-bottom: 4px !important; }
  .leaflet-control-attribution { background: rgba(26,24,48,0.75) !important; color: #94a3b8 !important; font-size: 10px !important; }
  .leaflet-control-attribution a { color: #818cf8 !important; }
</style>
</head>
<body>
<div id="map"></div>
<script>
  var streetLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: ${MAX_ZOOM}, maxNativeZoom: ${MAX_NATIVE_ZOOM}, attribution: '&copy; OpenStreetMap contributors',
  });
  var satelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: ${MAX_ZOOM}, maxNativeZoom: ${MAX_NATIVE_ZOOM}, attribution: 'Tiles &copy; Esri',
  });
  var map = L.map('map', { maxZoom: ${MAX_ZOOM}, layers: [streetLayer] }).setView([39.8, -98.6], 4);
  L.control.layers({ 'Street': streetLayer, 'Satellite': satelliteLayer }, null, { collapsed: false }).addTo(map);

  var pins = {}, trailLayer = L.layerGroup().addTo(map), trailKey = '', view = null;

  // Text only ever goes in through textContent, so a name can't inject markup
  function el(tag, text, className) {
    var e = document.createElement(tag);
    if (className) e.className = className;
    e.textContent = text;
    return e;
  }
  function when(ms) {
    return new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function popup(p) {
    var box = document.createElement('div');
    box.appendChild(el('b', p.name));
    box.appendChild(el('div', 'Last seen: ' + when(p.at) + (p.accuracy ? ' (\\u00b1' + p.accuracy + 'm)' : '')));
    return box;
  }

  window.updateFamilyMap = function (d) {
    var seen = {};
    d.pins.forEach(function (p) {
      seen[p.id] = true;
      var m = pins[p.id];
      if (!m) {
        var icon = el('div', p.name.charAt(0).toUpperCase(), 'pin');
        icon.style.background = p.color;
        m = pins[p.id] = L.marker([p.lat, p.lng], { icon: L.divIcon({ className: '', html: icon, iconSize: [0, 0] }) }).addTo(map).bindPopup('');
      }
      m.setLatLng([p.lat, p.lng]);
      m.setPopupContent(popup(p));
    });
    Object.keys(pins).forEach(function (id) {
      if (!seen[id]) { map.removeLayer(pins[id]); delete pins[id]; }
    });

    var focus = d.pins.filter(function (p) { return p.id === d.focus; })[0];
    var points = d.trail.map(function (t) { return [t[0], t[1]]; });
    var key = JSON.stringify([d.focus, d.trail]);
    if (key !== trailKey) {
      trailKey = key;
      trailLayer.clearLayers();
      if (focus && points.length) {
        L.polyline(points, { color: focus.color, weight: 3, opacity: 0.6 }).addTo(trailLayer);
        d.trail.forEach(function (t) {
          L.circleMarker([t[0], t[1]], { radius: 5, color: '#fff', weight: 1.5, fillColor: focus.color, fillOpacity: 0.9 })
            .addTo(trailLayer).bindPopup(when(t[2]));
        });
      }
    }

    // Choose the view when the selection changes; after that only follow the selected
    // person if they leave the screen, so the map never fights the viewer.
    var nextView = String(d.focus);
    if (d.pins.length && view !== nextView) {
      view = nextView;
      if (focus) map.setView([focus.lat, focus.lng], 16);
      else map.fitBounds(d.pins.map(function (p) { return [p.lat, p.lng]; }), { padding: [40, 40], maxZoom: 15 });
    } else if (focus && !map.getBounds().contains([focus.lat, focus.lng])
      && focus.at !== window.lastFocusAt) {
      map.panTo([focus.lat, focus.lng]);
    }
    window.lastFocusAt = focus ? focus.at : null;
  };
</script>
</body>
</html>`;

export function sizeStyle(fill: boolean, height: number) {
  return fill
    ? { flex: 1, borderRadius: 0 }
    : { height, borderRadius: 12 };
}
