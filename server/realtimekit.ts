import { z } from 'zod';

const meetingResponse = z.object({ success: z.literal(true), data: z.object({ id: z.string().min(1) }) });
const participantResponse = z.object({ success: z.literal(true), data: z.object({ token: z.string().min(1) }) });
const inactiveResponse = z.object({ success: z.literal(true), data: z.object({ status: z.literal('INACTIVE') }) });

export function mediaSettings(env: Cloudflare.Env) {
  const values = [env.RTK_ACCOUNT_ID, env.RTK_APP_ID, env.RTK_API_TOKEN, env.RTK_HOST_PRESET, env.RTK_VIEWER_PRESET];
  if (values.every(value => !value) && env.LOCAL_MODE === 'true') return { mode: 'local' } as const;
  if (!values.every(value => typeof value === 'string' && value.trim())) return null;
  if (env.RTK_HOST_PRESET === env.RTK_VIEWER_PRESET) return null;
  return {
    mode: 'realtimekit',
    endpoint: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.RTK_ACCOUNT_ID)}/realtime/kit/${encodeURIComponent(env.RTK_APP_ID)}/meetings`,
    apiToken: env.RTK_API_TOKEN,
    hostPreset: env.RTK_HOST_PRESET,
    viewerPreset: env.RTK_VIEWER_PRESET,
  } as const;
}

type Settings = Extract<ReturnType<typeof mediaSettings>, { mode: 'realtimekit' }>;

export class RealtimeKitHttpError extends Error {
  constructor(readonly status: number) {
    super(`RealtimeKit HTTP ${status}`);
  }
}

export class RealtimeKitAdmin {
  constructor(private readonly settings: Settings) {}

  private async request<T>(method: string, path: string, body: object, schema: z.ZodType<T>): Promise<T> {
    const response = await fetch(this.settings.endpoint + path, {
      method,
      headers: { Authorization: `Bearer ${this.settings.apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new RealtimeKitHttpError(response.status);
    }
    return schema.parse(await response.json());
  }

  async createMeeting(): Promise<string> {
    const response = await this.request('POST', '', {
      title: 'Popcorn',
      record_on_start: false,
      transcribe_on_end: false,
      summarize_on_end: false,
    }, meetingResponse);
    return response.data.id;
  }

  async issueToken(meetingId: string, participant: { id: string; role: 'host' | 'viewer'; name: string }, expiresAt: number): Promise<string> {
    const response = await this.request('POST', `/${encodeURIComponent(meetingId)}/participants`, {
      custom_participant_id: participant.id,
      preset_name: participant.role === 'host' ? this.settings.hostPreset : this.settings.viewerPreset,
      name: participant.name,
      token: { expires_on: new Date(expiresAt).toISOString() },
    }, participantResponse);
    return response.data.token;
  }

  async closeMeeting(meetingId: string): Promise<void> {
    try {
      await this.request('PATCH', `/${encodeURIComponent(meetingId)}`, { status: 'INACTIVE' }, inactiveResponse);
    } catch (error) {
      if (!(error instanceof RealtimeKitHttpError && error.status === 404)) throw error;
    }
  }
}
