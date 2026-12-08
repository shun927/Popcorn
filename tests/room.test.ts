import { env, exports } from 'cloudflare:workers';
import { createExecutionContext, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import worker, { Room } from '../server/index';
import type { Comment, Result, RoomAccess, RoomEvent } from '../shared/room';

const origin = 'https://popcorn.test';
const realtimeKitEnv = {
  ...env,
  RTK_ACCOUNT_ID: 'test-account',
  RTK_APP_ID: 'test-app',
  RTK_API_TOKEN: 'test-only',
  RTK_HOST_PRESET: 'test-host',
  RTK_VIEWER_PRESET: 'test-viewer',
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

function request(path: string, options: { method?: string; cookie?: string; body?: object; origin?: string; upgrade?: boolean } = {}) {
  const headers = new Headers({ Origin: options.origin ?? origin });
  if (options.cookie) headers.set('Cookie', options.cookie);
  if (options.body) headers.set('Content-Type', 'application/json');
  if (options.upgrade) headers.set('Upgrade', 'websocket');
  return exports.default.fetch(origin + path, {
    method: options.method ?? 'GET', headers, body: options.body && JSON.stringify(options.body),
  });
}

async function data<T>(response: Response): Promise<T> {
  const result: Result<T> = await response.json();
  if (!result.ok) throw new Error(`Unexpected API error: ${result.error} (${result.status})`);
  return result.data;
}

function sessionCookie(response: Response) {
  const cookie = response.headers.get('Set-Cookie');
  if (!cookie) throw new Error('Session cookie was not set');
  expect(cookie).toContain('HttpOnly');
  expect(cookie).toContain('Secure');
  return cookie.split(';')[0];
}

async function createRoom() {
  const response = await request('/api/rooms', { method: 'POST', body: { title: '試作の発表会' } });
  const { id } = await data<{ id: string }>(response);
  const host = sessionCookie(response);
  const path = `/api/rooms/${id}`;
  const access = await data<RoomAccess>(await request(`${path}/view/access`, { cookie: host }));
  if (!access.invites) throw new Error('Host should receive both invite URLs');
  return { id, path, host, invites: access.invites };
}

function nextEvent(socket: WebSocket): Promise<RoomEvent> {
  return new Promise(resolve => {
    socket.addEventListener('message', event => resolve(JSON.parse(event.data)), { once: true });
  });
}

it('keeps QR and viewer permissions separate and broadcasts accepted comments once', async () => {
  const { id, path, host, invites } = await createRoom();
  const join = await request(`${path}/view/session`, { method: 'POST', body: { token: invites.viewer } });
  const viewer = sessionCookie(join);
  expect(await data<RoomAccess>(join)).toMatchObject({ role: 'viewer', media: 'local' });

  const postJoin = await request(`${path}/post/session`, { method: 'POST', body: { token: invites.poster } });
  const poster = sessionCookie(postJoin);
  const postAccess = await data<RoomAccess>(postJoin);
  expect(postAccess.role).toBe('poster');
  expect(postAccess).not.toHaveProperty('invites');
  expect((await request(`${path}/media`, { method: 'POST', cookie: `popcorn_view=${poster.split('=')[1]}` })).status).toBe(403);
  expect((await request(`${path}/policy`, { method: 'PUT', cookie: viewer, body: { accepting: false } })).status).toBe(403);

  const live = await request(`${path}/live`, { cookie: viewer, upgrade: true });
  expect(live.status).toBe(101);
  const socket = live.webSocket;
  if (!socket) throw new Error('No WebSocket was returned');
  const snapshot = nextEvent(socket);
  socket.accept();
  expect(await snapshot).toMatchObject({ type: 'room.snapshot', comments: [] });

  const posted = nextEvent(socket);
  const body = { id: crypto.randomUUID(), text: '画面が見えました！' };
  const post = { method: 'POST', cookie: poster, body };
  const first = await data<Comment>(await request(`${path}/post/comments`, post));
  expect(await posted).toEqual({ type: 'comment.created', comment: first, revision: 1 });
  expect(await data<Comment>(await request(`${path}/post/comments`, post))).toEqual(first);

  await evictDurableObject(exports.Room.getByName(id));
  const paused = nextEvent(socket);
  await data(await request(`${path}/policy`, { method: 'PUT', cookie: host, body: { accepting: false } }));
  expect(await paused).toMatchObject({ type: 'comment.policyChanged', accepting: false, revision: 2 });
  const refused = await request(`${path}/post/comments`, { ...post, body: { ...body, id: crypto.randomUUID() } });
  expect(await refused.json()).toMatchObject({ error: 'comments_paused' });

  const closed = nextEvent(socket);
  expect(await data(await request(`${path}/close`, { method: 'POST', cookie: host }))).toEqual({ mediaEnded: true });
  expect(await closed).toMatchObject({ type: 'room.closed', revision: 3 });
  expect((await request(`${path}/view/access`, { cookie: viewer })).status).toBe(410);
  expect((await request(`${path}/post/session`, { method: 'POST', body: { token: invites.poster } })).status).toBe(410);
  await runInDurableObject(exports.Room.getByName(id), (_room, state) => {
    expect(state.storage.sql.exec('SELECT * FROM comments').toArray()).toEqual([]);
    expect(state.storage.sql.exec('SELECT * FROM sessions').toArray()).toEqual([]);
  });
});

it('rejects cross-origin requests and refuses QR invites on the PC join route', async () => {
  const { path, host, invites } = await createRoom();
  expect((await request(`${path}/post/session`, { method: 'POST', origin: 'https://other.test', body: { token: invites.poster } })).status).toBe(403);
  expect((await request(`${path}/live`, { cookie: host, upgrade: true, origin: 'https://other.test' })).status).toBe(403);
  expect((await request(`${path}/view/session`, { method: 'POST', body: { token: invites.poster } })).status).toBe(403);
});

it('expires a room from its alarm even without a client connection', async () => {
  const { id, path, host } = await createRoom();
  const stub = exports.Room.getByName(id);
  await runInDurableObject(stub, (_room, state) => {
    state.storage.sql.exec('UPDATE room SET expires_at = ?', Date.now() - 1);
  });
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect((await request(`${path}/view/access`, { cookie: host })).status).toBe(410);
});

it('rate-limits distinct submissions from the same session', async () => {
  const { path, host } = await createRoom();
  const post = () => request(`${path}/view/comments`, {
    method: 'POST', cookie: host, body: { id: crypto.randomUUID(), text: 'コメント' },
  });
  expect((await post()).status).toBe(200);
  const limited = await post();
  expect(limited.status).toBe(429);
  expect(await limited.json()).toMatchObject({ error: 'rate_limited' });
});

it.each([['view', 'viewer', 9], ['post', 'poster', 100]] as const)(
  'enforces the session limit for %s while allowing an existing session to rejoin',
  async (surface, role, maximum) => {
    const { path, invites } = await createRoom();
    const join = (cookie?: string) => request(`${path}/${surface}/session`, {
      method: 'POST', cookie, body: { token: invites[role] },
    });
    const existing = sessionCookie(await join());
    for (let index = 1; index < maximum; index++) expect((await join()).status).toBe(200);
    const full = await join();
    expect(full.status).toBe(409);
    expect(await full.json()).toMatchObject({ error: 'capacity' });
    expect((await join(existing)).status).toBe(200);
  },
);

it('restores comment history and revision after disconnecting and reconnecting', async () => {
  const { path, host, invites } = await createRoom();
  const poster = sessionCookie(await request(`${path}/post/session`, {
    method: 'POST', body: { token: invites.poster },
  }));
  const connect = async () => {
    const response = await request(`${path}/live`, { cookie: host, upgrade: true });
    if (!response.webSocket) throw new Error('No WebSocket was returned');
    const socket = response.webSocket;
    const snapshot = nextEvent(socket);
    socket.accept();
    return { socket, snapshot: await snapshot };
  };
  const post = async (surface: 'view' | 'post', cookie: string) => data<Comment>(
    await request(`${path}/${surface}/comments`, {
      method: 'POST', cookie, body: { id: crypto.randomUUID(), text: surface },
    }),
  );
  const first = await connect();
  expect(first.snapshot).toMatchObject({ type: 'room.snapshot', comments: [] });
  const posted = nextEvent(first.socket);
  const before = await post('view', host);
  expect(await posted).toMatchObject({ type: 'comment.created', comment: before });
  first.socket.close(1000, 'Reconnect');
  expect(first.socket.readyState).not.toBe(WebSocket.OPEN);
  const during = await post('post', poster);
  const second = await connect();
  expect(second.snapshot).toMatchObject({
    type: 'room.snapshot', room: { revision: 2 }, comments: [before, during],
  });
  second.socket.close(1000, 'Test complete');
});

it.each(['Host', 'X-Forwarded-Host'])('uses the external HTTPS origin and Secure cookie with %s in local mode', async hostHeader => {
  const externalHost = 'rehearsal.example.ts.net';
  const response = await exports.default.fetch('http://127.0.0.1:4173/api/rooms', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Origin: `https://${externalHost}`,
      'X-Forwarded-Proto': 'https', [hostHeader]: externalHost,
    },
    body: JSON.stringify({ title: 'リハーサル' }),
  });
  expect(response.status).toBe(200);
  sessionCookie(response);
});

it('ignores proxy headers for both Origin and Secure cookie in production mode', async () => {
  const url = 'http://127.0.0.1:4173';
  const ctx = Object.create(createExecutionContext(), { exports: { value: exports } }) as ExecutionContext;
  const send = (requestOrigin: string) => worker.fetch(new Request(`${url}/api/rooms`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Origin: requestOrigin, Host: 'spoof.test',
      'X-Forwarded-Host': 'spoof.test', 'X-Forwarded-Proto': 'https',
    },
    body: JSON.stringify({ title: '本番相当', passcode: 'prod-pass' }),
  }), { ...realtimeKitEnv, LOCAL_MODE: 'false', HOST_PASSCODE: 'prod-pass' }, ctx);
  expect((await send('https://spoof.test')).status).toBe(403);
  const direct = await send(url);
  expect(direct.status).toBe(200);
  expect(direct.headers.get('Set-Cookie')).toMatch(/HttpOnly/);
  expect(direct.headers.get('Set-Cookie')).not.toMatch(/Secure/);
});

function providerMock() {
  const create = vi.fn(async () => Response.json({ success: true, data: { id: 'meeting-id' } }));
  const participant = vi.fn(async () => Response.json({ success: true, data: { token: 'test-participant-token' } }));
  const close = vi.fn(async () => Response.json({ success: true, data: { status: 'INACTIVE' } }));
  const endpoint = 'https://api.cloudflare.com/client/v4/accounts/test-account/realtime/kit/test-app/meetings';
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url === endpoint && init.method === 'POST') return create();
    if (url === `${endpoint}/meeting-id/participants` && init.method === 'POST') return participant();
    if (url === `${endpoint}/meeting-id` && init.method === 'PATCH') return close();
    throw new Error('Unexpected mock request');
  });
  return { create, participant, close };
}

async function realtimeKitRoom() {
  const stub = exports.Room.getByName(crypto.randomUUID());
  await runInDurableObject(stub, room => {
    if (!Reflect.set(room, 'env', realtimeKitEnv)) throw new Error('Could not configure test credentials');
  });
  const result = await stub.initialize('RealtimeKit test');
  if (!result.ok || !result.data.token) throw new Error('Could not initialize test room');
  expect(result.data.access.media).toBe('realtimekit');
  return { stub, host: result.data.token };
}

it.each(['retry', '404', 'limit', 'credentials'] as const)(
  'cleans up a RealtimeKit meeting through the DO (%s)',
  async scenario => {
    const provider = providerMock();
    const { stub, host } = await realtimeKitRoom();
    expect(await stub.startMedia(host)).toEqual({ ok: true, data: { token: 'test-participant-token' } });
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(provider.participant).toHaveBeenCalledTimes(1);
    if (scenario === '404') provider.close.mockResolvedValueOnce(new Response(null, { status: 404 }));
    if (scenario === 'retry') provider.close.mockResolvedValueOnce(new Response(null, { status: 503 }));
    if (scenario === 'limit') provider.close.mockImplementation(async () => new Response(null, { status: 503 }));
    if (scenario === 'credentials') {
      await runInDurableObject(stub, room => { Reflect.set(room, 'env', { LOCAL_MODE: 'true' }); });
    }

    const alarmTime = () => runInDurableObject(stub, (_room, state) => state.storage.getAlarm());
    const start = Date.now();
    expect(await stub.close(host)).toEqual({ ok: true, data: { mediaEnded: scenario === '404' } });
    if (scenario === 'retry' || scenario === 'limit') {
      expect(await alarmTime()).toBeGreaterThanOrEqual(start + 30_000);
      const delays = scenario === 'retry' ? [null] : [60, 120, 240, 480, 900, 900, null];
      for (const delay of delays) {
        const before = Date.now();
        expect(await runDurableObjectAlarm(stub)).toBe(true);
        const next = await alarmTime();
        if (delay === null) expect(next).toBeNull();
        else {
          expect(next).toBeGreaterThanOrEqual(before + delay * 1000);
          expect(next).toBeLessThanOrEqual(Date.now() + delay * 1000);
        }
      }
    }
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    expect(provider.close).toHaveBeenCalledTimes({ retry: 2, '404': 1, limit: 8, credentials: 0 }[scenario]);
    const meeting = await runInDurableObject(stub, (_room, state) =>
      state.storage.sql.exec('SELECT meeting_id FROM room').one().meeting_id,
    );
    expect(meeting).toBe(scenario === 'limit' || scenario === 'credentials' ? 'meeting-id' : null);
  },
);

it('does not repeat an uncertain meeting creation from a fresh Room instance', async () => {
  const provider = providerMock();
  provider.create.mockRejectedValueOnce(new DOMException('test timeout', 'TimeoutError'));
  const warning = vi.spyOn(console, 'warn');
  const { stub, host } = await realtimeKitRoom();
  expect(await stub.startMedia(host)).toMatchObject({ status: 502, error: 'media_unavailable' });
  const restored = await runInDurableObject(stub, (_room, state) =>
    new Room(state, realtimeKitEnv).startMedia(host),
  );
  expect(restored).toMatchObject({ status: 502, error: 'media_unavailable' });
  expect(provider.create).toHaveBeenCalledTimes(1);
  expect(warning).toHaveBeenCalledWith(expect.stringContaining('creation outcome is unknown'));
  expect(await stub.close(host)).toEqual({ ok: true, data: { mediaEnded: false } });
  expect(await runDurableObjectAlarm(stub)).toBe(false);
});

it('recovers a meeting ID returned after the room begins closing', async () => {
  const provider = providerMock();
  const { stub, host } = await realtimeKitRoom();
  await runInDurableObject(stub, async (room, state) => {
    let signalStarted!: () => void;
    let releaseCreate!: () => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    const release = new Promise<void>(resolve => { releaseCreate = resolve; });
    provider.create.mockImplementationOnce(async () => {
      signalStarted();
      await release;
      return Response.json({ success: true, data: { id: 'meeting-id' } });
    });
    const media = room.startMedia(host);
    await started;
    const closing = room.close(host);
    try {
      for (let index = 0; index < 100; index++) {
        if (state.storage.sql.exec('SELECT closed_at FROM room').one().closed_at !== null) break;
        await new Promise(resolve => setTimeout(resolve, 1));
      }
      expect(state.storage.sql.exec('SELECT closed_at FROM room').one().closed_at).not.toBeNull();
    } finally {
      releaseCreate();
    }
    expect(await media).toMatchObject({ status: 410, error: 'room_closed' });
    expect(await closing).toEqual({ ok: true, data: { mediaEnded: true } });
  });
  expect(provider.participant).not.toHaveBeenCalled();
  expect(provider.close).toHaveBeenCalledTimes(1);
});
