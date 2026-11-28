# SP Blocker

YouTube（PC版）で **「プロモーションを含みます」(Includes paid promotion)** と表示される動画を、
ホーム・検索結果・関連動画・チャンネルページから **非表示** にする Chrome 拡張機能です。

商品レビューを探しているときに、企業提供の動画を開いて初めて気づく、という時間の無駄をなくすためのものです。

<img src="docs/popup.png" width="260" alt="ポップアップ（オン／オフのトグル）">

## インストール

1. このリポジトリをダウンロード（`git clone` または ZIP）
2. Chrome で `chrome://extensions` を開き、右上の **デベロッパーモード** をオン
3. **「パッケージ化されていない拡張機能を読み込む」** → `extension/` フォルダを選択
4. YouTube を開く（すでに開いているタブは再読み込み）

ツールバーのアイコンからオン／オフを切り替えられます。オフにすると即座に元の表示に戻り、通信も処理も一切しなくなります。

## 既存の拡張機能の調査結果

「プロモーションを含みます」の **動画そのもの** を隠す既存の拡張機能は、見つかりませんでした。

| 拡張機能 | やっていること |
| --- | --- |
| [CleanTube](https://github.com/elliotwaite/cleantube) (Chrome/Firefox, MIT) | 「プロモーションを含みます」の **ラベル** を CSS で消すだけ（`ytm-paid-content-overlay-renderer`, `div.ytp-paid-content-overlay`） |
| [YouTube paid promotion hider](https://addons.mozilla.org/firefox/addon/youtube-paid-promotion-hider/) (Firefox) | サムネイル上の **ラベル** を消すだけ |
| [Paid Promotions Remover](https://chromewebstore.google.com/detail/paid-promotions-remover/lofglifnppldaggngceboahngaldhpoa) (Chrome) | **ラベル** を消すだけ |
| [YouTube UI Cleaner](https://addons.mozilla.org/addon/youtube-ui-cleaner/) | ラベル非表示 ＋ タイトルのキーワードで動画を隠す |
| [TubeGate](https://chromewebstore.google.com/detail/aokfpmegeafainbhjfhkgnhlodnndpck) | タイトルのキーワード（"sponsored" など）で動画を隠す。開示フラグ自体は見ていない |
| [SponsorBlock](https://sponsor.ajay.app/) | 動画の中のスポンサー区間をスキップする（別の目的） |

### 抽出した知見（エッセンス）

1. **フィードのデータに開示情報は含まれない。** ホーム・検索・関連動画の JSON には「プロモーションを含みます」の情報がありません。
   サムネイル上のバッジは **マウスを乗せてプレビュー再生したとき** にだけ出ます。そのとき YouTube が動画ごとの player API を呼ぶからです。
   そのため、ラベルを CSS で消す拡張機能はあっても、動画を隠す拡張機能は作られていません。
2. **開示情報は動画ごとの player 応答 (`/youtubei/v1/player`) にしかない。** 形式は 2 種類あります
   （オープンソースの YouTube クライアント [OpenTubeX](https://github.com/OpenTubeX/OpenTubeX) の `paidPromotion.js` 参照）。
   - 旧形式: `paidContentOverlay.paidContentOverlayRenderer`
   - 現行形式: `playerOverlayLayerRenderers[].…featurePlayerOverlayRenderer.content.elementRenderer.compatibilityOptions.paidContentOverlayElementRendererOptions`
3. **現行の WEB クライアントの player 応答には含まれず、ANDROID クライアントの応答には含まれる**（同コードのコメントより）。
4. 普通に player API を呼ぶと、応答は 1 本あたり約 100 KB（ストリーム URL などが大半）になります。必要なのはその一部だけです。

## しくみ

画面に見えている動画だけを、1 本ずつ ANDROID クライアントとして player API に問い合わせます。
ただし、問い合わせるのは必要な 3 フィールドだけです（`X-Goog-FieldMask`）。
開示があれば、その動画をフィードから消します（`display: none`）。結果はキャッシュするので、同じ動画を 2 回問い合わせることはありません。

### パフォーマンスへの配慮（要件：動画の読み込みを絶対に遅くしない）

| 対策 | 内容 |
| --- | --- |
| ページ読み込み完了まで待つ | `load` イベントまで通信ゼロ。YouTube 本体の読み込みと競合しない |
| 再生ページでは動画の再生準備を待つ | `/watch` では本編の `<video>` が再生可能になるまで通信ゼロ（最大 4 秒） |
| 見えている動画だけ | `IntersectionObserver`（画面の上下 600px まで）。スクロールで素通りした動画は問い合わせない |
| 同時 2 件まで・低優先度 | `fetch(..., { priority: 'low' })`。ブラウザは本編の通信を優先する |
| 応答を最小化 | フィールドマスクで約 100 KB → 数百バイト。YouTube がマスクを拒否した場合のみ、自動で通常応答に切り替え |
| キャッシュ | 開示あり 90 日、なし 14 日。リロードや再訪問では通信ゼロ。キャッシュ済みの動画は描画前に消えるのでチラつかない |
| ページ遷移で中断 | YouTube 内で別ページに移ったら、実行中の問い合わせを即中止 |
| エラー時は止まる | 5xx/429 やボット判定が続いたら 30 秒〜15 分休む（連打しない） |
| オフなら完全停止 | DOM 監視も通信も止まる |
| DOM 処理 | 追加・変更された要素だけを見る。2000 件のフィードを一度に挿入しても +40〜70ms 程度（テストで計測。通常の読み込みは数十件ずつ） |

通信量の目安：検索結果を 1 ページ開くと、初回だけ 10〜15 件程度 × 数百バイト。2 回目以降はゼロです。

### プライバシー

- 通信先は `www.youtube.com` のみ。外部サーバーはありません。
- 問い合わせは **Cookie なしの匿名リクエスト** です。アカウントには紐付かず、視聴履歴にも残りません。
- 権限は `storage`（設定とキャッシュの保存）だけです。

## 対象範囲

- 対象：ホーム、検索結果、再生ページの関連動画、チャンネルの動画一覧
  （`ytd-rich-item-renderer` / `ytd-video-renderer` / `ytd-compact-video-renderer` / `ytd-grid-video-renderer` / `yt-lockup-view-model`）
- 対象外：Shorts、プレイリスト・ミックス、広告枠（判定コストに見合わないため）

## 注意（実機確認のお願い）

この拡張機能は、YouTube に接続できない環境で開発しました。そのため **本物の YouTube での動作はまだ確認できていません。**
テストは、実際の YouTube の DOM 構造と API 応答を再現したモックで行っています（下記）。

実機での確認方法：

1. 拡張機能を読み込み、YouTube で商品レビューを検索する（例：「イヤホン レビュー」）
2. ツールバーのアイコンを押す →「このタブで N 件を非表示」と表示されれば動作している
3. DevTools の Network タブで `player?prettyPrint` を絞り込むと、問い合わせが数百バイトで、同時 2 件までであることを確認できる

YouTube 側の仕様変更で動かなくなった場合、まず `extension/src/core.js` 先頭の `CLIENT`（ANDROID クライアントのバージョン）を見直してください。

## テスト

```bash
npm ci
```

```bash
npm test
```

- `tests/unit/` … 判定ロジック（URL 解析、新旧 2 形式の開示検出、キャッシュの期限）
- `tests/e2e/` … 実際の拡張機能を Chromium に読み込み、YouTube を模したページで検証
  - 各種フィード要素で開示ありの動画だけが消え、Shorts・ミックス・広告には触れない
  - リクエストが匿名（Cookie なし）・フィールドマスク付き・同時 2 件以下・ページ読み込み後であること
  - 画面外の動画は問い合わせない／リロードで通信ゼロ・描画前に非表示
  - トグルのオン／オフ、YouTube による要素の再利用、無限スクロール、ページ遷移時の中断
  - 再生ページで本編の再生準備を待つ、マスク拒否時のフォールバック、エラー・ボット判定時のバックオフ
  - 2000 件のフィードでの DOM 処理コスト

CI（GitHub Actions）でも同じテストを実行します。

## ファイル構成

```
extension/
  manifest.json
  src/core.js      判定ロジック（純粋関数、テスト対象）
  src/content.js   DOM 監視・問い合わせ・非表示
  src/content.css  非表示のスタイル（1 ルール）
  src/bridge.js    ページの言語設定などを content script に渡す（数行）
  popup/           トグル UI
  icons/
tests/             unit / e2e
scripts/make_icons.py
```
