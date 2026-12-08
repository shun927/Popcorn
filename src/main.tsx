import { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { Home } from './home';
import { Frame } from './ui';
import './style.css';

const RoomPage = lazy(() => import('./room-page'));
const PostPage = lazy(() => import('./post-page'));
const LegalPage = lazy(() => import('./legal'));

const path = location.pathname;
const route = /^\/(room|post)\/([a-f\d-]{36})\/?$/i.exec(path);
const legal = /^\/(terms|privacy|licenses)\/?$/i.exec(path);
const page = route?.[1] === 'room' ? <RoomPage id={route[2]} />
  : route?.[1] === 'post' ? <PostPage id={route[2]} />
  : legal ? <LegalPage kind={legal[1].toLowerCase() as 'terms' | 'privacy' | 'licenses'} />
  : path === '/' ? <Home />
  : <Frame><section className="narrow message-page"><h1>ページが見つかりません</h1><a className="button secondary" href="/">ホームに戻る</a></section></Frame>;

createRoot(document.getElementById('root')!).render(
  <Suspense fallback={<Frame><p role="status" className="narrow">読み込み中…</p></Frame>}>{page}</Suspense>,
);
