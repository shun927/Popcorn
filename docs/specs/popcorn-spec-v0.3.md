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
| **事前予約＋保守的精算（`Quota` DO）** | ルーム作成前に `maxViewers × durationMinutes` を事前予約。通常終了・期限切れ時に実績精算。`mediaStarted=false` なら 0 分精算。外部会議の終了が確認できない場合（`mediaEnded=false`）またはアラーム未精算期限切れは予約分をそのまま計上し過少見積もりを防ぐ。 | 月次上限 `8,000` 参加者分 / 日次上限 `1,200` 参加者分 / 同時開催 `2` ルーム |
| **1ルームあたり上限** | ルーム作成時に `Quota` の設定値で初期化し、セッション数と期限を強制。 | `60` 分 / PC参加 `10` 件（ホスト含む）/ QR投稿 `100` 件 |
| **IP日次作成制限** | `CF-Connecting-IP`（ローカル時は `X-Forwarded-For`）に日次 UTC ソルトを混ぜた SHA-256 ハッシュで日次作成回数を制限（生 IP は保存しない）。 | `2` ルーム / 日 |
| **切替式ホストパスコード** | `HOST_PASSCODE` 設定時のみ `POST /api/rooms` にパスコード必須（定数時間比較）。未設定時はオープン作成。 | 未設定（ローカル時） |
| **Cloudflare Turnstile** | `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET` / `TURNSTILE_HOSTNAMES` 設定時、ホーム画面で明示描画し `POST /api/rooms` でサーバー側 Siteverify（`action="create_room"` および許可ホスト名一致、本番時は `localhost` 除外、失敗時はフェイルクローズ）。 | 未設定（ローカル時） |
| **本番フェイルクローズ** | `LOCAL_MODE !== 'true'` で `HOST_PASSCODE` も Turnstile も未設定の場合、新規ルーム作成を自動拒否（`503 service_paused`）。 | 常時有効 |
| **管理者キルスイッチ＆強制終了** | `ADMIN_API_TOKEN` の Bearer 認証で保護（未設定時はフェイルクローズ `503`）。`GET /api/admin/status`、`PUT /api/admin/pause`、`POST /api/admin/rooms/:id/close` を提供。 | 未設定時は無効 |

## 4. 案内・法務ページ（ドラフト実装済み）

- `/terms`（利用規約）、`/privacy`（プライバシーポリシー）、`/licenses`（OSS ライセンス）を遅延読み込みルートとして追加。
- 非ルーム画面のフッターおよびホーム作成フォームから案内ページへ遷移可能。
- `REPORT_URL`（`https:` または `mailto:` のみ許可）を設定すると、規約・プライバシーページに違反報告／問い合わせ窓口リンクが表示される。
- **公開前必須**: 運営者名・最終連絡先・利用サービスの契約条件・電気通信事業関連要件を確認し、ドラフト注記を外してから本番公開する。

## 5. 環境変数・シークレット一覧

| 名前 | 種別 | 用途 |
|---|---|---|
| `LOCAL_MODE` | text | `development` / `test` / `rehearsal` で `'true'`、本番で `'false'` |
| `RTK_ACCOUNT_ID`, `RTK_APP_ID`, `RTK_API_TOKEN`, `RTK_HOST_PRESET`, `RTK_VIEWER_PRESET` | secret | RealtimeKit 連携（未設定はローカルモード時のみ許容） |
| `HOST_PASSCODE` | secret | 任意。設定時のみルーム作成にパスコードを要求 |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_HOSTNAMES` | text | Turnstile 公開キーと許可ホスト名（カンマ区切り、本番は `localhost` 不可） |
| `TURNSTILE_SECRET` | secret | Turnstile Siteverify 用シークレット |
| `ADMIN_API_TOKEN` | secret | `/api/admin/*` の Bearer 認証トークン（未設定時は管理API無効） |
| `REPORT_URL` | text | 任意。違反報告・問い合わせ窓口 URL（`https:` / `mailto:`） |
| `ROOM_DURATION_MINUTES`, `MAX_VIEWER_SESSIONS`, `MAX_POSTER_SESSIONS`, `MONTHLY_PARTICIPANT_MINUTES_CAP`, `DAILY_PARTICIPANT_MINUTES_CAP`, `MAX_CONCURRENT_ROOMS`, `MAX_ROOMS_PER_IP_PER_DAY` | text | 利用上限パラメータ（`cloudflare.config.ts` に既定値あり） |

## 6. 公開前の残課題・未検証項目

以下はコード外の運用・実機・法務確認であり、**公開判断の前に完了させる必要がある**。

- [ ] **RealtimeKit 実機検証**: PC 2台での画面共有・停止・通話・回線断復帰、および `status: INACTIVE` で既存メディア接続が実際に切断され再入室不可になることの確認（切断されない場合は強制退出 API の併用を追加）
- [ ] **Turnstile 実環境検証**: 本番ドメインで実ウィジェットを作成し、正常トークンの受理・リプレイ拒否・別ホスト名拒否を確認
- [ ] **スマートフォン実機検証**: iPhone Safari / Android Chrome で QR 投稿、受付停止中の 15 秒自動確認、終了表示を確認
- [ ] **Cloudflare 課金停止手段の確認**: Workers Free / Durable Objects / RealtimeKit の最新契約上限・課金アラート・停止手順をダッシュボードで確認
- [ ] **法務・規約の確定**: `/terms` と `/privacy` のドラフト注記を運営者情報へ更新し、`REPORT_URL` を設定
- [ ] **ブラウザ E2E テスト（Playwright）と依存固定**: 通常導線 E2E の追加、`cf` / `@cloudflare/vite-plugin` の正式版移行と `@cloudflare/workers-types` のバージョン固定
- [ ] **次段階機能（公開後）**: 弾幕表示（特許調査後）、共有者交代、共有音声、コメント削除・個別退出、招待再発行・セッション失効
