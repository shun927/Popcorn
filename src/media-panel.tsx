import RealtimeKitClient from '@cloudflare/realtimekit';
import type { MediaConnectionUpdate, SocketConnectionState } from '@cloudflare/realtimekit';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, ApiError, errorMessage } from './api';

async function leaveMeeting(meeting: RealtimeKitClient): Promise<void> {
  try {
    await meeting.leave();
  } catch (error) {
    // The browser can end capture just before leave performs its own screen-share cleanup.
    if (!(error instanceof Error) || !error.message.includes('disableScreenShare')) throw error;
    await new Promise(resolve => window.setTimeout(resolve, 1000));
    await meeting.leave();
  }
}

type TransportStates = Partial<Record<MediaConnectionUpdate['transport'], MediaConnectionUpdate['state']>>;

// Transport states that mean media is interrupted. 'new' and 'connecting' are normal before any
// track flows (a viewer never opens a send transport), so they do not count as a disconnection.
const interruptedTransport = new Set<MediaConnectionUpdate['state']>(['reconnecting', 'disconnected', 'failed']);

function StagePlaceholder({ children }: { children: string }) {
  return <div className="stage-placeholder"><span className="screen-icon" aria-hidden="true" />{children}</div>;
}

function RemoteAudio({ track, onBlocked }: { track: MediaStreamTrack; onBlocked: () => void }) {
  const audio = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const player = audio.current;
    if (!player) return;
    let attached = true;
    player.srcObject = new MediaStream([track]);
    void player.play().catch(() => { if (attached) onBlocked(); });
    return () => {
      attached = false;
      player.srcObject = null;
    };
  }, [track, onBlocked]);
  return <audio ref={audio} autoPlay />;
}

export default function MediaPanel({ id, host, onRoomClosed, fullscreenControl }: {
  id: string;
  host: boolean;
  onRoomClosed: () => void;
  fullscreenControl: ReactNode;
}) {
  const [meeting, setMeeting] = useState<RealtimeKitClient>();
  const [track, setTrack] = useState<MediaStreamTrack>();
  const [mic, setMic] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [connected, setConnected] = useState(false);
  const [audioTracks, setAudioTracks] = useState<MediaStreamTrack[]>([]);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');
  const video = useRef<HTMLVideoElement>(null);
  const audioPlayers = useRef<HTMLDivElement>(null);
  const joined = useRef<RealtimeKitClient | undefined>(undefined);
  const activeOperation = useRef<Promise<void> | undefined>(undefined);
  const disposed = useRef(false);
  const autoplayBlocked = useCallback(() => setAudioBlocked(true), []);

  useEffect(() => {
    disposed.current = false;
    return () => {
      disposed.current = true;
      const client = joined.current;
      joined.current = undefined;
      if (client) {
        void Promise.resolve(activeOperation.current).then(() => leaveMeeting(client)).catch(() => {
          console.warn('Popcorn: media leave did not finish');
        });
      }
    };
  }, []);

  useEffect(() => {
    if (!meeting) return;
    const participants = meeting.participants.joined;
    let socket: SocketConnectionState['state'] = meeting.meta.socketState?.state ?? 'connected';
    const transports: TransportStates = {
      send: meeting.meta.mediaState?.send?.state,
      recv: meeting.meta.mediaState?.recv?.state,
    };
    function socketUpdate(state: SocketConnectionState) {
      socket = state.state;
      sync();
    }
    function mediaUpdate(update: MediaConnectionUpdate) {
      transports[update.transport] = update.state;
      sync();
    }
    function sync() {
      if (!meeting) return;
      const self = meeting.self;
      const peers = participants.toArray();
      const remote = peers.find(person => person.screenShareEnabled && person.screenShareTracks?.video);
      setTrack(self.screenShareEnabled ? self.screenShareTracks.video : remote?.screenShareTracks.video);
      setAudioTracks(peers.flatMap(person => person.audioEnabled && person.audioTrack ? [person.audioTrack] : []));
      setMic(self.audioEnabled);
      setSharing(self.screenShareEnabled);
      const mediaInterrupted = Object.values(transports).some(state => state && interruptedTransport.has(state));
      setConnected(self.roomJoined && socket === 'connected' && !mediaInterrupted);
    }
    function left() {
      if (joined.current === meeting) joined.current = undefined;
      setTrack(undefined);
      setAudioTracks([]);
      setMeeting(undefined);
      setConnected(false);
      setAudioBlocked(false);
      setStatus('映像・音声の接続が終了しました。');
    }
    meeting.self.on('screenShareUpdate', sync);
    meeting.self.on('audioUpdate', sync);
    meeting.self.on('roomLeft', left);
    meeting.self.on('roomJoined', sync);
    meeting.meta.on('socketConnectionUpdate', socketUpdate);
    meeting.meta.on('mediaConnectionUpdate', mediaUpdate);
    participants.on('screenShareUpdate', sync);
    participants.on('audioUpdate', sync);
    participants.on('participantJoined', sync);
    participants.on('participantLeft', sync);
    sync();
    return () => {
      meeting.self.off('screenShareUpdate', sync);
      meeting.self.off('audioUpdate', sync);
      meeting.self.off('roomLeft', left);
      meeting.self.off('roomJoined', sync);
      meeting.meta.off('socketConnectionUpdate', socketUpdate);
      meeting.meta.off('mediaConnectionUpdate', mediaUpdate);
      participants.off('screenShareUpdate', sync);
      participants.off('audioUpdate', sync);
      participants.off('participantJoined', sync);
      participants.off('participantLeft', sync);
    };
  }, [meeting]);

  useEffect(() => {
    const player = video.current;
    if (!player || !track) return;
    player.srcObject = new MediaStream([track]);
    // Muted video may autoplay, but an explicit play() recovers players that stalled on a track swap.
    void player.play().catch(() => undefined);
    return () => { player.srcObject = null; };
  }, [track]);

  useEffect(() => {
    // Nothing is left to unblock once every remote audio track is gone.
    if (audioTracks.length === 0) setAudioBlocked(false);
  }, [audioTracks]);

  function perform(action: () => Promise<void>, onError: (error: unknown) => string) {
    if (activeOperation.current) return;
    setStatus('');
    setPending(true);
    // Start SDK screen capture in the click handler, while the browser gesture is active.
    const operation = action().catch(error => {
      if (!disposed.current) setStatus(onError(error));
    }).finally(() => {
      activeOperation.current = undefined;
      if (!disposed.current) setPending(false);
    });
    activeOperation.current = operation;
  }

  async function connect() {
    const { token } = await api<{ token: string }>(`/api/rooms/${id}/media`, { method: 'POST' });
    if (disposed.current) return;
    const client = await RealtimeKitClient.init({ authToken: token, defaults: { audio: false, video: false } });
    try {
      if (!disposed.current) await client.join();
      if (disposed.current) {
        await leaveMeeting(client);
        return;
      }
      if (!client.self.roomJoined) throw new Error('The participant did not enter the media room');
      joined.current = client;
      setMeeting(client);
    } catch (error) {
      await leaveMeeting(client).catch(() => undefined);
      throw error;
    }
  }

  function connectionError(error: unknown) {
    if (error instanceof ApiError && error.code === 'room_closed') onRoomClosed();
    return error instanceof ApiError ? errorMessage(error) : '映像・音声に接続できませんでした。';
  }

  return <>
    <div ref={audioPlayers} className="media-audio">
      {audioTracks.map(track => <RemoteAudio key={track.id} track={track} onBlocked={autoplayBlocked} />)}
    </div>
    <div className="stage">
      {track ? <video ref={video} autoPlay muted playsInline aria-label="共有映像" />
        : <StagePlaceholder>{meeting ? '画面共有を待っています' : '映像・音声に接続してください'}</StagePlaceholder>}
    </div>
    <div className="media-controls">
      <div className="media-actions">
        {!meeting ? <button type="button" disabled={pending} onClick={() => perform(connect, connectionError)}>
          {pending ? '接続中…' : '映像・音声に接続'}
        </button> : <>
          <button type="button" className="secondary" disabled={pending || !connected} aria-pressed={mic}
            onClick={() => perform(() => mic ? meeting.self.disableAudio() : meeting.self.enableAudio(), () => 'マイクの権限や設定を確認してください。')}>
            マイク {mic ? 'オン' : 'オフ'}
          </button>
          {host && <button type="button" disabled={pending || !connected} aria-pressed={sharing}
            onClick={() => perform(() => sharing ? meeting.self.disableScreenShare() : meeting.self.enableScreenShare(),
              () => '画面共有を開始または停止できませんでした。ブラウザの共有状態を確認してください。')}>
            {sharing ? '画面共有を停止' : '画面を共有'}
          </button>}
          {audioBlocked && audioTracks.length > 0 && <button type="button" className="secondary" disabled={pending || !connected} onClick={() => perform(async () => {
            const players = Array.from(audioPlayers.current?.querySelectorAll('audio') ?? []);
            await Promise.all(players.map(player => player.play()));
            setAudioBlocked(false);
          }, () => 'ブラウザの音声再生設定を確認してください。')}>音声を再生</button>}
        </>}
      </div>
      {fullscreenControl}
      {meeting && !connected && <p className="media-status field-status" role="status">映像・音声に再接続中…</p>}
      {status && <p className="media-status field-status" role="status">{status}</p>}
    </div>
  </>;
}
