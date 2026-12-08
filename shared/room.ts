import { z } from 'zod';

export const roomIdSchema = z.uuid();
export const roomTitleSchema = z.string().trim().min(1).max(80);
export const inviteSchema = z.object({ token: z.uuid() });
export const commentSchema = z.object({ id: z.uuid(), text: z.string().trim().min(1).max(240) });
export const policySchema = z.object({ accepting: z.boolean() });

export type Role = 'host' | 'viewer' | 'poster';
export type MediaMode = 'local' | 'realtimekit';
export type Comment = { id: number; author: string; text: string; createdAt: number };
export type RoomState = {
  title: string;
  expiresAt: number;
  accepting: boolean;
  revision: number;
};
export type RoomAccess = {
  room: RoomState;
  role: Role;
  media: MediaMode;
  invites?: { viewer: string; poster: string };
};
export type RoomEvent =
  | { type: 'room.snapshot'; room: RoomState; comments: Comment[] }
  | { type: 'comment.created'; comment: Comment; revision: number }
  | { type: 'comment.policyChanged'; accepting: boolean; revision: number }
  | { type: 'room.closed'; revision: number };

export type ErrorCode =
  | 'bad_request' | 'forbidden' | 'not_found' | 'session_required' | 'invite_invalid'
  | 'room_closed' | 'comments_paused' | 'capacity' | 'rate_limited'
  | 'media_unavailable' | 'internal_error';

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 500 | 502 | 503;
export type Result<T> = { ok: true; data: T } | { ok: false; error: ErrorCode; status: ErrorStatus };

export function success<T>(data: T): Result<T> {
  return { ok: true, data };
}

export function failure(status: ErrorStatus, error: ErrorCode): Result<never> {
  return { ok: false, error, status };
}
