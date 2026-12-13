# TVSaver 技術仕様書

## 1. 概要と技術スタック

**TVSaver** は、ブラウザ上で再生される MP4 / WebM / HLS (`.m3u8`) 動画を検出し、ローカルへ自動保存する **Chrome 拡張機能（Manifest V3）** です。  
特に HLS 配信において、**映像と音声が別プレイリストに分離されたストリーム（`#EXT-X-MEDIA:TYPE=AUDIO`）をブラウザ内で無劣化リマックス（再エンコードなし）して 1 本の MP4 として生成できる**点が特徴です。

| 項目 | 採用技術・仕様 |
| --- | --- |
| プラットフォーム | Chrome Extension Manifest V3 |
| 言語 | TypeScript 5.8 (ES Modules) |
| ビルドツール | Vite 6（`vite.config.ts` + Content Script 用 IIFE バンドル `vite.content.config.ts`） |
| テスト | Vitest 3（単体テスト 6 ファイル / 30 ケース） |
| リマックス基盤 | `mux.js` (^7.0.3) + 純 TypeScript 製 ISO BMFF 結合器 (`fmp4Merger.ts`) |
| 暗号化復号 | Web Crypto API (`AES-CBC` / HLS `AES-128`) |
| 外部ランタイム | **不要**（WASM / ローカル FFmpeg なしで完結） |

---

## 2. 全体アーキテクチャ

Chrome MV3 では Service Worker が短時間で休止し、`URL.createObjectURL` などの DOM API が使えません。  
そのため TVSaver は **「制御・状態管理（Background SW）」** と **「重い通信・復号・MP4 合成（Offscreen Document）」** を明確に分離しています。

```mermaid
flowchart TB
  subgraph BrowserPage["Web ページ（タブ）"]
    CS["Content Script<br/>(src/content/index.ts)"]
  end

  subgraph ExtensionUI["拡張機能 UI"]
    Popup["Popup UI<br/>(src/popup/index.ts)"]
  end

  subgraph Background["Background Service Worker"]
    BG["Message Router<br/>(src/background/index.ts)"]
    Det["Network Detector<br/>(src/background/detector.ts)"]
    DNR["DNR Rule Manager<br/>(src/background/dnr.ts)"]
    DL["Download Coordinator<br/>(src/background/downloader.ts)"]
    Store["Session Store<br/>(src/background/store.ts)"]
  end

  subgraph Offscreen["Offscreen Document（非表示 DOM）"]
    OS["Offscreen Router<br/>(src/offscreen/index.ts)"]
    HLS["HLS Downloader<br/>(src/offscreen/hlsDownloader.ts)"]
    M3U8["M3U8 Parser<br/>(src/offscreen/m3u8Parser.ts)"]
    Mux["Muxer / Transmuxer<br/>(src/offscreen/muxer.ts)"]
    Merger["ISO BMFF Merger<br/>(src/offscreen/fmp4Merger.ts)"]
  end

  subgraph ChromeAPI["Chrome APIs"]
    WebReq["chrome.webRequest"]
    DnrAPI["chrome.declarativeNetRequest"]
    DlAPI["chrome.downloads"]
    SessAPI["chrome.storage.session"]
  end

  CS -->|"DOM検出・タイトル通知"| BG
  WebReq -->|"通信監視 (MP4/WebM/HLS)"| Det
  Det --> Store
  Popup <-->|"状態取得・DL開始/中止"| BG
  BG --> DL
  DL <--> Store
  Store <--> SessAPI
  DL -->|"一時Referer/Originルール"| DNR
  DNR --> DnrAPI
  DL -->|"HLS解析・DL指示"| OS
  OS --> HLS
  HLS --> M3U8
  HLS --> Mux
  Mux --> Merger
  HLS -->|"進捗・Blob URL通知"| BG
  DL -->|"ローカル自動保存"| DlAPI
```

### 各コンポーネントの責務

| ディレクトリ / ファイル | 責務 |
| --- | --- |
| `src/content/index.ts` | DOM 上の `<video>` / `<source>` 要素監視（`MutationObserver`）とページタイトル通知。拡張再読み込み時の `Extension context invalidated` 対策（自動 teardown）を含む。 |
| `src/background/detector.ts` | `chrome.webRequest` で全タブの通信を監視し、URL 拡張子・`Content-Type` から MP4 / WebM / HLS を検出。同時にリクエスト時の `Referer` / `Origin` を一時キャッシュする。 |
| `src/background/store.ts` | `chrome.storage.session` への直列化（キュー）付き永続化。タブごとの検出メディア一覧・タイトル・全ダウンロードタスクを保持。 |
| `src/background/dnr.ts` | ホットリンク保護された CDN 向けに、`declarativeNetRequest` のセッションルール（`Referer` / `Origin` 付与）をタスク単位で動的生成・ドメイン拡張・削除。 |
| `src/background/downloader.ts` | ダウンロード全体のオーケストレーション。直接動画は `chrome.downloads` へ直接渡し、HLS は Offscreen Document を起動して処理し、完了した Blob URL を自動保存する。 |
| `src/offscreen/m3u8Parser.ts` | マスター／メディアプレイリスト解析。`#EXT-X-MEDIA:TYPE=AUDIO` 紐づけ、重複 CDN バリアント集約、AES-128 鍵、Byte-Range、fMP4 (`#EXT-X-MAP`)、DRM 判定を担当。 |
| `src/offscreen/hlsDownloader.ts` | 映像・分離音声セグメントの並列取得（最大 5 並列・指数バックオフリトライ・25 秒タイムアウト）、Web Crypto API による AES-128 復号、Blob URL 生成。 |
| `src/offscreen/muxer.ts` | MPEG-TS / 生 ADTS AAC / fMP4 のトラック変換と `mux.js` 制御、コーデック検査（PAT/PMT 解析）、フォールバック判定。 |
| `src/offscreen/fmp4Merger.ts` | 映像 fMP4 と音声 fMP4 を 1 本の 2 トラック MP4 に無劣化結合する純 TypeScript 製 ISO BMFF マージャー。 |
| `src/popup/index.ts` | 検出一覧・画質選択・形式選択・進捗バーの表示。マスターに紐づく音声単体カードの自動非表示や `音声合成` バッジ表示を行う。 |

---

## 3. メディア検出の仕組み

動画の検出は **ネットワーク監視（主）** と **DOM 監視（補助）** の 2 段構えで行います。

1. **ネットワーク監視 (`src/background/detector.ts`)**
   - `onBeforeSendHeaders` でリクエストごとの `Referer` / `Origin` をキャッシュ（最大 1,000 件の FIFO）。
   - `onHeadersReceived` で HTTP ステータス `< 400` のレスポンスを検査し、`detectMediaType()` で `hls` / `mp4` / `webm` を判定。
   - **ノイズ除外**: 直接動画（MP4 / WebM）は `Content-Length` / `Content-Range` から総サイズを算出し、**512 KB 未満** の小さな UI 用ループ動画・プレビューを除外。
   - 検出したメディアは URL 正規化＋ハッシュ ID 化して `chrome.storage.session` へ保存。
2. **DOM 監視 (`src/content/index.ts`)**
   - ページ読み込み時および `MutationObserver`（300ms デバウンス）で `<video>` / `<source>` の `src` を収集し、ネットワーク監視で拾いにくいケースを補完。
   - `document.title` を Background へ送信し、保存ファイル名の初期値に利用。

---

## 4. HLS ダウンロード〜無劣化 MP4 合成シーケンス

ユーザーがポップアップで「ダウンロード」を押してからローカルに `.mp4` が保存されるまでの流れです。

```mermaid
sequenceDiagram
  autonumber
  actor User as ユーザー
  participant Popup as Popup UI
  participant BG as Background SW
  participant DNR as DNR Session Rules
  participant OS as Offscreen Document
  participant CDN as 配信サーバー (CDN)
  participant DL as chrome.downloads

  User->>Popup: 画質・形式(MP4)を選択して「ダウンロード」
  Popup->>BG: POPUP_START_DOWNLOAD (mediaId, variantUrl, filename, outputFormat)
  BG->>DNR: 一時ヘッダールール作成 (Referer / Origin)
  BG->>OS: Offscreen Document 起動 & OFFSCREEN_START_HLS (url, audioUrl)

  OS->>CDN: 映像プレイリスト (.m3u8) 取得
  opt audioUrl が存在 & outputFormat == "mp4"
    OS->>BG: OFFSCREEN_ADD_DNR_DOMAINS (音声CDNドメイン追加)
    OS->>CDN: 音声プレイリスト (.m3u8) 取得
  end

  OS->>BG: OFFSCREEN_ADD_DNR_DOMAINS (全セグメント/鍵ドメイン追加)

  loop 最大5並列 (映像 + 音声の全セグメント)
    OS->>CDN: セグメント / AES-128鍵 を fetch (credentials: include)
    OS->>OS: 必要なら Web Crypto API で AES-128-CBC 復号
    OS-->>BG: OFFSCREEN_PROGRESS (進捗%, バイト数)
    BG-->>Popup: ポーリングで進捗バー更新
  end

  OS->>OS: muxer.ts + fmp4Merger.ts で無劣化 MP4 合成
  OS->>OS: URL.createObjectURL(blob)
  OS->>BG: OFFSCREEN_COMPLETE (blobUrl, actualExtension)

  BG->>DNR: 一時ヘッダールール削除
  BG->>DL: chrome.downloads.download (saveAs: false, conflictAction: uniquify)
  DL-->>BG: 完了イベント (onChanged: complete)
  BG->>OS: OFFSCREEN_REVOKE_BLOB (メモリ解放)
  BG->>OS: アクティブタスク 0 件なら 30 秒後に Offscreen を自動終了
```

---

## 5. HLS パーサとバリアント整理 (`m3u8Parser.ts`)

### 5.1 マスタープレイリスト解析と重複集約

商用配信（CDN 冗長化構成）では、同一解像度・同一ビットレートのストリームがプライマリ／バックアップ CDN 用に 2 重定義されていることが多くあります。TVSaver では以下のルールで整理します。

1. `#EXT-X-MEDIA:TYPE=AUDIO` から `GROUP-ID` ごとに `{ url, name, language, channels }` を収集（`DEFAULT=YES` を優先）。
2. 各 `#EXT-X-STREAM-INF` に対して **セマンティックキー** を生成：
   `resolution :: bandwidth :: videoCodec :: frameRate :: audioSemanticKey`
3. 同一セマンティックキーの 2 件目以降（バックアップ CDN 等）は自動で除外し、**プライマリ（先頭）のみ採用**。
4. 同じ解像度・ビットレートでも `H.264` vs `HEVC`、`30fps` vs `60fps`、音声言語などが異なる場合は両方残し、プルダウンのラベルに識別子（例: `720p · 3.2 Mbps · HEVC (音声合成)`）を自動付与。
5. 解像度（高さ）降順 → ビットレート降順でソート。

### 5.2 メディアプレイリスト解析と暗号化・DRM 判定

| HLS タグ | TVSaver の挙動 |
| --- | --- |
| `#EXT-X-KEY:METHOD=AES-128` (`KEYFORMAT` なし / `identity`) | **対応**。16 byte 鍵を取得キャッシュし、指定 IV またはメディアシーケンス番号から生成した IV で `AES-CBC` 復号。 |
| `#EXT-X-KEY:METHOD=SAMPLE-AES` / 非 `identity` の `KEYFORMAT` (Widevine / FairPlay 等) | **DRM 保護として検出・中断**（明確なエラーを表示し、回避処理は行わない）。 |
| `#EXT-X-MAP` | fMP4 の初期化セグメント（`init.mp4`）として取得・復号し先頭に配置。 |
| `#EXT-X-BYTERANGE` | `Range: bytes=start-end` ヘッダー付きで取得（サーバーが `200 OK` で全体を返した場合はクライアント側でスライス）。 |
| `#EXT-X-DISCONTINUITY` | 不連続フラグを記録し、単一ストリーム時は `.ts` フォールバック、分離音声合成時はタイムラインを単調補正。 |

---

## 6. 映像＋音声の無劣化 MP4 合成 (`muxer.ts` / `fmp4Merger.ts`)

WASM 版 FFmpeg を使わず、**数十 KB の純 JS 実装で 1 GB クラスの動画も高速・低メモリで合成できる**のが本ツールの核となる設計です。

```mermaid
flowchart LR
  subgraph VideoIn["映像入力"]
    VTS["MPEG-TS (H.264)"] -->|"mux.js Transmuxer<br/>(remux: false)"| VF["映像 fMP4<br/>(init + moof/mdat)"]
    VFMP4["fMP4 (H.264/HEVC等)"] --> VF
  end

  subgraph AudioIn["音声入力"]
    ATS["MPEG-TS (AAC)"] -->|"mux.js Transmuxer<br/>(remux: false)"| AF["音声 fMP4<br/>(init + moof/mdat)"]
    AADTS["生 ADTS AAC<br/>(ID3 PTS対応)"] -->|"mux.js Adts +<br/>AudioSegmentStream"| AF
    AFMP4["fMP4 (AAC等)"] --> AF
  end

  VF --> Merger["fmp4Merger.ts<br/>ISO BMFF 2トラック結合"]
  AF --> Merger
  Merger --> Out["単一 MP4 Blob<br/>(ftyp + moov[trak1,trak2] +<br/>時系列インターリーブ moof/mdat)"]
```

### 技術的な重要ポイント

1. **`remux: false` による安全なトラック抽出**
   - 音声分離配信の映像 TS には、PMT 上に「空の音声 PID」が宣言されている場合があります。`mux.js` のデフォルト（`remux: true`）だと来ない音声データを待ち続けて出力が空になるため、`remux: false` を指定して `segment.type`（`video` / `audio`）単位で確実に抽出します。
2. **ISO BMFF ボックス結合 (`fmp4Merger.ts`)**
   - **Init 結合**: `ftyp` + `moov`（`mvhd` の `next_track_ID = 3`・`duration = 0`、映像 `trak` を `track_ID = 1`、音声 `trak` を `track_ID = 2`、`mvex` 内に両 `trex` を格納）を再構築します。コーデック固有ボックス（`avcC`, `hvcC`, `esds`, `mp4a` 等）はそのまま保持されるため、fMP4 入力なら HEVC 等のコーデックも無劣化で通ります。
   - **ゼロコピー `mdat`**: 各フラグメントは数百バイト〜数 KB の `moof` のみ複製してパッチし、巨大な `mdat` 本体は元の `Uint8Array` の `subarray` をそのまま `Blob` に渡すため、1 GB 級の動画でもメモリ倍増を防ぎます。
   - **`default-base-is-moof` (`0x020000`) 付与**: `mux.js` が省略する `tfhd` フラグを自動補完し、Windows エクスプローラーのプロパティやデスクトッププレイヤー（Windows メディア プレーヤー / QuickTime / VLC）での互換性を確保しています。
3. **A/V 同期と `#EXT-X-DISCONTINUITY` 対策**
   - 映像・音声ともに元タイムスタンプ（`keepOriginalTimestamps: true`）を保持したまま抽出し、`trun` サンプル長から各フラグメント長を算出。
   - CM 挿入等で PTS が 0 に巻き戻る不連続点があっても、`normalizeMonotonicTimeline()` が単調増加になるよう `tfdt` を自動リベースします。
   - 映像・音声の開始時刻差が 30 秒未満なら共通最小時刻を引くことで **ミリ秒単位の相対 A/V オフセットを保持** し、時系列順に `moof` + `mdat` をインターリーブ（`mfhd.sequence_number` を 1 から連番振り直し）します。
4. **安全なフォールバック**
   - 合成できないコーデック・形式の場合はダウンロード全体を失敗させず、映像のみ保存しつつ失敗理由（例: `非対応コーデック (audio: 0x...)`）をポップアップの警告欄へ表示します。

---

## 7. 認証・ホットリンク対策 (`dnr.ts`)

多くの動画 CDN は `Referer` / `Origin` ヘッダーを検証するため、拡張機能からの直接 `fetch` や `chrome.downloads` が `HTTP 403` で拒否されることがあります。TVSaver は以下の仕組みでこれを解決しています。

- **セッションルール方式**: ダウンロード開始時に `chrome.declarativeNetRequest.updateSessionRules` で一時ルール（ID 範囲 `10000`〜`900000`）を登録し、完了・エラー・中止時に必ず削除します。
- **2 つの適用モード**:
  - `extension_fetch`（HLS 用）: `initiatorDomains: [chrome.runtime.id]` に限定して適用。
  - `browser_download`（直接 MP4/WebM 用）: `chrome.downloads` はタブ外（`TAB_ID_NONE = -1`）で動作するため、`tabIds: [-1]` かつ対象ドメインに限定して適用。
- **複数 CDN ドメインの動的拡張**: マスター → バリアント → セグメント／鍵／別音声でドメインが変わるケースに対応するため、解析で見つかった全ホスト名を `expandHeaderRuleDomains()` でルールへ動的に追加します。
- **`Origin` リーク防止**: 元リクエストに `Origin` がなく `Referer` のみの場合、`chrome-extension://<id>` が送信されないよう `Origin` ヘッダーを明示的に `REMOVE` します。

---

## 8. 状態管理・ライフサイクル・耐障害性

```mermaid
stateDiagram-v2
  [*] --> fetching_playlist: HLS開始
  [*] --> saving: 直接MP4/WebM開始
  fetching_playlist --> downloading: プレイリスト解析完了
  downloading --> muxing: 全セグメント取得完了
  muxing --> saving: MP4/TS Blob生成完了
  saving --> completed: chrome.downloads完了
  fetching_playlist --> cancelled: ユーザー中止
  downloading --> cancelled: ユーザー中止
  muxing --> cancelled: ユーザー中止
  saving --> cancelled: ユーザー中止
  fetching_playlist --> error: 通信/DRMエラー
  downloading --> error: 401/403/リトライ上限
  saving --> error: 保存エラー
  cancelled --> fetching_playlist: 再試行
  error --> fetching_playlist: 再試行
```

- **タブを閉じても DL が継続する理由**:
  - 検出メディア一覧はタブ閉鎖時（`chrome.tabs.onRemoved`）に削除されますが、ダウンロードタスクは Background SW + Offscreen Document + `chrome.downloads` で独立実行されるため中断されません（Chrome 本体の終了時のみ中断）。
- **ストレージ競合防止**:
  - `src/background/store.ts` は Promise チェーンによる直列化キュー（`serialized()`）を通して `chrome.storage.session` へ読み書きし、並列イベントによる状態の上書き消失を防いでいます。
- **自動保存**:
  - `chrome.downloads.download` に `saveAs: false`・`conflictAction: 'uniquify'` を指定し、確認ダイアログなしで既定のダウンロードフォルダへ自動保存します（同名ファイルは連番付与）。
- **Offscreen Document の省リソース設計**:
  - 実行中タスクが 0 件になると 30 秒のアイドルタイマー後に Offscreen Document を自動クローズし、メモリ消費を抑えます。

---

## 9. ビルド・テスト構成

```bash
npm run typecheck   # tsc --noEmit による型チェック
npm test            # Vitest による単体テスト実行 (tests/*.test.ts)
npm run build       # dist/ へプロダクションビルド (popup / background / offscreen + content IIFE)
```

### テストスイート一覧 (`tests/`)

| テストファイル | 検証内容 |
| --- | --- |
| `url.test.ts` | URL 正規化、MIME / 拡張子からのメディア種別判定、`Content-Range` サイズ解析 |
| `filename.test.ts` | ファイル名サニタイズ、解像度サフィックス・拡張子付与 |
| `m3u8Parser.test.ts` | マスター／メディア解析、AES-128 IV、fMP4 Byte-Range、DRM 検出、CDN 重複集約・コーデック別ラベル |
| `muxer.test.ts` | MPEG-TS PAT/PMT コーデック検査、HEVC / Discontinuity 時の `.ts` フォールバック |
| `fmp4Merger.test.ts` | 2 トラック fMP4 結合、A/V オフセット保持、生 ADTS AAC 合成、`default-base-is-moof` 付与、不連続 PTS 補正、`remux: false` 回帰検証 |
| `store.test.ts` | `chrome.storage.session` の直列化更新・タブ別クリーンアップ |

---

## 10. 制約事項・既知の制限

- **DRM 保護コンテンツ**: Widevine / PlayReady / FairPlay / `SAMPLE-AES` 等の DRM 付きストリームには非対応です（検知時にエラー終了）。
- **ライブ配信（`#EXT-X-ENDLIST` なし）**: 現在の実装は取得時点のプレイリストに含まれるセグメントのみを取得する VOD 向け設計です。
- **巨大動画のメモリ制約**: `mdat` はゼロコピーですが、全セグメントをメモリ上の `Uint8Array[]` に保持してから `Blob` 化するため、数 GB を超える超長時間動画ではブラウザのメモリ上限に達する可能性があります（将来的な対策としては File System Access API / `showSaveFilePicker` によるストリーミング書き出しが有効）。
- **CM 挿入（SSAI）**: 同一プレイリスト内に CM セグメントが混在するサーバーサイド広告挿入（SSAI）では、CM を含めた全体が保存されます（`#EXT-X-DISCONTINUITY` 自体はタイムライン補正で再生可能）。
