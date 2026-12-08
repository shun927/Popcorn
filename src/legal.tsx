import { useEffect, useState } from 'react';
import type { PublicConfig } from '../shared/room';
import { api } from './api';
import { FocusHeading, Frame } from './ui';

export type LegalKind = 'terms' | 'privacy' | 'licenses';

const licenses = [
  { name: 'React / React DOM', license: 'MIT License' },
  { name: 'Hono', license: 'MIT License' },
  { name: 'Zod', license: 'MIT License' },
  { name: 'qrcode', license: 'MIT License' },
  { name: '@cloudflare/realtimekit', license: 'Cloudflare Terms / SDK License' },
];

export default function LegalPage({ kind }: { kind: LegalKind }) {
  const [reportUrl, setReportUrl] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    if (kind === 'licenses') return;
    void api<PublicConfig>('/api/config').then(config => {
      if (active) setReportUrl(config.reportUrl);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [kind]);

  if (kind === 'terms') {
    return <Frame>
      <article className="legal-page">
        <FocusHeading>利用規約</FocusHeading>
        <p className="muted legal-note">公開前ドラフト：正式公開前に運営者名・連絡先を確定して適用します。</p>
        <h2>1. 本サービスの概要</h2>
        <p>Popcorn は、小規模な発表会やデモ会で共有映像を視聴しながら、スマートフォンやPCからコメントを送るためのWebアプリです。</p>
        <h2>2. 禁止事項</h2>
        <ul>
          <li>第三者の著作権・商標権・プライバシーその他の権利を侵害する映像・音声・コメントの配信および投稿</li>
          <li>法令または公序良俗に反する行為、他者への誹謗中傷や迷惑行為</li>
          <li>自動化ツール等によるルームの大量作成、無料利用枠の占有、本サービスの運営を妨害する行為</li>
          <li>招待URLやセッション情報の不正取得・権限外アクセスを試みる行為</li>
        </ul>
        <h2>3. 利用上限と停止</h2>
        <p>無料運用枠の範囲内で安定提供するため、1ルームあたりの開催時間・参加上限・日次および月次の全体利用枠を設けています。上限到達時、または不正利用・障害が確認された場合、運営者は予告なく新規ルーム作成を停止し、開催中のルームを終了できるものとします。</p>
        <h2>4. 免責事項</h2>
        <p>本サービスは現状有姿で提供されます。通信状況や外部基盤の障害、利用上限到達による中断等によって生じた損害について、運営者は責任を負いません。</p>
        <h2>5. 違反報告・お問い合わせ</h2>
        <p>{reportUrl
          ? <>権利侵害や不正利用の報告は <a href={reportUrl} rel="noopener noreferrer" target="_blank">違反報告窓口</a> からご連絡ください。</>
          : '違反報告窓口のURLは公開設定（REPORT_URL）で設定されます。'}</p>
        <p className="legal-back"><a className="button secondary" href="/">ホームに戻る</a></p>
      </article>
    </Frame>;
  }

  if (kind === 'privacy') {
    return <Frame>
      <article className="legal-page">
        <FocusHeading>プライバシーポリシー</FocusHeading>
        <p className="muted legal-note">公開前ドラフト：正式公開前に運営者名・連絡先を確定して適用します。</p>
        <h2>1. 取得する情報</h2>
        <ul>
          <li>ルーム名、コメント本文、一時的なセッション識別子（本名・メールアドレスの登録は不要です）</li>
          <li>悪用防止・作成回数制限のための日次ハッシュ化IPアドレス（生のIPアドレスは永続保存しません）</li>
          <li>ボット対策（Cloudflare Turnstile）および映像・音声通信（Cloudflare RealtimeKit）に必要な技術情報</li>
        </ul>
        <h2>2. 利用目的</h2>
        <p>ルームの運営・コメント配信・映像音声通話の提供、不正利用・ボット対策、利用上限管理および障害対応のために利用します。</p>
        <h2>3. データの保持と削除</h2>
        <ul>
          <li>Popcorn が保持するコメント履歴・招待トークン・ゲストセッションは、ルーム終了時または期限切れ時に削除・失効します。</li>
          <li>利用枠管理のための集計記録（予約・実績分数、日次ハッシュ）は上限管理のため最大62日間保持した後、自動削除します。</li>
          <li>初期版では録画・録音・文字起こしは無効にしています。</li>
        </ul>
        <h2>4. 外部サービスの利用</h2>
        <p>本サービスは Cloudflare Workers / Durable Objects / RealtimeKit / Turnstile を利用しています。Cloudflare RealtimeKit の会議・参加者メタデータは提供元の仕様上保持される場合があり、通話分析データは最大6か月保持されます。詳細は Cloudflare のプライバシーおよびデータ保持に関する公式ドキュメントをご確認ください。</p>
        <h2>5. お問い合わせ</h2>
        <p>{reportUrl
          ? <>個人情報の取扱いに関するお問い合わせは <a href={reportUrl} rel="noopener noreferrer" target="_blank">お問い合わせ窓口</a> からご連絡ください。</>
          : 'お問い合わせ窓口のURLは公開設定（REPORT_URL）で設定されます。'}</p>
        <p className="legal-back"><a className="button secondary" href="/">ホームに戻る</a></p>
      </article>
    </Frame>;
  }

  return <Frame>
    <article className="legal-page">
      <FocusHeading>OSS ライセンス</FocusHeading>
      <p>Popcorn は以下のオープンソースソフトウェアおよび SDK を利用しています。</p>
      <ul>
        {licenses.map(item => <li key={item.name}><strong>{item.name}</strong> — {item.license}</li>)}
      </ul>
      <p className="legal-back"><a className="button secondary" href="/">ホームに戻る</a></p>
    </article>
  </Frame>;
}
