import { useState } from 'react';
import type { FormEvent } from 'react';
import { api, errorMessage } from './api';
import { Frame } from './ui';

export function Home() {
  const [title, setTitle] = useState('');
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');

  async function create(event: FormEvent) {
    event.preventDefault();
    if (pending || !title.trim()) return;
    setPending(true);
    setStatus('');
    try {
      const { id } = await api<{ id: string }>('/api/rooms', { method: 'POST', body: { title } });
      location.assign(`/room/${id}`);
    } catch (error) {
      setStatus(errorMessage(error));
      setPending(false);
    }
  }

  return <Frame>
    <section className="home-create narrow" aria-labelledby="create-title">
      <h1 id="create-title">ルームを作成</h1>
      <p className="intro muted">画面を共有しながら、スマホからコメントを受け取れます。</p>
      <form aria-busy={pending} onSubmit={create}>
        <label htmlFor="room-title">ルーム名</label>
        <input id="room-title" placeholder="例：金曜の発表会" maxLength={80} required
          value={title} disabled={pending} onChange={event => setTitle(event.target.value)} />
        <button type="submit" disabled={pending || !title.trim()}>{pending ? '作成中…' : 'ルームを作成'}</button>
        {status && <p className="field-status is-error" role="alert">{status}</p>}
      </form>
      <p className="home-help muted">参加する方は、ホストから届いた招待リンクを開いてください。</p>
    </section>
  </Frame>;
}
