import { timingSafeEqual } from 'node:crypto';
import type { RoomLimits } from '../shared/room';

export type QuotaLimits = RoomLimits & {
  monthlyCap: number;
  dailyCap: number;
  maxConcurrentRooms: number;
  maxRoomsPerIpPerDay: number;
};

export type TurnstileConfig = {
  siteKey: string;
  secret: string;
  hostnames: string[];
};

export type RuntimeConfig = {
  local: boolean;
  limits: QuotaLimits;
  passcode: string | null;
  adminToken: string | null;
  turnstile: TurnstileConfig | null;
  gateConfigured: boolean;
  reportUrl: string | null;
};

function parseIntSetting(value: string | undefined, fallback: number, min: number, max: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function nonEmpty(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseReportUrl(value: string | undefined): string | null {
  const raw = nonEmpty(value);
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'mailto:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function parseTurnstile(env: Cloudflare.Env, local: boolean): TurnstileConfig | null {
  const siteKey = nonEmpty(env.TURNSTILE_SITE_KEY);
  const secret = nonEmpty(env.TURNSTILE_SECRET);
  if (!siteKey || !secret) return null;
  const hostnames = (env.TURNSTILE_HOSTNAMES ?? '')
    .split(',')
    .map(host => host.trim().toLowerCase())
    .filter(Boolean)
    .filter(host => local || (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]'));
  if (hostnames.length === 0) return null;
  return { siteKey, secret, hostnames };
}

export function runtimeConfig(env: Cloudflare.Env): RuntimeConfig {
  const local = env.LOCAL_MODE === 'true';
  const limits: QuotaLimits = {
    durationMinutes: parseIntSetting(env.ROOM_DURATION_MINUTES, 60, 5, 180),
    maxViewers: parseIntSetting(env.MAX_VIEWER_SESSIONS, 10, 2, 30),
    maxPosters: parseIntSetting(env.MAX_POSTER_SESSIONS, 100, 1, 500),
    monthlyCap: parseIntSetting(env.MONTHLY_PARTICIPANT_MINUTES_CAP, 8000, 10, 100_000),
    dailyCap: parseIntSetting(env.DAILY_PARTICIPANT_MINUTES_CAP, 1200, 10, 100_000),
    maxConcurrentRooms: parseIntSetting(env.MAX_CONCURRENT_ROOMS, 2, 1, 50),
    maxRoomsPerIpPerDay: parseIntSetting(env.MAX_ROOMS_PER_IP_PER_DAY, 2, 0, 100),
  };
  const passcode = nonEmpty(env.HOST_PASSCODE);
  const adminToken = nonEmpty(env.ADMIN_API_TOKEN);
  const turnstile = parseTurnstile(env, local);
  return {
    local,
    limits,
    passcode,
    adminToken,
    turnstile,
    gateConfigured: local || passcode !== null || turnstile !== null,
    reportUrl: parseReportUrl(env.REPORT_URL),
  };
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function timingSafeMatch(candidate: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(candidate)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  return timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}
