# Popcorn

Popcornは、PCで共有映像を見ながら、手元のスマートフォンでQRコードを読み取り、登録なしでコメントを送れるWebアプリの企画です。

> [!WARNING]
> 現在の試作はローカル開発およびTailscale等の閉域環境での検証を前提としています。ホストによるルーム作成の認可、複数ルームをまたぐ全体利用枠の予約・制御、課金停止手段の確認は未実装・未検証のため、一般公開前にこれらを整備してください（詳細は [v0.2 仕様書 §9–11](docs/specs/popcorn-spec-v0.2.md) を参照）。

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

### 検証状況チェックリスト

**確認済み（自動テスト・ローカル検証の範囲）**

- [x] 単体・統合テスト（`npm test`）：権限境界、期限切れ、重複投稿防止、受付停止、WebSocket再接続時の履歴復元、RealtimeKit API 呼び出し

**未確認（実機検証・公開前確認待ち）**

- [ ] 別PCでの共有映像表示・マイク通話・共有停止時の待機画面復帰（Windows Chrome / Edge、macOS Chrome）
- [ ] iPhone Safari・Android Chrome からのQR読み取り、コメント投稿とPC側への1件ずつの反映
- [ ] 実機でのコメント受付停止・再開、ルーム終了後の参加・投稿不可、既存メディア接続の強制切断確認
- [ ] 公開前必須項目（ホスト作成の認可、全体利用枠の予約・制御、課金停止手段の確認）

### 開発チェック

```sh
npm run typecheck
npm test
npm run build
```

## 仕様書

- [v0.2 現行ドラフト](docs/specs/popcorn-spec-v0.2.md) — 試作の範囲、システム構成、検証手順、公開条件
- [v0.1 初版](docs/specs/popcorn-spec-v0.1.md) — 初期構想と設計案
