# Popcorn 開発仕様書 v0.3

- 状態：ドラフト・公開基盤実装済み（実機・本番デプロイ前検証待ち）
- 前版：[v0.2](popcorn-spec-v0.2.md)

## 1. v0.3 の目的（完全0円・段階的公開の実現）

v0.2 までの試作機能（ホスト1人の画面共有・マイク通話・横コメント欄・QR投稿・受付開閉・終了）をベースに、**完全0円運用を守りながら一般公開および実運用へ移行できる安全基盤**を追加する。

公開は2段階で進める。

1. **先行運用（パスコード ON）**: `HOST_PASSCODE` を設定して知人・限定ホストのみで実戦投入し、RealtimeKit の実消費分・強制切断・無料枠ペースを実測する。
2. **完全オープン運用（パスコード OFF）**: 実測で安全を確認できたら `HOST_PASSCODE` を外し、Cloudflare Turnstile + 全体利用枠予約 DO + 日次/月次上限 + 管理者キルスイッチで登録なしのオープン公開へ切り替える。

## 2. 追加されたシステム構成

```mermaid
flowchart LR
    Browser[PCブラウザ / ホーム・ルーム・案内]
    Phone[スマートフォン / QR投稿]
    Admin[運営者CLI / 管理者API]
    W[Workers / Static Assets・Hono API]
    Quota[Quota Durable Object / 全体シングルトン]
    Room[Room Durable Object / 1ルームに1個]
    TS[Cloudflare Turnstile Siteverify]
    Kit[Cloudflare RealtimeKit]

    Browser <-->|HTTPS・WSS| W
    Phone <-->|HTTPS・投稿POST| W
    Admin -->|Bearer認証| W
    W -->|ボット検証| TS
    W <-->|利用枠予約・精算・停止| Quota
    W <--> Room
    Room -->|終了時精算RPC| Quota
    W -->|会議・参加トークンAPI| Kit
    Browser <-->|WebRTC| Kit
```

- **1ルーム = 1 Room DO** の原則は維持し、ルームを横断する全体利用枠・同時開催数・IP日次制限・キルスイッチのみを **Quota DO (`global`)** へ集約する。
- QR投稿画面（`/post/:id`）は引き続き独立チャンクとし、RealtimeKit SDK も Turnstile スクリプトも読み込まない。

## 3. 完全0円運用のための安全弁（実装済み・実機検証待ち）

| 仕組み | 実装内容 | 既定値（仮案・環境設定で変更可） |
|---|---|---|
| **事前予約＋猶予付き精算（`Quota` DO）** | ルーム作成前に `maxViewers × durationMinutes` を事前予約し、同一 `expiresAt` を `Room` へ渡す。自然期限切れ時は `Room.alarm()`＋外部会議終了のために 5 分間の猶予を置いてから自動回収する。`mediaStarted=false` は 0 分精算、外部会議の終了未確認（`mediaEnded=false`）時は予約分以上を保守的に計上し「未回収ルーム一覧」へ残す。`Room` 初期化例外時は予約を即取り消し。なお日次・月次の期間キーは UTC 基準。 | 月次上限 `8,000` 参加者分 / 日次上限 `1,200` 参加者分 / 同時開催 `2` ルーム |
| **1ルームあたり上限・空 DO 防止** | ルーム作成時に `Quota` の設定値で初期化し、セッション数と期限を強制。`Room` DO は `initialize()` 時のみ SQLite テーブルを作成し、存在しない UUID 探索による空テーブル生成を防ぐ。 | `60` 分 / PC参加 `10` 件（ホスト含む）/ QR投稿 `100` 件 |
| **IP日次作成制限・パスコード試行制限** | `CF-Connecting-IP`（ローカル時は `X-Forwarded-For`）を IPv6 は `/64` 単位に正規化し、`Quota` DO 内に自動生成・永続化した秘密ソルト＋スコープを混ぜた SHA-256 ハッシュで日次作成回数およびパスコード失敗回数（15分あたり最大5回）を制限（生 IP は保存しない）。精算済みレコードは 62 日後にアラームで自動削除。 | `2` ルーム / 日（パスコード失敗 5 回/15分） |
| **検証順序（メディア→Turnstile→パスコード）** | `POST /api/rooms` では、メディア準備確認 → Cloudflare Turnstile Siteverify（`action="create_room"`、本番時は `localhost` 除外、失敗時はフェイルクローズ）→ `HOST_PASSCODE` 定数時間比較の順で検証し、トークン浪費とパスコード総当たりを防ぐ。 | 未設定（ローカル時） |
| **本番フェイルクローズ** | `LOCAL_MODE !== 'true'` で `HOST_PASSCODE` も Turnstile も未設定の場合、または Turnstile 設定が一部欠けている場合、新規ルーム作成を自動拒否（`503 service_paused`）。 | 常時有効 |
| **管理者キルスイッチ＆復旧・一括強制終了** | `ADMIN_API_TOKEN` の Bearer 認証で保護（未設定時はフェイルクローズ `503`）。`GET /api/admin/status`（未回収ルーム・設定警告含む）、`PUT /api/admin/pause`（新規作成に加え、開催中ルームの新規 `startMedia` も停止）、`POST /api/admin/rooms/:id/close`（終了リトライ回数をリセットして再試行可能）、`POST /api/admin/close-all`（開催中・未回収ルームを一括強制終了）を提供。 | 未設定時は無効 |

## 4. 案内・法務ページ（ドラフト実装済み）

- `/terms`（利用規約）、`/privacy`（プライバシーポリシー）、`/licenses`（OSS ライセンス）を遅延読み込みルートとして追加。
- 非ルーム画面のフッターおよびホーム作成フォームから案内ページへ遷移可能。法務ページは `Quota` DO を叩かない軽量な `GET /api/info` のみを参照する。
- `REPORT_URL`（`https:` または `mailto:` のみ許可）を設定すると、規約・プライバシーページに違反報告／問い合わせ窓口リンクが表示される。
- **公開前必須**: 運営者名・最終連絡先・利用サービスの契約条件・電気通信事業関連要件を確認し、ドラフト注記を外してから本番公開する。

## 5. 環境変数・シークレット一覧

`bindings.text` の項目は **`cloudflare.config.ts` がビルド／デプロイ時の環境変数（`POPCORN_*`）を読み込んで Worker 設定へ焼き込む**ため、Cloudflare ダッシュボード上で直接書き換えても次回デプロイ時に上書きされる。実行時に差し替えたい秘密情報は `bindings.secret()` 側で管理する。

| Worker バインディング名 | 種別 | ビルド時環境変数 / 設定経路 | 用途・既定値 |
|---|---|---|---|
| `LOCAL_MODE` | text | `mode` から自動設定 | `development` / `test` / `rehearsal` で `'true'`、本番で `'false'` |
| `RTK_ACCOUNT_ID`, `RTK_APP_ID`, `RTK_API_TOKEN`, `RTK_HOST_PRESET`, `RTK_VIEWER_PRESET` | secret | `.dev.vars*` / Worker secret | RealtimeKit 連携（未設定はローカルモード時のみ許容） |
| `HOST_PASSCODE` | secret | `.dev.vars*` / Worker secret | 任意。設定時のみルーム作成にパスコードを要求 |
| `TURNSTILE_SECRET` | secret | `.dev.vars*` / Worker secret | Turnstile Siteverify 用シークレット |
| `ADMIN_API_TOKEN` | secret | `.dev.vars*` / Worker secret | `/api/admin/*` の Bearer 認証トークン（高エントロピー必須、未設定時は無効） |
| `TURNSTILE_SITE_KEY` | text | `POPCORN_TURNSTILE_SITE_KEY` | Turnstile 公開サイトキー（既定 `''`） |
| `TURNSTILE_HOSTNAMES` | text | `POPCORN_TURNSTILE_HOSTNAMES` | 許可ホスト名（カンマ区切り、本番は `localhost` 不可、既定 `''`） |
| `REPORT_URL` | text | `POPCORN_REPORT_URL` | 違反報告・問い合わせ窓口 URL（`https:` / `mailto:`、既定 `''`） |
| `ROOM_DURATION_MINUTES` | text | `POPCORN_ROOM_DURATION_MINUTES` | 1ルーム上限時間（分、既定 `60`） |
| `MAX_VIEWER_SESSIONS` | text | `POPCORN_MAX_VIEWER_SESSIONS` | PC参加セッション上限（ホスト含む、既定 `10`） |
| `MAX_POSTER_SESSIONS` | text | `POPCORN_MAX_POSTER_SESSIONS` | QR投稿セッション上限（既定 `100`） |
| `MONTHLY_PARTICIPANT_MINUTES_CAP` | text | `POPCORN_MONTHLY_CAP` | 月次参加者分上限（UTC月、既定 `8000`） |
| `DAILY_PARTICIPANT_MINUTES_CAP` | text | `POPCORN_DAILY_CAP` | 日次参加者分上限（UTC日、既定 `1200`） |
| `MAX_CONCURRENT_ROOMS` | text | `POPCORN_MAX_CONCURRENT_ROOMS` | 同時開催ルーム数上限（既定 `2`） |
| `MAX_ROOMS_PER_IP_PER_DAY` | text | `POPCORN_MAX_ROOMS_PER_IP_PER_DAY` | IP（IPv6は `/64`）あたり日次作成上限（既定 `2`） |

## 6. 公開前の残課題・未検証項目

以下はコード外の運用・実機・法務確認であり、**公開判断の前に完了させる必要がある**。

- [ ] **RealtimeKit 実機検証・複数タブ上限確認**: PC 2台での画面共有・停止・通話・回線断復帰、`status: INACTIVE` で既存メディア接続が実際に切断され再入室不可になること、および同一セッションの複数タブ接続がプリセット・同時接続上限でどう扱われ課金されるかの実機確認（複数タブで上限を超過できる場合は対策を追加）
- [ ] **Turnstile 実環境検証**: 本番ドメインで実ウィジェットを作成し、正常トークンの受理・リプレイ拒否・別ホスト名拒否を確認
- [ ] **スマートフォン実機検証**: iPhone Safari / Android Chrome で QR 投稿、受付停止中の 15 秒自動確認、終了表示を確認
- [ ] **Cloudflare 課金停止手段の確認**: Workers Free / Durable Objects / RealtimeKit の最新契約上限・課金アラート・停止手順をダッシュボードで確認
- [ ] **法務・規約の確定**: `/terms` と `/privacy` のドラフト注記を運営者情報へ更新し、`POPCORN_REPORT_URL` を設定
- [ ] **ブラウザ E2E テスト（Playwright）と依存固定**: 通常導線 E2E の追加、`cf` / `@cloudflare/vite-plugin` の正式版移行と `@cloudflare/workers-types` のバージョン固定
- [ ] **次段階機能（公開後）**: 弾幕表示（特許調査後）、共有者交代、共有音声、コメント削除・個別退出、招待再発行・セッション失効、日・月またぎ利用分の期間按分
