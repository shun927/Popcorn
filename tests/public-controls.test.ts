import { env, exports } from 'cloudflare:workers';
import { createExecutionContext, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import worker from '../server/index';
import type { PublicConfig, QuotaStatus, Result } from '../shared/room';

const origin = 'https://popcorn.example';

beforeEach(async () => {
  await runInDurableObject(exports.Quota.getByName('global'), async (_quota, state) => {
    state.storage.sql.exec('DELETE FROM reservations; UPDATE settings SET paused = 0;');
    await state.storage.deleteAlarm();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function callWorker(
  path: string,
  options: {
    method?: string;
    body?: object;
    headers?: Record<string, string>;
    envOverrides?: Partial<Cloudflare.Env>;
  } = {},
) {
  const headers = new Headers({ Origin: origin, ...options.headers });
  if (options.body) headers.set('Content-Type', 'application/json');
  const ctx = Object.create(createExecutionContext(), { exports: { value: exports } }) as ExecutionContext;
  return worker.fetch(
    new Request(origin + path, {
      method: options.method ?? 'GET',
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    }),
    { ...env, ...options.envOverrides } as Cloudflare.Env,
    ctx,
  );
}

async function jsonData<T>(response: Response): Promise<T> {
  const parsed: Result<T> = await response.json();
  if (!parsed.ok) throw new Error(`Unexpected API error: ${parsed.error} (${parsed.status})`);
  return parsed.data;
}

it('fails closed in production when neither passcode nor Turnstile is configured and leaks no secrets in /api/config', async () => {
  const prodEnv: Partial<Cloudflare.Env> = {
    LOCAL_MODE: 'false',
    RTK_ACCOUNT_ID: 'acc',
    RTK_APP_ID: 'app',
    RTK_API_TOKEN: 'super-secret-rtk',
    RTK_HOST_PRESET: 'host-p',
    RTK_VIEWER_PRESET: 'viewer-p',
    ADMIN_API_TOKEN: 'super-secret-admin',
  };
  const cfgRes = await callWorker('/api/config', { envOverrides: prodEnv });
  const text = await cfgRes.clone().text();
  expect(text).not.toContain('super-secret');
  const cfg = await jsonData<PublicConfig>(cfgRes);
  expect(cfg).toMatchObject({
    media: 'realtimekit',
    passcodeRequired: false,
    turnstileSiteKey: null,
    acceptingRooms: false,
    pauseReason: 'gate_unconfigured',
  });

  const createRes = await callWorker('/api/rooms', {
    method: 'POST',
    body: { title: '無保護本番' },
    envOverrides: prodEnv,
  });
  expect(createRes.status).toBe(503);
  expect(await createRes.json()).toMatchObject({ error: 'service_paused' });
});

it('enforces toggleable HOST_PASSCODE when set and allows open creation when unset', async () => {
  const gatedEnv: Partial<Cloudflare.Env> = { HOST_PASSCODE: 'beta-2026' };

  const cfg = await jsonData<PublicConfig>(await callWorker('/api/config', { envOverrides: gatedEnv }));
  expect(cfg.passcodeRequired).toBe(true);
  expect(cfg.acceptingRooms).toBe(true);

  const missing = await callWorker('/api/rooms', { method: 'POST', body: { title: 'テスト' }, envOverrides: gatedEnv });
  expect(missing.status).toBe(401);
  expect(await missing.json()).toMatchObject({ error: 'passcode_required' });

  const wrong = await callWorker('/api/rooms', {
    method: 'POST', body: { title: 'テスト', passcode: 'wrong' }, envOverrides: gatedEnv,
  });
  expect(wrong.status).toBe(403);
  expect(await wrong.json()).toMatchObject({ error: 'passcode_invalid' });

  const ok = await callWorker('/api/rooms', {
    method: 'POST', body: { title: 'テスト', passcode: 'beta-2026' }, envOverrides: gatedEnv,
  });
  expect(ok.status).toBe(200);
});

it('verifies Turnstile siteverify with action and hostname allowlist, failing closed on mismatch or localhost in production', async () => {
  const turnstileEnv: Partial<Cloudflare.Env> = {
    LOCAL_MODE: 'false',
    RTK_ACCOUNT_ID: 'acc',
    RTK_APP_ID: 'app',
    RTK_API_TOKEN: 'rtk-secret',
    RTK_HOST_PRESET: 'host-p',
    RTK_VIEWER_PRESET: 'viewer-p',
    TURNSTILE_SITE_KEY: '0x4AAAAAA_sitekey',
    TURNSTILE_SECRET: '0x4AAAAAA_secret',
    TURNSTILE_HOSTNAMES: 'popcorn.example,localhost',
  };

  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);

  // Missing token fails closed without calling siteverify.
  const missing = await callWorker('/api/rooms', { method: 'POST', body: { title: 'Open' }, envOverrides: turnstileEnv });
  expect(missing.status).toBe(403);
  expect(await missing.json()).toMatchObject({ error: 'turnstile_failed' });
  expect(fetchMock).not.toHaveBeenCalled();

  // Localhost hostname is stripped in production mode and rejected.
  fetchMock.mockResolvedValueOnce(Response.json({ success: true, action: 'create_room', hostname: 'localhost' }));
  const localHostRes = await callWorker('/api/rooms', {
    method: 'POST', body: { title: 'Open', turnstileToken: 'tok-local' }, envOverrides: turnstileEnv,
  });
  expect(localHostRes.status).toBe(403);

  // Wrong action is rejected.
  fetchMock.mockResolvedValueOnce(Response.json({ success: true, action: 'other_action', hostname: 'popcorn.example' }));
  const badAction = await callWorker('/api/rooms', {
    method: 'POST', body: { title: 'Open', turnstileToken: 'tok-action' }, envOverrides: turnstileEnv,
  });
  expect(badAction.status).toBe(403);

  // Valid token + action + hostname succeeds.
  fetchMock.mockResolvedValueOnce(Response.json({ success: true, action: 'create_room', hostname: 'popcorn.example' }));
  const ok = await callWorker('/api/rooms', {
    method: 'POST',
    body: { title: 'Open', turnstileToken: 'tok-ok' },
    headers: { 'CF-Connecting-IP': '203.0.113.10' },
    envOverrides: turnstileEnv,
  });
  expect(ok.status).toBe(200);
});

it('enforces concurrent room cap, per-IP daily cap, and releases slot when room closes', async () => {
  const limitEnv: Partial<Cloudflare.Env> = {
    MAX_CONCURRENT_ROOMS: '2',
    MAX_ROOMS_PER_IP_PER_DAY: '2',
  };

  const r1 = await callWorker('/api/rooms', {
    method: 'POST', body: { title: 'Room 1' }, headers: { 'CF-Connecting-IP': '198.51.100.1' }, envOverrides: limitEnv,
  });
  expect(r1.status).toBe(200);
  const { id: id1 } = await jsonData<{ id: string }>(r1);
  const cookie1 = r1.headers.get('Set-Cookie')!.split(';')[0];

  const r2 = await callWorker('/api/rooms', {
    method: 'POST', body: { title: 'Room 2' }, headers: { 'CF-Connecting-IP': '198.51.100.2' }, envOverrides: limitEnv,
  });
  expect(r2.status).toBe(200);

  // 3rd concurrent room from a fresh IP hits MAX_CONCURRENT_ROOMS.
  const r3 = await callWorker('/api/rooms', {
    method: 'POST', body: { title: 'Room 3' }, headers: { 'CF-Connecting-IP': '198.51.100.3' }, envOverrides: limitEnv,
  });
  expect(r3.status).toBe(429);
  expect(await r3.json()).toMatchObject({ error: 'quota_exceeded' });

  // Closing room 1 frees a concurrent slot via Quota.settle.
  expect((await callWorker(`/api/rooms/${id1}/close`, {
    method: 'POST', headers: { Cookie: cookie1 }, envOverrides: limitEnv,
  })).status).toBe(200);

  // Same IP 1 can create its 2nd room today, then its 3rd hits per-IP daily rate limit.
  const r4 = await callWorker('/api/rooms', {
    method: 'POST', body: { title: 'Room 4' }, headers: { 'CF-Connecting-IP': '198.51.100.1' }, envOverrides: limitEnv,
  });
  expect(r4.status).toBe(200);
  const { id: id4 } = await jsonData<{ id: string }>(r4);
  const cookie4 = r4.headers.get('Set-Cookie')!.split(';')[0];
  await callWorker(`/api/rooms/${id4}/close`, { method: 'POST', headers: { Cookie: cookie4 }, envOverrides: limitEnv });

  const r5 = await callWorker('/api/rooms', {
    method: 'POST', body: { title: 'Room 5' }, headers: { 'CF-Connecting-IP': '198.51.100.1' }, envOverrides: limitEnv,
  });
  expect(r5.status).toBe(429);
  expect(await r5.json()).toMatchObject({ error: 'rate_limited' });
});

it('tracks daily/monthly RealtimeKit participant-minute budgets with conservative settlement and alarm expiry', async () => {
  const quota = exports.Quota.getByName('global');
  const limits = {
    durationMinutes: 60,
    maxViewers: 10,
    maxPosters: 100,
    dailyCap: 600,
    monthlyCap: 1200,
    maxConcurrentRooms: 3,
    maxRoomsPerIpPerDay: 10,
  };

  // Reserve 600 minutes (10 * 60).
  const res1 = await quota.reserve({ roomId: 'room-1', mediaMode: 'realtimekit', limits });
  expect(res1.ok).toBe(true);
  // 2nd reservation exceeds daily cap of 600.
  const res2 = await quota.reserve({ roomId: 'room-2', mediaMode: 'realtimekit', limits });
  expect(res2).toMatchObject({ ok: false, error: 'quota_exceeded' });

  // Early settle with mediaStarted=false restores full budget (0 actual minutes).
  await quota.settle('room-1', { closedAt: Date.now(), peakMediaSessions: 0, mediaStarted: false, mediaEnded: true });
  const afterUnused = await quota.getStatus(limits, 'realtimekit');
  expect(afterUnused.dailyMinutesUsed).toBe(0);
  expect(afterUnused.acceptingRooms).toBe(true);

  // Reserve again and settle after 5 minutes with 2 participants -> 10 actual minutes.
  const now = Date.now();
  expect((await quota.reserve({ roomId: 'room-3', mediaMode: 'realtimekit', limits })).ok).toBe(true);
  await quota.settle('room-3', {
    closedAt: now + 5 * 60 * 1000,
    peakMediaSessions: 2,
    mediaStarted: true,
    mediaEnded: true,
  });
  const afterActual = await quota.getStatus(limits, 'realtimekit');
  expect(afterActual.dailyMinutesUsed).toBeLessThanOrEqual(12);
  expect(afterActual.dailyMinutesUsed).toBeGreaterThanOrEqual(10);

  // Unconfirmed closure keeps conservative reserved minutes (600) so daily cap is now exhausted.
  const limitsBig = { ...limits, dailyCap: 1200 };
  expect((await quota.reserve({ roomId: 'room-4', mediaMode: 'realtimekit', limits: limitsBig })).ok).toBe(true);
  await quota.settle('room-4', { closedAt: Date.now(), peakMediaSessions: 1, mediaStarted: true, mediaEnded: false });
  const afterUnconfirmed = await quota.getStatus(limitsBig, 'realtimekit');
  expect(afterUnconfirmed.dailyMinutesUsed).toBeGreaterThanOrEqual(610);

  // Expired reservation is reconciled by alarm at conservative reserved minutes.
  expect((await quota.reserve({ roomId: 'room-5', mediaMode: 'local', limits: limitsBig })).ok).toBe(true);
  await runInDurableObject(quota, (_instance, state) => {
    state.storage.sql.exec("UPDATE reservations SET expires_at = ? WHERE room_id = 'room-5'", Date.now() - 1000);
  });
  expect(await runDurableObjectAlarm(quota)).toBe(true);
  expect(await quota.listActiveRooms()).toEqual([]);
});

it('protects admin endpoints fail-closed, toggles kill switch, and force-closes rooms', async () => {
  // Unconfigured ADMIN_API_TOKEN fails closed.
  expect((await callWorker('/api/admin/status')).status).toBe(503);

  const adminEnv: Partial<Cloudflare.Env> = { ADMIN_API_TOKEN: 'admin-secret-xyz' };
  expect((await callWorker('/api/admin/status', { envOverrides: adminEnv })).status).toBe(403);
  expect((await callWorker('/api/admin/status', {
    headers: { Authorization: 'Bearer wrong' }, envOverrides: adminEnv,
  })).status).toBe(403);

  const authHeaders = { Authorization: 'Bearer admin-secret-xyz' };

  // Create an active room first.
  const created = await callWorker('/api/rooms', { method: 'POST', body: { title: '監視対象' }, envOverrides: adminEnv });
  const { id } = await jsonData<{ id: string }>(created);
  const hostCookie = created.headers.get('Set-Cookie')!.split(';')[0];

  const statusData = await jsonData<{ quota: QuotaStatus; activeRooms: { roomId: string }[] }>(
    await callWorker('/api/admin/status', { headers: authHeaders, envOverrides: adminEnv }),
  );
  expect(statusData.activeRooms.map(r => r.roomId)).toContain(id);

  // Pause via kill switch.
  expect((await callWorker('/api/admin/pause', {
    method: 'PUT', body: { paused: true }, headers: authHeaders, envOverrides: adminEnv,
  })).status).toBe(200);

  const pausedCfg = await jsonData<PublicConfig>(await callWorker('/api/config', { envOverrides: adminEnv }));
  expect(pausedCfg).toMatchObject({ acceptingRooms: false, pauseReason: 'service_paused' });
  expect((await callWorker('/api/rooms', { method: 'POST', body: { title: '停止中' }, envOverrides: adminEnv })).status).toBe(503);

  // Force-close the active room without host cookie.
  const forced = await callWorker(`/api/admin/rooms/${id}/close`, {
    method: 'POST', headers: authHeaders, envOverrides: adminEnv,
  });
  expect(forced.status).toBe(200);
  expect((await callWorker(`/api/rooms/${id}/view/access`, {
    headers: { Cookie: hostCookie }, envOverrides: adminEnv,
  })).status).toBe(410);

  // Resume via kill switch.
  expect((await callWorker('/api/admin/pause', {
    method: 'PUT', body: { paused: false }, headers: authHeaders, envOverrides: adminEnv,
  })).status).toBe(200);
  expect((await callWorker('/api/rooms', { method: 'POST', body: { title: '再開後' }, envOverrides: adminEnv })).status).toBe(200);
});
