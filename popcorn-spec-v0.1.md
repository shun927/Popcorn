# Popcorn 開発仕様書

- バージョン: 0.1
- プロジェクト名: Popcorn（仮）
- 状態: 初期設計

## 1. 概要

画面共有・音声通話・映像上を流れるリアルタイムコメントを備えた Web アプリを開発する。

### 設計方針

- インストール・アカウント登録不要。
- シンプルな操作性と共有映像の視認性を重視する。
- 低遅延・軽量・安定した動作を目指す。
- 機能追加や通信基盤の変更が可能な構成にする。
- 無料枠内で運用し、意図しない課金を防ぐ。
- 法令・知的財産権・プライバシーを尊重する。

## 2. 機能要件

| 機能 | 仕様 |
| --- | --- |
| ルーム作成・参加 | 招待 URL・ルームコードによる参加 |
| 画面共有 | デスクトップ・ウィンドウ・ブラウザタブの共有 |
| 共有者切り替え | 参加者間で交代可能。同時共有は1人 |
| 音声通話 | マイク ON/OFF、受信音量調整 |
| 共有音声 | 対応環境でシステム音声・タブ音声を共有 |
| コメント | PC・スマートフォンからリアルタイムに投稿 |
| 弾幕 | 共有映像上に直接重ねて表示 |
| QR コード | ログイン不要のコメント投稿専用 URL を発行 |
| コメント履歴 | ルーム内の投稿をテキストで確認 |
| 全画面表示 | 共有映像と弾幕を同時に全画面化 |
| 個人設定 | 弾幕・音量などを端末ごとに変更・保存 |
| 参加者一覧 | 参加人数・共有者・マイク状態の表示 |
| ホスト管理 | 共有権限、コメント管理、強制退出、ルーム終了 |
| 自動再接続 | 通信切断後の接続・状態復旧 |
| 利用制限 | 参加人数・時間・利用量の管理 |

### 追加候補

- 絵文字リアクション、コメント履歴の CSV / TXT 出力
- マイクデバイス・画質の変更、接続品質表示
- ルームロック、ホスト権限譲渡、ライトモード

録画・録音、カメラ映像、複数人同時画面共有は初期実装の対象外とする。

## 3. UI / UX

### 画面構成

| 画面 | 役割 |
| --- | --- |
| トップ | ルーム作成・参加 |
| ルーム | 画面共有・視聴・音声通話・コメント |
| QR 投稿 | スマートフォン向けコメント投稿 |
| 案内 | 利用規約・プライバシーポリシー・ライセンス・問い合わせ |

### ルーム画面

```text
┌────────────────────────────────────────────┐
│ Popcorn                    接続中 · 12人  │
├────────────────────────────────────────────┤
│ Aさんが画面共有中                         │
│                ← すごい！                 │
│                                            │
│         共有映像         ← 面白そう！     │
│                                            │
│    ← 888888                       [全画面]│
├────────────────────────────────────────────┤
│ コメントを入力…                     [送信]│
├────────────────────────────────────────────┤
│ マイク  共有  弾幕  参加者  招待  設定  退出│
└────────────────────────────────────────────┘
```

- 映像を最大限広く表示し、通常操作は画面下部に集約する。
- 参加者一覧・履歴・QR コード・設定は必要時にパネルとして展開する。
- 追加機能は「その他」にまとめる。
- 全画面表示は映像と弾幕を含む親コンテナを対象とし、操作バーは自動で隠す。
- 弾幕の非表示や設定変更は他の参加者に影響しない。
- ダークモードを基本とし、アイコンとテキストを併用する。
- キーボード操作、フォーカス表示、コントラスト、スクリーンリーダー、アニメーション軽減設定に対応する。

### QR 投稿画面

QR コードから直接アクセスし、名前登録やログインなしで投稿できる。コメント入力欄・送信ボタン・接続状態を中心に構成し、送信結果、受付停止、切断、ルーム終了を明示する。映像・音声・メディア SDK は読み込まない。

## 4. 弾幕コメント

| 項目 | 仕様 |
| --- | --- |
| 表示位置 | 共有映像上の透明レイヤー（映像全体） |
| 表示方向 | 右から左 |
| 表示契機 | ライブコメント受信時 |
| 高さ | 他コメントから独立したランダム配置を候補とする |
| 初期文字色 | 白色・黒縁 |
| 個人設定 | ON/OFF、文字色・サイズ・透明度・速度・表示範囲 |
| 表示範囲 | 全体・上部・下部 |
| 負荷制御 | 同時表示数・投稿頻度を制限。超過分は履歴で確認 |
| 描画 | CSS Animation / Transform を第一候補とする |

- アスペクト比・リサイズ・全画面化に対応する。
- 表示終了後の DOM を解放し、表示層は `pointer-events: none` とする。
- 再接続時の履歴はテキストとして復元し、過去の弾幕を一斉再生しない。
- 同時表示数は20件程度を暫定値とし、負荷試験で調整する。
- 描画方式は関連特許の確認後に確定する。衝突判定・衝突回避による位置変更は確認まで保留し、動画再生時刻との同期は初期対象外とする。

## 5. システム構成

```mermaid
flowchart TB
    PC[PC ブラウザ / React SPA]
    Phone[スマートフォン / 投稿ページ]
    W[Workers + Static Assets]
    DO[Durable Objects / 1ルーム = 1 Object]
    SQL[(内蔵 SQLite)]
    Media[Cloudflare RealtimeKit]
    PC <-->|HTTPS / WSS| W
    Phone <-->|HTTPS / WSS| W
    W <--> DO
    DO <--> SQL
    W -->|会議・認証 API| Media
    PC <-->|WebRTC / 映像・音声| Media
```

- Workers + Static Assets でフロントエンドと API を同一オリジンに配信する。
- メディア通信とコメント・ルーム状態の通信を分離する。
- 映像・音声は WebRTC / SFU 方式で中継し、弾幕は視聴者のブラウザで描画する。
- QR 投稿者にはメディア参加トークンを発行しない。
- API 秘密鍵と会議操作・参加トークン発行はサーバー側で管理する。

### 5.1 採用技術

| 分類 | 技術 |
| --- | --- |
| フロントエンド | React、TypeScript |
| ビルド | Vite、Cloudflare Vite Plugin |
| UI | Tailwind CSS、Lucide React |
| API | Cloudflare Workers、Hono、Zod |
| Web 配信 | Workers Static Assets |
| メディア | Cloudflare RealtimeKit Core SDK、WebRTC / SFU、STUN / TURN |
| ルーム管理 | Durable Objects |
| コメント通信 | WebSocket、WebSocket Hibernation API |
| 保存・期限管理 | Durable Objects 内蔵 SQLite、Alarms API |
| 映像・音声取得 / 表示 | MediaDevices API、HTML video（SDK 経由を含む） |
| 通信品質計測 | WebRTC Stats API、SDK 統計 |
| 弾幕描画 | CSS Animation / Transform |
| QR 生成 | qrcode |
| 個人設定 | LocalStorage |
| 開発環境 | Node.js 24 LTS（候補）、npm、Wrangler |
| コード品質 | ESLint、Prettier |
| テスト | Vitest、Playwright |
| ソース管理・CI/CD | GitHub、GitHub Actions |
| セキュリティ | HTTPS / WSS、CSP、署名付きトークン、Rate Limiting |
| Bot 対策 | Cloudflare Turnstile（必要に応じて） |

実装開始時に SDK の対応要件と依存関係を確認し、セキュリティ修正済みの安定版を固定する。lockfile を管理する。状態管理は React 標準機能を基本とする。

### 5.2 メディア基盤の移行設計

初期実装は **RealtimeKit Core SDK** と独自 React UI を使用する。必要に応じて **Cloudflare Realtime SFU** へ移行できるよう、クライアント・サーバーそれぞれに Adapter を設ける。

```mermaid
flowchart LR
    UI[React UI] --> MP[MediaProvider]
    MP --> Kit[RealtimeKit Adapter]
    MP -. 将来 .-> SFU[Realtime SFU Adapter]
    DO[Workers / Durable Objects] --> MA[MediaAdminProvider]
    MA --> KitAPI[RealtimeKit API]
    MA -. 将来 .-> SFUAPI[Realtime SFU API]
```

- アプリ独自の roomId・participantId を使用し、メディアサービス固有の識別子との対応を管理する。
- UI には共通型・イベント・トラック・接続状態のみを公開する。
- コメント・履歴・招待・アプリの権限は Durable Objects で管理する。
- 共有権限・退出・セッション終了をメディアサービス側にも反映する。
- 使用するプロバイダーはサーバー側で決定し、既存ルームは終了まで固定する。

共通契約案（SDK の実 API ではない）：

```ts
interface MediaProvider {
  connect(credentials: MediaCredentials): Promise<void>;
  disconnect(): Promise<void>;
  setMicrophoneEnabled(enabled: boolean): Promise<void>;
  startScreenShare(options?: ScreenShareOptions): Promise<void>;
  stopScreenShare(): Promise<void>;
  subscribe(listener: (event: MediaEvent) => void): () => void;
  getCapabilities(): MediaCapabilities;
}

interface MediaAdminProvider {
  createSession(roomId: string): Promise<MediaSession>;
  issueCredentials(input: ParticipantAccess): Promise<MediaCredentials>;
  revokeParticipant(input: ParticipantAccess): Promise<void>;
  closeSession(session: MediaSession): Promise<void>;
}
```

トラック取得、共有開始時のユーザー操作要件、権限取消、強制停止、終了 API の実現性を試作で確認して契約を確定する。

移行時は SFU 用のシグナリング・トラック管理・接続復旧・権限制御を実装する。UI・弾幕・QR 投稿・履歴・個人設定は原則維持する。設定変更だけでの移行や会議中の無停止切り替えは保証しない。料金、SDK の制約、プライバシー、通信品質の実測を基に移行を判断する。

## 6. ソフトウェア設計

モジュラーモノリスを採用し、機能別に UI・ロジック・テストを分離する。

| 設計 | 方針 |
| --- | --- |
| Feature-based Architecture | 機能単位の追加・変更 |
| Adapter Pattern | 外部サービス依存の局所化 |
| Typed Events | 共通型による状態変更通知 |
| Feature Flags | 追加機能・未承認機能の有効化制御（サーバー側を含む） |
| Shared Types / Schemas | クライアント・サーバー間の型と入力検証の共有 |
| API / Protocol Versioning | 更新時の互換性確保 |
| DB Migration | SQLite スキーマの変更管理 |
| Design Tokens | UI 部品・スタイルの統一 |
| Lazy Loading | 必要なページ・機能だけを読み込む |

必要になるまで追加のデータストアや分散サービスを導入しない。

```text
project/
├── src/
│   ├── app/
│   ├── pages/                 # home / room / comment / legal
│   ├── features/
│   │   ├── room/
│   │   ├── media/
│   │   ├── screen-share/
│   │   ├── audio/
│   │   ├── comments/
│   │   ├── danmaku/
│   │   ├── participants/
│   │   ├── invitation/
│   │   ├── moderation/
│   │   └── settings/
│   ├── components/ui/
│   ├── hooks/
│   ├── services/
│   ├── styles/
│   └── lib/
├── server/
│   ├── routes/
│   ├── durable-objects/
│   ├── adapters/media/
│   ├── services/
│   ├── middleware/
│   └── security/
├── shared/                    # types / schemas / events / constants
├── tests/                     # unit / integration / e2e
├── docs/
├── public/
├── .github/workflows/
├── package.json
├── package-lock.json
├── tsconfig.json
├── vite.config.ts
└── wrangler.jsonc
```

## 7. ルーム・権限・通信

### 権限

| 操作 | ホスト | 通常参加者 | QR 投稿者 |
| --- | :---: | :---: | :---: |
| 映像視聴・音声通話 | ○ | ○ | — |
| 画面共有（許可時）・自身の共有停止 | ○ | ○ | — |
| コメント投稿 | ○ | ○ | ○ |
| 個人設定・履歴閲覧 | ○ | ○ | — |
| コメント削除・受付停止 | ○ | — | — |
| 他者の共有停止・権限制御 | ○ | — | — |
| ブロック・強制退出・ルーム終了 | ○ | — | — |

ゲストセッションと期限付きトークンで参加者を識別する。ホスト・通常参加・QR 投稿の権限を分離し、サーバー側で検証する。

### 画面共有者の切り替え

1. 参加者本人がブラウザの共有対象を選択する。
2. Durable Objects で権限を確認し、共有枠を排他的に予約する。
3. メディア配信開始後、現在の共有者・トラックを全参加者へ通知する。
4. 共有停止・失敗・切断時は予約を解放する。予約には期限と世代番号を設ける。

共有者交代中もルーム URL・QR コード・音声通話・コメント通信・履歴を維持する。共有中の新規共有は原則拒否し、停止またはホストの交代操作後に許可する。排他制御はメディア公開・購読権限にも適用し、SDK での実現性を検証する。

### Durable Objects

1ルームにつき1 Object を割り当て、ルーム状態・参加者・権限・共有予約・コメント履歴・投稿制限・有効期限を管理する。WebSocket Hibernation を利用し、復帰に必要な状態を SQLite または WebSocket attachment に保持する。全ルーム共通の予算・作成制限は別の管理 Object 等で管理する。

### 通信イベント案

| イベント | 用途 |
| --- | --- |
| `room.snapshot` | 初回接続・再接続時の状態同期 |
| `participant.joined` / `participant.left` | 参加・退出 |
| `screenShare.changed` | 共有状態の更新 |
| `comment.send` | 投稿要求（冪等 ID 付き） |
| `comment.created` | 受付済みコメントの配信（サーバー ID・連番付き） |
| `comment.deleted` | コメント削除 |
| `comment.policyChanged` | 受付停止・再開 |
| `room.closed` | ルーム終了・期限切れ |
| `error` | 入力・権限・通信エラー |

通信にはプロトコルバージョンを設ける。再接続時はスナップショットと必要な差分を取得する。投稿結果は ACK または受付済みイベントで判定し、重複表示と古いイベントによる状態上書きを防ぐ。

## 8. 性能・安定性

### 暫定性能目標

| 指標 | 目標 |
| --- | --- |
| コメント配信遅延 P95 | 200ms 以内 |
| 映像の端末間遅延 P95 | 500ms 以内 |
| 弾幕描画 | 60fps（対応端末） |
| 同時メディア参加人数 | 30人 |
| 共有者切り替え | 共有対象選択後3秒以内 |
| 連続稼働試験 | 8時間以上 |
| 標準共有画質 | 1080p / 30fps を目安に自動調整 |

目標値は未実測。国内の通常回線を想定し、端末・回線・負荷条件を明記して検証する。QR 投稿端末は別に計測する。

| 画質モード | 解像度・FPS の目安 |
| --- | --- |
| 軽量 | 720p / 15fps |
| 標準 | 1080p / 30fps |
| 滑らか | 720p〜1080p / 60fps（対応時） |
| 自動 | 回線・端末・SDK に応じて可変 |

### 実装要件

- 映像とコメントの再描画を分離し、CSS Transform と表示数制限で負荷を抑える。
- WebSocket 再接続は指数バックオフ・ジッター・上限時間を設ける。切断中の投稿は無制限に蓄積しない。
- SDK の接続状態を監視し、切断・復帰状態を UI に表示する。
- 共有者の異常退出、マイク取り外し、ブラウザのバックグラウンド化に対応する。
- DOM・イベントリスナー・メディアトラック・接続を確実に解放する。
- SDK の統計または `getStats()` で RTT・パケット損失・FPS・ビットレートを計測する。端末間映像遅延は試験用タイムコード等で計測する。
- QR 投稿ページはコード分割し、メディア SDK を読み込まない。
- 更新時のプロトコル互換性とロールバックを確保する。

## 9. 無料運用

参考無料枠（実装時に公式料金・契約条件を再確認）：

| サービス | 無料枠の参考値 |
| --- | --- |
| Workers | 100,000 リクエスト / 日 |
| Workers Static Assets | 静的アセット配信無料（適用条件あり） |
| Durable Objects | 100,000 リクエスト / 日、13,000 GB秒 / 日 |
| DO SQLite | 読み取り500万行 / 日、書き込み10万行 / 日、合計5GB |
| RealtimeKit | 10,000参加者・分 / 月（映像あり） |
| Realtime SFU | 1,000GB / 月 |

- RealtimeKit の使用量はメディア参加人数 × 利用分数で概算する。QR 投稿専用者は含めない。
- 20人 × 2時間 × 月4回 = 9,600参加者・分となるため、利用規模に応じて SFU への移行を検討する。
- 全ルームの利用量を集計し、参考上限の80%程度で警告・新規利用制限を行う。閾値は暫定値とする。
- 人数・時間・作成頻度・画質・共有数に上限を設ける。
- 上限到達前に新規トークン発行を止め、必要に応じて既存メディアセッションを終了する。終了確認と失敗時の再試行を実装する。
- サービス側の支出上限・停止手段・計測遅延を確認する。予算通知のみでは課金を防げない。

厳密な課金停止の可否は未確認。0円を必須とする場合、課金が発生し得る状態では公開しない。

## 10. セキュリティ・プライバシー

- 招待制とし、推測困難な URL・期限付きトークン・失効処理を実装する。短いルームコードには総当たり対策を設ける。
- ホスト権限を専用セッションで管理し、通常招待や QR コードに含めない。
- HTTPS / WSS / WebRTC の通信暗号化を使用する（E2EE とは区別する）。
- API 秘密鍵は Workers Secrets で管理する。トークンをログ・外部参照元等に漏らさない。
- Zod 等で API・WebSocket の入力を検証する。XSS、CSP、CSRF（Cookie 認証時）、WebSocket Origin 検証を適用する。
- 投稿文字数・頻度・メッセージサイズ・接続数を制限する。削除・ブロック・受付停止を可能にする。
- 本名・メールアドレスを原則取得しない。表示名は任意または自動生成とする。
- 映像・音声は録画・録音せず、コメント履歴は原則ルーム開催中のみ保持する。
- ルーム終了・期限切れ後はトークンを失効させ、接続・メディアセッションを終了し、データを削除する。
- ログは必要最小限とし、コメント本文・秘密情報の収集を避ける。広告・不要なアクセス解析は行わない。
- Cloudflare 側の会議・参加者記録、ログ、保存期間、削除可否、処理地域、データ処理条件を確認する。

## 11. 法令・知的財産権

### 特許

映像上のコメント表示・位置決定・重なり回避等の実装について、関連する有効特許の請求項と照合する。

| 調査対象（日本の特許） | 満了予定日の参考値（要再確認） |
| --- | --- |
| 第4695583号 | 2026-12-11 |
| 第4734471号 | 2026-12-11 |
| 第6526304号 | 2027-03-02 |

J-PlatPat で権利状況・請求項・関連する分割／後続出願を確認する。必要に応じて INPIT・弁理士へ相談する。ランダム配置・CSS・独立レイヤーの採用のみで非侵害が保証されるわけではない。確認が取れるまで該当描画方式の実装・公開を保留し、弾幕の機能フラグを無効化する。

### その他の確認事項

| 法令・権利 | 対応 |
| --- | --- |
| 著作権法 | コード・素材・共有コンテンツの権利確認 |
| 商標法・不正競争防止法 | 名称・ロゴ・UI の確認。Popcorn の商標調査 |
| 個人情報保護法 | 取得目的・最小化・安全管理・委託・削除 |
| 電気通信事業法 | 届出等の要否・通信の秘密 |
| 不正アクセス禁止法 | 認証・権限制御 |
| 民法・刑法等 | 誹謗中傷・プライバシー侵害・不正投稿への対応 |
| OSS ライセンス | 直接・間接依存の義務、著作権表示 |
| Cloudflare 利用条件 | 利用規約・禁止事項・データ処理条件 |

利用規約・プライバシーポリシー・OSS ライセンス表示・違反報告窓口を整備し、実際のデータ処理と一致させる。機能追加時も必要な法的確認を行う。現時点で網羅的な特許調査・非侵害判断・法的確認は未完了。

## 12. 対応環境

| 環境 | 対応方針 |
| --- | --- |
| Windows Chrome / Edge | 優先対応 |
| macOS Chrome | 優先対応 |
| macOS Safari / Firefox | 実機検証後に対応範囲を決定 |
| Android Chrome / iPhone Safari | QR コメント投稿 |

画面共有・共有音声・画質の対応範囲は OS・ブラウザ・SDK に依存する。権限拒否・機能非対応時は理由と代替方法を表示する。

## 13. テスト・開発運用

| 試験 | 確認内容 |
| --- | --- |
| 単体（Vitest） | 入力検証、権限、排他、重複防止、予算、期限処理 |
| 統合 | Workers / DO / SQLite、休止復帰、再接続、トークン失効、Adapter |
| E2E（Playwright） | 作成・参加、QR 投稿、履歴、全画面、管理、切断、アクセシビリティ |
| 実機 | 複数 PC・スマホ、画面共有・共有音声、共有者交代、端末差 |
| 負荷 | 30人接続、コメント集中、低速回線、パケット損失、8時間連続稼働 |
| セキュリティ | 権限昇格、トークン流用、XSS、CSRF、Origin、総当たり、DoS、秘密鍵 |
| CI/CD | 型チェック、lint、テスト、ビルド、ステージング、ロールバック |

開発・検証・本番の資格情報とデータを分離する。実際のメディア通信はブラウザ自動化だけでなく実端末でも検証する。

## 14. 開発手順

- [ ] RealtimeKit の画面共有・通話・交代・再接続・権限・終了 API を試作し、対応環境と無料枠・データ保持条件を確認する。
- [ ] 関連特許を調査し、弾幕描画の仕様を確定する。
- [ ] 開発環境、Workers、Durable Objects、SQLite、共通型・イベントを構築する。
- [ ] ルーム・認証・権限・MediaProvider を実装する。
- [ ] 画面共有・音声通話・共有音声・コメント通信・QR 投稿を実装する。
- [ ] 確認済みの弾幕描画、UI、履歴、個人設定を実装する。
- [ ] 自動復旧・荒らし対策・利用量制限・データ削除を実装する。
- [ ] 性能・互換性・負荷・セキュリティを検証する。
- [ ] 法令・商標・OSS・利用規約・課金停止方法を確認し、公開条件を満たすことを確認する。

## 15. 参考資料

- [Cloudflare Workers](https://developers.cloudflare.com/workers/) / [Workers 料金](https://developers.cloudflare.com/workers/platform/pricing/)
- [React + Vite on Workers](https://developers.cloudflare.com/workers/framework-guides/web-apps/react/)
- [Durable Objects](https://developers.cloudflare.com/durable-objects/) / [料金](https://developers.cloudflare.com/durable-objects/platform/pricing/) / [WebSocket Hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
- [RealtimeKit](https://developers.cloudflare.com/realtime/realtimekit/) / [料金](https://developers.cloudflare.com/realtime/realtimekit/platform/pricing/) / [Realtime SFU](https://developers.cloudflare.com/realtime/sfu/)
- [WebRTC API](https://developer.mozilla.org/ja/docs/Web/API/WebRTC_API) / [getDisplayMedia](https://developer.mozilla.org/ja/docs/Web/API/MediaDevices/getDisplayMedia)
- [J-PlatPat](https://www.j-platpat.inpit.go.jp/) / [INPIT](https://chizai-portal.inpit.go.jp/)
- [e-Gov 法令検索](https://laws.e-gov.go.jp/) / [個人情報保護委員会](https://www.ppc.go.jp/) / [総務省](https://www.soumu.go.jp/)
