import { DurableObject } from 'cloudflare:workers';
import { timingSafeEqual } from 'node:crypto';
import { failure, roomIdSchema, success } from '../shared/room';
import type { Comment, MediaMode, Result, Role, RoomAccess, RoomEvent, RoomState } from '../shared/room';
import { mediaSettings, RealtimeKitAdmin, RealtimeKitHttpError } from './realtimekit';

const DEFAULT_ROOM_DURATION_MINUTES = 60;
const DEFAULT_MAX_VIEWERS = 10;
const DEFAULT_MAX_POSTERS = 100;
const CLEANUP_RETRY = 30 * 1000;
const MAX_CLEANUP_DELAY = 15 * 60 * 1000;
const MAX_CLEANUP_ATTEMPTS = 8;
const CLEANUP_ATTEMPTS_KEY = 'mediaCleanupAttempts';
const MEETING_CREATION_KEY = 'mediaMeetingCreationPending';
const ROOM_META_KEY = 'roomMeta';
const MEDIA_STARTED_KEY = 'mediaStarted';
const MEDIA_PEAK_KEY = 'mediaPeakSessions';
const RECENT_COMMENTS = 60;

type RoomMeta = {
  roomId?: string;
  maxViewers: number;
  maxPosters: number;
};

export type InitializeOptions = {
  roomId?: string;
  expiresAt?: number;
  durationMinutes?: number;
  maxViewers?: number;
  maxPosters?: number;
};

type RoomRow = {
  title: string;
  expires_at: number;
  accepting: number;
  revision: number;
  closed_at: number | null;
  media: MediaMode;
  meeting_id: string | null;
  viewer_invite: string | null;
  poster_invite: string | null;
};
type Session = {
  id: string;
  role: Role;
  name: string;
  last_post_at: number;
  media_token: string | null;
};
type SessionGrant = { access: RoomAccess; token?: string };

async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function matchesInvite(invite: string, stored: string | null): boolean {
  if (!stored || invite.length !== stored.length) return false;
  const encoder = new TextEncoder();
  return timingSafeEqual(encoder.encode(invite), encoder.encode(stored));
}

export class Room extends DurableObject<Cloudflare.Env> {
  private readonly sql: SqlStorage;
  private schemaReady = false;
  private meetingCreation?: Promise<string>;
  private cleanup?: Promise<boolean>;
  private readonly mediaRequests = new Map<string, Promise<Result<{ token: string }>>>();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS room (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        title TEXT NOT NULL, expires_at INTEGER NOT NULL, accepting INTEGER NOT NULL,
        revision INTEGER NOT NULL, closed_at INTEGER, media TEXT NOT NULL,
        meeting_id TEXT, viewer_invite TEXT, poster_invite TEXT
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
        name TEXT NOT NULL, last_post_at INTEGER NOT NULL DEFAULT 0, media_token TEXT
      );
      CREATE TABLE IF NOT EXISTS comments (
        id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, submission_id TEXT NOT NULL,
        author TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL,
        UNIQUE (session_id, submission_id)
      );
    `);
    this.schemaReady = true;
  }

  async initialize(title: string, options?: InitializeOptions): Promise<Result<SessionGrant>> {
    const media = mediaSettings(this.env);
    if (!media) return failure(503, 'media_unavailable');
    const durationMinutes = options?.durationMinutes ?? DEFAULT_ROOM_DURATION_MINUTES;
    const meta: RoomMeta = {
      roomId: options?.roomId,
      maxViewers: options?.maxViewers ?? DEFAULT_MAX_VIEWERS,
      maxPosters: options?.maxPosters ?? DEFAULT_MAX_POSTERS,
    };
    const expiresAt = options?.expiresAt ?? (Date.now() + durationMinutes * 60 * 1000);
    const token = crypto.randomUUID();
    const hash = await hashToken(token);
    if (this.readRoom()) return failure(409, 'bad_request');
    await this.ctx.storage.setAlarm(expiresAt);
    await this.ctx.storage.put(ROOM_META_KEY, meta);
    if (this.readRoom()) return failure(409, 'bad_request');
    this.ensureSchema();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`INSERT INTO room (singleton, title, expires_at, accepting, revision, media, viewer_invite, poster_invite)
        VALUES (1, ?, ?, 1, 0, ?, ?, ?)`, title, expiresAt, media.mode, crypto.randomUUID(), crypto.randomUUID());
      this.sql.exec("INSERT INTO sessions (id, secret_hash, role, name) VALUES (?, ?, 'host', 'ホスト')", crypto.randomUUID(), hash);
    });
    return success({ access: this.access(this.readRoom()!, 'host'), token });
  }

  async exchange(role: 'viewer' | 'poster', invite: string, previousToken?: string): Promise<Result<SessionGrant>> {
    const token = crypto.randomUUID();
    const [hash, previousHash, meta] = await Promise.all([
      hashToken(token),
      this.sessionHash(previousToken),
      this.readMeta(),
    ]);
    const room = this.activeRoom();
    if (!room.ok) return room;
    const target = role === 'viewer' ? room.data.viewer_invite : room.data.poster_invite;
    if (!matchesInvite(invite, target)) return failure(403, 'invite_invalid');
    const previous = this.readSession(previousHash);
    if (previous && (previous.role === role || (role === 'viewer' && previous.role === 'host'))) {
      return success({ access: this.access(room.data, previous.role) });
    }
    const count = this.sql.exec<{ total: number }>(`SELECT count(*) AS total FROM sessions
      WHERE ${role === 'viewer' ? "role IN ('host', 'viewer')" : "role = 'poster'"}`).one().total;
    if (count >= (role === 'viewer' ? meta.maxViewers : meta.maxPosters)) return failure(409, 'capacity');
    const name = role === 'viewer' ? `参加者 ${count}` : `ゲスト ${count + 1}`;
    this.sql.exec('INSERT INTO sessions (id, secret_hash, role, name) VALUES (?, ?, ?, ?)', crypto.randomUUID(), hash, role, name);
    return success({ access: this.access(room.data, role), token });
  }

  async getAccess(token: string | undefined, surface: 'view' | 'post'): Promise<Result<RoomAccess>> {
    const result = await this.authorize(token, surface);
    return result.ok ? success(this.access(result.data.room, result.data.session.role)) : result;
  }

  async post(token: string | undefined, surface: 'view' | 'post', id: string, text: string): Promise<Result<Comment>> {
    // Resolve the credential before reading or mutating the shared state.
    const hash = await this.sessionHash(token);
    const result = this.authorizeHash(hash, surface);
    if (!result.ok) return result;
    const { room, session } = result.data;
    const previous = this.sql.exec<Comment>(`SELECT id, author, text, created_at AS createdAt
      FROM comments WHERE session_id = ? AND submission_id = ?`, session.id, id).toArray()[0];
    if (previous) return success(previous);
    if (!room.accepting) return failure(409, 'comments_paused');
    const now = Date.now();
    if (now - session.last_post_at < 1000) return failure(429, 'rate_limited');
    const lastComment = this.sql.exec<{ id: number | null }>('SELECT max(id) AS id FROM comments').one().id;
    if ((lastComment ?? 0) >= 1500) return failure(409, 'capacity');
    const comment = this.ctx.storage.transactionSync(() => {
      const comment = this.sql.exec<Comment>(`INSERT INTO comments (session_id, submission_id, author, text, created_at)
        VALUES (?, ?, ?, ?, ?) RETURNING id, author, text, created_at AS createdAt`, session.id, id, session.name, text, now).one();
      this.sql.exec('UPDATE sessions SET last_post_at = ? WHERE id = ?', now, session.id);
      this.sql.exec('UPDATE room SET revision = revision + 1');
      return comment;
    });
    this.broadcast({ type: 'comment.created', comment, revision: room.revision + 1 });
    return success(comment);
  }

  async setPolicy(token: string | undefined, accepting: boolean): Promise<Result<{ accepting: boolean }>> {
    const hash = await this.sessionHash(token);
    const result = this.authorizeHash(hash, 'view');
    if (!result.ok) return result;
    if (result.data.session.role !== 'host') return failure(403, 'forbidden');
    if (Boolean(result.data.room.accepting) !== accepting) {
      this.sql.exec('UPDATE room SET accepting = ?, revision = revision + 1', Number(accepting));
      this.broadcast({ type: 'comment.policyChanged', accepting, revision: result.data.room.revision + 1 });
    }
    return success({ accepting });
  }

  async close(token: string | undefined): Promise<Result<{ mediaEnded: boolean }>> {
    const result = this.authorizeHash(await this.sessionHash(token), 'view');
    if (!result.ok) return result;
    if (result.data.session.role !== 'host') return failure(403, 'forbidden');
    this.markClosed(result.data.room);
    return success({ mediaEnded: await this.finishClosure() });
  }

  async forceClose(): Promise<Result<{ mediaEnded: boolean }>> {
    const room = this.readRoom();
    if (!room) return failure(404, 'not_found');
    this.markClosed(room);
    // Reset attempt counter so an admin can explicitly recover a meeting after fixing credentials or outages.
    await this.ctx.storage.delete(CLEANUP_ATTEMPTS_KEY);
    return success({ mediaEnded: await this.finishClosure() });
  }

  async startMedia(token: string | undefined): Promise<Result<{ token: string }>> {
    const hash = await this.sessionHash(token);
    const paused = await this.isServicePaused();
    if (paused) return failure(503, 'service_paused');
    const result = this.authorizeHash(hash, 'view');
    if (!result.ok) return result;
    const { room, session } = result.data;
    const configuration = mediaSettings(this.env);
    if (room.media !== 'realtimekit' || configuration?.mode !== 'realtimekit' || session.role === 'poster') {
      return failure(503, 'media_unavailable');
    }
    if (session.media_token) return success({ token: session.media_token });
    const pending = this.mediaRequests.get(session.id);
    if (pending) return pending;
    const request = this.issueMediaToken(new RealtimeKitAdmin(configuration), { ...session, role: session.role }, room.expires_at);
    this.mediaRequests.set(session.id, request);
    try {
      return await request;
    } finally {
      this.mediaRequests.delete(session.id);
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 400 });
    const token = request.headers.get('X-Popcorn-Session') ?? undefined;
    const result = this.authorizeHash(await this.sessionHash(token), 'view');
    if (!result.ok) return Response.json(result, { status: result.status });
    if (this.ctx.getWebSockets().length >= 24) return Response.json(failure(429, 'capacity'), { status: 429 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const snapshot: RoomEvent = {
      type: 'room.snapshot',
      room: this.state(result.data.room),
      comments: this.sql.exec<Comment>(`SELECT id, author, text, created_at AS createdAt
        FROM comments ORDER BY id DESC LIMIT ?`, RECENT_COMMENTS).toArray().reverse(),
    };
    server.send(JSON.stringify(snapshot));
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket: WebSocket): void {
    socket.close(1008, 'Use HTTP to post');
  }

  async alarm(): Promise<void> {
    const room = this.readRoom();
    if (!room) return;
    if (room.closed_at === null && room.expires_at > Date.now()) {
      await this.ctx.storage.setAlarm(room.expires_at);
      return;
    }
    this.markClosed(room);
    await this.finishClosure();
  }

  private readRoom(): RoomRow | undefined {
    if (!this.schemaReady) {
      const exists = this.sql.exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'room'",
      ).toArray().length > 0;
      if (!exists) return undefined;
      this.schemaReady = true;
    }
    return this.sql.exec<RoomRow>('SELECT * FROM room WHERE singleton = 1').toArray()[0];
  }

  private async isServicePaused(): Promise<boolean> {
    const quota = this.ctx.exports.Quota;
    if (!quota) return false;
    try {
      return await quota.getByName('global').isPaused();
    } catch {
      return false;
    }
  }

  private async readMeta(): Promise<RoomMeta> {
    const stored = await this.ctx.storage.get<RoomMeta>(ROOM_META_KEY);
    return stored ?? { maxViewers: DEFAULT_MAX_VIEWERS, maxPosters: DEFAULT_MAX_POSTERS };
  }

  private async settleQuota(mediaEnded: boolean): Promise<void> {
    const meta = await this.readMeta();
    if (!meta.roomId) return;
    const quota = this.ctx.exports.Quota;
    if (!quota) return;
    const [mediaStarted, peakMediaSessions] = await Promise.all([
      this.ctx.storage.get<boolean>(MEDIA_STARTED_KEY),
      this.ctx.storage.get<number>(MEDIA_PEAK_KEY),
    ]);
    // Use current time so retry delays while the external meeting stayed open are accounted for.
    const closedAt = Date.now();
    try {
      await quota.getByName('global').settle(meta.roomId, {
        closedAt,
        peakMediaSessions: peakMediaSessions ?? 0,
        mediaStarted: Boolean(mediaStarted),
        mediaEnded,
      });
    } catch {
      console.warn('Popcorn: quota settlement failed; reservation will expire automatically');
    }
  }

  private activeRoom(): Result<RoomRow> {
    const room = this.readRoom();
    if (!room) return failure(404, 'not_found');
    if (room.closed_at !== null || room.expires_at <= Date.now()) return failure(410, 'room_closed');
    return success(room);
  }

  private async sessionHash(token: string | undefined): Promise<string | undefined> {
    return roomIdSchema.safeParse(token).success && token ? hashToken(token) : undefined;
  }

  private readSession(hash: string | undefined): Session | undefined {
    return hash ? this.sql.exec<Session>('SELECT id, role, name, last_post_at, media_token FROM sessions WHERE secret_hash = ?', hash).toArray()[0] : undefined;
  }

  private async authorize(token: string | undefined, surface: 'view' | 'post') {
    return this.authorizeHash(await this.sessionHash(token), surface);
  }

  private authorizeHash(hash: string | undefined, surface: 'view' | 'post'): Result<{ room: RoomRow; session: Session }> {
    const room = this.activeRoom();
    if (!room.ok) return room;
    const session = this.readSession(hash);
    if (!session) return failure(401, 'session_required');
    if ((surface === 'post') !== (session.role === 'poster')) return failure(403, 'forbidden');
    return success({ room: room.data, session });
  }

  private state(room: RoomRow): RoomState {
    return { title: room.title, expiresAt: room.expires_at, accepting: Boolean(room.accepting), revision: room.revision };
  }

  private access(room: RoomRow, role: Role): RoomAccess {
    const access = { room: this.state(room), media: room.media, role };
    if (role !== 'host' || !room.viewer_invite || !room.poster_invite) return access;
    return { ...access, invites: { viewer: room.viewer_invite, poster: room.poster_invite } };
  }

  private broadcast(event: RoomEvent): void {
    const data = JSON.stringify(event);
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      try {
        socket.send(data);
        if (event.type === 'room.closed') socket.close(1000, 'Room closed');
      } catch {
        // The peer disconnected between the readiness check and send.
      }
    }
  }

  private markClosed(room: RoomRow): void {
    if (room.closed_at !== null) return;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`UPDATE room SET title = '', closed_at = ?, accepting = 0,
        revision = revision + 1, viewer_invite = NULL, poster_invite = NULL`, Date.now());
      this.sql.exec('DELETE FROM comments; DELETE FROM sessions;');
    });
    this.broadcast({ type: 'room.closed', revision: room.revision + 1 });
  }

  private finishClosure(): Promise<boolean> {
    this.cleanup ??= this.closeMedia().finally(() => { this.cleanup = undefined; });
    return this.cleanup;
  }

  private async closeMedia(): Promise<boolean> {
    const storage = this.ctx.storage;
    const pendingCreation = this.meetingCreation;
    if (pendingCreation) {
      await storage.setAlarm(Date.now() + CLEANUP_RETRY);
      await pendingCreation.catch(() => undefined);
    }
    const meetingId = this.readRoom()?.meeting_id;
    if (!meetingId) {
      const unresolved = await storage.get<boolean>(MEETING_CREATION_KEY);
      if (unresolved) console.warn('Popcorn: potential RealtimeKit meeting could not be recovered during closure');
      await storage.deleteAlarm();
      await this.settleQuota(!unresolved);
      return !unresolved;
    }

    const configuration = mediaSettings(this.env);
    const attempts = (await storage.get<number>(CLEANUP_ATTEMPTS_KEY) ?? 0) + 1;
    if (configuration?.mode !== 'realtimekit' || attempts > MAX_CLEANUP_ATTEMPTS) {
      console.warn(configuration?.mode !== 'realtimekit'
        ? 'Popcorn: RealtimeKit meeting closure stopped because credentials are unavailable'
        : 'Popcorn: RealtimeKit meeting closure reached the attempt limit');
      await storage.deleteAlarm();
      await this.settleQuota(false);
      return false;
    }

    // Schedule before contacting the provider so interruption leaves a recovery path.
    const delay = Math.min(CLEANUP_RETRY * 2 ** (attempts - 1), MAX_CLEANUP_DELAY);
    await storage.setAlarm(Date.now() + delay);
    await storage.put(CLEANUP_ATTEMPTS_KEY, attempts);
    try {
      await new RealtimeKitAdmin(configuration).closeMeeting(meetingId);
    } catch {
      if (attempts === MAX_CLEANUP_ATTEMPTS) {
        console.warn('Popcorn: RealtimeKit meeting closure reached the attempt limit');
        await storage.deleteAlarm();
        await this.settleQuota(false);
      } else {
        console.warn('Popcorn: RealtimeKit meeting closure will be retried');
      }
      return false;
    }
    await storage.delete(MEETING_CREATION_KEY);
    this.sql.exec('UPDATE room SET meeting_id = NULL');
    await storage.deleteAlarm();
    await this.settleQuota(true);
    return true;
  }

  private async createMeeting(admin: RealtimeKitAdmin): Promise<string> {
    const storage = this.ctx.storage;
    // A lost response can hide a successful POST. Persist the marker before sending it.
    if (await storage.get<boolean>(MEETING_CREATION_KEY)) {
      throw new Error('RealtimeKit meeting creation is unresolved');
    }
    await storage.put(MEETING_CREATION_KEY, true);
    if (!this.activeRoom().ok) {
      await storage.delete(MEETING_CREATION_KEY);
      throw new Error('Room closed before RealtimeKit meeting creation');
    }
    await storage.put(MEDIA_STARTED_KEY, true);

    let id: string;
    try {
      id = await admin.createMeeting();
    } catch (error) {
      if (error instanceof RealtimeKitHttpError && [400, 401, 403, 404, 422].includes(error.status)) {
        await storage.delete(MEETING_CREATION_KEY);
      } else {
        console.warn('Popcorn: RealtimeKit meeting creation outcome is unknown; the meeting may require manual cleanup');
      }
      throw error;
    }
    // Closure waits for this promise, even if the room closed during the POST.
    this.sql.exec('UPDATE room SET meeting_id = ?', id);
    await storage.delete(MEETING_CREATION_KEY);
    return id;
  }

  private async issueMediaToken(admin: RealtimeKitAdmin, session: { id: string; role: 'host' | 'viewer'; name: string }, expiresAt: number): Promise<Result<{ token: string }>> {
    try {
      let meetingId = this.readRoom()?.meeting_id;
      if (!meetingId) {
        this.meetingCreation ??= this.createMeeting(admin).finally(() => { this.meetingCreation = undefined; });
        meetingId = await this.meetingCreation;
      }
      const room = this.activeRoom();
      if (!room.ok) return room;
      const token = await admin.issueToken(meetingId, session, expiresAt);
      const refreshed = this.activeRoom();
      if (!refreshed.ok) return refreshed;
      this.sql.exec('UPDATE sessions SET media_token = ? WHERE id = ?', token, session.id);
      const issued = this.sql.exec<{ total: number }>(
        'SELECT count(*) AS total FROM sessions WHERE media_token IS NOT NULL',
      ).one().total;
      await this.ctx.storage.put(MEDIA_PEAK_KEY, issued);
      return success({ token });
    } catch {
      return failure(502, 'media_unavailable');
    }
  }
}
