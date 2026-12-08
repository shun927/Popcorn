import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import QRCode from 'qrcode';
import type { RoomAccess } from '../shared/room';
import { accessRoom, api, ApiError, errorMessage, inviteUrl } from './api';
import { CommentForm, Frame, RoomProblem, useExpiry } from './ui';
import { useLiveRoom } from './use-live-room';

const MediaPanel = lazy(() => import('./media-panel'));
const timeFormat = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit' });
const commentWidths = { min: 16, standard: 20, wide: 24, max: 26 };

function CommentDivider({ width, onResize }: {
  width: number;
  onResize: (width: number) => void;
}) {
  const drag = useRef<{ pointerId: number; x: number; width: number; rem: number; moved: boolean } | undefined>(undefined);
  const resize = (value: number) => onResize(Math.min(commentWidths.max, Math.max(commentWidths.min, value)));
  const togglePreset = () => resize(width < commentWidths.wide ? commentWidths.wide : commentWidths.standard);

  return <><div className="comment-divider" role="separator" tabIndex={0} aria-label="コメント欄の幅"
    aria-orientation="vertical" aria-controls="room-comments" aria-describedby="comment-divider-help"
    aria-valuemin={commentWidths.min} aria-valuemax={commentWidths.max} aria-valuenow={width}
    aria-valuetext={`${width}rem`}
    title="ドラッグで幅を調整。クリックまたはEnterで標準と広めを切り替え"
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return;
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { pointerId: event.pointerId, x: event.clientX, width, rem, moved: false };
    }}
    onPointerMove={event => {
      const movement = drag.current;
      if (movement?.pointerId !== event.pointerId) return;
      const distance = movement.x - event.clientX;
      if (Math.abs(distance) >= 4) movement.moved = true;
      if (movement.moved) resize(movement.width + Math.round(distance / movement.rem * 4) / 4);
    }}
    onPointerUp={event => {
      const movement = drag.current;
      if (movement?.pointerId !== event.pointerId) return;
      drag.current = undefined;
      if (!movement.moved) togglePreset();
    }}
    onLostPointerCapture={() => { drag.current = undefined; }}
    onKeyDown={event => {
      switch (event.key) {
        case 'ArrowLeft': resize(width + 1); break;
        case 'ArrowRight': resize(width - 1); break;
        case 'Home': resize(commentWidths.min); break;
        case 'End': resize(commentWidths.max); break;
        case 'Enter': togglePreset(); break;
        default: return;
      }
      event.preventDefault();
    }} />
    <span id="comment-divider-help" hidden>
      左右の矢印キーで幅を調整します。HomeとEndで最小と最大、Enterで標準と広めを切り替えます。
    </span>
  </>;
}

function InviteDialog({ id, invites }: { id: string; invites: NonNullable<RoomAccess['invites']> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const viewerLink = useRef<HTMLInputElement>(null);
  const posterLink = useRef<HTMLInputElement>(null);
  const copyAttempt = useRef(0);
  const [qr, setQr] = useState<string>();
  const [qrFailed, setQrFailed] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean }>();
  const hostname = location.hostname.replace(/\.$/, '');
  const loopback = hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.startsWith('127.') || hostname === '[::1]';
  const shareOrigin = loopback ? import.meta.env.POPCORN_REHEARSAL_ORIGIN || undefined : location.origin;
  const viewerUrl = inviteUrl(id, 'view', invites.viewer, shareOrigin);
  const posterUrl = inviteUrl(id, 'post', invites.poster, shareOrigin);
  const posterLabel = shareOrigin ? 'スマホ投稿リンク' : 'このPC用の投稿リンク';
  const posterHost = new URL(posterUrl).hostname;
  const tailnet = posterHost.endsWith('.ts.net');
  const localNetwork = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)\d/.test(posterHost);
  const scanHint = tailnet ? 'スマホを同じTailscaleネットワークにつないでから、カメラで読み取ってください。'
    : localNetwork ? 'スマホをこのPCと同じWi-Fiにつないでから、カメラで読み取ってください。'
    : 'スマホのカメラで読み取ると、投稿画面が開きます。';

  async function open() {
    copyAttempt.current++;
    setStatus(undefined);
    dialog.current?.showModal();
    if (!shareOrigin || qr) return;
    setQrFailed(false);
    try {
      setQr(await QRCode.toDataURL(posterUrl, { width: 232, margin: 4 }));
    } catch {
      setQrFailed(true);
    }
  }

  async function copy(field: HTMLInputElement | null, label: string) {
    if (!field) return;
    const attempt = ++copyAttempt.current;
    const focused = document.activeElement;
    const isCurrent = () => dialog.current?.open && copyAttempt.current === attempt;
    setStatus(undefined);
    try {
      await navigator.clipboard.writeText(field.value);
      if (isCurrent()) setStatus({ text: `${label}をコピーしました。` });
    } catch {
      if (!isCurrent()) return;
      if (document.activeElement === focused) {
        field.focus();
        field.select();
      }
      setStatus({ text: `自動コピーに失敗しました。${label}の欄からコピーしてください。`, error: true });
    }
  }

  return <>
    <button type="button" className="secondary" aria-haspopup="dialog" onClick={() => void open()}>招待リンク・QR</button>
    <dialog ref={dialog} className="invite-dialog" aria-labelledby="invite-title">
      <div className="dialog-heading">
        <h2 id="invite-title">参加者を招待</h2>
        <button type="button" className="quiet" onClick={() => dialog.current?.close()}>閉じる</button>
      </div>
      {shareOrigin ? <div className="invite-code">
        {qr ? <img src={qr} width={192} height={192} alt="スマホ投稿ページのQRコード" />
          : <p role="status">{qrFailed ? 'QRコードを表示できません。投稿リンクを使ってください。' : 'QRコードを準備中…'}</p>}
        <p>{scanHint}</p>
      </div> : <p className="muted local-invite-hint">このPCだけで開けるルームです。スマホから投稿するには、別端末から開けるアドレスで試用版を起動してください。</p>}
      <div className="invite-links">
        <label htmlFor="view-invite">PC参加リンク</label>
        <div className="copy-field"><input ref={viewerLink} id="view-invite" value={viewerUrl} readOnly onFocus={e => e.currentTarget.select()} />
          <button type="button" className="secondary" aria-label="PC参加リンクをコピー" onClick={() => void copy(viewerLink.current, 'PC参加リンク')}>コピー</button></div>
        <label htmlFor="post-invite">{posterLabel}</label>
        <div className="copy-field"><input ref={posterLink} id="post-invite" value={posterUrl} readOnly onFocus={e => e.currentTarget.select()} />
          <button type="button" className="secondary" aria-label={`${posterLabel}をコピー`} onClick={() => void copy(posterLink.current, posterLabel)}>コピー</button></div>
        <p className={`field-status${status?.error ? ' is-error' : ''}`} role="status">{status?.text}</p>
      </div>
    </dialog>
  </>;
}

function ActiveRoom({ id, access }: { id: string; access: RoomAccess }) {
  const [closed, setClosed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [commentsOpen, setCommentsOpen] = useState(true);
  const [commentWidth, setCommentWidth] = useState(commentWidths.standard);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenError, setFullscreenError] = useState('');
  const onClosed = useCallback(() => setClosed(true), []);
  useExpiry(id, 'view', access.room.expiresAt, onClosed);
  const live = useLiveRoom(id, access.room, onClosed);
  const commentsList = useRef<HTMLDivElement>(null);
  const followComments = useRef(true);
  const player = useRef<HTMLElement>(null);
  const closeDialog = useRef<HTMLDialogElement>(null);
  const host = access.role === 'host';

  const followLatest = useCallback(() => {
    const list = commentsList.current;
    if (list?.clientHeight && followComments.current) list.scrollTop = list.scrollHeight;
  }, []);

  useLayoutEffect(followLatest, [commentsOpen, live.comments, followLatest]);

  useEffect(() => {
    const list = commentsList.current;
    if (!list) return;
    const observer = new ResizeObserver(followLatest);
    observer.observe(list);
    return () => observer.disconnect();
  }, [closed, followLatest]);

  useEffect(() => {
    function syncFullscreen() {
      setFullscreen(document.fullscreenElement !== null && document.fullscreenElement === player.current);
    }
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);

  async function toggleFullscreen() {
    const area = player.current;
    if (!area) return;
    setFullscreenError('');
    try {
      if (document.fullscreenElement === area) await document.exitFullscreen();
      else await area.requestFullscreen();
    } catch {
      setFullscreenError('このブラウザーでは全画面に切り替えられませんでした。');
    }
  }

  async function policy() {
    setBusy(true);
    setStatus('');
    try {
      const result = await api<{ accepting: boolean }>(`/api/rooms/${id}/policy`, {
        method: 'PUT', body: { accepting: !live.room.accepting },
      });
      live.applyPolicy(result.accepting);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'room_closed') onClosed();
      else setStatus(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function finish() {
    setBusy(true);
    setStatus('');
    try {
      const { mediaEnded } = await api<{ mediaEnded: boolean }>(`/api/rooms/${id}/close`, { method: 'POST' });
      if (!mediaEnded) setStatus('映像・音声サービスの終了処理を再試行しています。');
      onClosed();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'room_closed') onClosed();
      else setStatus(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  if (closed) return <RoomProblem message="ルームは終了しました">
    {status && <p role="status">{status}</p>}
  </RoomProblem>;

  const fullscreenLabel = fullscreen ? '全画面を終了' : '全画面';
  const fullscreenControl = document.fullscreenEnabled && <button type="button" className="player-fullscreen"
    aria-label={fullscreenLabel} title={fullscreenLabel} onClick={() => void toggleFullscreen()}>
    <span className="fullscreen-icon" aria-hidden="true"><span /><span /><span /><span /></span>
  </button>;

  return <Frame room top={<div className="room-heading">
    <div className="room-details">
      <h1 title={live.room.title}>{live.room.title}</h1>
      <p className="room-meta"><span>{host ? 'ホスト' : '参加者'}</span>
        <span>終了予定 <time dateTime={new Date(live.room.expiresAt).toISOString()}>{timeFormat.format(live.room.expiresAt)}</time></span>
      </p>
    </div>
    <div className="room-heading-actions">
      <button type="button" className="quiet comment-toggle" aria-controls="room-comments"
        aria-expanded={commentsOpen} title={commentsOpen ? 'コメント欄を閉じる' : 'コメント欄を開く'}
        onClick={() => setCommentsOpen(open => !open)}>コメント</button>
      {access.invites && <InviteDialog id={id} invites={access.invites} />}
    </div>
  </div>}>
    <div className="room-workspace">
      <div className="room-grid" data-comments-open={commentsOpen} style={{ '--comments-width': `${commentWidth}rem` } as CSSProperties}>
        <section className="media" aria-label="映像・音声" ref={player}>
          {access.media === 'local' ? <>
            <div className="stage"><div className="stage-placeholder">
              <span className="screen-icon" aria-hidden="true" />
              <p>映像・音声は未設定です</p>
              <p className="stage-detail">このルームではコメントを試せます。</p>
            </div></div>
            {fullscreenControl && <div className="media-controls">{fullscreenControl}</div>}
          </> : <Suspense fallback={<>
            <div className="stage">映像・音声を準備しています…</div>
            {fullscreenControl && <div className="media-controls">{fullscreenControl}</div>}
          </>}>
            <MediaPanel id={id} host={host} onRoomClosed={onClosed} fullscreenControl={fullscreenControl} />
          </Suspense>}
          <p className="view-error field-status is-error" role="status">{fullscreenError}</p>
        </section>
        {commentsOpen && <CommentDivider width={commentWidth} onResize={setCommentWidth} />}
        <section className="comments" id="room-comments" aria-labelledby="comments-title" hidden={!commentsOpen}>
          <div className="comments-heading">
            <div>
              <h2 id="comments-title">コメント</h2>
              <span className={`connection${live.connected && live.room.accepting ? ' online' : ''}`} role="status">
                {!live.room.accepting ? '受付停止中' : live.connected ? 'コメント接続済み' : 'コメントに接続中'}
              </span>
            </div>
          </div>
          <div ref={commentsList} className="comment-list" role="log" aria-label="コメント履歴"
            aria-relevant="additions" aria-atomic="false" tabIndex={0} onScroll={event => {
            const list = event.currentTarget;
            followComments.current = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
          }}>
            {live.comments.length === 0 && <p className="muted empty-comments">まだコメントがありません。</p>}
            {live.comments.map(comment => <article key={comment.id} className="comment">
              <div><strong>{comment.author}</strong><time dateTime={new Date(comment.createdAt).toISOString()}>{timeFormat.format(comment.createdAt)}</time></div>
              <p>{comment.text}</p>
            </article>)}
          </div>
          <CommentForm id={id} surface="view" disabled={!live.room.accepting} onRoomClosed={onClosed} />
        </section>
      </div>
      {host && <section className="room-manage" aria-label="ホスト操作">
        <button type="button" className="quiet" disabled={busy} onClick={() => void policy()}>
          {live.room.accepting ? 'コメント受付を停止' : 'コメント受付を再開'}
        </button>
        <button type="button" className="quiet danger-text" aria-haspopup="dialog" disabled={busy} onClick={() => {
          setStatus('');
          closeDialog.current?.showModal();
        }}>ルームを終了</button>
        {status && <span className="field-status is-error" role="status">{status}</span>}
        <dialog ref={closeDialog} className="end-dialog" aria-labelledby="end-title" aria-describedby="end-description" onCancel={event => {
          if (busy) event.preventDefault();
        }}>
          <h2 id="end-title">ルームを終了しますか？</h2>
          <p id="end-description" className="muted">全員の接続が切れ、コメント履歴が削除されます。</p>
          <div className="dialog-actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => closeDialog.current?.close()}>キャンセル</button>
            <button type="button" className="danger" disabled={busy} onClick={() => void finish()}>{busy ? '終了中…' : '全員のルームを終了'}</button>
          </div>
          <p className="field-status is-error" role="status">{status}</p>
        </dialog>
      </section>}
    </div>
  </Frame>;
}

export default function RoomPage({ id }: { id: string }) {
  const [access, setAccess] = useState<RoomAccess>();
  const [problem, setProblem] = useState('');
  useEffect(() => {
    let active = true;
    void accessRoom(id, 'view').then(result => {
      if (active) setAccess(result);
    }).catch(error => {
      if (active) setProblem(errorMessage(error));
    });
    return () => { active = false; };
  }, [id]);
  if (problem) return <RoomProblem message={problem} />;
  if (!access) return <Frame><p className="narrow" role="status">ルームに接続中…</p></Frame>;
  return <ActiveRoom id={id} access={access} />;
}
