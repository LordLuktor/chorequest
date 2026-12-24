import { Router } from 'express';
import db from '../db';
import rateLimit from 'express-rate-limit';
import { requireAuth, requireParent } from '../middleware/auth';
import { getIO } from '../websocket';
import { checkGeofences, haversineMeters } from './safety';
import { isWakeEnabled, wakeMembers } from '../services/wake';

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

// Get all household members' latest locations (parents only)
locationsRouter.get('/', requireParent, async (req, res) => {
  try {
    const householdId = req.user!.hid;

    const locations = await db('member_locations as ml')
      .join('household_members as m', 'ml.member_id', 'm.id')
      .where('ml.household_id', householdId)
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

// Ask phones for a fresh position (parents only): one member, or everyone
const requestLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.user!.mid), // requireAuth has already run
});
locationsRouter.post('/request', requireParent, requestLimiter, async (req, res) => {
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
    // Scoped to the caller's household, so another family's member ID finds nothing
    const memberIds = await wakeMembers(req.user!.hid, memberId);
    res.json({ memberIds, now: Date.now() }); // now: lets the map show exact ages if its clock is off
  } catch (err) {
    console.error('POST /locations/request error:', err);
    res.status(500).json({ message: 'Failed to request locations' });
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
