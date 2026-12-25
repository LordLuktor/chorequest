import { Router } from 'express';
import db from '../db';
import rateLimit from 'express-rate-limit';
import { requireAuth, requireParent } from '../middleware/auth';
import { getIO } from '../websocket';
import { checkGeofences, haversineMeters } from './safety';
import { alertMember, isWakeEnabled, wakeMembers } from '../services/wake';

export const locationsRouter = Router();
locationsRouter.use(requireAuth);

// Report current location (from native app)
locationsRouter.post('/', async (req, res) => {
  try {
    const { latitude, longitude, accuracy, ageMs } = req.body;
    const memberId = req.user!.mid;
    const householdId = req.user!.hid;

    if (typeof latitude !== 'number' || typeof longitude !== 'number') {
      res.status(400).json({ message: 'latitude and longitude are required numbers' });
      return;
    }
    if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      res.status(400).json({ message: 'Invalid coordinates' });
      return;
    }

    // The phone may only have a slightly older fix to offer; it says how old it is
    const age = typeof ageMs === 'number' && ageMs > 0 ? Math.min(ageMs, 24 * 60 * 60 * 1000) : 0;
    const recordedAt = new Date(Date.now() - age);

    // During an SOS the phone keeps tracking for as long as this says so
    const activeSos = await db('sos_alerts')
      .where({ member_id: memberId, household_id: householdId, is_resolved: false })
      .first('id');
    const sosActive = !!activeSos;

    // Read before overwriting: arrival/departure alerts compare old vs new position
    const previous = await db('member_locations')
      .where({ member_id: memberId })
      .select('latitude', 'longitude', 'updated_at')
      .first();

    // Nothing newer than what we already have
    if (previous && new Date(previous.updated_at) >= recordedAt) {
      res.json({ ok: true, sosActive });
      return;
    }

    const fix = {
      member_id: memberId,
      household_id: householdId,
      latitude,
      longitude,
      accuracy: typeof accuracy === 'number' ? accuracy : null,
    };
    await db('member_locations')
      .insert({ ...fix, updated_at: recordedAt })
      .onConflict('member_id')
      .merge(['latitude', 'longitude', 'accuracy', 'updated_at']);
    // While someone watches the map a phone reports twice a minute; as breadcrumbs, only
    // keep positions that add something: moved, or 5 minutes later.
    const lastCrumb = await db('location_history')
      .where({ household_id: householdId, member_id: memberId })
      .orderBy('recorded_at', 'desc')
      .first('latitude', 'longitude', 'recorded_at');
    if (!lastCrumb
      || recordedAt.getTime() - new Date(lastCrumb.recorded_at).getTime() >= 5 * 60 * 1000
      || haversineMeters(lastCrumb.latitude, lastCrumb.longitude, latitude, longitude) > Math.max(25, fix.accuracy ?? 0)) {
      await db('location_history').insert({ ...fix, recorded_at: recordedAt });
    }

    const io = getIO();
    if (io) io.to(`household:${householdId}`).emit('location:updated', { memberId });

    // Check geofences after location update
    try {
      await checkGeofences(householdId, memberId, latitude, longitude, previous ?? null);
    } catch (geoErr) {
      console.error('Geofence check error (non-fatal):', geoErr);
    }

    res.json({ ok: true, sosActive });
  } catch (err) {
    console.error('POST /locations error:', err);
    res.status(500).json({ message: 'Failed to update location' });
  }
});

// Who may see whom: parents see everyone; children see themselves and whoever said yes.
// Anyone else (the shared wall display) sees nobody. The role is read from the database
// because a session keeps the role it was signed in with.
async function visibleMemberIds(user: { mid: number; hid: string }): Promise<number[]> {
  const members = await db('household_members').where({ household_id: user.hid }).select('id', 'role');
  const role = members.find((m: any) => m.id === user.mid)?.role;
  if (role === 'parent') return members.map((m: any) => m.id);
  if (role === 'child') {
    const shares = await db('location_shares')
      .where({ household_id: user.hid, viewer_id: user.mid, status: 'approved' })
      .where('expires_at', '>', new Date())
      .select('owner_id');
    // An SOS is a call for help: no permission needed until a parent marks it resolved
    const inTrouble = await db('sos_alerts')
      .where({ household_id: user.hid, is_resolved: false })
      .distinct('member_id');
    return [...new Set<number>([user.mid, ...shares.map((s: any) => s.owner_id), ...inTrouble.map((s: any) => s.member_id)])];
  }
  return [];
}

// Get the latest locations this member may see
locationsRouter.get('/', async (req, res) => {
  try {
    const householdId = req.user!.hid;
    const visible = await visibleMemberIds(req.user!);

    const locations = await db('member_locations as ml')
      .join('household_members as m', 'ml.member_id', 'm.id')
      .where('ml.household_id', householdId)
      .whereIn('ml.member_id', visible)
      .select(
        'ml.member_id',
        'm.name as member_name',
        'm.avatar_color',
        'ml.latitude',
        'ml.longitude',
        'ml.accuracy',
        'ml.updated_at'
      );

    res.json(locations);
  } catch (err) {
    console.error('GET /locations error:', err);
    res.status(500).json({ message: 'Failed to fetch locations' });
  }
});

// Ask phones for a fresh position: one member, or everyone the caller may see
const requestLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user!.mid), // requireAuth has already run
});
locationsRouter.post('/request', requestLimiter, async (req, res) => {
  try {
    const { memberId } = req.body ?? {};
    if (memberId !== undefined && !(Number.isSafeInteger(memberId) && memberId > 0 && memberId <= 2147483647)) {
      res.status(400).json({ message: 'Invalid member ID' });
      return;
    }
    if (!isWakeEnabled()) {
      res.status(503).json({ message: 'Location requests are not configured' });
      return;
    }
    const visible = await visibleMemberIds(req.user!);
    const targets = memberId === undefined ? visible : visible.filter(id => id === memberId);
    const memberIds = await wakeMembers(req.user!.hid, targets);
    res.json({ memberIds, now: Date.now() }); // now: lets the map show exact ages if its clock is off
  } catch (err) {
    console.error('POST /locations/request error:', err);
    res.status(500).json({ message: 'Failed to request locations' });
  }
});

// ── Asking to see someone's location (children) ─────────────────
const REQUEST_VALID_MS = 15 * 60 * 1000;
const SHARE_MS = 60 * 60 * 1000;
const REALERT_AFTER_MS = 60 * 1000;
const DENIED_WAIT_MS = 10 * 60 * 1000;

// Clients only learn that something changed and then ask for what they may see
function sharesChanged(householdId: string) {
  getIO()?.to(`household:${householdId}`).emit('shares:updated', {});
}

locationsRouter.post('/shares', requestLimiter, async (req, res) => {
  try {
    const { hid, mid } = req.user!;
    const { memberId } = req.body ?? {};
    if (!Number.isSafeInteger(memberId) || memberId <= 0 || memberId > 2147483647 || memberId === mid) {
      res.status(400).json({ message: 'Invalid member ID' });
      return;
    }
    const members = await db('household_members').where({ household_id: hid }).whereIn('id', [mid, memberId]).select('id', 'name', 'role');
    const viewer = members.find((m: any) => m.id === mid);
    const owner = members.find((m: any) => m.id === memberId);
    if (viewer?.role !== 'child') {
      res.status(403).json({ message: 'Only children need to ask' });
      return;
    }
    if (!owner || owner.role === 'display') {
      res.status(404).json({ message: 'Member not found' });
      return;
    }

    const now = Date.now();
    const existing = await db('location_shares').where({ viewer_id: mid, owner_id: memberId }).first();
    const live = existing && new Date(existing.expires_at).getTime() > now;
    if (live && existing.status === 'approved') {
      res.json({ status: 'approved', delivered: true });
      return;
    }
    if (live && existing.status === 'pending' && now - new Date(existing.requested_at).getTime() < REALERT_AFTER_MS) {
      res.json({ status: 'pending', delivered: true }); // just asked, don't buzz them again yet
      return;
    }
    if (existing?.status === 'denied' && now - new Date(existing.responded_at).getTime() < DENIED_WAIT_MS) {
      res.status(429).json({ message: `${owner.name} said no. You can ask again in a few minutes.` });
      return;
    }

    const [share] = await db('location_shares')
      .insert({
        household_id: hid, viewer_id: mid, owner_id: memberId, status: 'pending',
        requested_at: new Date(now), responded_at: null, expires_at: new Date(now + REQUEST_VALID_MS),
      })
      .onConflict(['viewer_id', 'owner_id'])
      .merge(['status', 'requested_at', 'responded_at', 'expires_at'])
      .returning('id');
    sharesChanged(hid);
    const delivered = await alertMember(hid, memberId, {
      title: `${viewer.name} wants to see your location`,
      message: 'Share it with them for 1 hour?',
      tag: `share-${share.id}`,
      shareId: share.id,
    });
    res.json({ status: 'pending', delivered });
  } catch (err) {
    console.error('POST /locations/shares error:', err);
    res.status(500).json({ message: 'Failed to ask' });
  }
});

// What I asked for (outgoing), and who asked me or can see me now (incoming)
locationsRouter.get('/shares', async (req, res) => {
  try {
    const { hid, mid } = req.user!;
    const rows = await db('location_shares as s')
      .join('household_members as v', 's.viewer_id', 'v.id')
      .where('s.household_id', hid)
      .where((q) => q.where('s.viewer_id', mid).orWhere('s.owner_id', mid))
      .select('s.id', 's.viewer_id', 's.owner_id', 's.status', 's.expires_at', 's.responded_at', 'v.name as viewer_name');
    const now = Date.now();
    const live = (r: any) => new Date(r.expires_at).getTime() > now;
    res.json({
      outgoing: rows
        .filter((r: any) => r.viewer_id === mid && (r.status === 'denied' ? now - new Date(r.responded_at).getTime() < DENIED_WAIT_MS : live(r)))
        .map((r: any) => ({ member_id: r.owner_id, status: r.status, expires_at: r.expires_at })),
      incoming: rows
        .filter((r: any) => r.owner_id === mid && r.status !== 'denied' && live(r))
        .map((r: any) => ({ id: r.id, name: r.viewer_name, status: r.status, expires_at: r.expires_at })),
    });
  } catch (err) {
    console.error('GET /locations/shares error:', err);
    res.status(500).json({ message: 'Failed to fetch requests' });
  }
});

// Yes / No from the person being asked; No also ends a running share
locationsRouter.put('/shares/:id', async (req, res) => {
  try {
    const { hid, mid } = req.user!;
    const id = Number(req.params.id);
    const { allow } = req.body ?? {};
    if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647 || typeof allow !== 'boolean') {
      res.status(400).json({ message: 'Invalid answer' });
      return;
    }
    const now = Date.now();
    // Conditions are part of the update, so an old or repeated tap can't reopen anything
    const [share] = await db('location_shares')
      .where({ id, owner_id: mid, household_id: hid })
      .whereIn('status', allow ? ['pending'] : ['pending', 'approved'])
      .where('expires_at', '>', new Date(now))
      .update({
        status: allow ? 'approved' : 'denied',
        responded_at: new Date(now),
        expires_at: new Date(now + (allow ? SHARE_MS : 0)),
      })
      .returning(['id', 'viewer_id']);
    if (!share) {
      res.status(409).json({ message: 'This request is no longer open' });
      return;
    }
    sharesChanged(hid);
    res.json({ ok: true });
    const owner = await db('household_members').where({ id: mid }).first('name');
    await alertMember(hid, share.viewer_id, {
      title: allow ? `${owner.name} is sharing their location` : `${owner.name} isn't sharing their location`,
      message: allow ? 'Open the map to see where they are.' : 'You can ask again in a few minutes.',
      tag: `share-answer-${share.id}`,
    });
  } catch (err) {
    console.error('PUT /locations/shares error:', err);
    if (!res.headersSent) res.status(500).json({ message: 'Failed to answer' });
  }
});

// One member's breadcrumbs (parents only)
const MAX_HISTORY_POINTS = 2000;
locationsRouter.get('/history', requireParent, async (req, res) => {
  try {
    const memberId = Number(req.query.memberId);
    const days = Number(req.query.days ?? 1);
    if (!Number.isSafeInteger(memberId) || memberId <= 0 || memberId > 2147483647 || ![1, 7, 30].includes(days)) {
      res.status(400).json({ message: 'Invalid member ID or number of days' });
      return;
    }
    const rows = await db('location_history')
      .where({ household_id: req.user!.hid, member_id: memberId })
      .where('recorded_at', '>=', new Date(Date.now() - days * 24 * 60 * 60 * 1000))
      .orderBy('recorded_at', 'desc')
      .limit(MAX_HISTORY_POINTS)
      .select('latitude', 'longitude', 'accuracy', 'recorded_at');
    res.json(rows.reverse());
  } catch (err) {
    console.error('GET /locations/history error:', err);
    res.status(500).json({ message: 'Failed to fetch location history' });
  }
});

// Register this phone for wake-ups; the token follows whoever is signed in on it
const isDeviceToken = (v: unknown): v is string => typeof v === 'string' && /^[\w:-]{20,512}$/.test(v);
locationsRouter.post('/device', async (req, res) => {
  try {
    const { token } = req.body ?? {};
    if (!isDeviceToken(token)) {
      res.status(400).json({ message: 'Invalid device token' });
      return;
    }
    await db('device_push_tokens')
      .insert({ member_id: req.user!.mid, household_id: req.user!.hid, token, updated_at: new Date() })
      .onConflict('token')
      .merge(['member_id', 'household_id', 'updated_at']);
    res.json({ ok: true });
  } catch (err) {
    console.error('POST /locations/device error:', err);
    res.status(500).json({ message: 'Failed to register device' });
  }
});

// Signing out: stop waking this phone
locationsRouter.delete('/device', async (req, res) => {
  try {
    const { token } = req.body ?? {};
    if (!isDeviceToken(token)) {
      res.status(400).json({ message: 'Invalid device token' });
      return;
    }
    await db('device_push_tokens').where({ token, member_id: req.user!.mid }).delete();
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /locations/device error:', err);
    res.status(500).json({ message: 'Failed to remove device' });
  }
});

// Delete own location (stop sharing)
locationsRouter.delete('/', async (req, res) => {
  try {
    await db('member_locations')
      .where({ member_id: req.user!.mid })
      .delete();
    res.json({ ok: true });
  } catch (err) {
    console.error('DELETE /locations error:', err);
    res.status(500).json({ message: 'Failed to delete location' });
  }
});
