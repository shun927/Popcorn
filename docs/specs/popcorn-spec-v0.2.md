# Popcorn 開発仕様書 v0.2

- 状態：ドラフト・実装前
- 前版：[v0.1](popcorn-spec-v0.1.md)

## 1. 最初に検証する体験

Popcornは、PCで共有映像を見ながら、手元のスマートフォンから登録なしで反応を送れるWebアプリ。最初の利用場面は、小規模な発表会やデモ会を仮定する。参加者は会場のスクリーンかPCで映像を見て、スマートフォンでQRコードを読み取り、コメントを送る。

初回の利用検証は5〜10人、1回60分以内を目安とする。これは検証条件の仮案で、サービスの提供上限は実測後に決める。スマートフォン1台で映像視聴と投稿を完結させる需要は、試用後に調べる。

## 2. 試作の範囲

| 段階 | 確かめること |
| --- | --- |
| メディアの技術検証 | PC 2台で、RealtimeKitを使った映像共有・停止・マイク通話を確認する。受信映像はReact内の自前のプレーヤーに表示する。 |
| 一連の操作を検証 | ホストがルームを作り、PC視聴者が招待URLで参加する。スマートフォンからQRで投稿し、PCのコメント欄に反映する。ホストによる受付停止とルーム終了も確認する。 |
| 小規模な利用検証 | 初見の参加者が口頭案内なしで最初のコメントを送れるかを観察する。投稿完了までの時間、迷った箇所、共有資料の読みやすさを記録する。 |
| 弾幕の検証 | 採用する表示方式の権利確認後に、映像横のコメント欄と映像上の表示を試し、反応のしやすさと資料の読みやすさを比べる。 |

試作では、PCでの共有はホスト1人に限定する。コメント欄には開催中の直近の投稿を表示し、QR投稿者には入力・送信結果・受付停止・終了を表示する。PCのマイクは入室時にオフとし、利用者の操作でオンにする。

次段階で、共有者交代、共有音声、短いルームコード、全画面、表示や音量の個人設定、参加者一覧、コメント削除と個別退出、履歴の拡張、復旧や利用量管理を追加する。公開までに必要な運用機能は §9–11 で確認する。録画・録音、カメラ映像、複数人同時の画面共有は初期対象外とする。

## 3. UIと対応環境

- ホスト画面は共有開始・停止、招待URLとQRの表示、コメント受付の開閉、ルーム終了を備える。
- PC視聴画面は共有映像、マイク操作、コメント欄を備える。共有待ち、接続中、切断、終了を表示する。
- QR投稿画面は入力欄、送信ボタン、送信結果を中心とする。通信失敗時は入力内容を保ち、受付停止・終了・送信失敗を区別する。
- PCはWindowsのChrome / EdgeとmacOSのChromeを優先する。QR投稿はiPhone SafariとAndroid Chromeで確認する。PCのSafari / Firefox、共有音声と画質の対応範囲は実機確認後に更新する。
- 操作にはキーボード、フォーカス表示、読み上げ可能なラベルを用意する。後から全画面を追加する際は、映像・コメント表示層を含むコンテナを全画面にする。

## 4. 弾幕コメント

映像上の表示は、採用する実装方式を権利確認した後に実装する。試作では映像横に一覧を表示する。

候補は、映像上の透明な表示層でコメントを右から左に流す方式。CSS Transformによる動作、表示本数の上限、表示終了時の解放、利用者ごとの表示オフ、動きの軽減設定を検証する。過去ログは一覧で復元する。衝突回避、再生時刻との同期、文字色・サイズ・透明度・速度・表示範囲の細かな設定は別途評価する。

## 5. システム構成

```mermaid
flowchart LR
    PC[PCブラウザ / ルーム画面]
    Phone[スマートフォン / QR投稿画面]
    W[Workers / Static Assets・HTTP API]
    Room[Durable Object / 1ルームに1個]
    DB[(内蔵SQLite)]
    Kit[Cloudflare RealtimeKit]
    PC <-->|HTTPS・WSS| W
    Phone <-->|HTTPS・投稿POST| W
    W <--> Room
    Room <--> DB
    W -->|会議・参加トークンAPI| Kit
    PC <-->|WebRTC・映像・音声| Kit
```

| 構成 | 採用方針 |
| --- | --- |
| Web UI | React、TypeScript、Vite、Cloudflare Vite Plugin。Tailwind CSSとLucide ReactをUIの候補とする。 |
| 配信・API | Workers Static AssetsとWorker APIを同一オリジンで配信する。Honoでルーティングし、Zodで入力を検証する。 |
| アプリのルーム状態 | 1ルームにつき1個のDurable Object。権限、受付状態、履歴、期限を内蔵SQLiteに保存する。 |
| コメント通信 | 投稿はHTTPS POST。ルーム画面への配信はDurable ObjectのWebSocket Hibernation APIを使う。 |
| 映像・音声 | RealtimeKit Web Core SDKと自前のReact UI。ブラウザはRealtimeKitにメディアを送受信し、Workerは会議APIを扱う。 |
| 開発・QA | npmとlockfile、Node.js 24 LTSを候補とする。Vitest、Playwright、実機検証を使う。 |

QR投稿画面はルート単位で分割し、RealtimeKit SDKを読み込まない。QR投稿者にはメディア参加トークンを発行しない。ルームの権限や受付状態はDurable Objectを正とし、実際に配信中の映像・音声はRealtimeKit側の状態を参照する。

Cloudflareの初期化には、新規構成向けの`cf`と`cloudflare.config.ts`を第一候補とする。実装開始時にCloudflare Vite PluginとDurable Objectsとの組み合わせを確認し、設定形式とデプロイ経路を1つに決める。Wrangler構成を採用した場合は、その構成の開発・ビルド・デプロイにWranglerを使う。日常の実行入口はリポジトリのnpmスクリプトに揃える。

## 6. ソフトウェア設計

1つのリポジトリで、UI、Worker、共有する型・入力スキーマを管理する。UIのルーム・メディア・コメントの処理を分け、RealtimeKit固有の処理はクライアント側とサーバー側のモジュールにまとめる。アプリ側のルームID・参加者IDとRealtimeKitのIDの対応を保持する。

メディア用の共通インターフェースは、実機検証でSDKの操作・イベントが分かった段階で定義する。Realtime SFUへの移行は、費用・通信品質・SDKの権限制約の実測から判断する。移行時にはシグナリング、トラック管理、再接続、権限制御の実装が必要になる。

## 7. ルーム・権限・通信

| 操作 | ホスト | PC参加者 | QR投稿者 |
| --- | :---: | :---: | :---: |
| 映像視聴・マイク通話 | ○ | ○ | — |
| 画面共有・自身の共有停止（試作） | ○ | — | — |
| コメント投稿 | ○ | ○ | ○ |
| コメント欄の閲覧 | ○ | ○ | — |
| 受付停止・再開、ルーム終了 | ○ | — | — |

- ホスト、PC参加、QR投稿の権限を分離する。期限付きの招待をゲストセッションに交換し、操作ごとにサーバーでルームと権限を確認する。共有権限はRealtimeKit側のプリセットにも反映する。
- 投稿は本文とクライアント生成IDを送る。同じゲスト・同じIDの再送は既存の受付結果を返し、重複保存・配信を防ぐ。受付後にサーバーIDとルーム内の連番を付ける。
- 視聴側のWebSocketは接続時・再接続時に、現在のルーム状態、直近の履歴、最後の連番を受け取る。その後は新しいイベントを反映する。試作のイベントは `room.snapshot`、`comment.created`、`comment.policyChanged`、`room.closed` を基本とする。
- 期限切れやホストによる終了時は、新規参加・投稿を停止し、既存のアプリ接続を閉じる。サーバーからRealtimeKit会議を無効化し、接続終了と再入室不可を確認する。外部APIが失敗した場合に備え、クリーンアップに必要な最小限の情報を保持して再試行できるようにする。

### 共有者交代を追加する条件

後続の試作で、共有枠の予約と実際の配信開始・停止を分けて扱う。予約期限と世代番号を持たせ、旧共有者の遅れた通知で現在の共有枠が上書きされないようにする。SDKによる共有の排他と強制停止、同時操作、回線断からの復帰をPC 2台で確認する。画面取得の再開が必要な場合は本人が操作する。交代中も音声とコメントを継続できるかを検証する。

## 8. 性能と安定性

- 最初は、映像の初回表示、QR投稿から視聴画面への反映、共有停止の反映、切断と復帰を計測する。
- コメント配信P95 200ms、映像の端末間遅延P95 500ms、標準共有1080p / 30fpsはv0.1から引き継ぐ未実測の目安とする。端末・ブラウザ・回線・参加人数を記録する。
- 共有者交代の所要時間は、ブラウザで共有対象を選択してから受信側が最初のフレームを表示するまでを測る。共有者交代3秒、弾幕60fps、同時メディア参加30人、8時間稼働は後段の検証目標とする。
- コメントの復旧とメディアの復旧を別々に確認する。WebSocket再接続にはバックオフを設け、端末切断時や画面終了時は接続・トラック・リスナーを解放する。

## 9. 無料運用

RealtimeKitの映像・音声用プリセットは、公式資料上で月10,000参加者分が利用枠に含まれる。参加時間は同一人物でも複数タブごとに計上される。見積もりは最大同時メディア接続数と終了時刻を基に行い、投稿専用のQR接続はメディア枠と別に数える。最新の料金・適用条件は利用開始前に再確認する。 [RealtimeKit料金](https://developers.cloudflare.com/realtime/realtimekit/platform/pricing/) · [課金FAQ](https://developers.cloudflare.com/realtime/realtimekit/faq/#billing)

少人数の試用では、同時開催数、最大メディア接続数、開催時間を事前に決める。複数ルームを公開する段階では、開催前に各ルームの最大利用量を全体枠から確保し、終了後に実績を精算する。月8,000参加者分を運用上限とする例では、20接続 × 120分 × 月3回は7,200分で、4回目を開くには2,400分が必要となる。解放前の予約残量と、終了処理が遅れる場合の余裕も見込む。

0円を必須とする場合は、Workers・Durable Objects・RealtimeKitそれぞれの契約上の上限、課金停止手段、集計の遅れ、既存のメディア接続を停止できるかを確認する。停止手段が確認できることを公開条件とする。Realtime SFUを比較するときは、SFUとTURNが共有する月1,000 GBの無料枠を使い、実測の送信量で見積もる。 [Workers料金](https://developers.cloudflare.com/workers/platform/pricing/) · [Durable Objects料金](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Realtime SFU料金](https://developers.cloudflare.com/realtime/sfu/platform/pricing/)

## 10. セキュリティとデータ保持

- 招待制とし、推測困難で期限付きの招待を使う。ホスト権限はPC参加やQRの招待に含めない。公開前に短いコードを導入する場合は試行回数制限を設ける。
- HTTPS・WSSを使い、Cookieを使う場合はCSRF対策、WebSocketにはOrigin検証を適用する。入力、本文長、投稿頻度、接続数に上限を設ける。コメント本文をテキストとして描画し、トークンや秘密情報をログに出さない。
- RealtimeKitのAPI資格情報はWorker側で管理する。本名とメールアドレスの取得は原則不要とし、メディア側の参加者識別子にはアプリの内部IDを使う。
- Popcornが保持するコメントとゲストセッションは、ルーム終了・期限切れ時に削除または失効する。障害時の再試行に必要な最小限の状態には削除条件を設ける。
- RealtimeKitの会議・参加者レコードは公式資料で保持期限が無期限、通話分析は6か月。削除APIの対象、ログ・処理地域・委託条件を確認し、実際の保持範囲を公開時の説明に反映する。録画・録音・文字起こしは初期版で無効にする。 [RealtimeKitのデータ保持](https://developers.cloudflare.com/realtime/realtimekit/platform/data-retention/)

## 11. 権利と公開条件

- 弾幕を実装する前に、[v0.1の特許調査対象](popcorn-spec-v0.1.md#特許)について、J-PlatPatで権利状況と関連する出願を確認し、採用予定の表示方式を請求項と照合する。必要に応じて専門家に相談する。確認までは映像横の一覧で検証する。 [J-PlatPat](https://www.j-platpat.inpit.go.jp/)
- 公開前に、共有コンテンツの著作権、名称・商標、個人情報の取扱い、電気通信事業に関する要件、OSSライセンス、利用サービスの契約条件を確認する。利用規約、プライバシーポリシー、ライセンス表示、違反報告窓口を用意する。
- 受入試験、ルーム終了とデータ削除、課金停止手段、荒らし対応、運用上の利用上限を確認してから公開を判断する。

## 12. 検証項目と着手順

| 種別 | 試作で確認すること |
| --- | --- |
| PC 2台 | 共有開始、受信側の映像表示、マイク通話、ブラウザ側からの共有停止、終了後の再入室拒否。 |
| スマートフォン実機 | iPhoneとAndroidからQRで投稿できる。PCの履歴に1件だけ反映される。停止・終了時に正しい理由が表示される。 |
| 単体・統合 | 権限境界、期限、投稿重複、受付停止、WebSocket再接続時の履歴復元。 |
| ブラウザ自動化 | 作成・招待・投稿・終了の通常導線とキーボード操作。共有対象の選択や音声は実機でも確認する。 |
| 公開前 | 複数ルームの利用枠、通信劣化、長時間稼働、環境ごとの資格情報、復旧手順を確認する。 |

1. RealtimeKitの試験環境で、PC 2台によるメディア検証とサーバーからの会議終了の確認を行う。
2. React / Worker / Durable Objectの最小構成を選定し、ルーム作成、招待、QR投稿、PCへの配信、終了を一連の操作として作る。
3. 検証用のHTTPS環境で、PCとiPhone・Androidによる一連の操作を試し、次に改善する機能を決める。
4. 弾幕の権利確認結果、共有者交代の試験結果、利用枠の実測を踏まえ、次段階と公開条件を見直す。

## 参考資料

- [Workers上のReact + Vite](https://developers.cloudflare.com/workers/framework-guides/web-apps/react/) · [Cloudflare CLIの選定](https://developers.cloudflare.com/cf/agents/)
- [Durable ObjectsのWebSocket](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) · [Durable Objectsのストレージ](https://developers.cloudflare.com/durable-objects/best-practices/access-durable-objects-storage/)
- [RealtimeKit Web Core SDK](https://developers.cloudflare.com/realtime/realtimekit/release-notes/web-core/) · [会議の終了と再入室制御](https://developers.cloudflare.com/realtime/realtimekit/faq/#meetings)
- [W3C Screen Capture](https://www.w3.org/TR/screen-capture/) · [INPIT](https://chizai-portal.inpit.go.jp/)
