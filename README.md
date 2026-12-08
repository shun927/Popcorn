# Popcorn

Popcornは、PCで共有映像を見ながら、手元のスマートフォンでQRコードを読み取り、登録なしでコメントを送れるWebアプリの企画です。

> [!NOTE]
> 公開向けの安全基盤（全体利用枠管理 DO・Turnstile 検証・切替式ホストパスコード・管理者キルスイッチ＆強制終了・利用規約／プライバシーポリシー／ライセンスページ）を実装済みです。ただし **RealtimeKit の実機強制切断確認・Turnstile 実トークン検証・課金停止手段の確認・法務文面の運営者情報確定** は未完了のため、本番公開前に [v0.3 仕様書 §6](docs/specs/popcorn-spec-v0.3.md#6-公開前の残課題未検証項目) のチェックリストを完了してください。

## ローカルで試す

推奨環境は Node.js 24.22以降の24系（[.nvmrc](.nvmrc) は `24.22.3`）とnpmです。対応バージョンは [package.json](package.json) の `engines.node`（`^22.23.0 || ^24.22.0 || ^26.12.0`、`cloudflare.config.ts` が要求するNode 22.18+と `cf` CLI の要件に準拠）です。

```sh
npm ci
npm run dev
```

`http://localhost:5173` を開き、ルームを作成します。別のブラウザープロファイルでPC参加リンクとスマホ投稿リンクを開くと、投稿がPCのコメント欄に反映されます。1ルームの試作上限は60分、PC参加用セッション10件（ホスト1件＋視聴者最大9件）、QR投稿用セッション100件、コメント1,500件、同時WebSocket接続24件です（セッション数とコメント数はルーム内の累積カウントで判定し、解放・再発行は次段階です）。RealtimeKitの資格情報がなくても、ローカルで招待、コメント、受付停止、終了を試せます。開発サーバーが表示する資格情報の未設定の警告は、映像・音声を使うときに解消します。

### 画面共有と通話を試す

1. 検証用のRealtimeKitアプリに、グループ通話のホスト用と視聴者用の2つのプリセットを用意します。待機室を経由せずに参加できるようにし、両方にマイクを許可します。画面共有はホストだけに許可し、同時共有数は1に設定します。カメラ、録画、文字起こしは無効にします。
2. `.dev.vars.example` を `.dev.vars` にコピーします。検証用アプリのアカウントID、アプリID、Realtime権限を持つAPIトークン、2つのプリセット名を入力します。
3. 開発サーバーを再起動して新しいルームを作り、PC参加者と一緒に「映像・音声に接続」を押します。ホストから画面共有を開始し、参加者から映像が見えることを確認します。

別端末での画面共有・マイク検証には、両端末がアクセスできる検証用HTTPS環境を使います。ローカルのQRコードは開発サーバーのアドレスを指します。 [Cloudflare RealtimeKitのセットアップ](https://developers.cloudflare.com/realtime/realtimekit/quickstart/)

### 別端末でリハーサルする

ホストPCと参加端末を同じTailscaleネットワークに接続し、ホストPCでHTTPSを有効にします。コメントと招待だけを試す場合は、そのまま起動できます。映像と音声も試す場合は、`.dev.vars.example` を `.dev.vars.rehearsal` にコピーし、上の手順で用意した検証用RealtimeKitアプリの5項目を入れてから起動します。 [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)

```powershell
$tailscaleStatus = tailscale status --json | ConvertFrom-Json
$env:POPCORN_REHEARSAL_HOST = $tailscaleStatus.Self.DNSName.TrimEnd('.')
$env:POPCORN_REHEARSAL_ORIGIN = "https://$env:POPCORN_REHEARSAL_HOST"
npm run rehearsal
```

別のターミナルで `tailscale serve --bg 4173` を実行します。表示されたHTTPS URLをホストPCで開いてルームを作成し、招待画面からPC参加リンクとスマホ投稿用のQRを渡します。

HTTPSの承認画面で `node not found` が出る場合は、ホストPCが参加しているネットワークの管理画面で **DNS → HTTPS Certificates** を開きます。承認待ちの間は、`tailscale serve --bg --http=4080 http://127.0.0.1:4173` でコメント投稿を先に試せます。表示されたHTTP URLを `POPCORN_REHEARSAL_ORIGIN` に設定すると、このPC上で開いたルームでも同じURLを使った招待QRが表示されます。映像・音声の検証に切り替える際は、先に `tailscale serve --http=4080 off` でこの経路を停止します。 [TailscaleのHTTPS設定](https://tailscale.com/docs/how-to/set-up-https-certificates)

1. 別のPCで参加リンクを開き、ホストの共有映像とマイク音声が届くことを確認します。ホストが共有を止めると待機画面に戻ります。
2. iPhone SafariとAndroid ChromeでQRを読み取り、送ったコメントがPCに1件ずつ届くことを確認します。
3. ホストがコメント受付を停止・再開し、ルーム終了後に参加と投稿ができなくなることを確認します。

片付けるときは、ホスト画面からルームを終了してから `tailscale serve --bg 4173 off` を実行し、試用サーバーを停止します。試用ルームの状態は開発用サーバーと分けて保存されます。終了処理が途中で止まった場合は、試用サーバーを再起動すると再試行できます。

### 公開運用・管理者操作（v0.3）

本番モード（`LOCAL_MODE=false`）では、無防備なオープン公開を防ぐため **`HOST_PASSCODE` または Cloudflare Turnstile（`POPCORN_TURNSTILE_SITE_KEY` + `POPCORN_TURNSTILE_HOSTNAMES` + `TURNSTILE_SECRET`）のいずれかが設定されるまで新規ルーム作成を自動停止**します。

1. **先行運用（限定ホスト）**: `HOST_PASSCODE` と `ADMIN_API_TOKEN` を設定して運用を開始し、実測で RealtimeKit の消費分・強制切断を確認します。
2. **完全オープン切替**: Turnstile を有効化したうえで `HOST_PASSCODE` を削除すると、全体利用枠（日次/月次上限・同時開催数・IP日次制限）と Turnstile の保護下で登録なし公開へ切り替えられます。
3. **管理者 API**（`ADMIN_API_TOKEN` 未設定時は無効）:
   - `GET /api/admin/status` — 利用枠状況・開催中ルーム・終了未確認ルーム・設定警告の確認
   - `PUT /api/admin/pause` (`{"paused": true}`) — 新規ルーム作成および開催中ルームの新規メディア接続の緊急停止・再開
   - `POST /api/admin/rooms/:id/close` — 任意ルームの強制終了（リトライ回数リセットによる復旧含む）と利用枠精算
   - `POST /api/admin/close-all` — 開催中・未回収ルームの一括強制終了

ビルド時環境変数（`POPCORN_*`）とシークレットの対応表は [v0.3 仕様書 §5](docs/specs/popcorn-spec-v0.3.md#5-環境変数シークレット一覧) を参照してください。

### 検証状況チェックリスト

**確認済み（自動テスト・ローカルビルド検証の範囲）**

- [x] 単体・統合テスト（`npm test`）：権限境界、期限切れ、重複投稿防止、受付停止、WS 再接続履歴復元、RealtimeKit 終了リトライ、全体利用枠予約・保守的精算・アラーム回収、Turnstile 検証、切替式ホストパスコード、管理者キルスイッチ＆強制終了
- [x] 本番ビルド確認（`npm run build`）：QR 投稿ページ（`post-page`）が RealtimeKit SDK（`media-panel`）と Turnstile を読み込まないチャンク分離を確認

**未確認（実機検証・公開前確認待ち）**

- [ ] 別PCでの共有映像表示・マイク通話・共有停止・回線断復帰（Windows Chrome / Edge、macOS Chrome）
- [ ] iPhone Safari・Android Chrome からのQR読み取り、コメント投稿、受付停止中の15秒自動確認、終了表示
- [ ] 実機での RealtimeKit 会議 `INACTIVE` による既存メディア接続の強制切断と再入室拒否
- [ ] Turnstile 実ウィジェットによるトークン検証・リプレイ拒否、Cloudflare 側の課金停止手段確認、規約・プライバシーポリシーの運営者情報確定

### 開発チェック

```sh
npm run typecheck
npm test
npm run build
```

## 仕様書

- [v0.3 現行ドラフト](docs/specs/popcorn-spec-v0.3.md) — 完全0円・段階的公開の安全設計、全体利用枠 DO、Turnstile、管理者 API、法務ページ
- [v0.2 試作版](docs/specs/popcorn-spec-v0.2.md) — 試作の範囲、システム構成、検証手順、公開条件
- [v0.1 初版](docs/specs/popcorn-spec-v0.1.md) — 初期構想と設計案
