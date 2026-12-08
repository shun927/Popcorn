import { afterEach, expect, it, vi } from 'vitest';
import { RealtimeKitAdmin } from '../server/realtimekit';

const endpoint = 'https://api.cloudflare.com/client/v4/accounts/test/realtime/kit/test/meetings';
const admin = new RealtimeKitAdmin({
  mode: 'realtimekit', endpoint, apiToken: 'test-only', hostPreset: 'host-test', viewerPreset: 'viewer-test',
});

afterEach(() => vi.unstubAllGlobals());

it('creates a meeting with recordings off, grants viewer access until expiry, and deactivates it', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ success: true, data: { id: 'meeting-id' } }))
    .mockResolvedValueOnce(Response.json({ success: true, data: { token: 'test-participant-token' } }))
    .mockResolvedValueOnce(Response.json({ success: true, data: { status: 'INACTIVE' } }));
  vi.stubGlobal('fetch', fetchMock);

  const meeting = await admin.createMeeting();
  const expiry = Date.parse('2026-12-01T12:00:00Z');
  expect(await admin.issueToken(meeting, { id: 'viewer-id', role: 'viewer', name: '参加者' }, expiry)).toBe('test-participant-token');
  await admin.closeMeeting(meeting);

  expect(fetchMock.mock.calls.map(([url, request]) => [url, request.method, JSON.parse(request.body)])).toEqual([
    [endpoint, 'POST', { title: 'Popcorn', record_on_start: false, transcribe_on_end: false, summarize_on_end: false }],
    [`${endpoint}/meeting-id/participants`, 'POST', {
      custom_participant_id: 'viewer-id', preset_name: 'viewer-test', name: '参加者', token: { expires_on: '2026-12-01T12:00:00.000Z' },
    }],
    [`${endpoint}/meeting-id`, 'PATCH', { status: 'INACTIVE' }],
  ]);
});

it('reports a failed closure when the provider still reports an active meeting', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ success: true, data: { status: 'ACTIVE' } })));
  await expect(admin.closeMeeting('meeting-id')).rejects.toThrow();
});

it('treats a missing meeting as already closed without swallowing other HTTP errors', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 403 })));
  await expect(admin.closeMeeting('meeting-id')).resolves.toBeUndefined();
  await expect(admin.closeMeeting('meeting-id')).rejects.toMatchObject({ status: 403 });
});
