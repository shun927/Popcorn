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
  warnings: string[];
};

function parseIntSetting(
  name: string,
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
  warnings: string[],
): number {
  if (value === undefined || value.trim() === '') return fallback;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    warnings.push(`${name}: invalid integer; using default ${fallback}`);
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    warnings.push(`${name}: out of range [${min}, ${max}]; using default ${fallback}`);
    return fallback;
  }
  return parsed;
}

function nonEmpty(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseReportUrl(value: string | undefined, warnings: string[]): string | null {
  const raw = nonEmpty(value);
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'mailto:') {
      warnings.push('REPORT_URL: only https: or mailto: URLs are accepted');
      return null;
    }
    return parsed.href;
  } catch {
    warnings.push('REPORT_URL: invalid URL');
    return null;
  }
}

function parseTurnstile(env: Cloudflare.Env, local: boolean, warnings: string[]): { config: TurnstileConfig | null; partial: boolean } {
  const siteKey = nonEmpty(env.TURNSTILE_SITE_KEY);
  const secret = nonEmpty(env.TURNSTILE_SECRET);
  const rawHostnames = nonEmpty(env.TURNSTILE_HOSTNAMES);
  const anyPresent = siteKey !== null || secret !== null || rawHostnames !== null;
  if (!anyPresent) return { config: null, partial: false };

  const hostnames = (rawHostnames ?? '')
    .split(',')
    .map(host => host.trim().toLowerCase())
    .filter(Boolean)
    .filter(host => local || (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]'));

  if (!siteKey || !secret || hostnames.length === 0) {
    warnings.push('Turnstile is partially configured (siteKey, secret, and non-loopback hostnames are all required)');
    return { config: null, partial: true };
  }
  return { config: { siteKey, secret, hostnames }, partial: false };
}

export function normalizeClientIp(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed.includes(':')) return trimmed;
  // Normalize IPv6 addresses to their /64 prefix so host-ID rotation cannot bypass IP limits.
  const withoutZone = trimmed.split('%')[0];
  const [leftRaw, rightRaw] = withoutZone.split('::');
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
  const right = rightRaw !== undefined ? rightRaw.split(':').filter(Boolean) : [];
  const missing = rightRaw !== undefined ? Math.max(0, 8 - left.length - right.length) : 0;
  const expanded = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (expanded.length !== 8) return withoutZone;
  return `${expanded.slice(0, 4).map(part => part.padStart(4, '0')).join(':')}::/64`;
}

export function runtimeConfig(env: Cloudflare.Env): RuntimeConfig {
  const local = env.LOCAL_MODE === 'true';
  const warnings: string[] = [];

  const durationMinutes = parseIntSetting('ROOM_DURATION_MINUTES', env.ROOM_DURATION_MINUTES, 60, 5, 180, warnings);
  const maxViewers = parseIntSetting('MAX_VIEWER_SESSIONS', env.MAX_VIEWER_SESSIONS, 10, 2, 30, warnings);
  const maxPosters = parseIntSetting('MAX_POSTER_SESSIONS', env.MAX_POSTER_SESSIONS, 100, 1, 500, warnings);
  const monthlyCap = parseIntSetting('MONTHLY_PARTICIPANT_MINUTES_CAP', env.MONTHLY_PARTICIPANT_MINUTES_CAP, 8000, 10, 100_000, warnings);
  let dailyCap = parseIntSetting('DAILY_PARTICIPANT_MINUTES_CAP', env.DAILY_PARTICIPANT_MINUTES_CAP, 1200, 10, 100_000, warnings);
  const maxConcurrentRooms = parseIntSetting('MAX_CONCURRENT_ROOMS', env.MAX_CONCURRENT_ROOMS, 2, 1, 50, warnings);
  const maxRoomsPerIpPerDay = parseIntSetting('MAX_ROOMS_PER_IP_PER_DAY', env.MAX_ROOMS_PER_IP_PER_DAY, 2, 0, 100, warnings);

  if (dailyCap > monthlyCap) {
    warnings.push(`DAILY_PARTICIPANT_MINUTES_CAP (${dailyCap}) exceeded monthlyCap (${monthlyCap}); clamped`);
    dailyCap = monthlyCap;
  }
  if (maxViewers * durationMinutes > dailyCap) {
    warnings.push(`Single room reservation (${maxViewers * durationMinutes}m) exceeds DAILY_PARTICIPANT_MINUTES_CAP (${dailyCap}m)`);
  }

  const passcode = nonEmpty(env.HOST_PASSCODE);
  const adminToken = nonEmpty(env.ADMIN_API_TOKEN);
  const { config: turnstile, partial: partialTurnstile } = parseTurnstile(env, local, warnings);

  // Fail closed in production if Turnstile is partially configured or neither gate is active.
  const gateConfigured = local || (!partialTurnstile && (passcode !== null || turnstile !== null));

  return {
    local,
    limits: {
      durationMinutes,
      maxViewers,
      maxPosters,
      monthlyCap,
      dailyCap,
      maxConcurrentRooms,
      maxRoomsPerIpPerDay,
    },
    passcode,
    adminToken,
    turnstile,
    gateConfigured,
    reportUrl: parseReportUrl(env.REPORT_URL, warnings),
    warnings,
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
