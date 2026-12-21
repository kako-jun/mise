# アーキテクチャ

## 技術構成

- **Cloudflare 内**で配信、API、データベースを扱う。
- API とサーバー側処理は **Cloudflare Workers + Hono**（`src/index.js`、`src/seo.js`）。
- データベースは **Cloudflare D1**（`migrations/`）。
- 画像（ファビコン・サムネイル）は **Cloudflare R2**（バケット `mise-media`、バインディング `MEDIA`）。Worker の `/icon/<k>.webp`・`/thumb/<k>.webp`（`src/media.js`。R2 のキーは `icon/`・`thumb/`）が配信する。ファビコン・サムネイルとも名前はサイト固定（`sha256(site_id)` の先頭 32 桁。1 サイト 1 枚・上書き・世代管理なし。#163）。URL は `?v=`（ファビコンは内容ハッシュの先頭 8 桁、サムネイルは撮影時刻由来）で、Worker は query を無視して R2 を引く。`v` が正しい形の URL は immutable・1 年キャッシュ、`v` 無し・不正な `v` は 200 で短いキャッシュ（3600 秒）。過渡期は `favicon_v` が NULL の旧データが内容ハッシュ名の `/icon/<hash>.webp`（v なし）のまま引かれる。`ETag`/304 に対応、無ければ 404。`MEDIA` が無い環境（バケット未作成・未設定）でも Worker は落ちず 404 を返す。`/icon/`・`/thumb/` は共有キャッシュ（`caches.default`）に入れない（immutable で別に長期キャッシュする。`src/usage.js` の `isCacheable`）。サムネイル（#130）は `sites.thumb_path`（0028）の API 項目 `thumb_url`・`thumb_lqip` として返す。取得状態・再試行・除外は D1 の `site_media_jobs`（0033）、bytes は R2。撮影 runner は Worker 外で、bytes を直接 R2 API へ送る（[nightly.md](../operations/nightly.md#画像キューd1r2)）。全通信は検査付きフィルタリングプロキシを通し、サンドボックス内で動かす（[collection/thumbnails.md](../collection/thumbnails.md#作法量産ジョブ)）。
- 画面は **HTML / CSS / JavaScript**（`public/`）。UI フレームワークは使わない。Astro は採用しない。
- 3D は **Three.js**。ソースは `src/client/globe.js`、three 本体は `vendor/three.module.js`（同梱）。`npm run build:globe`（esbuild で minify・tree-shake）が `public/globe.js` を生成する。globe を変えたら再ビルドして生成物もコミットする（直接編集しない）。`public/land-110m.geojson` は `scripts/slim-land.mjs` で軽量化済み（小数 2 桁・property 除去）。
- 配信: `wrangler.jsonc` の `assets.run_worker_first` に `/*` と、静的ファイルの拡張子ごとの除外（`!/*.js` など）を指定する。`/api/*`・`/`・範囲ページ（`/jp/` `/us/` `/all/`、末尾スラッシュなしは `/jp/` へ 301）・`/sitemap.xml` は Worker が返し、それ以外（`/robots.txt`・`/style.css` など）は `public/` の静的ファイル。**`/icon/*.webp` は Worker が返す必要があるので、`run_worker_first` の除外に `!/*.webp` を入れない**（除外すると静的ファイル扱いになり、無いときに Worker に届かず空の 404 になる。`public/` には `.webp` を置かない）。`public/` に新しい拡張子の静的ファイルを足すときは除外も足す（[seo.md](seo.md)）。範囲ページは `/jp/` のように階層の下から返るため、`index.html` は CSS・JS・地球儀の資源をすべて絶対パス（`/style.css` など）で参照する。

## API

| エンドポイント | 内容 |
|---|---|
| `GET /api/scopes` | 範囲として選べる国（サイトが 1 件以上ある国、件数の多い順）・区画（サイトが 1 件以上ある区画、コード順。#127）と全体の件数。`{total, countries:[{code, count}], regions:[{code, count}]}`。集計表 `scope_counts` から読む（[data-model.md](./data-model.md) の「カテゴリ件数の集計表」） |
| `GET /api/categories?scope=` | カテゴリの木。サイト件数は自身と全子孫の所属サイトを数える（集計表 `category_counts` から読む。再帰 CTE で数え直さない）。`scope` は `jp` `us` などの国コード（小文字）、区画 `jp-13` `us-ca`（`JP-13` のように区画だけは大文字も可。#127）、または `all`（省略は `all`）。件数はその範囲内だけ。範囲内に 0 件のカテゴリも返す。不正な `scope`（`jp-` `jp-1234` `JP` など）は 400。サイトの無い区画（`jp-99`）はエラーにせず 0 件で返す |
| `GET /api/sites?scope=&category=&q=&tag=&limit=&cursor=&page=` | サイトの 1 ページ分（`{ items, next_cursor, total, total_capped }`）。カーソル方式: `limit`（既定 40、1〜100。100 超は 100 に丸め、0・負数・数字以外は 400）と、前の応答の `next_cursor`（並びのキー値の配列を JSON → base64url にした不透明な文字列。不正は 400）。`next_cursor` が `null` なら末尾。`total` と `total_capped` は先頭の応答（`cursor` なし）にだけ入る。**総件数は上限付き**: `q`・`tag`・葉でないカテゴリの絞り込みでは `TOTAL_CAP`（1,000。`src/sites.js`）件までしか数えず、超えると `total = 1000`・`total_capped = true`（画面は「1,000+」）。末尾まで届いた先頭ページ（0 件を含む）、範囲（国）だけの絞り込み（集計表 `scope_counts`）、直下が葉のカテゴリだけの絞り込み（集計表 `category_counts`）は常に正確（`total_capped = false`）。詳しくは下の「読み取りの設計」。`category` はそのカテゴリ直下（存在しない id は 404）、`q` は名前・紹介文・URL・タグ名（日英）の部分一致（検索はサーバー側。NFKC + 小文字化 + ひらがな/カタカナ同一視、空白区切りの複数語は AND、先頭に `-` を付けた語は除外、100 文字まで）。`tag` はタグの日本語名か英語名のどちらでも完全一致で絞る（複数指定は AND、最大 5 個。6 個以上、または 1 個が 101 文字以上は 400）。`page`（1〜999999、範囲外は 400）は開始位置の指定で `cursor` が無いときだけ有効（`?page=N` の直リンク用）。範囲で絞る（`country_code` が NULL のサイトは `all` にだけ出る）。各サイトに所属カテゴリ `category_ids`（空配列は「未分類」）。実装は `src/sites.js`（SSR と共有）。並びは [ui.md](ui.md#一覧検索結果の既定の並び) |
| `GET /api/picks?scope=` | ピックアップ用に範囲内からランダム 3 件（`/api/sites` と同じ形） |
| `GET /api/activity?scope=` | 掲載総数と直近 7 日の日別登録数（HUD 用。範囲内だけ） |
| `POST /api/requests` | 申請（推薦・取り下げ・訂正）の受付のみ。同一オリジンの JSON（連絡先は受け付けない）。常に `no-store`。仕様・レート制限は [operations/requests.md](../operations/requests.md) |
| `GET /` `/:scope/` `/:scope` `/:scope/:sub/` `/:scope/:sub` | `index.html` に範囲と URL に応じた内容を差し込んで返す（[seo.md](seo.md)）。`/` は既定範囲（日本）と同内容。区画は `/jp/13/`。サイトが 1 件も無い国・区画・不正な値は 404、大文字は小文字へ 301 |
| `GET /sitemap.xml` | D1 から動的生成 |

`/api/sites?category=recent` は仮想の新着フォルダ。登録から 30 日未満の通常掲載を、登録日時の降順・サイト ID の昇順で返す。通常の分類を返す `/api/categories` には含めない。登録日の範囲と並びは migration 0031 の範囲別索引で引く。総件数が上限付きのとき、SSR のページャーは `next_cursor` がある間は次ページを案内し、総ページ数の表示は省く。

`/api/*` は（範囲内の）全件返しで、成功応答に `Cache-Control: public, max-age=30`、4xx/5xx に `no-store` を付ける（更新が速やかに反映されるよう短く。ページング・カーソル化は構想: [ideas/scope-and-search.md](../ideas/scope-and-search.md)）。ブラウザ用で、外部向け公開 API としては設計していない。

## 読み取りの設計（D1 の課金とプラン。#126）

D1 は**スキャンした行数**（`rows_read`）で課金する。プランは **Workers Paid（$5/月、アカウント単位）を契約済み**。Paid は読み取り 月 250 億行・書き込み 月 5,000 万行が込みで、超過は読み取り $0.001/百万行・書き込み $1/百万行。無料プラン（Workers Free）は読み取り 1 日 500 万行・書き込み 1 日 10 万行で、超えるとクエリが失敗する。**容量**: Free はアカウント合計 5GB・1DB あたり 500MB まで。Paid は 5GB 込み（超過 $0.75/GB-月）・1DB あたり 10GB まで（アカウント合計は 1TB）。R2 Standard は無料枠が保存 10GB-月・Class A 100 万/月・Class B 1,000 万/月、超過は保存 $0.015/GB-月・Class A $4.50/百万・Class B $0.36/百万、egress 無料（実際に使い始めるには有効化の操作が要る。アカウントで未有効だと API が code 10042 を返す）。出典: <https://developers.cloudflare.com/d1/platform/pricing/> ・ <https://developers.cloudflare.com/d1/platform/limits/> ・ <https://developers.cloudflare.com/r2/pricing/>（2026-11-19 確認）。いつでも無料プランに戻せるため、設計は**無料プランに戻しても動く余地**を維持する（以下の無料プラン基準の見積りは「無料プランに戻した場合」）。原則は「**1 画面あたりの読み取り行数が、サイトの件数に依らず一定**」:

1. **集計表**（0022）: カテゴリ・範囲の件数は全件を数えず表から読む（[data-model.md](data-model.md)）。
2. **キーセットのページング**: 次ページは `cursor`（並びのキー値）で続きから。1 つの `A OR B OR C` の条件にすると SQLite は並びの索引を先頭から走査してしまう（深さに比例。実測 9,000 件目の次で 3.4 万行）ので、`cursorTerms()`（`src/sites.js`）が項ごとの範囲条件（前のキーが等しい + このキーが後ろ）に分け、項を並びの順に前から取って連結する（各項は索引を直接引ける）。各項の `ORDER BY` はその項で決まっていないキーだけにする（全キーで並べると、同じ日時が大量に続く一括投入の塊で一時 B-tree になり、同値の行を毎回全部読む）。IN で引く計画（下の 4）のときだけ、範囲条件を足すと索引の走査に切り替わって IN が効かなくなるので、1 本の `A OR B OR C`（`afterCursor()`）を使う（ただし稀なタグでも該当が `TAG_IN_MAX` = 300 件を超えるときは、続きのページでは IN を使わず `EXISTS` に切り替える。ページごとに該当サイトの全件を取り出し直すより安い）。計画は先頭ページで決めて isolate のメモリに 10 分覚え、続きのページは使い回す（ページごとにタグの該当数を数え直さない）。残るオフセット方式は SSR の `?page=N`（クロール用のページ番号 URL。深いページほど読む）だけ。
3. **総件数は上限付き**: `TOTAL_CAP = 1000`。これを超える `q`・`tag` は `LIMIT 1001` で数えるのをやめる（`total_capped`）。末尾まで届いたときは読んだ行数から正確に分かる（追加の読み取りなし。q の 0 ヒットは、1〜2 文字なら全件走査 1 回、3 文字以上は下の 7 の索引で数行）。
4. **件数で計画を切り替える**（`planQuery()`。結果と並びはどの計画でも同じで、読み取りだけが変わる。`tests/search-plan.test.mjs` が参照実装と全ページ連結の一致を検査）:
   - カテゴリ: `category_counts`（集計表）から件数を点で読み、費用の見積り（IN 形 ≒ 所属数 × 7、EXISTS 形 ≒ 41 × 母数 ÷ 該当数 × 3）が小さい方を選ぶ。小さいカテゴリは `s.id IN (所属サイト)`、大きいカテゴリは並びの索引を走査して `EXISTS` で確かめ 1 ページ分で止まる。
   - タグ: タグごとの該当サイト数を `TAG_DRIVE_MAX + 1`（1,001）まで数え、**1,000 以下の一番稀なタグ**はタグの索引（0023・0024）から `IN (… UNION …)` で引く（一覧・件数とも該当数に比例）。超えるものは並びの索引を走査して `EXISTS`。単独のタグが 1,000 を超えるときは総件数を数えない（上限付き）。
5. **ピックアップ**: `ORDER BY RANDOM()` をやめ、乱数の rowid を 40 個（足りなければ 80 個で 1 回だけ引き直す）まとめて `rowid IN (…) AND bulk_import = 0 AND 範囲` で引く棄却抽選にする。範囲内の件数（`scope_counts`）が 50 以下なら従来の `ORDER BY RANDOM()`。「乱数位置の次の該当行」方式は、一括投入の塊の直後の 1 件に当たりが偏った（本番相当データで 1 件が 86%）ため採らない。
6. **活動**: `(bulk_import, date(registered_at))` の索引（0025）で直近 7 日だけを引く。
7. **検索語は全文索引（FTS5 trigram。0027）で引く**（#126 第3段。`planQuery()` が `q` も計画する）:
   - 3 文字以上の語は、まず索引の該当数を `TOTAL_CAP + 1`（併用ありは `FTS_EXTRA_PROBE` + 1 = 3,001）まで数える。**1,000 件以下なら件数も一覧も索引**（`s.rowid IN (SELECT rowid FROM sites_fts WHERE sites_fts MATCH ?)` + `instr` の確認。読み取りは該当数に比例。10 万件で 0 ヒット 10 万行 → 数行、プログラミング 4.6 万行 → 約 2,700 行）。**超えたら一覧は従来の「並びの索引を走査して `instr` で確かめる」形**（該当が多い語はこの形が 41 件で止まるので安い。索引で一覧を引くと該当数の約 4.4 倍読んで悪化する）で、総件数は数えず `1,000+`（`total_capped`）。範囲・カテゴリ・タグを併用していて該当が 3,000 件以下のときだけ、総件数を索引から数える（一覧は走査のまま）。
   - 1〜2 文字は instr（trigram の `MATCH` は 3 文字未満をエラーにせず 0 件で返す）。
   - **索引を使わない**: 稀なタグで引ける（タグの索引から ≤1,000 件。そちらが既に小さい）・小さいカテゴリ（IN 形で所属 ≤1,000 件）・索引が未構築（`fts_state.ready = 0`）・表が無い（ロールバック後。`planQuery()` が例外を握って instr）。
   - 判断（`qMode`）は計画に含めて先頭ページで決め、続きのページは使い回す（`planKey` に `q` を含める）。ただし索引の計画は使う前に `fts_state.ready` を 1 行で確かめ（作り直し中・表なしなら計画し直して instr）、索引の経路の実行時の失敗も instr でやり直す。結果と並びは経路によらず同じ（`tests/search-fts.test.mjs` が索引の経路・instr の経路・独立した参照実装の全ページ連結と total を比べる）。
   - 1〜2 文字の検索は 10 万件で最悪 約 10 万行/回のまま残る（検索ログで割合を見てから、日本語の 1+2gram の補助索引などを判断する）。
   - **除外検索（#349）**: 語の先頭の `-`（`splitQuery()` が肯定語と除外語に分ける）は MATCH に入れず、索引の経路でも `instr(s.search_text, ?) = 0` の NOT 条件を重ねて効かせる（一覧・総件数の両方。関連度の段の絞り込みでも同じ）。除外語があるときは「数えずに上限付きで返す」判定（`qOver`）を使わない（除外で上限以下になりうるため。通常の数え方か、filters 経由で除外も含む `qCountViaFts` で数える）。除外だけの検索は FTS を使わず instr の経路で、関連度の段も付けない。

8. **検索の関連度の段（#301。0041 の `site_search_keys`）は鍵の索引で引く**: 先頭ページの計画で検索語（URL の形の語は `scheme://`・`www.`・末尾の `/` を除いた語も。[ui.md](ui.md#一覧検索結果の既定の並び)）の鍵に一致するサイトを `RELEVANCE_MAX + 1`（101）件まで数え（鍵の索引で 候補数 × 101 行まで）、1〜100 件なら段を使う。URL の形の語で段のサイトが部分一致の外にあるときだけ、先頭ページの総件数を数える経路でその数を段から数えて足す（段のサイトだけを読む。100 件以下）。段の一覧は鍵の表を外側に固定（`CROSS JOIN`）して該当サイトだけを読み、並べ替えは id と並びのキーだけで行って画面の列は 1 ページ分だけ作る（全行で作るとタグ・カテゴリの副問い合わせを該当数ぶん読む）。段のあとの「その他」は従来の計画・従来の並びのまま、鍵の一致したサイトだけを相関の `NOT EXISTS`（主キーの点引き）で除く（`s.id NOT IN (SELECT …)` は走査する行ごとに一時表を引くぶん読み取りに数えられ、走査の読み取りがほぼ倍になった）。総件数の数え方は変えない（段の有無で集合は同じ。URL の形の語の段の外の分だけ足す）。**前方一致の段**は「長さ T 以下の前方一致の鍵を持つサイト」というサイトごとに決まる条件で、T は先頭ページで決めてカーソルに入れる（Worker ごとの計画のキャッシュ・途中のデータ追加・0042 の有無に依らず、ページをまたいで集合が変わらない）。T を決めるときは鍵の主キーの範囲（`key > 語 AND key < 語 || U+10FFFF`）で 101 行まで数え、100 行以下なら T = 200（全部）。超える語は式インデックス（0042 の `(length(key), key)`）を `length(key) IN (語の長さ + 1 … 200)` と鍵の範囲で短い順に 101 行目まで引き、その長さ − 1 を T にする（語の長さ以下なら 0 = 段なし）。0042 が無く 100 行を超える語は T = 0。段の一覧は T < 200 なら 0042 を `length(key) IN (… T)` で引き（読むのは長さ T 以下の鍵だけ）、T = 200 なら主キーの範囲。続きのページで 0042 が消えていたら主キーの範囲で読み直す（同じ集合。読み取りはその語で始まる鍵の数に比例する縮退）。段の一覧で読む鍵は 1,000 行（`PREFIX_HARD`）で止め、1 回の閲覧の途中で同じ語の長さ T 以下の鍵が 900 行以上増えたときだけ、超えた分のサイトは段にも「その他」にも出ない（読み取りの上限を優先した縮退）。それ以外の追加では、増えた鍵の行数だけ読み取りが増える。「その他」からは、完全一致のサイトを主キーの点引きで、前方一致の段のサイトを「長さ T 以下の前方一致の鍵がある」の相関 `NOT EXISTS`（`site_id` の索引。1 行あたり鍵の数行）で除く。鍵の表を引くのは、行の値だけで分かる必要条件（ホスト名・`www.` の後・名前のどれかがその語で始まる）を満たす行だけ（1 文字の語でも引く行はその文字で始まる行に限られる）。5 万件の実測で全ページ合計は main 比 `x` +3.5%・`s` +4.9%、`?page=20`（limit 40）は `s` 2,062 → 2,670・`sa` 10,456 → 10,959（前の版の json_each 相関は 71,688・69,888）。`json_each` は使わない（相関の条件に使うと走査する行ごとに json の行が読み取りに数えられ、1,489 → 5,189 行に増えた）。1 リクエストの D1 の文は、計画（先頭ページ）2〜3・段ごとに一覧 1（`?page=N` で段を越えるときは件数 1）・その他（`cursorTerms` の項の数）・総件数 1〜2 で、`limit=1` の最悪でも 12 以下（`tests/search-relevance.test.mjs`）。完全一致が 100 件を超える語は 2 つの段とも使わない。部分一致の段は、段の中を語に近い順に並べる手がかりが無く、該当を全部読む必要があるので作らない。5 万件（`PROD_SHAPE=1`）・ローカル D1 の実測で、先頭ページの増分は鍵を数える数行〜約 260 行（完全一致 77 件の語）、全ページをたどった合計は +0.1〜0.6%（表は Issue #301）。
   - 段を使うかは先頭ページで決め、続きのページはカーソルの形（先頭に段の値があるか）に従う（途中で計画が変わっても並びを変えない）。表が無い（未適用・ロールバック後）ときは段を使わず、段つきのカーソルが来ても例外にせず既定の並びの位置として続ける。

10 万件の実測（rows_read。第2段の PR 本文の表）は `scripts/bench/`（合成データの投入 `gen-synthetic-sites.mjs`（`PROD_SHAPE=1` で一括投入が連続・日時同値の本番の形）と計測 `bench-search.mjs`・`bench-traverse.mjs`（全ページ合計と 1 ページの最大・ピックアップの偏り）。ローカルの D1 だけ）で再現できる。**同値の多いデータで測ること**（合成データだけの表は誤解を招く）。新しい形のクエリを足したら、**D1 本番で一度試す**（複合 SELECT の項数上限などローカルで出ない失敗がある。手順は [deploy.md](../operations/deploy.md#検索計画と索引023025を本番へ適用する手順issue-126-第2段)）。

### 1 リクエストの読み取り行数の観測とキャッシュ（#157）

目的は、料金の暴走（攻撃・バグ）に気づくことと、**結果を変えずに**同じ URL の繰り返しで D1 を読み直さないこと（全体の方針と検知は [usage-guard.md](../operations/usage-guard.md)。込みの枠はアカウント全体［全 Worker と Pages Functions・全 D1］のもので、mise はその内数）。実装は `src/usage.js`（`src/index.js` の最初のミドルウェア）。

- **観測**: D1 のバインディングを包み（`meterDb`）、リクエストごとに `meta.rows_read` を合計して診断用の応答ヘッダ **`X-D1-Rows-Read`**（数値のみ。キャッシュのヒットは `0`）と `X-Cache`（HIT/MISS）に出す。**これらのヘッダは環境変数 `DEBUG_ROWS` が有るときだけ付く**（コストの指標を攻撃者に渡さないため、本番では出さない。`wrangler.jsonc` の `vars` には書かず、ローカル専用の `.dev.vars`［git 管理外］に `DEBUG_ROWS=1` と書く）。合計が `ROWS_WARN`（20,000 行。通常の一覧は数百〜数千行）を超えたリクエストだけ `console.warn` に 1 行の JSON（`event: "d1-rows-read-high"`・`rows_read`・`stmts`・`path`・`query_length`）を出す。**検索語・URL のクエリは載せない**（長さだけ）。大量リクエストでログが洪水にならないよう閾値は高くしてある。`first()` は meta を返さないので `all()` で実行して先頭行を返す（結果は同じ。`first(col)` で列が無いときは D1 と同じく投げる）。`raw()` は meta を返さないので行数を数えられない（現在の呼び出しは無い）。
- **共有キャッシュ**: `caches.default`（Cache API）に GET の応答を `CACHE_TTL` = 60 秒保存する。対象は `/api/sites`・`/api/categories`・`/api/scopes`・`/api/activity`・`/api/feed-mix`（seed で決まる決定論の抽選なので、同じ URL は同じ結果。#160）・`/sitemap.xml` と、範囲ページ・`/about/` の HTML（`/icon/` と他の `/api/*` は対象外）。ヒットなら D1 を読まず保存した応答を返す（`X-Cache: HIT`・`X-D1-Rows-Read: 0`）。保存するのは 200 と、画面側の 404（範囲外のページ番号など。判定に D1 を数十万行読むことがあった）だけ。**対象外**: `/api/picks`（毎回ランダム。キャッシュすると結果が変わる）・POST（`/api/requests`）・`Authorization` 付き・4xx/5xx の API 応答。
  - **キャッシュキーは「デプロイのバージョン ID + URL（クエリ込み）」**。`caches.default` はデプロイで消えないので、`wrangler.jsonc` の `version_metadata` バインディング（`CF_VERSION_METADATA`）の `id` をキーに入れ、**デプロイするとキャッシュが切り替わる**（旧バージョンの保存分は使われず、TTL で消える）。バインディングが無い環境（テスト・一部のローカル）では空文字で動く。この Worker は `Accept-Language`・`Cookie` で応答を変えない（SSR は英語固定で、言語はブラウザ側が切り替える。Cookie は使わない）ので含めない。応答を言語や Cookie で変える機能を足すときは、キーに入れるか対象外にする。
  - 保存する応答は最終のヘッダ（`Content-Security-Policy` のインラインスクリプトのハッシュ入りの値も本文と対）を含み、`ETag` は元から付けない（`renderIndex` が消す）。保存用の `Cache-Control: public, max-age=60` に差し替えるので、元の値は別ヘッダに退避し、取り出すときに戻す（ブラウザには従来と同じ `Cache-Control` が見える）。
  - 古さの許容: エッジで 60 秒。`/api/*` はブラウザの `max-age=30` が重なるので最悪で約 90 秒。HTML は 60 秒。`/sitemap.xml` は元の `max-age=3600`（ブラウザ側）が支配する。夜間ジョブの投入は反映が遅れるだけで、結果の形は変わらない。**同じ URL への同時の MISS はすべて D1 を読む**（スタンピード対策は無い）。キャッシュの読み書きが失敗しても通常どおり D1 から応答する。
  - ローカル（`wrangler dev --local`）でも動く。`workers.dev` のドメインでは Cache API は何も保存しない（カスタムドメイン `mise.llll-ll.com` では動く）。
- **結果の同一性**: クエリは変えていない。`tests/search-*.test.mjs` など既存テストと、`tests/usage.test.mjs`（ヒットで D1 を読まない・対象外・失敗時のフォールバック・ヘッダ）で固定。

#### 1 リクエストの D1 読み取り行数（10 万件・`PROD_SHAPE=1`・ローカル D1。`DEBUG_ROWS=1` で出る `X-D1-Rows-Read` の実測）

「初回」はキャッシュが空のとき（変更前と同じ値。クエリは変えていない）、「同じ URL の 2 回目以降」は 60 秒以内のキャッシュヒット（D1 を読まない）。

| 経路 | 初回 | 同じ URL の 2 回目以降 |
|---|---|---|
| `/api/sites?tag=A&tag=B`（タグ 2 個 AND） | 約 485,700 | 0 |
| SSR `/jp/?category=<親>&page=3`（範囲外のページ。404） | 約 200,600 | 0（404 も保存） |
| `/api/sites?q=<2 文字・0 件>` ・ `?q=<1 文字・0 件>` | 100,000 | 0 |
| `/api/sites?page=999999`（深いページ番号） | 約 100,000 | 0 |
| `/api/sites?category=<大きい親カテゴリ>` | 約 100,000 | 0 |
| `/api/sites?page=2000` | 約 80,300 | 0 |
| `/api/sites?q=<2 文字・該当が少ない>` | 約 76,500 | 0 |
| `/api/sites?q=<1 文字・稀>` | 約 49,600 | 0 |
| `/api/sites?q=<2 文字>`（ラテン文字） | 約 23,000 | 0 |
| `/api/sites?category=<大きい親>&q=<3 文字>` | 約 17,600 | 0 |
| `/api/sites?q=web`（3 文字・該当が多い） | 約 15,000 | 0 |
| `/api/sites?tag=A`（1 個） | 約 3,700 | 0 |
| `/api/sites?category=<小さい葉>` | 約 3,500 | 0 |
| `/sitemap.xml` | 約 3,600 | 0 |
| `/api/sites?q=<3 文字以上・通常>` | 約 430〜2,900 | 0 |
| 範囲ページ SSR（`/`・`/jp/`・`/all/`・カテゴリ付き） | 約 600 | 0 |
| `/api/categories`・`/api/scopes`・`/api/activity` | 約 460・134・56 | 0 |
| `/api/sites`（既定・`limit=100`・`scope=jp`） | 280・710・390 | 0 |
| `/api/sites?scope=us`（7 件の国。#160 で国の並び索引 0043 を追加） | 42（追加前は 100,035＝並びの索引を全件走査） | 0 |
| `/api/sites?scope=cn`（1 件の国。#160） | 2（追加前は 100,000） | 0 |
| `/api/sites?scope=jp-13`（区画 5,762 件。0026 の区画索引で従来から SEARCH） | 48 | 0 |
| `/api/feed-mix`（縦フィードのおまかせ抽選。#160） | 約 64（`scope=us`）〜2,091（全世界）・約 12,546（`scope=jp-13`、母集団 5,762 件を全読みする経路） | 0 |
| `/api/picks`（キャッシュしない） | 約 110〜280 | 同じ |
| `/about/` | 0（D1 を読まない。HTML のハッシュ計算を省く） | 0 |

読み方: キャッシュは「同じ URL の繰り返し」を無料にするだけで、**初回の最悪値（約 49 万行）は残る**。URL を毎回変える攻撃（検索語を変え続ける）には効かないので、WAF のレート制限（[usage-guard.md](../operations/usage-guard.md)）と使用量ガードで備える。最悪値を下げる、結果が変わる対策（1〜2 文字の検索の拒否・打ち切り・`page` の上限）は未実装で、案を usage-guard.md に書いた（kako-jun の判断待ち）。タグ 2 個 AND の約 49 万行は結果を変えずに計画を直せる余地がある（別 Issue）。

## セキュリティヘッダ

`src/security.js` が定義し、Worker の全応答に付ける: `Content-Security-Policy`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin-when-cross-origin`。静的ファイルには `public/_headers` で nosniff と Referrer-Policy を付ける（CSP は文書だけに意味があるため）。

- HTML（`/` と範囲ページ）の CSP は `script-src 'self'` に、`index.html` のインライン `<script>`（実行されるもの。JSON-LD のデータブロックは対象外）の sha256 を足したもの。`index.html` のインラインスクリプトは、テーマ用・初期言語判定用（`i18n-pending`、中身は静的）・globe/Service Worker の読込・ロゴ用・試作ビューの読込フック（`?view=feed` のときだけ `feed.css` / `feed-lib.js` / `feed.js` を足す。#52）で、いずれも中身は静的。ハッシュは `seo.js` がアセットの HTML から毎回計算するので、インラインスクリプトを編集してもハッシュの更新は要らない。`unsafe-inline` は使わない。`style-src 'self'`（HTML にインライン style なし。JS からの CSSOM 操作は対象外）、`img-src 'self' data:`、`connect-src 'self'`、`font-src 'self'`（自己ホストのロゴ書体用）、`manifest-src 'self'`、`worker-src 'self'`、`frame-ancestors 'none'`、`object-src 'none'`、`base-uri 'none'`。
- HTML 以外の応答は `default-src 'none'`。
- 外部の画像・スクリプト・フォントを足すときは `security.js` の許可も足す。本番では Cloudflare の HTML 加工でハッシュが合わなくなることがあるため、デプロイ後は [deploy.md](../operations/deploy.md#csp-を含むデプロイ後の確認手順) の手順で確認する。新しい CSP を試すときは `CSP_REPORT_ONLY` を `true` にして、コンソールの違反を確認してから強制に戻す。

## PWA

ホーム画面に追加でき、standalone で起動する。構成は 3 点だけ。

- **manifest**: `public/manifest.webmanifest`（`<link rel="manifest">` で参照）。`start_url` は `/`（既定範囲の日本）。**色は既定のライト背景に揃えて固定**: manifest の `theme_color`・`background_color` と `index.html` の `theme-color` はすべて `#ffffff`。このアプリは OS の配色設定に追従せず、既定はライトでアプリ内トグル（`localStorage`）でだけダークになるため、`prefers-color-scheme` によるダーク指定は外した（OS ダークのユーザーが白いページに暗いバーを見る不一致を避ける）。アプリをダークにしたときもバーは白のまま（許容。JS で meta を書き換えて追従する案は、必要になったら足す）。オフライン画面も同じくライト固定。アイコンは `public/pwa/`（サイトのファビコン置き場 `public/icons/` と分ける）: `icon-180.png`（apple-touch-icon。濃色地。iOS は透過を黒で塗るため）・`icon-192.png`・`icon-512.png`（透過）・`icon-maskable-512.png`（濃色地。M と輪郭を中央の半径 40%＝安全領域に収める。ビルド時に実測して超えたら失敗し、`check-pwa.mjs` も PNG を読んで検査する）。manifest の `icons` は **any は PNG 2 つだけ・maskable は別エントリ**（SVG は入れない。Android のスプラッシュ枠が崩れるため）。意匠は三毛猫の M（Anton の M を橙・クリーム・茶のパッチで塗り、濃色の輪郭を付ける。ステッカー風。#151）。外側のクリーム色の縁は付けない（タブ用ファビコンは #216 で先行、全アイコンは #422 で統一）。タブ用は別に `public/favicon.svg` と `public/favicon.ico`（16・32・48 の PNG 埋め込み。`<link rel="icon">` が ico と svg、`apple-touch-icon` が 180）で、16/32px では M の内側の切れ込みが縁で潰れないよう濃色の輪郭を太く（512 基準 32。16px で約 0.5px・32px で約 1px。白いタブでもクリーム色の塗りが溶けず M の外形が読める）して M を大きくした小サイズ版（SVG favicon と ICO の 16/32）を使う。タブ用ファビコンもホーム画面アイコンも、外側のクリーム色の縁は描かず、濃色の輪郭だけを維持する。**M は文字でなく path**（ロゴと同じ自己ホストの Anton サブセットのグリフ輪郭。フォント非依存）で、`scripts/build-pwa-icons.mjs` に定数で持ち、SVG・PNG・ICO・maskable の実測まですべてこの 1 本で再生成する（`node scripts/build-pwa-icons.mjs`。playwright と Chromium が必要。場所は `PLAYWRIGHT_MODULE`・`CHROMIUM_PATH` で指せる）。ロゴの書体を替えたら M の path を取り直して同じコマンドで作り直す。`favicon.ico` は静的配信（`run_worker_first` の `!/*.ico`）。`.webmanifest` は静的配信させるため `wrangler.jsonc` の `run_worker_first` の除外に入れ、`_headers` で `Content-Type: application/manifest+json`・`no-cache` を付ける。CSP には `manifest-src 'self'` と `worker-src 'self'`（古いブラウザで `default-src 'none'` に落ちて SW 登録が弾かれるのを防ぐ）を足してある。
- **service worker**: `public/sw.js`（`pwa-update.js` の load ハンドラで登録、失敗しても画面は使える）。**キャッシュを持たない**。ページ移動（navigate）がネットワークで失敗したときだけ、sw.js に埋め込んだ「オフラインです」（日英併記・503）を返す（このとき失敗した読み込みのエラーがコンソールに出るのは設計上のもので異常ではない）。HTML・API・静的ファイルは常にネットワーク経由で、`/api/*` の `Cache-Control`（[API](#api)）は従来どおり。オフライン画面は SW が作る応答なので、CSP（`style-src 'unsafe-inline'` のみ・script 不許可）もその応答に自分で付ける。別ファイルにしないのは、静的 HTML を置くと Worker の経路で 404 になる・CSP が配信経路ごとにずれるのを避けるため。
- **ナビゲーションプリロード**: `activate` で有効化し、起動時の SW 待ちでページ移動が遅れないようにする（応答の保存ではなくネットワーク応答そのもの）。
- **更新**: `skipWaiting` + `clients.claim` で新しい SW を即時有効化する。キャッシュが無いので古い画面が残らない（`activate` で既存の Cache Storage も消す）。`sw.js` と manifest は `_headers` で `Cache-Control: no-cache`（更新確認を遅らせない）。
- **更新検知と自動再起動（#310）**: `public/pwa-update.js`（`index.html` が読み込み、SW の登録もここ）。起動時と画面が見えるようになったとき `registration.update()` で確認し、新 SW の検知（`updatefound`→installed / 待機中 / `controllerchange`）で、短い overlay（`.pwa-update-overlay`。ja「新しいバージョンがあります。再起動します...」/ en「New version available. Restarting...」。言語は `mise:language`→ブラウザ言語）を出して `location.reload()` する。`sw.js` は install で `skipWaiting` 済みなので `controllerchange` が主で、来ない場合は 2 秒の fallback で reload（`SKIP_WAITING` メッセージも送る）。初回インストール（controller なし）では再起動しない。同様に controller が null のページ（Shift リロード直後など）も更新を検知しても再起動しない（意図的な制約）。overlay 表示後〜reload 直前にも入力中かを再評価し、入力されたら overlay を消して defer に戻る。reload ループ防止に sessionStorage（`mise:sw-update-time`）の 10 秒 cooldown と進行中ガード、入力欄（input/textarea/select/contenteditable）にフォーカス中は最大 60 秒 defer。純粋な判定は `window.MisePwaUpdate` に公開し `tests/pwa-update.test.mjs` が検査する。3min・hanoba・ummma と同じ体験（freeza#9）。

- **インストール提案**: ブラウザ標準の提案は `public/app.js` が `beforeinstallprompt` を握って止め、下部の自前バナーに置き換える（SW・キャッシュ・CSP には関与しない。仕様は [ui.md](ui.md#インストール提案バナー)）。抑制判定の純関数は `public/install.js`（`index.html` で app.js より先に読む）。

配信設定は `npm run check` の `scripts/check-pwa.mjs` が検査する（`_headers`・`wrangler.jsonc`・CSP・manifest とアイコンの寸法・theme-color の一致。静的ファイルは Worker を通らないため設定ファイルそのものを読む）。

オフラインでアプリを使えるようにしない（古いカテゴリ・サイトを現行と誤認させない）。将来オフライン閲覧を足す場合は、日付・「古い可能性」の表示と更新方針を決めてから。

## 地球儀

- `globe.js` はページの load 後に遅延読込する。読込に失敗しても画面は地球なしで使える。
- タブ非表示中は描画を止める。
- 自動回転は、ドラッグ終了から約 4 秒の無操作で現在の向きから再開する（速度は 0 から滑らかに立ち上げ）。ドラッグ中・飛行中・`prefers-reduced-motion: reduce` では回転しない。
- 海岸線は簡略化した地形であり、正確な地図ではない。

## 国旗と地球の連動

各サイト行に、運営者の所在国（`sites.country_code`）の国旗 SVG を常時表示する（国コードが無いサイトは出さない。`aria-label` は「日本 / Japan」）。旗は絵文字でなく SVG（Windows では絵文字の国旗が国コード文字になるため）。[flag-icons](https://github.com/lipis/flag-icons)（v7.2.3、MIT、[ライセンス全文](../../public/licenses/flag-icons-MIT.txt)）の 4x3 版から、**ISO 3166-1 の全 249 コード**を `public/flags/<小文字コード>.svg` に置く（svgo で軽量化、計 約 1.6MB。EU・国連・地域旗などコードが ISO に無い旗は入れない）。旗は 1 枚ずつ必要なときだけ取得し（`loading=lazy`）、`public/_headers` の `/flags/*` で 1 日キャッシュする（ファイル名が国コードで内容ハッシュでないため `immutable` にしない）。（Service Worker は静的ファイルをキャッシュしない＝オフラインでは旗も出ない。既存仕様）。**国が増えても何も足さない**: `public/countries.js` が `MISE_ISO`（全コード）を持ち、国名（日英）は表でなく `Intl.DisplayNames`（香港・マカオだけ短い名前）から作る。表に残るのは地球の向き移動用の代表座標（`MISE_COUNTRY_POS`。無い国は地球を動かさない）だけ。旗を出す全箇所（範囲ナビ・国ドロップダウン・サイト一覧・縦フィード・SSR）は `MiseCountry`（`el`/`html`）を通り、旗が無いコード・読み込みに失敗した旗は国コードの小さなバッジで代える（壊れた画像・空の枠を出さない）。再発防止は `tests/country-flags.test.mjs`（全コードに旗がある・旗に国名がある・未知コードはバッジ・シードの国コードが旗セットに含まれる）と、整合チェック `country_code_not_iso`（WARN。`scripts/llm/integrity.py`）。

### 区画（県・州）

県・州が公開情報で分かったサイトだけ `sites.region_code`（ISO 3166-2 第1階層。例 `JP-13`）を持つ（[data-model.md](data-model.md#運営者の所在区画region_code)）。表示は旗の右に区画名（言語に応じ ja/en）を小さく出す。行の高さは動かさない。region が無い、または区画表に無いコードのサイトは旗のみ。

区画の名前（ja/en）と代表座標の表は `public/regions.js`（`window.MISE_REGIONS`、生成物）。生成は `scripts/collect-regions.py`（[procedures.md](../collection/procedures.md#区画表の再生成)）。出典は Wikidata（CC0）。

### 範囲の選択（地球儀）

選べる国（サイトが 1 件以上ある国）の代表点に、`globe.js` が小さな点を置く（現在の範囲の国は大きく暖色）。`app.js` が `window.MISE_SCOPE = {current, countries:[{code,lat,lon}]}` を置き（`current` は国単位。区画の範囲ではその国。区画の URL で開いたとき・戻る/進むで区画になると、地球は `mise-fly-country`（`level: 'region'`）で区画の代表点へ向く）、変わるたびに `mise-scope-changed` を発火する。何も載っていない背景（`html` / `body` と本文の入れ物の余白）をクリック/タップすると、レイキャストで当たった緯度経度から角距離 12° 以内で最も近い選べる国を求め、`mise-globe-pick`（`detail: {code}`）を発火して `app.js` が範囲を切り替える。国境の多角形は持たない（海岸線データに国情報がない）ので、代表点からの距離で選ぶ。リンク・ボタン・文章の上のクリックは地球儀の入力にしない。ポインターが選べる国の上にあるとき（PC のみ）は `html.globe-hot` でカーソルを手の形にする。切替ボタン（国旗リンク）が同じ操作のキーボード・スクリーンリーダー用の経路で、地球儀は補助。

### 連動の挙動

- PC は行・旗のホバー/フォーカスで約 300ms 静止してから、スマホは旗、または行のリンク以外（説明文・メタ情報・余白）のタップ（`click` のみ。スクロール/スワイプでは出ない）で、`app.js` がイベント `mise-fly-country`（`detail: {lat, lon, hold, level}`、`level` は `'region'` / `'country'`）を発火し、`globe.js` が地球をその国・区画へ向ける。region があれば区画の代表点へ、無ければ国の代表点へ。タイトルのリンクのタップは通常の遷移のみで、地球は動かさない。
- 縦フィード（`?view=feed`）のスクロール中は、`feed.js` が `scroll` のたびに `mise-globe-busy` を発火し、`globe.js` は最後の通知から 250ms は描画を休む（#196）。これはソフトウェア描画（swiftshader）の計測で、背面の全画面 WebGL の描画が Long Task の大半を占めると特定したことに基づく対処で、実機 GPU での効果は未確認の保険的対処。休止中も `mise-fly-country` は目標値を更新するだけなので、休止中に届いても明けた後に反映される。慣性スクロール中は自動回転も止まるが、これは意図どおり。
- ホバーを離す/フォーカスが外れると `mise-fly-release`。最後の操作から 4 秒無操作で既定の向き・距離へ戻り、自動回転に復帰する（手動ドラッグも同様。実際に動かした時だけ最終操作時刻を更新し、背景クリックだけでは止めない）。フォーカスで動くのはキーボード操作（`:focus-visible`）のときだけで、リンクのタップ/クリックによるフォーカスでは動かさない。スマホの行タップは、`click` の `pointerType` が無い古いブラウザがあるため、行の `pointerdown`/`touchstart` で記録した入力種別（直前 500ms 以内。pen は touch と同じ扱い）で判定する。一覧の行を消す共通関数 `clearListRows`（追記読み込みでは呼ばれない）が置換前にホールドを解く（地球側は保持中でなければ何もしない）。ホバー用の 300ms タイマーは、行が DOM から消えていたら何もしない。ロゴ・「トップ」パンくず・範囲を `all` に切り替えたとき、戻る/進むで範囲が変わったときは `mise-fly-reset` で待たずに既定の向き・距離（世界全体）へ戻し（国別範囲は従来どおり、その国へ向ける）、一覧を描き直すときは `mise-fly-release` でホールドも解く（消えた行からは pointerleave/focusout が来ないため）。`#globe-background` の `data-distance` / `data-target` / `data-peek` は計測用の読み取り表示。
- カメラ距離は `globe.js` の定数: 国 `COUNTRY_DISTANCE = 4.2`、区画 `REGION_DISTANCE = 3.2`。向きは `aimAt` で求める。
- `prefers-reduced-motion` では滑らかに動かさず即時切替・自動回転なし。
