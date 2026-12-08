import { env, exports } from 'cloudflare:workers';
import { createExecutionContext, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import worker from '../server/index';
import type { PublicConfig, PublicInfo, QuotaStatus, Result, UnresolvedRoomSummary } from '../shared/room';

const origin = 'https://popcorn.example';
const prodMediaEnv: Partial<Cloudflare.Env> = {
  LOCAL_MODE: 'false',
  RTK_ACCOUNT_ID: 'acc',
  RTK_APP_ID: 'app',
  RTK_API_TOKEN: 'super-secret-rtk',
  RTK_HOST_PRESET: 'host-p',
  RTK_VIEWER_PRESET: 'viewer-p',
};

beforeEach(async () => {
  await runInDurableObject(exports.Quota.getByName('global'), async (_quota, state) => {
    state.storage.sql.exec('DELETE FROM reservations; DELETE FROM auth_failures; UPDATE settings SET paused = 0;');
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
    exportsOverride?: Partial<Cloudflare.Exports>;
  } = {},
) {
  const headers = new Headers({ Origin: origin, ...options.headers });
  if (options.body) headers.set('Content-Type', 'application/json');
  const ctx = Object.create(createExecutionContext(), {
    exports: { value: { ...exports, ...options.exportsOverride } },
  }) as ExecutionContext;
  return {
    ctx,
    promise: worker.fetch(
      new Request(origin + path, {
        method: options.method ?? 'GET',
        headers,
        body: options.body ? JSON.stringify(options.body) : undefined,
      }),
      { ...env, ...options.envOverrides } as Cloudflare.Env,
      ctx,
    ),
  };
}

async function fetchWorker(
  path: string,
  options: Parameters<typeof callWorker>[1] = {},
) {
  const { ctx, promise } = callWorker(path, options);
  const response = await promise;
  await waitOnExecutionContext(ctx);
  return response;
}

async function jsonData<T>(response: Response): Promise<T> {
  const parsed: Result<T> = await response.json();
  if (!parsed.ok) throw new Error(`Unexpected API error: ${parsed.error} (${parsed.status})`);
  return parsed.data;
}

it('fails closed in production when gate is unconfigured or Turnstile is partial, and leaks no secrets', async () => {
  const prodEnv: Partial<Cloudflare.Env> = {
    ...prodMediaEnv,
    ADMIN_API_TOKEN: 'super-secret-admin',
  };
  const cfgRes = await fetchWorker('/api/config', { envOverrides: prodEnv });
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

  const createRes = await fetchWorker('/api/rooms', {
    method: 'POST', body: { title: '無保護本番' }, envOverrides: prodEnv,
  });
  expect(createRes.status).toBe(503);
  expect(await createRes.json()).toMatchObject({ error: 'service_paused' });

  // Partial Turnstile config (site key without secret) also fails closed even when HOST_PASSCODE is set.
  const partialEnv: Partial<Cloudflare.Env> = {
    ...prodEnv,
    HOST_PASSCODE: 'beta-pass',
    TURNSTILE_SITE_KEY: '0x4AAAAAA_sitekey',
  };
  const partialCfg = await jsonData<PublicConfig>(await fetchWorker('/api/config', { envOverrides: partialEnv }));
  expect(partialCfg).toMatchObject({ acceptingRooms: false, pauseReason: 'gate_unconfigured' });

  const adminStatus = await jsonData<{ warnings: string[] }>(await fetchWorker('/api/admin/status', {
    headers: { Authorization: 'Bearer super-secret-admin' }, envOverrides: partialEnv,
  }));
  expect(adminStatus.warnings.some(w => w.includes('Turnstile'))).toBe(true);
});

it('serves /api/info without touching Quota DO', async () => {
  const infoRes = await fetchWorker('/api/info', {
    envOverrides: { REPORT_URL: 'https://example.org/report' },
  });
  expect(await jsonData<PublicInfo>(infoRes)).toEqual({ reportUrl: 'https://example.org/report' });
});

it('verifies Turnstile before passcode, rate-limits passcode brute-force, and checks media before Turnstile', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);

  // Media unavailable fails before calling Turnstile siteverify.
  const noMediaEnv: Partial<Cloudflare.Env> = {
    LOCAL_MODE: 'false',
    TURNSTILE_SITE_KEY: '0x4AAAAAA_sitekey',
    TURNSTILE_SECRET: '0x4AAAAAA_secret',
    TURNSTILE_HOSTNAMES: 'popcorn.example',
  };
  const noMedia = await fetchWorker('/api/rooms', {
    method: 'POST', body: { title: 'NoMedia', turnstileToken: 'tok' }, envOverrides: noMediaEnv,
  });
  expect(noMedia.status).toBe(503);
  expect(fetchMock).not.toHaveBeenCalled();

  // When both Turnstile and passcode are enabled, Turnstile runs FIRST so attackers cannot probe passcodes.
  const bothEnv: Partial<Cloudflare.Env> = {
    ...prodMediaEnv,
    HOST_PASSCODE: 'secret-2026',
    TURNSTILE_SITE_KEY: '0x4AAAAAA_sitekey',
    TURNSTILE_SECRET: '0x4AAAAAA_secret',
    TURNSTILE_HOSTNAMES: 'popcorn.example,localhost',
  };
  const probeWithoutTurnstile = await fetchWorker('/api/rooms', {
    method: 'POST', body: { title: 'Probe', passcode: 'wrong' }, envOverrides: bothEnv,
  });
  expect(probeWithoutTurnstile.status).toBe(403);
  expect(await probeWithoutTurnstile.json()).toMatchObject({ error: 'turnstile_failed' });

  // Localhost hostname is stripped in production mode and rejected.
  fetchMock.mockResolvedValueOnce(Response.json({ success: true, action: 'create_room', hostname: 'localhost' }));
  expect((await fetchWorker('/api/rooms', {
    method: 'POST', body: { title: 'Local', passcode: 'secret-2026', turnstileToken: 'tok-local' }, envOverrides: bothEnv,
  })).status).toBe(403);

  // Wrong action is rejected.
  fetchMock.mockResolvedValueOnce(Response.json({ success: true, action: 'other', hostname: 'popcorn.example' }));
  expect((await fetchWorker('/api/rooms', {
    method: 'POST', body: { title: 'Action', passcode: 'secret-2026', turnstileToken: 'tok-act' }, envOverrides: bothEnv,
  })).status).toBe(403);

  // Valid Turnstile + passcode succeeds.
  fetchMock.mockResolvedValueOnce(Response.json({ success: true, action: 'create_room', hostname: 'popcorn.example' }));
  expect((await fetchWorker('/api/rooms', {
    method: 'POST',
    body: { title: 'Valid', passcode: 'secret-2026', turnstileToken: 'tok-ok' },
    headers: { 'CF-Connecting-IP': '203.0.113.10' },
    envOverrides: bothEnv,
  })).status).toBe(200);

  // Passcode-only brute-force is rate-limited after 5 failed attempts per IP.
  const passcodeOnlyEnv: Partial<Cloudflare.Env> = { HOST_PASSCODE: 'beta-2026' };
  for (let i = 0; i < 5; i++) {
    const bad = await fetchWorker('/api/rooms', {
      method: 'POST',
      body: { title: 'Guess', passcode: `guess-${i}` },
      headers: { 'CF-Connecting-IP': '203.0.113.99' },
      envOverrides: passcodeOnlyEnv,
    });
    expect(bad.status).toBe(403);
    expect(await bad.json()).toMatchObject({ error: 'passcode_invalid' });
  }
  const locked = await fetchWorker('/api/rooms', {
    method: 'POST',
    body: { title: 'Guess', passcode: 'beta-2026' },
    headers: { 'CF-Connecting-IP': '203.0.113.99' },
    envOverrides: passcodeOnlyEnv,
  });
  expect(locked.status).toBe(429);
  expect(await locked.json()).toMatchObject({ error: 'rate_limited' });
});

it('cancels Quota reservation if Room.initialize throws an exception', async () => {
  const brokenRooms = {
    getByName: () => ({
      initialize: () => Promise.reject(new Error('Simulated DO outage')),
    }),
  } as unknown as Cloudflare.Exports['Room'];

  const res = await fetchWorker('/api/rooms', {
    method: 'POST',
    body: { title: 'Crash' },
    exportsOverride: { Room: brokenRooms },
  });
  expect(res.status).toBe(500);
  expect(await exports.Quota.getByName('global').listActiveRooms()).toEqual([]);
});

it('enforces concurrent cap and IPv6 /64 per-IP daily cap, and releases slot on close', async () => {
  const limitEnv: Partial<Cloudflare.Env> = {
    MAX_CONCURRENT_ROOMS: '2',
    MAX_ROOMS_PER_IP_PER_DAY: '2',
  };

  // Two distinct IPv6 host IDs in the same /64 prefix share the daily per-IP quota.
  const r1 = await fetchWorker('/api/rooms', {
    method: 'POST', body: { title: 'Room 1' }, headers: { 'CF-Connecting-IP': '2001:db8:abcd:0012::1' }, envOverrides: limitEnv,
  });
  expect(r1.status).toBe(200);
  const { id: id1 } = await jsonData<{ id: string }>(r1);
  const cookie1 = r1.headers.get('Set-Cookie')!.split(';')[0];

  const r2 = await fetchWorker('/api/rooms', {
    method: 'POST', body: { title: 'Room 2' }, headers: { 'CF-Connecting-IP': '198.51.100.2' }, envOverrides: limitEnv,
  });
  expect(r2.status).toBe(200);

  // 3rd concurrent room hits MAX_CONCURRENT_ROOMS.
  const r3 = await fetchWorker('/api/rooms', {
    method: 'POST', body: { title: 'Room 3' }, headers: { 'CF-Connecting-IP': '198.51.100.3' }, envOverrides: limitEnv,
  });
  expect(r3.status).toBe(429);
  expect(await r3.json()).toMatchObject({ error: 'quota_exceeded' });

  // Closing room 1 frees a concurrent slot.
  expect((await fetchWorker(`/api/rooms/${id1}/close`, {
    method: 'POST', headers: { Cookie: cookie1 }, envOverrides: limitEnv,
  })).status).toBe(200);

  // Same IPv6 /64 (different host ID ::2) creates 2nd room today, then ::3 hits rate_limited!
  const r4 = await fetchWorker('/api/rooms', {
    method: 'POST', body: { title: 'Room 4' }, headers: { 'CF-Connecting-IP': '2001:db8:abcd:0012::2' }, envOverrides: limitEnv,
  });
  expect(r4.status).toBe(200);
  const { id: id4 } = await jsonData<{ id: string }>(r4);
  const cookie4 = r4.headers.get('Set-Cookie')!.split(';')[0];
  await fetchWorker(`/api/rooms/${id4}/close`, { method: 'POST', headers: { Cookie: cookie4 }, envOverrides: limitEnv });

  const r5 = await fetchWorker('/api/rooms', {
    method: 'POST', body: { title: 'Room 5' }, headers: { 'CF-Connecting-IP': '2001:db8:abcd:0012::3' }, envOverrides: limitEnv,
  });
  expect(r5.status).toBe(429);
  expect(await r5.json()).toMatchObject({ error: 'rate_limited' });
});

it('tracks daily/monthly budgets, gives natural expiry grace for Room settlement, and prunes after 62 days', async () => {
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

  // Reserve 600m; 2nd reservation exceeds daily cap.
  const res1 = await quota.reserve({ roomId: 'room-1', mediaMode: 'realtimekit', limits });
  expect(res1.ok).toBe(true);
  expect(await quota.reserve({ roomId: 'room-2', mediaMode: 'realtimekit', limits })).toMatchObject({
    ok: false, error: 'quota_exceeded',
  });

  // Immediately after expires_at (within 5m grace), Quota does NOT overwrite with reserved_minutes,
  // allowing Room.alarm() to settle actual 0 minutes when media was unused.
  await runInDurableObject(quota, (_instance, state) => {
    state.storage.sql.exec("UPDATE reservations SET expires_at = ? WHERE room_id = 'room-1'", Date.now() - 1000);
  });
  await quota.settle('room-1', { closedAt: Date.now(), peakMediaSessions: 0, mediaStarted: false, mediaEnded: true });
  expect((await quota.getStatus(limits, 'realtimekit')).dailyMinutesUsed).toBe(0);

  // Settlement with mediaEnded=false marks cleanup_failed=1 and surfaces in listUnresolvedRooms().
  expect((await quota.reserve({ roomId: 'room-unres', mediaMode: 'realtimekit', limits })).ok).toBe(true);
  await quota.settle('room-unres', { closedAt: Date.now(), peakMediaSessions: 2, mediaStarted: true, mediaEnded: false });
  const unresolved = await quota.listUnresolvedRooms();
  expect(unresolved.map(r => r.roomId)).toEqual(['room-unres']);

  // Once admin recovery succeeds (mediaEnded=true), unresolved flag clears!
  await quota.settle('room-unres', { closedAt: Date.now() + 60_000, peakMediaSessions: 2, mediaStarted: true, mediaEnded: true });
  expect(await quota.listUnresolvedRooms()).toEqual([]);

  // Retention alarm prunes settled records older than 62 days even when no active rooms remain.
  const alarmTime = await runInDurableObject(quota, (_instance, state) => state.storage.getAlarm());
  expect(alarmTime).not.toBeNull();
  await runInDurableObject(quota, (_instance, state) => {
    state.storage.sql.exec('UPDATE reservations SET settled_at = ?', Date.now() - 63 * 24 * 60 * 60 * 1000);
  });
  expect(await runDurableObjectAlarm(quota)).toBe(true);
  const remaining = await runInDurableObject(quota, (_instance, state) =>
    state.storage.sql.exec('SELECT count(*) AS total FROM reservations').one().total,
  );
  expect(remaining).toBe(0);
});

it('does not create SQLite tables when probing nonexistent room UUIDs', async () => {
  const missingId = crypto.randomUUID();
  const res = await fetchWorker(`/api/rooms/${missingId}/view/access`);
  expect(res.status).toBe(404);
  const tables = await runInDurableObject(exports.Room.getByName(missingId), (_room, state) =>
    state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'room'").toArray(),
  );
  expect(tables).toEqual([]);
});

it('protects admin endpoints fail-closed, blocks startMedia while paused, recovers failed cleanups, and supports close-all', async () => {
  expect((await fetchWorker('/api/admin/status')).status).toBe(503);

  const adminEnv: Partial<Cloudflare.Env> = { ADMIN_API_TOKEN: 'admin-secret-xyz' };
  const authHeaders = { Authorization: 'Bearer admin-secret-xyz' };
  expect((await fetchWorker('/api/admin/status', { envOverrides: adminEnv })).status).toBe(403);

  // Create two active rooms.
  const c1 = await fetchWorker('/api/rooms', { method: 'POST', body: { title: 'R1' }, envOverrides: adminEnv });
  const { id: id1 } = await jsonData<{ id: string }>(c1);
  const cookie1 = c1.headers.get('Set-Cookie')!.split(';')[0];

  const c2 = await fetchWorker('/api/rooms', { method: 'POST', body: { title: 'R2' }, envOverrides: adminEnv });
  const { id: id2 } = await jsonData<{ id: string }>(c2);

  // Pause via kill switch -> blocks both new room creation AND startMedia on existing rooms.
  expect((await fetchWorker('/api/admin/pause', {
    method: 'PUT', body: { paused: true }, headers: authHeaders, envOverrides: adminEnv,
  })).status).toBe(200);
  expect((await fetchWorker(`/api/rooms/${id1}/media`, {
    method: 'POST', headers: { Cookie: cookie1 }, envOverrides: adminEnv,
  })).status).toBe(503);

  const statusData = await jsonData<{
    quota: QuotaStatus; activeRooms: { roomId: string }[]; unresolvedRooms: UnresolvedRoomSummary[];
  }>(await fetchWorker('/api/admin/status', { headers: authHeaders, envOverrides: adminEnv }));
  expect(statusData.activeRooms.map(r => r.roomId)).toEqual(expect.arrayContaining([id1, id2]));

  // Emergency close-all closes both rooms and clears active list.
  const closedAll = await jsonData<{ closed: string[]; failed: string[] }>(
    await fetchWorker('/api/admin/close-all', { method: 'POST', headers: authHeaders, envOverrides: adminEnv }),
  );
  expect(closedAll.closed).toEqual(expect.arrayContaining([id1, id2]));
  expect(closedAll.failed).toEqual([]);
  expect((await fetchWorker(`/api/rooms/${id1}/view/access`, {
    headers: { Cookie: cookie1 }, envOverrides: adminEnv,
  })).status).toBe(410);

  // Admin forceClose resets cleanup attempts and recovers a meeting that previously hit the 8-attempt limit.
  const rtkRoomId = crypto.randomUUID();
  const rtkStub = exports.Room.getByName(rtkRoomId);
  const rtkFullEnv = { ...env, ...prodMediaEnv } as Cloudflare.Env;
  const endpoint = 'https://api.cloudflare.com/client/v4/accounts/acc/realtime/kit/app/meetings';
  let closeSucceeds = false;
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url === endpoint && init.method === 'POST') return Promise.resolve(Response.json({ success: true, data: { id: 'mtg-recover' } }));
    if (url === `${endpoint}/mtg-recover/participants` && init.method === 'POST') return Promise.resolve(Response.json({ success: true, data: { token: 'tok' } }));
    if (url === `${endpoint}/mtg-recover` && init.method === 'PATCH') {
      return Promise.resolve(closeSucceeds
        ? Response.json({ success: true, data: { status: 'INACTIVE' } })
        : new Response(null, { status: 503 }));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  // Unpause before starting media.
  await fetchWorker('/api/admin/pause', { method: 'PUT', body: { paused: false }, headers: authHeaders, envOverrides: adminEnv });
  await runInDurableObject(rtkStub, room => { Reflect.set(room, 'env', rtkFullEnv); });
  const initRes = await rtkStub.initialize('RecoverTest', { roomId: rtkRoomId });
  if (!initRes.ok || !initRes.data.token) throw new Error('Init failed');
  expect((await rtkStub.startMedia(initRes.data.token)).ok).toBe(true);
  // Exhaust all 8 cleanup attempts.
  expect(await rtkStub.close(initRes.data.token)).toEqual({ ok: true, data: { mediaEnded: false } });
  for (let i = 0; i < 7; i++) expect(await runDurableObjectAlarm(rtkStub)).toBe(true);
  expect(await runDurableObjectAlarm(rtkStub)).toBe(false);

  // Now provider recovers -> admin forceClose resets attempts and closes meeting cleanly!
  closeSucceeds = true;
  const recovered = await fetchWorker(`/api/admin/rooms/${rtkRoomId}/close`, {
    method: 'POST', headers: authHeaders, envOverrides: adminEnv,
  });
  expect(await jsonData<{ mediaEnded: boolean }>(recovered)).toEqual({ mediaEnded: true });
});
