import { DurableObject } from 'cloudflare:workers';
import { failure, success } from '../shared/room';
import type { ActiveRoomSummary, MediaMode, QuotaStatus, Result } from '../shared/room';
import type { QuotaLimits } from './config';

export type ReserveRequest = {
  roomId: string;
  mediaMode: MediaMode;
  clientHash?: string;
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
        day_key TEXT NOT NULL,
        month_key TEXT NOT NULL,
        client_hash TEXT,
        media_mode TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reservations_day_client ON reservations (day_key, client_hash);
      CREATE INDEX IF NOT EXISTS idx_reservations_month ON reservations (month_key, media_mode);
      CREATE INDEX IF NOT EXISTS idx_reservations_active ON reservations (settled_at, expires_at);
    `);
  }

  async reserve(request: ReserveRequest): Promise<Result<{ reservedMinutes: number; expiresAt: number }>> {
    const now = Date.now();
    this.reconcileExpired(now);

    if (this.isPaused()) return failure(503, 'service_paused');

    const { dayKey, monthKey } = dateKeys(now);
    const { limits, mediaMode, clientHash, roomId } = request;

    if (clientHash && limits.maxRoomsPerIpPerDay > 0) {
      const createdToday = this.sql.exec<{ total: number }>(
        'SELECT count(*) AS total FROM reservations WHERE day_key = ? AND client_hash = ?',
        dayKey, clientHash,
      ).one().total;
      if (createdToday >= limits.maxRoomsPerIpPerDay) return failure(429, 'rate_limited');
    }

    const activeRooms = this.sql.exec<{ total: number }>(
      'SELECT count(*) AS total FROM reservations WHERE settled_at IS NULL',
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
      dayKey, monthKey, clientHash ?? null, mediaMode,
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
    if (!row || row.settled_at !== null) return;

    let actualMinutes = 0;
    if (row.media_mode === 'realtimekit' && details.mediaStarted) {
      if (!details.mediaEnded) {
        // Keep conservative worst-case accounting when external meeting closure is unconfirmed.
        actualMinutes = row.reserved_minutes;
      } else {
        const elapsedMinutes = Math.max(1, Math.ceil(Math.max(0, details.closedAt - row.started_at) / 60_000));
        const participants = Math.max(1, Math.min(row.max_viewers, details.peakMediaSessions));
        actualMinutes = Math.min(row.reserved_minutes, participants * elapsedMinutes);
      }
    }

    this.sql.exec(
      'UPDATE reservations SET actual_minutes = ?, settled_at = ? WHERE room_id = ?',
      actualMinutes, details.closedAt, roomId,
    );
    await this.syncAlarm();
  }

  async setPaused(paused: boolean): Promise<{ paused: boolean }> {
    this.sql.exec('UPDATE settings SET paused = ? WHERE singleton = 1', Number(paused));
    return { paused };
  }

  async getStatus(limits: QuotaLimits, mediaMode: MediaMode | 'unavailable' = 'realtimekit'): Promise<QuotaStatus> {
    const now = Date.now();
    this.reconcileExpired(now);
    const { dayKey, monthKey } = dateKeys(now);
    const paused = this.isPaused();
    const activeRooms = this.sql.exec<{ total: number }>(
      'SELECT count(*) AS total FROM reservations WHERE settled_at IS NULL',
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
    this.reconcileExpired(Date.now());
    return this.sql.exec<ActiveRoomSummary>(
      `SELECT room_id AS roomId, started_at AS startedAt, expires_at AS expiresAt,
        reserved_minutes AS reservedMinutes, media_mode AS mediaMode
       FROM reservations WHERE settled_at IS NULL ORDER BY started_at ASC`,
    ).toArray();
  }

  async alarm(): Promise<void> {
    this.reconcileExpired(Date.now());
    await this.syncAlarm();
  }

  private isPaused(): boolean {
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
    this.sql.exec(
      `UPDATE reservations
       SET actual_minutes = reserved_minutes, settled_at = expires_at
       WHERE settled_at IS NULL AND expires_at <= ?`,
      now,
    );
    // Prune settled records older than 62 days so SQLite storage stays bounded.
    const retentionCutoff = now - 62 * 24 * 60 * 60 * 1000;
    this.sql.exec('DELETE FROM reservations WHERE settled_at IS NOT NULL AND settled_at < ?', retentionCutoff);
  }

  private async syncAlarm(): Promise<void> {
    const next = this.sql.exec<{ next: number | null }>(
      'SELECT min(expires_at) AS next FROM reservations WHERE settled_at IS NULL',
    ).one().next;
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }
}
