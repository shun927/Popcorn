import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { api, ApiError, errorMessage } from './api';
import type { Surface } from './api';

export function Frame({ children, top, room = false }: { children: ReactNode; top?: ReactNode; room?: boolean }) {
  const content = <>
    <header className="site-head">
      <div className="head-content">
        <a href="/" className="brand">Popcorn</a>
        {top}
      </div>
    </header>
    <main className="main-shell">{children}</main>
    {!room && <footer className="site-foot">
      <nav className="foot-content" aria-label="案内">
        <a href="/terms">利用規約</a>
        <a href="/privacy">プライバシーポリシー</a>
        <a href="/licenses">ライセンス</a>
      </nav>
    </footer>}
  </>;
  return room ? <div className="room-frame">{content}</div> : content;
}

/** Moves focus to the heading once, so screen readers announce a screen that replaced the room. */
export function FocusHeading({ children }: { children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return <h1 ref={heading} tabIndex={-1}>{children}</h1>;
}

export function RoomProblem({ message, children }: { message: string; children?: ReactNode }) {
  return <Frame><section className="narrow message-page">
    <FocusHeading>{message}</FocusHeading>
    {children}
    <a href="/" className="button secondary">ホームに戻る</a>
  </section></Frame>;
}

const expiryRetryDelays = [2000, 5000, 10000, 30000];

/**
 * Ends the room at its deadline only after the server confirms it. A participant whose clock runs
 * ahead would otherwise leave a room that is still open.
 */
export function useExpiry(id: string, surface: Surface, expiresAt: number | undefined, onExpire: () => void) {
  const expire = useRef(onExpire);
  useEffect(() => { expire.current = onExpire; }, [onExpire]);

  useEffect(() => {
    if (!expiresAt) return;
    let disposed = false;
    let attempt = 0;
    let timeout: number | undefined;

    function schedule(delay: number) {
      timeout = window.setTimeout(() => void check(), delay);
    }

    async function check() {
      try {
        await api(`/api/rooms/${id}/${surface}/access`);
      } catch (error) {
        if (disposed) return;
        if (error instanceof ApiError && (error.code === 'room_closed' || error.code === 'not_found')) {
          expire.current();
          return;
        }
      }
      if (disposed) return;
      // Still open (or unreachable): check again later instead of ending early.
      const remaining = (expiresAt ?? 0) - Date.now();
      const retry = expiryRetryDelays[Math.min(attempt++, expiryRetryDelays.length - 1)];
      schedule(Math.max(retry, remaining));
    }

    schedule(Math.max(0, expiresAt - Date.now()));
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
    };
  }, [id, surface, expiresAt]);
}

export function CommentForm({ id, surface, disabled, onRoomClosed, onPaused }: {
  id: string;
  surface: Surface;
  disabled?: boolean;
  onRoomClosed: () => void;
  onPaused?: () => void;
}) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean }>();
  const submissionId = useRef<string | undefined>(undefined);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!text.trim() || sending || disabled) return;
    setSending(true);
    setStatus(undefined);
    try {
      submissionId.current ??= typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : [...crypto.getRandomValues(new Uint8Array(16))].map((byte, index) => {
          if (index === 6) byte = (byte & 15) | 64;
          if (index === 8) byte = (byte & 63) | 128;
          return ([4, 6, 8, 10].includes(index) ? '-' : '') + byte.toString(16).padStart(2, '0');
        }).join('');
      await api(`/api/rooms/${id}/${surface}/comments`, {
        method: 'POST', body: { id: submissionId.current, text },
      });
      submissionId.current = undefined;
      setText('');
      setStatus({ text: 'コメントを送りました。' });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'room_closed') {
        onRoomClosed();
        return;
      }
      if (error instanceof ApiError && error.code === 'comments_paused' && onPaused) {
        onPaused();
      } else {
        setStatus({ text: errorMessage(error), error: true });
      }
    } finally {
      setSending(false);
    }
  }

  return <form className={`comment-form ${surface === 'post' ? 'post-form' : ''}`} aria-busy={sending} onSubmit={submit}>
    <label className={surface === 'view' ? 'sr-only' : undefined} htmlFor="comment-text">コメント</label>
    <textarea id="comment-text" placeholder="コメントを入力" rows={surface === 'post' ? 3 : 2} maxLength={240}
      value={text} readOnly={sending} onChange={event => {
        submissionId.current = undefined;
        setStatus(undefined);
        setText(event.target.value);
      }} />
    <div className="form-actions">
      <button type="submit" disabled={disabled || sending || !text.trim()}>{sending ? '送信中…' : 'コメントを送信'}</button>
      <span className={`field-status${status?.error ? ' is-error' : ''}`} role="status">{status?.text}</span>
    </div>
  </form>;
}
