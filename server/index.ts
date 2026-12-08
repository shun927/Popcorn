import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie } from 'hono/cookie';
import { routePath } from 'hono/route';
import { z } from 'zod';
import { commentSchema, failure, inviteSchema, policySchema, roomIdSchema, roomTitleSchema, success } from '../shared/room';
import type { Result } from '../shared/room';
import type { Room } from './room';

export { Room } from './room';

type Worker = { Bindings: { rooms: DurableObjectNamespace<Room>; LOCAL_MODE: Cloudflare.Env['LOCAL_MODE'] } };
type Surface = 'view' | 'post';
const app = new Hono<Worker>();
const surfaceSchema = z.enum(['view', 'post']);
const createSchema = z.object({ title: roomTitleSchema });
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
  if (context.env.LOCAL_MODE !== 'true') return url;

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

app.use('/api/*', async (c, next) => {
  if (c.req.method === 'GET' && c.req.header('Upgrade')?.toLowerCase() === 'websocket') return next();
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Content-Type-Options', 'nosniff');
  if (c.req.method !== 'GET' && !isSameOrigin(c)) return respond(c, failure(403, 'forbidden'));
  await next();
});
app.use('/api/*', bodyLimit({ maxSize: 4096, onError: c => respond(c, failure(413, 'bad_request')) }));

app.post('/api/rooms', async c => {
  const body = await input(c, createSchema);
  if (!body.success) return respond(c, invalid);
  const id = crypto.randomUUID();
  const room = c.env.rooms.getByName(id);
  const result = await room.initialize(body.data.title);
  if (!result.ok) return respond(c, result);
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
    return app.fetch(request, { rooms: ctx.exports.Room, LOCAL_MODE: env.LOCAL_MODE }, ctx);
  },
} satisfies ExportedHandler<Cloudflare.Env>;
