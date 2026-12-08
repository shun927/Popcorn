import { useCallback, useEffect, useRef, useState } from 'react';
import type { RoomAccess } from '../shared/room';
import { accessRoom, ApiError, errorMessage } from './api';
import { CommentForm, Frame, RoomProblem, useExpiry } from './ui';

const pausedRefreshInterval = 15000;

export default function PostPage({ id }: { id: string }) {
  const [access, setAccess] = useState<RoomAccess>();
  const [closed, setClosed] = useState(false);
  const [problem, setProblem] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const pending = useRef<{ paused: boolean } | undefined>(undefined);
  const close = useCallback(() => {
    pending.current = undefined;
    setClosed(true);
  }, []);
  const pause = useCallback(() => {
    // A status request already in flight may predate the server's refusal to post.
    if (pending.current) pending.current.paused = true;
    setAccess(previous => previous && ({ ...previous, room: { ...previous.room, accepting: false } }));
  }, []);
  useExpiry(id, 'post', access?.room.expiresAt, close);

  const refresh = useCallback(async () => {
    if (pending.current) return;
    const request = { paused: false };
    pending.current = request;
    setRefreshing(true);
    try {
      const result = await accessRoom(id, 'post');
      if (pending.current !== request || request.paused) return;
      setAccess(result);
      setProblem('');
    } catch (error) {
      if (pending.current !== request) return;
      if (error instanceof ApiError && error.code === 'room_closed') close();
      else setProblem(errorMessage(error));
    } finally {
      if (pending.current === request) {
        pending.current = undefined;
        setRefreshing(false);
      }
    }
  }, [id, close]);

  useEffect(() => {
    if (closed) return;
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) refreshWhenVisible();
    };
    void refresh();
    document.addEventListener('visibilitychange', refreshWhenVisible);
    window.addEventListener('pageshow', restore);
    window.addEventListener('online', refreshWhenVisible);
    return () => {
      pending.current = undefined;
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      window.removeEventListener('pageshow', restore);
      window.removeEventListener('online', refreshWhenVisible);
    };
  }, [closed, refresh]);

  const paused = access?.room.accepting === false;

  // While paused, quietly re-check so the poster notices a reopening or an early close by the host.
  // refresh() already skips overlapping requests; hidden tabs wait for visibilitychange instead.
  useEffect(() => {
    if (closed || !paused) return;
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, pausedRefreshInterval);
    return () => window.clearInterval(interval);
  }, [closed, paused, refresh]);

  if (closed) return <RoomProblem message="このルームは終了しました。" />;

  const needsCheck = paused || Boolean(problem);
  const pausedMessage = paused ? 'コメントの受付は一時停止中です。' : '';
  const connectionMessage = access ? 'コメントを受け付けています。' : 'ルームに接続中…';
  let status = pausedMessage || connectionMessage;
  if (problem) {
    status = access ? `受付状況を確認できませんでした。 ${pausedMessage}`.trimEnd() : problem;
  }

  return <Frame>
    <section className="narrow poster">
      <h1>コメントを送る</h1>
      {access && <p className="room-caption muted">{access.room.title}</p>}
      <div className={needsCheck ? 'notice' : undefined}>
        <p role="status" className={access && !paused && !problem ? 'sr-only' : 'room-caption'}>
          {status}
        </p>
        {needsCheck && <div className="post-status-actions">
          <button type="button" className="secondary" aria-disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? '確認中…' : access ? '受付状況を確認' : '再試行'}
          </button>
          {!access && <a href="/">ホームに戻る</a>}
        </div>}
      </div>
      {access && <CommentForm id={id} surface="post" disabled={paused} onRoomClosed={close} onPaused={pause} />}
    </section>
  </Frame>;
}
