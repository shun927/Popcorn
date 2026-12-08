import type { ErrorCode, Result, RoomAccess } from '../shared/room';

export type Surface = 'view' | 'post';

const messages: Record<ErrorCode, string> = {
  bad_request: '入力内容を確認してください。',
  forbidden: 'この操作を行う権限がありません。',
  not_found: 'ルームが見つかりません。',
  session_required: 'ホストから受け取った招待リンクを開いてください。',
  invite_invalid: 'この招待リンクは無効です。',
  room_closed: 'このルームは終了しました。',
  comments_paused: 'コメントの受付は一時停止中です。',
  capacity: 'このルームは利用上限に達しました。',
  rate_limited: '少し待ってから送信してください。',
  media_unavailable: '映像・音声サービスに接続できません。',
  internal_error: '通信に失敗しました。時間をおいて再試行してください。',
  passcode_required: 'ホストパスコードを入力してください。',
  passcode_invalid: 'ホストパスコードが正しくありません。',
  turnstile_failed: 'ボット確認に失敗しました。もう一度お試しください。',
  quota_exceeded: '現在の利用上限に達しているため、新しいルームを作成できません。時間をおいてお試しください。',
  service_paused: '現在、新しいルームの作成を一時停止しています。',
};

export class ApiError extends Error {
  constructor(readonly code: ErrorCode) {
    super(messages[code]);
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof ApiError ? error.message : messages.internal_error;
}

export async function api<T>(path: string, options?: { method: 'POST' | 'PUT'; body?: unknown }): Promise<T> {
  const response = await fetch(path, {
    method: options?.method ?? 'GET',
    headers: options?.body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: options?.body === undefined ? undefined : JSON.stringify(options.body),
    cache: 'no-store',
  });
  const result: Result<T> = await response.json();
  if (!result.ok) throw new ApiError(result.error);
  return result.data;
}

export async function accessRoom(id: string, surface: Surface): Promise<RoomAccess> {
  const invite = new URLSearchParams(window.location.hash.slice(1)).get('invite');
  const path = `/api/rooms/${id}/${surface}`;
  if (!invite) return api<RoomAccess>(`${path}/access`);
  const access = await api<RoomAccess>(`${path}/session`, { method: 'POST', body: { token: invite } });
  history.replaceState(null, '', window.location.pathname);
  return access;
}

export function inviteUrl(id: string, surface: Surface, token: string, origin = location.origin): string {
  return new URL(`/${surface === 'view' ? 'room' : 'post'}/${id}#invite=${token}`, origin).href;
}
