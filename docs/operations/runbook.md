# mise-ops 運用ランブック（運用の正本）

`mise-ops` スキル（freeza の `.claude/skills/mise-ops/SKILL.md`）の**手順の正本はこの文書**。スキル側は入口・絶対ルール・この文書への参照だけを持つ薄い入口で、手順・確認クエリ・出力形式を二重に持たない。スキルとこの文書が食い違ったら、この文書と実装コードを正とする。

対象は **2026-11-24 確定の現行方式**（正本は本番 D1/R2 のみ、ローカル台帳方式は停止、D1 駆動の継続収集）:

- 発見は `scripts/discover_online.py` が本番 D1 の `url_progress` へ直接入れる（[nightly.md の「URL 発見ランナー」](nightly.md#url-発見ランナー本番-d1-へ直接)）。
- 取得・取得しない段（#305）・判定・合議・再資格化・掲載・審議コーナーの公開投影は `scripts/enrich_online.py` の段（fetch / nofetch / judge / deliberate / requalify / publish / council）が本番 D1 だけを正本として進める（[enrich.md](enrich.md)）。council は最後の段で、合議の結果（決着・会議中）を公開表 `council_posts` へ写す（LLM 不要・冪等）。**`--stages` を明示して起動するときは council を必ず含める**（既定は全段。落とすと収集は進むのに公開投影だけが止まり、審議コーナー（`/api/council`）が古いままになる。2026-12-26 に実際に `council_posts` が 0 件のまま止まっていた）。
- 画像は D1 の `site_media_jobs` キュー + R2（[nightly.md の「画像キュー（D1/R2）」](nightly.md#画像キューd1r2)）。
- 旧方式の文書の位置づけ: [nightly.md](nightly.md) の前半（`scripts/nightly.py` / `scripts/continuous.py`、`var/` のローカル台帳・frontier・`var/nightly/<date>/` の成果物・朝の確認手順・cron 登録）は**旧方式の記録**で、現行運用の手順としては使わない。同じファイル内の「画像キュー（D1/R2）」「URL 発見ランナー」の節だけが現行でも有効。[jobs.md](jobs.md) は鍵・LLM 予算・巡回作法の正本、[usage-guard.md](usage-guard.md) は使用量ガードの正本、[deploy.md](deploy.md) はデプロイ・migration・個別データ投入の戻し方の正本で、この文書と重複させない。

## Issue #131 の旧表現からの読み替え

Issue 本文は旧 nightly 前提の表現で書かれている。現行方式では次のように読み替える（この対応表が読み替えの正本）:

| Issue の表現 | 現行方式での読み替え | 入口 |
|---|---|---|
| 昨夜走ったか | 夜間バッチは無い。継続収集が直近で進んだか = `url_progress.updated_at` の最新・段ごとの処理件数・リース（lease）の残りで見る | status |
| 追加数 | その期間に `published` へ進んだ件数と、`sites` 件数の差（正味の新規。apply の節） | status / apply |
| 却下理由 | `url_candidates.review_reason`（`review_state='rejected'`）の理由別件数（`url_progress` に理由列は無いので、progress 側は `state='rejected'` の件数だけ） | status / review |
| 葉の充足 | 葉ごとの不足 = `FLOOR`（100）− 掲載数 − 処理中。定義は `scripts/enrich/priority.py` の `leaf_deficits` | status / tune |
| 費用 | D1 の `llm_ledger` の当月（UTC）合計と未精算 `reserve`。上限は tune の表 | status |
| 異常 | `failed` / `blocked` の急増、`discovered` が減らない、lease が残り続ける、整合チェックの error | status |
| 保留のサンプル | `review_state='pending'`（`url_progress.state='candidate'`）と合議の会議中（`deliberations.status='meeting'`） | review |
| 本番投入 | ローカル SQL の投入ではなく、D1 駆動の段（主に publish）の `--apply` 実行。事前は dry-run | apply |
| ロールバック | Time Travel の bookmark への restore（D1 全体）。部分的な戻しは [deploy.md](deploy.md) の個別手順が正本 | rollback |

## 6 入口の対応表

| # | 入口（スキルの引数） | 見る・動かすもの | 破壊的操作 |
|---|---|---|---|
| 1 | `status` 状態を見る | 本番 D1/R2 の読み取りと公開 `/api/progress` だけ | なし（SELECT のみ） |
| 2 | `review` 保留の確認 | pending / 会議中のサンプルを観点表で目視 | なし |
| 3 | `decide` 承認 / 却下 | 人が決める行の状態遷移（`url_candidates` + `url_progress` を同時に） | あり（bookmark・件数ガード必須） |
| 4 | `tune` 基準の調整 | 閾値・目標数の定義箇所（コード）を確認し、変更は PR で | コード変更のみ。D1 を直接書き換えて基準を変えない |
| 5 | `apply` 本番投入の前後確認 | dry-run → bookmark → `--apply` → 読み戻し・整合チェック | あり（件数ガード必須） |
| 6 | `rollback` ロールバック | bookmark への restore | あり（件数ガード・明示合意必須） |

## 共通の約束

- 読み取りは `npx wrangler d1 execute mise --remote --json --command "<SELECT>"`（リポジトリのルートで）。**1 本のクエリに複合 SELECT を多数連ねない**（本番 D1 の項数上限で落ちた前例が [deploy.md](deploy.md) にある）。検査ごとに 1 本ずつ流す。
- 鍵（`~/.config/mise/anthropic.env`、各 `.env` の token、`CLOUDFLARE_API_TOKEN` 等）の値を表示・記録しない。
- **件数ガード（破壊的操作の共通規則）**: 書き込みの前に (a) 対象を確定するクエリで件数を数え、対象キーの一覧と一緒に kako-jun へ見せて合意を得る。(b) 実行直前に同じクエリを再実行し、件数が合意時と 1 件でも違えば**止まって再提示**する。(c) 書き込みは対象キーを条件に含め、現在の状態（例: `review_state='pending'`）も条件に含める（他が先に動かした行を上書きしない）。(d) 実行後に読み戻し、遷移した件数が (a) の件数と一致することを確認する。一致しなければ追加の書き込みをせず、原因と残件を報告する。
- 報告は各入口の「出力形式」の形で出す。数字はその場で実行したクエリの結果だけを使い、前回の数字を流用しない。

---

## 1. status（状態を見る）

読む場所は本番 D1/R2 と公開 API だけ（実行機の `var/` は見ない）。

### 確認クエリ（この順に、毎回同じ）

```sql
-- (1) 進み具合: state 別件数と最終更新
SELECT state, COUNT(*) AS n, MAX(updated_at) AS last_updated FROM url_progress GROUP BY state ORDER BY state;
-- (2) 却下理由別（全期間の累計。他のクエリと同じく期間で絞らない）
SELECT review_reason, COUNT(*) AS n FROM url_candidates WHERE review_state='rejected' GROUP BY review_reason ORDER BY n DESC;
-- (3) 保留の件数（入口 review の母数）
SELECT review_reason, COUNT(*) AS n FROM url_candidates WHERE review_state='pending' GROUP BY review_reason ORDER BY n DESC;
SELECT COUNT(*) AS meeting FROM deliberations WHERE status='meeting';
-- (4) 画像キュー
SELECT kind, state, COUNT(*) AS n FROM site_media_jobs GROUP BY kind, state ORDER BY kind, state;
-- (5) 掲載の正味（前回確認時の sites 件数との差が正味の新規件数）
SELECT COUNT(*) AS sites FROM sites;
-- (6) 費用: 当月（UTC）の LLM 費用と未精算の予約（月の区切りは実装の MONTH_WHERE と同じ両側で絞る）
SELECT kind, COUNT(*) AS n, ROUND(SUM(cost_usd),4) AS usd FROM llm_ledger
 WHERE ts >= strftime('%Y-%m-01T00:00:00Z','now') AND ts < strftime('%Y-%m-01T00:00:00Z','now','start of month','+1 month') GROUP BY kind ORDER BY kind;
-- (7) 異常の兆候: 期限切れのまま残る lease / claim
SELECT COUNT(*) AS stale_media_leases FROM site_media_jobs WHERE lease_until IS NOT NULL AND lease_until < strftime('%Y-%m-%dT%H:%M:%SZ','now');
SELECT COUNT(*) AS stale_deliberations FROM deliberations WHERE status='running' AND lease_until IS NOT NULL AND lease_until < strftime('%Y-%m-%dT%H:%M:%SZ','now');
-- (7a) バッチの未完了件数（上限 20、判定側は 12 まで。合議が進まないときは判定側が枠を占めていないか見る。#428）
SELECT CASE WHEN stage LIKE 'deliberate:%' THEN 'deliberate' ELSE 'judge' END AS side, COUNT(DISTINCT batch_id) AS open_batches FROM llm_batches WHERE status IN ('submitted','submit_unknown') GROUP BY side;
-- (7b) 継続収集ランナー（発見・補強）の lease 本体: 値の形は '<owner>|<期限の epoch 秒>'
SELECT cursor_key, cursor_value FROM discovery_cursors WHERE source='lease';
```

(7b) の読み方: `cursor_key` は継続収集分が `discover` / `enrich`（是正ツール `cleanup_quality.py` の `cleanup` 行が出ることもある）。期限の epoch 秒が現在より前なのに行が残っていて、かつランナーが動いていないなら、落ちたランナーの lease が残っている（次回起動時に期限切れとして奪い直される。手で消す前にランナーの生存を確認する）。

続けて:

8. 公開 `/api/progress` で最新行を確認する（D1 の数字と画面の数字が食い違えば異常として扱う）。
9. 葉の充足: `scripts/enrich/priority.py` の `leaf_deficits`（不足 = max(0, `FLOOR` 100 − 掲載数 − 処理中)）が正本の定義で、次の 3 クエリがその実装そのまま（`/api/categories` の `site_count` と (1) の全件集計からは葉別の不足は出ないので使わない）:

```sql
-- (9a) 葉の一覧（子を持たないカテゴリ。出力形式の「葉名」は name_ja を使う）
SELECT id, name_ja FROM categories WHERE id NOT IN (SELECT parent_id FROM categories WHERE parent_id IS NOT NULL) ORDER BY id;
-- (9b) 葉ごとの掲載数
SELECT category_id, COUNT(*) AS n FROM site_categories GROUP BY category_id;
-- (9c) 葉ごとの処理中件数（LEAF_EXPR と INFLIGHT_STATES は priority.py の定義どおり）
SELECT COALESCE(CASE WHEN json_valid(c.categories) AND json_type(c.categories)='array' THEN json_extract(c.categories,'$[0]') END, c.hint_leaf) AS leaf, COUNT(*) AS n
 FROM url_progress p JOIN url_candidates c ON c.identity_key=p.identity_key
 WHERE p.state IN ('fetched','reviewing','approved','queued') GROUP BY leaf;
```

(9a) から、`data/categories.csv` で `assign='rule'` の葉（`priority.rule_leaf_ids`。国の機関・都道府県・市・町・村など規則で埋める葉。D1 の `categories` には assign 列が無いので SQL だけでは除けない）を除く。各葉について 不足 = max(0, 100 − (9b) − (9c)) を計算する。(9c) は leaf が NULL の行も 1 グループとして返すが、実装（`leaf_deficits`）は NULL を集計から外すので、計算でも NULL グループは数えない。並びを決めるのは `leaf_deficits` ではない（あれは全葉の不足の dict を返すだけ）: 出力は `Selector.report` と同じく、不足の大きい順（同数は葉 id 順）に上位 5 件を出す。
10. **整合チェック（既定の手順。省略しない）**: `uv run python3 scripts/check-data-integrity.py --remote`。終了コード 0 が正。error があれば、その内容を status の結論に含める（次の apply はしない）。

**正味の新規の「前回値」の出所（Q1 への明記）**: 前回値は D1 からは引けない。status / apply の報告で出した `sites` 件数を、下の「記録」のとおり**該当 Issue（#39 / #237 / #235）への運用コメントに毎回記録し、次回はその最新コメントの `sites` 件数から引く**。記録が無い回は「基準なし・今回が基準」とし、今回の件数を記録して次回の基準にする。

### 初回分岐（実行履歴が無いとき）

(1) が 0 行、または `llm_ledger` が空で `sites` が初期投入分だけ、という状態は「異常」ではなく**未開始**として扱い、結論を「未開始」にして次を案内する（この分岐では apply も rollback も案内しない）。なお「初期投入分だけ」に件数の基準は無い: 前回値の記録（下の「記録」）が無く (1) が空なら未開始と判断し、判断に迷う場合はその旨を結論に書いて kako-jun に確認する:

1. migration の未適用が無いか（読み取りのみ）: `node scripts/check-migrations-applied.mjs`（手順は [deploy.md](deploy.md)）。
2. 発見の dry-run（何も書かない）: `uv run python scripts/discover_online.py --source all`（既定が dry-run。供給元ごとの「入れるはずの件数」を見る）。
3. 補強の dry-run（何も書かない）: `uv run python scripts/enrich_online.py`（既定が dry-run。段ごとの対象件数と当月の費用見積りを見る）。
4. どちらの dry-run の数字も status の出力形式で報告し、**書くかどうかは kako-jun の合意を待つ**。

### 異常の切り分け

| 兆候 | まず見る場所 |
|---|---|
| `failed` / `blocked` の急増 | (2) の理由別と `url_candidates.last_error` の分布 |
| `discovered` が減らない | 段が回っているか（(1) の `last_updated`）と `enrich_online.py` の停止条件（予算・異常ガード） |
| 審議コーナー（`/api/council`）が 0 件・古いまま | council 段が回っているか（起動の `--stages` に council が入っているか。既定は全段） |
| lease が残り続ける | (7) の件数・(7b) の lease 行（期限と owner）と、対象 worker / ランナーの生存（[nightly.md の画像キュー](nightly.md#画像キューd1r2)） |
| 費用が上限に近い | (6) の `reserve` 残（未精算は障害の兆候）と tune の月の上限 |
| 整合チェック error | `scripts/llm/integrity.py` の検査定義。放置したまま apply しない |

### 出力形式（status）

```
結論: 正常 / 異常あり / 未開始（初回分岐）
進み具合: url_progress state 別（件数・最終更新）
正味の新規: sites 前回比 +N（前回確認値が無ければ「基準なし・今回が基準」）
却下: 理由別 上位
保留: pending 理由別 / 会議中 件数
葉: 不足上位の葉（葉名・不足数）
費用: 当月合計 USD（上限との差）/ 未精算 reserve 件数
画像: site_media_jobs kind×state
整合: check-data-integrity --remote の終了コードと error 件数
異常: 兆候と切り分け先（無ければ「なし」）
次の一手: 入口名（review / apply など）で 1 つ
```

## 2. review（保留の確認）

対象は `review_state='pending'`（= `url_progress.state='candidate'`）と合議の会議中。理由別に母数を出し、各理由から数件を抜き出す:

```sql
SELECT review_reason, COUNT(*) AS n FROM url_candidates WHERE review_state='pending' GROUP BY review_reason ORDER BY n DESC;
SELECT identity_key, url, title, review_reason FROM url_candidates
 WHERE review_state='pending' AND review_reason='<理由>' ORDER BY RANDOM() LIMIT 5;
SELECT d.identity_key, d.shiro_vote, d.shiro_reason, d.kuro_vote, d.kuro_reason, d.yomogi_vote, d.yomogi_reason
 FROM deliberations d WHERE d.status='meeting' ORDER BY d.identity_key LIMIT 50;
```

### サンプルで何を見るか（観点表。この表が正本）

| 観点 | 見るもの | 疑うサイン | 次の行動 |
|---|---|---|---|
| カテゴリ違い | 付けられたカテゴリ（葉か）とサイトの実際の内容・`hint_leaf` | 葉でない（親）カテゴリだけ、内容と無関係な葉、複数候補で割れている | decide で人が直す対象にする。再発が多ければ tune で判定段の基準を見る |
| 公的機関 | ホスト（`.go.jp` / `.lg.jp` 等）と運営主体。公的機関であること自体は保留・却下の理由にしない（#306） | 公的機関というだけで保留されている、名簿掲載済み（`pb-`）と重複している | 重複なら却下（既掲載）、そうでなければ承認側へ。手続きは [public-bodies.md](../collection/public-bodies.md) |
| 更新停止 | 更新の兆候（`freshness` / `freshness_signal_at` / `freshness_source`） | 個人サイトで確かな日付が 3 年以上前（`approve_policy.STALE_YEARS`）なら `stale_individual` の却下が妥当。copyright 年だけ（弱い根拠）・不明は却下理由にしない | 根拠が確かなら却下、曖昧なら承認側へ（decide） |
| 説明・名前の品質 | `description_ja/en` の有無と文体、サイト名（[enrich.md の品質の規則](enrich.md#品質の規則scriptsenrichqualitypyissue-273)） | 説明なし（`no_description`）、常体、タグの形式崩れ | requalify / 合議の describe で直る行は人の判断に回さない |
| 却下根拠の実在 | spam / parking の根拠（保存済みの `spam_reason` 等の理由。判定段の `evidence_quote` は LLM 出力の検証用の一時値で、D1 には保存されないのでここでは引けない） | 理由がレッテルだけで具体的な根拠を欠く | 合議の無効票の扱いに従い、人が鵜呑みにしない |
| 成人向けの扱い | `adult` / `fetch_adult` 属性 | 成人向けであること**だけ**を理由にした却下・保留 | 属性として扱い、他の観点で判断する |
| 重複・既掲載 | `sites.progress_key` との一致、ホスト配下の既掲載（掲載段の `dup_identity` 等） | 同じサイトが別 URL で候補に残っている | 掲載段が既掲載として処理する行は人の判断に回さない |

出力形式: 理由別の母数、観点ごとに「見た件数 / 問題があった件数 / 代表例のキー 1〜2 件」、傾向があれば tune への提案を 1 行。判断した行は decide へ渡し、傾向は mise の該当 Issue に記録する。

## 3. decide（承認 / 却下）

人が保留を決める入口。自動の審査（`scripts/llm/approve_policy.py` の決定論ポリシーと合議）は [enrich.md](enrich.md) が正本で、ここは**人が決める行だけ**を扱う。旧ローカル台帳の `scripts/llm/review_state.py`（frontier SQLite 用）は現行の本番 D1 には使わない。

手順（件数ガード (a)〜(d) を行う）:

1. 対象の確定 (a): review のサンプルではなく、決める行のキーを列挙して件数を数え、キー一覧と一緒に kako-jun へ見せて合意を得る。承認と却下は分けて数える。
2. **bookmark を控える**: (a) の合意後・遷移の実行前に `npx wrangler d1 time-travel info mise` で bookmark を控える（SKILL.md の絶対ルール「本番 D1 への書き込みは前に bookmark」と同じ。**取れなければ実行しない**）。
3. 実行直前の再確認 (b): 遷移の直前に (a) と同じクエリを再実行し、件数が合意時と 1 件でも違えば止まって再提示する。
4. 遷移 (c)（承認の例。却下は `approved`→`rejected`、`human:approve`→`human:reject`）: **2 文を必ず同時に**動かし、対象キーと現在の状態を条件に含める。合議の会議中の行は [enrich.md の「会議中の行を人が決める」](enrich.md#会議中の行を人が決める) の SQL が正本で、形は同じ:

```sql
UPDATE url_candidates SET review_state='approved', reviewed_at=strftime('%Y-%m-%dT%H:%M:%SZ','now'), review_reason='human:approve'
 WHERE identity_key='<key>' AND review_state='pending';
UPDATE url_progress SET state='approved', updated_at=datetime('now')
 WHERE identity_key='<key>' AND state='candidate';
```

複数キーを決めるときは、キーごとにこの 2 文を繰り返す。2 文は必ず同時に送る（1 回の `wrangler d1 execute` に 2 文を連ねる等）: 片方だけが実行されて 2 表がずれた状態を作らない。

5. 読み戻し (d): 2 表とも遷移していることをキーごとに確認し、**遷移した件数が (a) の件数と一致すること**を確認する。片方だけ動いた行があれば追加の書き込みを止め、状態を報告する（承認した行は次の publish 段が拾う。decide 自体は掲載しない）。
6. 申請（推薦・取り下げ・訂正）への承認 / 却下はこの入口ではなく [requests.md](requests.md) の手順が正本。

出力形式:

```
bookmark: <控えた bookmark>（取れなければ未実行とその理由）
承認 N 件 / 却下 M 件（(a) 合意時の件数と一致するか）
キー一覧:
読み戻し: (d) の結果（遷移件数と (a) の一致）
次に publish が拾う件数:
```

## 4. tune（基準の調整）

基準はすべてコード側の定数か起動オプションにあり、**D1 のデータを書き換えて基準を変えることはしない**。変更は mise リポの通常の実装フロー（Issue → ブランチ → PR → レビュー）で行い、この文書の表も同じ PR で更新する。

| 基準 | 定義箇所（正本） | 現在の既定 | 変え方 |
|---|---|---|---|
| 葉の目標数 `FLOOR` | `scripts/enrich/priority.py` | 100 件 / 葉 | 定数を PR で変更。発見側の上限（FLOOR の 3 倍で止める）は [nightly.md の葉狙いの発見](nightly.md#url-発見ランナー本番-d1-へ直接) |
| LLM の月の上限 | `scripts/enrich/judge_stage.py` の `MONTHLY_CAP_USD` | $100 / 月（UTC） | 定数の PR、または 1 回だけなら `enrich_online.py --budget-month USD` |
| 段ごとの 1 回の件数 | `scripts/enrich_online.py` の `DEFAULT_LIMITS`（fetch 60 / nofetch 30 / judge 30 / deliberate 20 / requalify 20 / publish 60） | 左記 | 起動オプション `--<段>-limit N`（1〜上限あり）。恒常化は定数の PR（council は件数上限なし・全件投影なので対象外） |
| 掲載の日次上限 | `scripts/enrich_online.py` の `MAX_PUBLISH_PER_DAY` | 5,000 件 / 直近 24 時間 | 起動オプション `--max-publish-per-day N` |
| 自動承認 / 保留 / 却下のポリシー | `scripts/llm/approve_policy.py`（条件の全文は [llm-judge.md](../collection/llm-judge.md)） | spam / parking の suspect は保留、説明なし・有効なカテゴリなしは保留、それ以外は承認 | 定数・条件を PR で変更（例: 更新停止の年数 `STALE_YEARS` = 3） |
| 空ページ却下の本文量 | `scripts/enrich/judge_stage.py` の `EMPTY_TEXT_LEN` | 80 | 定数を PR で変更（条件の全文は [enrich.md](enrich.md#空ページの却下empty_contentllm-無し)） |
| 合議の歯止め | `scripts/enrich/deliberate_stage.py` の `SAFETY_VETO` 等 | 白猫が承認でなければ自動承認しない | 定数を PR で変更（根拠は [enrich.md](enrich.md#合議段scriptsenrichdeliberate_stagepymigration-0039)） |
| 使用量ガードの警告水準 | [usage-guard.md](usage-guard.md) | 枠の 50% で警告、80% で強い警告、急増は 3 倍 | usage-guard.md の手順に従う |
| 旧 nightly の異常ガード倍率 | `scripts/nightly.py` の `ANOMALY_FACTOR`（旧方式） | 5 倍 | 旧方式の値。現行の判断には使わない |

手順: (1) review / status で見えた傾向を根拠として提示する。(2) 変える定数・変更前後の値・影響を受ける行の件数（status のクエリで数える）を kako-jun へ見せ、合意を得る。(3) PR で変更し、マージ後に status で 1 回分の運用結果（保留率・却下理由の分布）を見て、意図と違う動きなら戻す PR を出す。

出力形式: `対象の基準 / 定義箇所 / 変更前 → 変更後 / 影響件数 / 合意の有無`。

## 5. apply（本番投入の前後確認）

現行方式の「本番投入」は、D1 駆動の段を `--apply` で回すこと（主に publish 段。発見の `--apply` と是正ツールの `--apply` も同じ型）。ローカルで作った SQL を本番へ流す旧 prod 段の手順は使わない。

### 前確認（すべて満たすまで書かない）

1. status が正常（整合チェック error 0 を含む）。
2. dry-run で事前集計する: 発見は `uv run python scripts/discover_online.py --source <対象>`、補強は `uv run python scripts/enrich_online.py [--stages <対象>]`（どちらも既定が dry-run で何も書かない）。是正ツールは `--dry-run`（[enrich.md の是正ツール](enrich.md#是正ツールscriptscleanup_qualitypyissue-273-第-2-段)）。
3. **正味の新規件数を見積もって提示する**: `本番に入る正味 = 掲載対象（approved）件数 − 既掲載と重複する件数 − ゲートで保留に戻る見込み件数`。dry-run の publish 段の結果（掲載できる件数）が最も近い見積りで、`sites` の事前件数と一緒に kako-jun へ見せて合意を得る。見積りと合意が無いまま `--apply` しない。
4. bookmark を控える: `npx wrangler d1 time-travel info mise`（取れなければ投入しない。是正ツールのように bookmark を必須とする実装は、その実装の停止条件に従う）。

### 実行

5. **実行直前の再確認 (b)**: bookmark を控えた後、実行の直前に、3 の見積りの元になった集計（掲載対象（approved）件数・`sites` 件数）を必ず再実行し、合意時の数字と 1 件でも違えば止まって再提示する（件数ガード (b) は無条件の約束で、ここはその再掲。decide の手順 3 と同じ）。
6. `--apply` は小さく回す（段ごとの `--<段>-limit` で区切る。D1 は 1 クエリ束縛 100 個まで）。同時に 2 台で回さない（リースを取れたときだけ動く実装の終了コードを守る）。

### 後確認

7. 読み戻し: status の (1) (5) を再実行し、**`sites` の増分が正味の新規件数として報告する数字**（見積りとの差と、その内訳 = 重複で掲載されなかった件数・ゲート保留の件数）を出す。増分が見積りと大きく違う場合は追加の投入を止めて切り分ける。
8. 整合チェックを再実行する（`check-data-integrity.py --remote`。**本番再現の確認として投入前後とも既定**）。error があれば rollback の判断材料として即報告する。
9. 公開側の確認: `/api/progress` と新規サイトの表示、画像ジョブ（`site_media_jobs` に favicon / thumbnail の `pending` が作られているか）。

出力形式:

```
事前: sites 件数 / bookmark / dry-run の対象件数
合意: 正味の新規の見積り N 件
実行: 段と limit / 終了コード
事後: sites 件数（増分 = 正味の新規 N' 件）/ 重複で入らなかった件数 / ゲート保留件数
整合: 投入前・投入後それぞれの終了コード
公開: /api/progress の確認結果
```

## 6. rollback（ロールバック）

1. 戻す理由と対象の bookmark を特定する（apply の前に控えたもの。控えが無ければ Time Travel で戻せる範囲を `npx wrangler d1 time-travel info mise` で確認し、戻せない場合はその旨を報告して止まる）。
2. **影響範囲を数えて提示する（件数ガード）**: 基準にする時刻（以下 `<bookmark時刻>`）は、**bookmark を控えたときの実施時刻**を使う。`wrangler d1 time-travel info` は bookmark 文字列を返すだけで、bookmark から時刻を取り出す機能は無いので、時刻の出所は「bookmark を控えた apply / decide の実施時刻（記録の節のとおり、bookmark と一緒に該当 Issue の運用コメントに記録されるもの。コメント自体の投稿時刻でも辿れる）」とする。記録が無い bookmark では、時刻を特定できないものとしてその旨を提示する（推測で数えない）。
   形式の注意: `url_progress.updated_at` と `requests.created_at` は `YYYY-MM-DD HH:MM:SS`（スペース区切り）で、実施時刻の記録は RFC3339 形式になりうる。RFC3339 のまま文字列比較すると同日分を過少に数えるので、**必ず `datetime('<bookmark時刻>')` で正規化してから比べる**:

```sql
-- bookmark 以後に状態が動いた URL（state 別。これが巻き戻しの主な内訳）
SELECT state, COUNT(*) AS n FROM url_progress WHERE updated_at >= datetime('<bookmark時刻>') GROUP BY state ORDER BY state;
-- bookmark 以後に published へ進んだ件数（消える掲載の目安）
SELECT COUNT(*) AS published_after FROM url_progress WHERE updated_at >= datetime('<bookmark時刻>') AND state='published';
-- bookmark 以後に受付した申請（消える申請）
SELECT COUNT(*) AS requests_after FROM requests WHERE created_at >= datetime('<bookmark時刻>');
```

注意: **bookmark 時点の `sites` 件数は、現在の D1 からは直接数えられない**（`sites` に履歴が無い）。戻した後に `sites` が何件になるかの見込みは、apply の記録（手順5の出力形式の「事前: sites 件数」。記録の節のとおり該当 Issue の運用コメントに残る）から引く。記録が無い bookmark へは、戻し後の件数が見積もれないものとしてその旨を提示する。restore は**その時点以降の全書き込み（申請の受付を含む）を巻き戻す**。この影響を kako-jun へ伝え、明示合意を取ってからでなければ実行しない。
3. 実行: `npx wrangler d1 time-travel restore mise --bookmark=<値>`。
4. 後確認: status の全クエリと整合チェックを回し、`sites` 件数・state 別件数が想定どおりかを確認する。巻き戻しで消えた申請・掲載は、消えた件数を記録に残す（黙って再投入しない。再投入するかどうかは改めて apply の手順で合意を取る）。
5. 部分的な戻しで足りる場合（特定の投入分だけを消す等）は、D1 全体の restore より [deploy.md](deploy.md) の個別の戻し方（例: 官公庁名簿の投入分の削除）を優先する。

出力形式: `bookmark / 戻す理由 / 巻き戻しで消える件数（掲載・申請・その他）/ 合意の有無 / 実行結果 / 後確認の sites 件数と整合チェック`。

## 記録

各回の運用（入口・所要・件数・詰まった点）は mise の該当 Issue（収集の集約は #39、収集機の移行は #237、公式ディレクトリからの収集は #235）にコメントする。**status / apply の記録にはその回の `sites` 件数を必ず含める**（次回 status の「正味の新規」の前回値と、rollback 時の戻し後件数の見込みは、この記録から引く）。**bookmark を控えた回（apply / decide）は、bookmark とその取得時刻（UTC）を一緒に記録する**（rollback の `<bookmark時刻>` の出所はこの記録）。私的な情報（パス・機器の詳細・件数の棚卸し）は freeza の `docs/operations/notes/` に置く（スキル側の約束）。
