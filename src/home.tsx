import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { PauseReason, PublicConfig } from '../shared/room';
import { api, ApiError, errorMessage } from './api';
import { TurnstileWidget } from './turnstile';
import { Frame } from './ui';

const pauseMessages: Record<PauseReason, string> = {
  service_paused: '現在、新しいルームの作成を一時停止しています。',
  quota_exceeded: '本日の利用枠または同時開催数の上限に達しています。時間をおいてお試しください。',
  media_unavailable: '映像・音声サービスの設定が完了していないため、ルームを作成できません。',
  gate_unconfigured: '公開環境の作成保護設定（ホストパスコードまたはTurnstile）が未構成です。',
};

export function Home() {
  const [config, setConfig] = useState<PublicConfig>();
  const [configError, setConfigError] = useState(false);
  const [title, setTitle] = useState('');
  const [passcode, setPasscode] = useState('');
  const [showPasscode, setShowPasscode] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileReset, setTurnstileReset] = useState(0);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');
  const [invalidField, setInvalidField] = useState<'title' | 'passcode' | null>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const passcodeInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    void api<PublicConfig>('/api/config').then(result => {
      if (active) setConfig(result);
    }).catch(() => {
      if (active) setConfigError(true);
    });
    return () => { active = false; };
  }, []);

  const handleTurnstileError = useCallback(() => {
    setStatus('ボット確認を読み込めませんでした。ページを再読み込みしてお試しください。');
  }, []);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    if (!title.trim()) {
      setInvalidField('title');
      setStatus('ルーム名を入力してください。');
      titleInput.current?.focus();
      return;
    }
    if (config?.passcodeRequired && !passcode.trim()) {
      setInvalidField('passcode');
      setStatus('ホストパスコードを入力してください。');
      passcodeInput.current?.focus();
      return;
    }
    if (config?.turnstileSiteKey && !turnstileToken) {
      setStatus('ボット確認の完了を待ってから作成してください。');
      return;
    }

    setPending(true);
    setStatus('');
    setInvalidField(null);
    try {
      const payload: { title: string; passcode?: string; turnstileToken?: string } = { title };
      if (config?.passcodeRequired) payload.passcode = passcode;
      if (config?.turnstileSiteKey) payload.turnstileToken = turnstileToken;
      const { id } = await api<{ id: string }>('/api/rooms', { method: 'POST', body: payload });
      location.assign(`/room/${id}`);
    } catch (error) {
      if (error instanceof ApiError && (error.code === 'passcode_required' || error.code === 'passcode_invalid')) {
        setInvalidField('passcode');
        passcodeInput.current?.focus();
      }
      if (config?.turnstileSiteKey) {
        setTurnstileToken('');
        setTurnstileReset(count => count + 1);
      }
      setStatus(errorMessage(error));
      setPending(false);
    }
  }

  const unavailable = config !== undefined && !config.acceptingRooms;

  return <Frame>
    <section className="home-create narrow" aria-labelledby="create-title">
      <h1 id="create-title">ルームを作成</h1>
      <p className="intro muted">画面を共有しながら、スマホからコメントを受け取れます。</p>
      {unavailable && config.pauseReason && <div className="notice" role="status">
        <p>{pauseMessages[config.pauseReason]}</p>
      </div>}
      {configError && <p className="field-status is-error home-config-note" role="status">
        利用状況の取得に失敗しました。作成時に最新の状態で確認します。
      </p>}
      <form aria-busy={pending} onSubmit={create} noValidate>
        <div className="form-field">
          <label htmlFor="room-title">ルーム名</label>
          <input ref={titleInput} id="room-title" name="title" placeholder="例：金曜の発表会" maxLength={80} required
            value={title} disabled={pending || unavailable}
            aria-invalid={invalidField === 'title'}
            aria-describedby={invalidField === 'title' && status ? 'create-status' : undefined}
            onChange={event => {
              setTitle(event.target.value);
              if (invalidField === 'title') setInvalidField(null);
            }} />
        </div>
        {config?.passcodeRequired && <div className="form-field">
          <label htmlFor="host-passcode">ホストパスコード</label>
          <div className="passcode-field">
            <input ref={passcodeInput} id="host-passcode" name="passcode"
              type={showPasscode ? 'text' : 'password'} autoComplete="current-password"
              autoCorrect="off" autoCapitalize="none" spellCheck={false} maxLength={128} required
              value={passcode} disabled={pending || unavailable}
              aria-invalid={invalidField === 'passcode'}
              aria-describedby={invalidField === 'passcode' && status ? 'create-status' : undefined}
              onChange={event => {
                setPasscode(event.target.value);
                if (invalidField === 'passcode') setInvalidField(null);
              }} />
            <button type="button" className="secondary" aria-pressed={showPasscode}
              disabled={pending || unavailable} onClick={() => setShowPasscode(shown => !shown)}>
              {showPasscode ? '隠す' : '表示'}
            </button>
          </div>
        </div>}
        {config?.turnstileSiteKey && !unavailable && <TurnstileWidget
          siteKey={config.turnstileSiteKey} action="create_room" resetKey={turnstileReset}
          onToken={setTurnstileToken} onLoadError={handleTurnstileError} />}
        <button type="submit" disabled={pending || unavailable}>
          {pending ? '作成中…' : 'ルームを作成'}
        </button>
        {status && <p id="create-status" className="field-status is-error" role="alert">{status}</p>}
      </form>
      {config && <p className="home-limits muted">
        1ルーム最大 {config.limits.durationMinutes} 分・PC参加 {config.limits.maxViewers} 件（ホスト含む）・QR投稿 {config.limits.maxPosters} 件まで。
      </p>}
      <p className="home-help muted">
        ルーム作成をもって <a href="/terms">利用規約</a> と <a href="/privacy">プライバシーポリシー</a> に同意したものとみなします。参加する方は、ホストから届いた招待リンクを開いてください。
      </p>
    </section>
  </Frame>;
}
