/**
 * Wakes phones for a location check through Firebase Cloud Messaging.
 *
 * Sends silent data messages only (nothing is shown on the phone) and carries no
 * personal data: the phone just learns that it should report where it is.
 */
import fs from 'fs';
import jwt from 'jsonwebtoken';
import db from '../db';

const PROJECT_ID = process.env.FCM_PROJECT_ID || '';
const CLIENT_EMAIL = process.env.FCM_CLIENT_EMAIL || '';
const OAUTH_URL = 'https://oauth2.googleapis.com/token';
// Only tests point this elsewhere
const FCM_BASE = process.env.FCM_BASE_URL || 'https://fcm.googleapis.com';

function readPrivateKey(): string {
  const path = '/run/secrets/chorequest_fcm_private_key';
  if (fs.existsSync(path)) return fs.readFileSync(path, 'utf8').trim();
  return process.env.FCM_PRIVATE_KEY || '';
}
const privateKey = readPrivateKey();
const enabled = !!(PROJECT_ID && CLIENT_EMAIL && privateKey);
console.log(enabled ? 'Location wake-ups enabled.' : 'Location wake-ups disabled — Firebase not configured.');

export function isWakeEnabled(): boolean {
  return enabled;
}

let cached: { token: string; expiresAt: number } | null = null;
async function getAccessToken(): Promise<string> {
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const assertion = jwt.sign({ scope: 'https://www.googleapis.com/auth/firebase.messaging' }, privateKey, {
    algorithm: 'RS256', issuer: CLIENT_EMAIL, audience: OAUTH_URL, expiresIn: '1h',
  });
  const res = await fetch(process.env.FCM_BASE_URL ? `${FCM_BASE}/token` : OAUTH_URL, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Google sign-in failed (${res.status})`);
  const data = await res.json() as { access_token: string; expires_in: number };
  cached = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return cached.token;
}

interface PushMessage {
  data: Record<string, string>;
  android: { ttl: string; collapse_key?: string };
}

// precise: use GPS rather than the battery-saving position
const locate = (precise: boolean) => ({ type: 'locate', precise: precise ? '1' : '0' });

async function sendWake(row: { id: number; token: string }, { data, android }: PushMessage): Promise<boolean> {
  const res = await fetch(`${FCM_BASE}/v1/projects/${encodeURIComponent(PROJECT_ID)}/messages:send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await getAccessToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        token: row.token,
        data,
        android: { priority: 'high', ...android },
      },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.ok) return true;
  const body = await res.text();
  if (res.status === 404 || body.includes('UNREGISTERED')) {
    await db('device_push_tokens').where({ id: row.id }).delete(); // app was uninstalled
  } else {
    if (res.status === 401) cached = null;
    console.error(`Wake-up for device ${row.id} failed: ${res.status}`);
  }
  return false;
}

async function wakeRows(rows: Array<{ id: number; member_id: number; token: string }>, message: PushMessage): Promise<number[]> {
  const woken = new Set<number>();
  await Promise.all(rows.map(async (row) => {
    try {
      if (await sendWake(row, message)) woken.add(row.member_id);
    } catch (err) {
      console.error(`Wake-up for device ${row.id} failed:`, (err as Error).message);
    }
  }));
  return [...woken];
}

/** Hourly check: every signed-in phone. */
export async function wakeAllPhones(): Promise<void> {
  if (!enabled) return;
  const rows = await db('device_push_tokens').select('id', 'member_id', 'token');
  // A phone that was off gets one wake-up when it's back, not a pile of them
  const woken = await wakeRows(rows, { data: locate(false), android: { ttl: '3000s', collapse_key: 'locate' } });
  console.log(`Hourly location check: woke ${woken.length} member(s), ${rows.length} device(s).`);
}

// Repeated taps shouldn't wake a phone that is already looking for its position
const COOLDOWN_MS = 20_000;
const lastRequested = new Map<number, number>();

/** On demand. The caller decides who may be asked. Returns the members being checked. */
export async function wakeMembers(householdId: string, memberIds: number[]): Promise<number[]> {
  if (!enabled || memberIds.length === 0) return [];
  const rows = await db('device_push_tokens')
    .where({ household_id: householdId })
    .whereIn('member_id', memberIds)
    .select('id', 'member_id', 'token');
  const now = Date.now();
  const recent = (id: number) => now - (lastRequested.get(id) ?? 0) < COOLDOWN_MS;
  const pending = [...new Set(rows.map((r: any) => r.member_id as number).filter(recent))];
  const due = rows.filter((r: any) => !recent(r.member_id));
  due.forEach((r: any) => lastRequested.set(r.member_id, now));
  // No collapse key: Firebase only lets those through every 3 minutes once a phone has had
  // 20 of them, and an open map asks every 30 seconds. Too old to be useful after 30 s.
  const woken = await wakeRows(due, { data: locate(true), android: { ttl: '30s' } });
  due.forEach((r: any) => { if (!woken.includes(r.member_id)) lastRequested.delete(r.member_id); });
  return [...pending, ...woken];
}

/**
 * A visible notification with sound and vibration (set by the app's channel of that name).
 * Returns whether it reached Firebase for at least one of the member's phones.
 */
export async function alertMember(
  householdId: string,
  memberId: number,
  alert: { title: string; message: string; tag: string; shareId?: number },
): Promise<boolean> {
  if (!enabled) return false;
  const rows = await db('device_push_tokens')
    .where({ household_id: householdId, member_id: memberId })
    .select('id', 'member_id', 'token');
  const data: Record<string, string> = {
    title: alert.title, message: alert.message, tag: alert.tag, channelId: 'location-requests',
  };
  if (alert.shareId !== undefined) {
    data.categoryId = 'location-request'; // adds the Yes / No buttons
    data.body = JSON.stringify({ shareId: alert.shareId });
  }
  return (await wakeRows(rows, { data, android: { ttl: '900s' } })).length > 0;
}

/** "Lexi needs help!" on every phone of these members, on the app's loudest channel. */
export async function alertSOS(householdId: string, memberIds: number[], name: string, alertId: number, isTest = false): Promise<number[]> {
  if (!enabled || memberIds.length === 0) return [];
  const rows = await db('device_push_tokens')
    .where({ household_id: householdId })
    .whereIn('member_id', memberIds)
    .select('id', 'member_id', 'token');
  return wakeRows(rows, {
    data: {
      title: isTest ? 'TEST: SOS alert' : `SOS: ${name} needs help!`,
      message: isTest ? 'Only you were sent this.' : 'Tap to open the map.',
      tag: `sos-${alertId}`,
      channelId: 'sos-alerts',
      body: JSON.stringify({ sos: alertId }),
    },
    android: { ttl: '3600s' },
  });
}

export async function deleteOldLocationHistory(): Promise<void> {
  const removed = await db('location_history').where('recorded_at', '<', db.raw("now() - interval '30 days'")).delete();
  if (removed) console.log(`Deleted ${removed} location history rows older than 30 days.`);
}
