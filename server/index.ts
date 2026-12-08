import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie } from 'hono/cookie';
import { routePath } from 'hono/route';
import { z } from 'zod';
import {
  adminPauseSchema, commentSchema, createRoomSchema, failure, inviteSchema, policySchema, roomIdSchema, success,
} from '../shared/room';
import type { PauseReason, PublicConfig, PublicInfo, Result } from '../shared/room';
import { normalizeClientIp, runtimeConfig, timingSafeMatch } from './config';
import type { Quota } from './quota';
import { mediaSettings } from './realtimekit';
import type { Room } from './room';
import { verifyTurnstile } from './turnstile';

export { Quota } from './quota';
export { Room } from './room';

type Worker = {
  Bindings: {
    rooms: DurableObjectNamespace<Room>;
    quota: DurableObjectNamespace<Quota>;
    env: Cloudflare.Env;
  };
};
type Surface = 'view' | 'post';
const app = new Hono<Worker>();
const surfaceSchema = z.enum(['view', 'post']);
const invalid = failure(400, 'bad_request');

function respond<T>(context: Context<Worker>, result: Result<T>): Response {
  return context.json(result, result.ok ? 200 : result.status);
}

async function input<T>(context: Context<Worker>, schema: z.ZodType<T>) {
  return schema.safeParse(await context.req.json().catch(() => undefined));
}

function cookieName(surface: Surface) {
  return surface === 'view' ? 'popcorn_view' : 'popcorn_post';
}

function saveSession(context: Context<Worker>, roomId: string, surface: Surface, token: string, expiresAt: number) {
  setCookie(context, cookieName(surface), token, {
    path: `/api/rooms/${roomId}`,
    httpOnly: true,
    sameSite: 'Strict',
    secure: requestOrigin(context)?.protocol === 'https:',
    expires: new Date(expiresAt),
  });
}

function requestOrigin(context: Context<Worker>): URL | undefined {
  const url = new URL(context.req.url);
  if (context.env.env.LOCAL_MODE !== 'true') return url;

  const forwardedProto = context.req.header('X-Forwarded-Proto');
  if (forwardedProto !== undefined && forwardedProto !== 'http' && forwardedProto !== 'https') return;
  const protocol = forwardedProto ? `${forwardedProto}:` : url.protocol;
  const host = context.req.header('X-Forwarded-Host') ?? context.req.header('Host') ?? url.host;
  if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]+)?$/i.test(host)) return;
  return URL.parse(`${protocol}//${host}`) ?? undefined;
}

function isSameOrigin(context: Context<Worker>): boolean {
  const origin = requestOrigin(context);
  return origin !== undefined && context.req.header('Origin') === origin.origin;
}

function extractClientIp(context: Context<Worker>, local: boolean): string | undefined {
  const cfIp = context.req.header('CF-Connecting-IP')?.trim();
  if (cfIp) return cfIp;
  if (!local) return undefined;
  const forwarded = context.req.header('X-Forwarded-For')?.split(',')[0]?.trim();
  return forwarded || undefined;
}

app.use('/api/*', async (c, next) => {
  if (c.req.method === 'GET' && c.req.header('Upgrade')?.toLowerCase() === 'websocket') return next();
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Content-Type-Options', 'nosniff');
  if (!c.req.path.startsWith('/api/admin/') && c.req.method !== 'GET' && !isSameOrigin(c)) {
    return respond(c, failure(403, 'forbidden'));
  }
  await next();
});
app.use('/api/*', bodyLimit({ maxSize: 4096, onError: c => respond(c, failure(413, 'bad_request')) }));

app.use('/api/admin/*', async (c, next) => {
  const config = runtimeConfig(c.env.env);
  if (!config.adminToken) return respond(c, failure(503, 'forbidden'));
  const auth = c.req.header('Authorization');
  if (!auth?.startsWith('Bearer ')) return respond(c, failure(403, 'forbidden'));
  const token = auth.slice('Bearer '.length).trim();
  if (!token || !(await timingSafeMatch(token, config.adminToken))) {
    return respond(c, failure(403, 'forbidden'));
  }
  await next();
});

// Lightweight metadata endpoint for legal pages (touches no Durable Objects).
app.get('/api/info', c => {
  const config = runtimeConfig(c.env.env);
  const payload: PublicInfo = { reportUrl: config.reportUrl };
  return respond(c, success(payload));
});

app.get('/api/config', async c => {
  const config = runtimeConfig(c.env.env);
  const media = mediaSettings(c.env.env);
  const mediaMode = media ? media.mode : 'unavailable';
  const quotaStatus = await c.env.quota.getByName('global').getStatus(config.limits, mediaMode);

  let pauseReason: PauseReason | null = null;
  if (!media) pauseReason = 'media_unavailable';
  else if (!config.gateConfigured) pauseReason = 'gate_unconfigured';
  else pauseReason = quotaStatus.pauseReason;

  const payload: PublicConfig = {
    media: mediaMode,
    passcodeRequired: config.passcode !== null,
    turnstileSiteKey: config.turnstile?.siteKey ?? null,
    acceptingRooms: pauseReason === null,
    pauseReason,
    limits: {
      durationMinutes: config.limits.durationMinutes,
      maxViewers: config.limits.maxViewers,
      maxPosters: config.limits.maxPosters,
    },
    reportUrl: config.reportUrl,
  };
  return respond(c, success(payload));
});

app.post('/api/rooms', async c => {
  const body = await input(c, createRoomSchema);
  if (!body.success) return respond(c, invalid);

  const config = runtimeConfig(c.env.env);
  if (!config.gateConfigured) return respond(c, failure(503, 'service_paused'));

  // Check media readiness before consuming single-use Turnstile tokens.
  const media = mediaSettings(c.env.env);
  if (!media) return respond(c, failure(503, 'media_unavailable'));

  const rawIp = extractClientIp(c, config.local);
  const normalizedIp = rawIp ? normalizeClientIp(rawIp) : undefined;

  // Verify Turnstile before checking the passcode so bots cannot brute-force passcodes.
  if (config.turnstile !== null) {
    const ok = await verifyTurnstile(config.turnstile, body.data.turnstileToken, rawIp);
    if (!ok) return respond(c, failure(403, 'turnstile_failed'));
  }

  const quota = c.env.quota.getByName('global');
  if (config.passcode !== null) {
    const allowed = await quota.checkPasscodeAllowed(normalizedIp);
    if (!allowed) return respond(c, failure(429, 'rate_limited'));
    if (!body.data.passcode) return respond(c, failure(401, 'passcode_required'));
    if (!(await timingSafeMatch(body.data.passcode, config.passcode))) {
      await quota.recordPasscodeFailure(normalizedIp);
      return respond(c, failure(403, 'passcode_invalid'));
    }
    await quota.clearPasscodeFailures(normalizedIp);
  }

  const id = crypto.randomUUID();
  const reserved = await quota.reserve({
    roomId: id,
    mediaMode: media.mode,
    clientIp: normalizedIp,
    limits: config.limits,
  });
  if (!reserved.ok) return respond(c, reserved);

  const room = c.env.rooms.getByName(id);
  let result: Awaited<ReturnType<Room['initialize']>>;
  try {
    result = await room.initialize(body.data.title, {
      roomId: id,
      expiresAt: reserved.data.expiresAt,
      durationMinutes: config.limits.durationMinutes,
      maxViewers: config.limits.maxViewers,
      maxPosters: config.limits.maxPosters,
    });
  } catch (error) {
    c.executionCtx.waitUntil(quota.cancel(id).catch(() => undefined));
    throw error;
  }
  if (!result.ok) {
    await quota.cancel(id);
    return respond(c, result);
  }
  const { access, token } = result.data;
  if (token) saveSession(c, id, 'view', token, access.room.expiresAt);
  return respond(c, success({ id }));
});

app.post('/api/rooms/:id/:surface/session', async c => {
  const id = roomIdSchema.safeParse(c.req.param('id'));
  const surface = surfaceSchema.safeParse(c.req.param('surface'));
  const body = await input(c, inviteSchema);
  if (!id.success || !surface.success || !body.success) return respond(c, invalid);
  const room = c.env.rooms.getByName(id.data);
  const previous = getCookie(c, cookieName(surface.data));
  const result = await room.exchange(surface.data === 'view' ? 'viewer' : 'poster', body.data.token, previous);
  if (!result.ok) return respond(c, result);
  const { access, token } = result.data;
  if (token) saveSession(c, id.data, surface.data, token, access.room.expiresAt);
  return respond(c, success(access));
});

app.get('/api/rooms/:id/:surface/access', async c => {
  const id = roomIdSchema.safeParse(c.req.param('id'));
  const surface = surfaceSchema.safeParse(c.req.param('surface'));
  if (!id.success || !surface.success) return respond(c, invalid);
  return respond(c, await c.env.rooms.getByName(id.data).getAccess(getCookie(c, cookieName(surface.data)), surface.data));
});

app.post('/api/rooms/:id/:surface/comments', async c => {
  const id = roomIdSchema.safeParse(c.req.param('id'));
  const surface = surfaceSchema.safeParse(c.req.param('surface'));
  const body = await input(c, commentSchema);
  if (!id.success || !surface.success || !body.success) return respond(c, invalid);
  const token = getCookie(c, cookieName(surface.data));
  return respond(c, await c.env.rooms.getByName(id.data).post(token, surface.data, body.data.id, body.data.text));
});

app.get('/api/rooms/:id/live', async c => {
  const id = roomIdSchema.safeParse(c.req.param('id'));
  if (!id.success) return respond(c, invalid);
  if (!isSameOrigin(c)) return respond(c, failure(403, 'forbidden'));
  const upgrade = c.req.header('Upgrade');
  if (upgrade?.toLowerCase() !== 'websocket') return respond(c, invalid);
  const token = getCookie(c, cookieName('view'));
  if (!token) return respond(c, failure(401, 'session_required'));
  return c.env.rooms.getByName(id.data).fetch('https://room.internal/live', {
    headers: { Upgrade: upgrade, 'X-Popcorn-Session': token },
  });
});

app.put('/api/rooms/:id/policy', async c => {
  const id = roomIdSchema.safeParse(c.req.param('id'));
  const body = await input(c, policySchema);
  if (!id.success || !body.success) return respond(c, invalid);
  return respond(c, await c.env.rooms.getByName(id.data).setPolicy(getCookie(c, cookieName('view')), body.data.accepting));
});

app.post('/api/rooms/:id/media', async c => {
  const id = roomIdSchema.safeParse(c.req.param('id'));
  if (!id.success) return respond(c, invalid);
  return respond(c, await c.env.rooms.getByName(id.data).startMedia(getCookie(c, cookieName('view'))));
});

app.post('/api/rooms/:id/close', async c => {
  const id = roomIdSchema.safeParse(c.req.param('id'));
  if (!id.success) return respond(c, invalid);
  return respond(c, await c.env.rooms.getByName(id.data).close(getCookie(c, cookieName('view'))));
});

app.get('/api/admin/status', async c => {
  const config = runtimeConfig(c.env.env);
  const media = mediaSettings(c.env.env);
  const quota = c.env.quota.getByName('global');
  const [status, activeRooms, unresolvedRooms] = await Promise.all([
    quota.getStatus(config.limits, media ? media.mode : 'unavailable'),
    quota.listActiveRooms(),
    quota.listUnresolvedRooms(),
  ]);
  return respond(c, success({
    quota: status,
    activeRooms,
    unresolvedRooms,
    passcodeRequired: config.passcode !== null,
    turnstileEnabled: config.turnstile !== null,
    media: media ? media.mode : 'unavailable',
    warnings: config.warnings,
  }));
});

app.put('/api/admin/pause', async c => {
  const body = await input(c, adminPauseSchema);
  if (!body.success) return respond(c, invalid);
  const result = await c.env.quota.getByName('global').setPaused(body.data.paused);
  return respond(c, success(result));
});

app.post('/api/admin/rooms/:id/close', async c => {
  const id = roomIdSchema.safeParse(c.req.param('id'));
  if (!id.success) return respond(c, invalid);
  const result = await c.env.rooms.getByName(id.data).forceClose();
  if (!result.ok && result.error === 'not_found') {
    await c.env.quota.getByName('global').cancel(id.data);
  }
  return respond(c, result);
});

app.post('/api/admin/close-all', async c => {
  const quota = c.env.quota.getByName('global');
  const [active, unresolved] = await Promise.all([
    quota.listActiveRooms(),
    quota.listUnresolvedRooms(),
  ]);
  const ids = [...new Set([...active.map(r => r.roomId), ...unresolved.map(r => r.roomId)])];
  const closed: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    try {
      const result = await c.env.rooms.getByName(id).forceClose();
      if (result.ok && result.data.mediaEnded) {
        closed.push(id);
      } else if (!result.ok && result.error === 'not_found') {
        await quota.cancel(id);
        closed.push(id);
      } else {
        failed.push(id);
      }
    } catch {
      failed.push(id);
    }
  }
  return respond(c, success({ closed, failed }));
});

app.notFound(c => respond(c, failure(404, 'not_found')));
app.onError((error, c) => {
  const method = ['GET', 'POST', 'PUT', 'HEAD', 'OPTIONS', 'PATCH', 'DELETE'].includes(c.req.method)
    ? c.req.method : 'OTHER';
  const errorName = error instanceof TypeError ? 'TypeError' : 'Error';
  console.error('Popcorn: unexpected API error', { method, route: routePath(c) || 'unmatched', errorName });
  return respond(c, failure(500, 'internal_error'));
});

export default {
  fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext): Promise<Response> | Response {
    return app.fetch(request, { rooms: ctx.exports.Room, quota: ctx.exports.Quota, env }, ctx);
  },
} satisfies ExportedHandler<Cloudflare.Env>;
