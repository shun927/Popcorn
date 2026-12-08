import { DurableObject } from 'cloudflare:workers';
import { failure, success } from '../shared/room';
import type { ActiveRoomSummary, MediaMode, QuotaStatus, Result, UnresolvedRoomSummary } from '../shared/room';
import { sha256Hex } from './config';
import type { QuotaLimits } from './config';

// Give Room.alarm() + external meeting closure a grace window before conservative auto-settlement.
const RECONCILE_GRACE_MS = 5 * 60 * 1000;
const RETENTION_MS = 62 * 24 * 60 * 60 * 1000;
const PASSCODE_WINDOW_MS = 15 * 60 * 1000;
const MAX_PASSCODE_FAILURES = 5;
const HASH_SALT_KEY = 'clientHashSalt';

export type ReserveRequest = {
  roomId: string;
  mediaMode: MediaMode;
  clientIp?: string;
  limits: QuotaLimits;
};

export type SettleRequest = {
  closedAt: number;
  peakMediaSessions: number;
  mediaStarted: boolean;
  mediaEnded: boolean;
};

type ReservationRow = {
  room_id: string;
  reserved_minutes: number;
  actual_minutes: number | null;
  max_viewers: number;
  started_at: number;
  expires_at: number;
  settled_at: number | null;
  cleanup_failed: number;
  day_key: string;
  month_key: string;
  client_hash: string | null;
  media_mode: MediaMode;
};

function dateKeys(timestamp: number) {
  const iso = new Date(timestamp).toISOString();
  return { dayKey: iso.slice(0, 10), monthKey: iso.slice(0, 7) };
}

export class Quota extends DurableObject<Cloudflare.Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        paused INTEGER NOT NULL DEFAULT 0
      );
      INSERT OR IGNORE INTO settings (singleton, paused) VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS reservations (
        room_id TEXT PRIMARY KEY,
        reserved_minutes INTEGER NOT NULL,
        actual_minutes INTEGER,
        max_viewers INTEGER NOT NULL,
        started_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        settled_at INTEGER,
        cleanup_failed INTEGER NOT NULL DEFAULT 0,
        day_key TEXT NOT NULL,
        month_key TEXT NOT NULL,
        client_hash TEXT,
        media_mode TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_failures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_hash TEXT NOT NULL,
        failed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reservations_day_client ON reservations (day_key, client_hash);
      CREATE INDEX IF NOT EXISTS idx_reservations_month ON reservations (month_key, media_mode);
      CREATE INDEX IF NOT EXISTS idx_reservations_active ON reservations (settled_at, expires_at);
      CREATE INDEX IF NOT EXISTS idx_auth_failures_client ON auth_failures (client_hash, failed_at);
    `);
    const columns = this.sql.exec<{ name: string }>('PRAGMA table_info(reservations)').toArray();
    if (!columns.some(col => col.name === 'cleanup_failed')) {
      this.sql.exec('ALTER TABLE reservations ADD COLUMN cleanup_failed INTEGER NOT NULL DEFAULT 0');
    }
  }

  async checkPasscodeAllowed(clientIp: string | undefined): Promise<boolean> {
    const clientHash = await this.hashClient(clientIp ?? 'anonymous', 'passcode');
    const cutoff = Date.now() - PASSCODE_WINDOW_MS;
    const count = this.sql.exec<{ total: number }>(
      'SELECT count(*) AS total FROM auth_failures WHERE client_hash = ? AND failed_at > ?',
      clientHash, cutoff,
    ).one().total;
    return count < MAX_PASSCODE_FAILURES;
  }

  async recordPasscodeFailure(clientIp: string | undefined): Promise<void> {
    const now = Date.now();
    const clientHash = await this.hashClient(clientIp ?? 'anonymous', 'passcode');
    const cutoff = now - PASSCODE_WINDOW_MS;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM auth_failures WHERE failed_at <= ?', cutoff);
      this.sql.exec('INSERT INTO auth_failures (client_hash, failed_at) VALUES (?, ?)', clientHash, now);
    });
  }

  async clearPasscodeFailures(clientIp: string | undefined): Promise<void> {
    const clientHash = await this.hashClient(clientIp ?? 'anonymous', 'passcode');
    this.sql.exec('DELETE FROM auth_failures WHERE client_hash = ?', clientHash);
  }

  async reserve(request: ReserveRequest): Promise<Result<{ reservedMinutes: number; expiresAt: number }>> {
    const now = Date.now();
    const { dayKey, monthKey } = dateKeys(now);
    // Compute hash before synchronous SQLite checks to avoid await between read and write.
    const clientHash = request.clientIp ? await this.hashClient(request.clientIp, dayKey) : null;

    this.reconcileExpired(now);

    if (this.readPaused()) return failure(503, 'service_paused');

    const { limits, mediaMode, roomId } = request;

    if (clientHash && limits.maxRoomsPerIpPerDay > 0) {
      const createdToday = this.sql.exec<{ total: number }>(
        'SELECT count(*) AS total FROM reservations WHERE day_key = ? AND client_hash = ?',
        dayKey, clientHash,
      ).one().total;
      if (createdToday >= limits.maxRoomsPerIpPerDay) return failure(429, 'rate_limited');
    }

    const activeRooms = this.sql.exec<{ total: number }>(
      'SELECT count(*) AS total FROM reservations WHERE settled_at IS NULL AND expires_at > ?',
      now,
    ).one().total;
    if (activeRooms >= limits.maxConcurrentRooms) return failure(429, 'quota_exceeded');

    const reservedMinutes = mediaMode === 'realtimekit' ? limits.maxViewers * limits.durationMinutes : 0;
    if (reservedMinutes > 0) {
      const dailyUsed = this.sumMinutes('day_key', dayKey);
      if (dailyUsed + reservedMinutes > limits.dailyCap) return failure(429, 'quota_exceeded');
      const monthlyUsed = this.sumMinutes('month_key', monthKey);
      if (monthlyUsed + reservedMinutes > limits.monthlyCap) return failure(429, 'quota_exceeded');
    }

    const expiresAt = now + limits.durationMinutes * 60 * 1000;
    this.sql.exec(
      `INSERT INTO reservations (
        room_id, reserved_minutes, max_viewers, started_at, expires_at,
        day_key, month_key, client_hash, media_mode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      roomId, reservedMinutes, limits.maxViewers, now, expiresAt,
      dayKey, monthKey, clientHash, mediaMode,
    );
    await this.syncAlarm();
    return success({ reservedMinutes, expiresAt });
  }

  async cancel(roomId: string): Promise<void> {
    this.sql.exec('DELETE FROM reservations WHERE room_id = ? AND settled_at IS NULL', roomId);
    await this.syncAlarm();
  }

  async settle(roomId: string, details: SettleRequest): Promise<void> {
    const row = this.sql.exec<ReservationRow>(
      'SELECT * FROM reservations WHERE room_id = ?',
      roomId,
    ).toArray()[0];
    if (!row) return;
    // Already cleanly settled: idempotent no-op. Allow re-settling only if cleanup previously failed.
    if (row.settled_at !== null && row.cleanup_failed === 0) return;

    let actualMinutes = 0;
    let cleanupFailed = 0;
    if (row.media_mode === 'realtimekit' && details.mediaStarted) {
      const elapsedMinutes = Math.max(1, Math.ceil(Math.max(0, details.closedAt - row.started_at) / 60_000));
      const participants = Math.max(1, Math.min(row.max_viewers, details.peakMediaSessions));
      if (!details.mediaEnded) {
        cleanupFailed = 1;
        actualMinutes = Math.max(row.reserved_minutes, participants * elapsedMinutes);
      } else {
        actualMinutes = participants * elapsedMinutes;
      }
    }

    this.sql.exec(
      'UPDATE reservations SET actual_minutes = ?, settled_at = ?, cleanup_failed = ? WHERE room_id = ?',
      actualMinutes, details.closedAt, cleanupFailed, roomId,
    );
    await this.syncAlarm();
  }

  async isPaused(): Promise<boolean> {
    return this.readPaused();
  }

  async setPaused(paused: boolean): Promise<{ paused: boolean }> {
    this.sql.exec('UPDATE settings SET paused = ? WHERE singleton = 1', Number(paused));
    return { paused };
  }

  async getStatus(limits: QuotaLimits, mediaMode: MediaMode | 'unavailable' = 'realtimekit'): Promise<QuotaStatus> {
    const now = Date.now();
    this.reconcileExpired(now);
    const { dayKey, monthKey } = dateKeys(now);
    const paused = this.readPaused();
    const activeRooms = this.sql.exec<{ total: number }>(
      'SELECT count(*) AS total FROM reservations WHERE settled_at IS NULL AND expires_at > ?',
      now,
    ).one().total;
    const dailyMinutesUsed = this.sumMinutes('day_key', dayKey);
    const monthlyMinutesUsed = this.sumMinutes('month_key', monthKey);

    const nextRoomMinutes = mediaMode === 'realtimekit' ? limits.maxViewers * limits.durationMinutes : 0;
    const quotaFull =
      activeRooms >= limits.maxConcurrentRooms ||
      (nextRoomMinutes > 0 && (
        dailyMinutesUsed + nextRoomMinutes > limits.dailyCap ||
        monthlyMinutesUsed + nextRoomMinutes > limits.monthlyCap
      ));

    const pauseReason = paused ? 'service_paused' : quotaFull ? 'quota_exceeded' : null;
    return {
      paused,
      activeRooms,
      maxConcurrentRooms: limits.maxConcurrentRooms,
      dailyMinutesUsed,
      dailyMinutesCap: limits.dailyCap,
      monthlyMinutesUsed,
      monthlyMinutesCap: limits.monthlyCap,
      acceptingRooms: pauseReason === null,
      pauseReason,
    };
  }

  async listActiveRooms(): Promise<ActiveRoomSummary[]> {
    const now = Date.now();
    this.reconcileExpired(now);
    return this.sql.exec<ActiveRoomSummary>(
      `SELECT room_id AS roomId, started_at AS startedAt, expires_at AS expiresAt,
        reserved_minutes AS reservedMinutes, media_mode AS mediaMode
       FROM reservations WHERE settled_at IS NULL ORDER BY started_at ASC`,
    ).toArray();
  }

  async listUnresolvedRooms(): Promise<UnresolvedRoomSummary[]> {
    this.reconcileExpired(Date.now());
    return this.sql.exec<UnresolvedRoomSummary>(
      `SELECT room_id AS roomId, started_at AS startedAt, settled_at AS settledAt,
        reserved_minutes AS reservedMinutes
       FROM reservations WHERE cleanup_failed = 1 ORDER BY settled_at ASC`,
    ).toArray();
  }

  async alarm(): Promise<void> {
    this.reconcileExpired(Date.now());
    await this.syncAlarm();
  }

  private async hashClient(clientIp: string, scope: string): Promise<string> {
    let salt = await this.ctx.storage.get<string>(HASH_SALT_KEY);
    if (!salt) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      salt = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
      await this.ctx.storage.put(HASH_SALT_KEY, salt);
    }
    return sha256Hex(`${salt}:${scope}:${clientIp}`);
  }

  private readPaused(): boolean {
    return Boolean(this.sql.exec<{ paused: number }>('SELECT paused FROM settings WHERE singleton = 1').one().paused);
  }

  private sumMinutes(column: 'day_key' | 'month_key', key: string): number {
    return this.sql.exec<{ total: number | null }>(
      `SELECT sum(coalesce(actual_minutes, reserved_minutes)) AS total
       FROM reservations WHERE ${column} = ? AND media_mode = 'realtimekit'`,
      key,
    ).one().total ?? 0;
  }

  private reconcileExpired(now: number): void {
    const overdueCutoff = now - RECONCILE_GRACE_MS;
    const hasOverdue = this.sql.exec<{ hit: number }>(
      'SELECT 1 AS hit FROM reservations WHERE settled_at IS NULL AND expires_at <= ? LIMIT 1',
      overdueCutoff,
    ).toArray().length > 0;
    if (hasOverdue) {
      this.sql.exec(
        `UPDATE reservations
         SET actual_minutes = reserved_minutes, settled_at = expires_at,
             cleanup_failed = CASE WHEN media_mode = 'realtimekit' THEN 1 ELSE 0 END
         WHERE settled_at IS NULL AND expires_at <= ?`,
        overdueCutoff,
      );
    }

    const retentionCutoff = now - RETENTION_MS;
    const hasExpiredRetention = this.sql.exec<{ hit: number }>(
      'SELECT 1 AS hit FROM reservations WHERE settled_at IS NOT NULL AND settled_at < ? LIMIT 1',
      retentionCutoff,
    ).toArray().length > 0;
    if (hasExpiredRetention) {
      this.sql.exec('DELETE FROM reservations WHERE settled_at IS NOT NULL AND settled_at < ?', retentionCutoff);
    }

    const authCutoff = now - PASSCODE_WINDOW_MS;
    const hasOldFailures = this.sql.exec<{ hit: number }>(
      'SELECT 1 AS hit FROM auth_failures WHERE failed_at <= ? LIMIT 1',
      authCutoff,
    ).toArray().length > 0;
    if (hasOldFailures) {
      this.sql.exec('DELETE FROM auth_failures WHERE failed_at <= ?', authCutoff);
    }
  }

  private async syncAlarm(): Promise<void> {
    const nextUnsettled = this.sql.exec<{ next: number | null }>(
      'SELECT min(expires_at) AS next FROM reservations WHERE settled_at IS NULL',
    ).one().next;
    const nextRetention = this.sql.exec<{ next: number | null }>(
      'SELECT min(settled_at) AS next FROM reservations WHERE settled_at IS NOT NULL',
    ).one().next;

    const candidates: number[] = [];
    if (nextUnsettled !== null) candidates.push(nextUnsettled + RECONCILE_GRACE_MS);
    if (nextRetention !== null) candidates.push(nextRetention + RETENTION_MS);

    if (candidates.length === 0) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.min(...candidates));
  }
}
