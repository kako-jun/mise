# オンライン補強パイプライン（enrich）

収集機から本番 D1 だけを正本として URL を終端状態まで進める。ローカルの SQLite・CSV・JSONL・キャッシュ・チェックポイントは作らない（メモリのみ）。

## 取得段

`scripts/enrich/fetch_stage.py`（`run(client, *, limit, apply, log)`）。`url_progress.state='discovered'` の行を優先順（下の「優先順」。`--priority none` なら `identity_key` の機械順）に取り、トップページを取得して `url_candidates` に特徴（title / description / lang / kana_count / text_len / ad_hits / ext_refs / flags / text_head / personal_score / 成人属性 / 種別 / 更新の兆候）を書く。取得・抽出は `scripts/pipeline` の fetcher / features をそのまま使う（公開 IP のみ・IP 固定・オフサイトのリダイレクト拒否・512KB・20 秒・robots.txt 遵守・同一ホスト 2 秒以上）。ローカルファイルは作らない。

- claim: `discovered -> queued` を `updated_at` の比較交換（`UPDATE ... RETURNING` で勝敗判定）で行い、2 台が同じ行を取らない。30 分を超えた `queued` は再 claim できる。5 行ずつ claim -> 取得 -> 書き込みと進め、書き込み（upsert・状態更新）は自分の claim と一致するときだけ効く。`client.batch` は 1 回 5 文以内。
- 取得前に `rejected` にするのは、無効なホストと、サービスのトップ・サービス内ページ（`platform_page`）だけ。転送先にも同じ検査をかける。公的機関・共有サービス上の自作サイト・ISP の `/~user/`・**ドメイン名の形**（`spam_like_name`: 長い名前・数字の連続・多いハイフン。電話番号のドメインなど）は、それだけでは止めず、他と同じように取得する（#306。スパムかどうかは本文を見る判定段が決める）。
- 結果: 成功 `fetched` / robots 不許可と 403 `blocked` / 恒久エラー（この行自身のホスト名が NXDOMAIN・トップが 404・410・HTML でない）`failed` / 駐車・noindex `rejected`。成人向けは拒否せず `fetch_adult` に残すだけ（本文冒頭と description は保存しない）。
- 別ドメインへの転送は追い、転送先を正とする（`final_url`。#306）。各ホップで公開 IP の検査と転送先の robots.txt の確認をする。転送先がサービス内ページ・無効なホストなら `rejected`。転送先が掲載済みなら、掲載段が既掲載として扱う（www の有無・クエリ付きの掲載 URL も同じサイトとみなす）。
- robots.txt の解釈は `scripts/pipeline/robots.py`（#304。`Disallow: /?` はクエリ付き URL だけの拒否）。転送の各ホップはパスとクエリを照合する。非 ASCII の転送先ホストは punycode にしてから検査・接続し、userinfo・`%`・IDNA の版で解釈が変わる文字を含むホストは `bad_url` にする（`fetcher.ascii_url`）。
- 一時エラー（タイムアウト・5xx・429・www/apex の片方だけの DNS 失敗・1 行の想定外の例外）は `discovered` に戻し、`fetch_attempts` を 1 増やして `next_fetch_at` を 1h × 2^(試行-1) 後にする。5 回で `failed`。`fetch_attempts` は実際に取得を試みた回数で、取得前の拒否では増やさない。
- `url_candidates` への upsert は、特徴を抽出できたときだけ特徴列を更新し、一時エラーや取得前の拒否では既存の特徴列を消さない（取得前の拒否は `last_fetched_at` も書かない）。
- 薄い本文・日本語でない・title が無い・広告が多いことは、拒否の理由にしない（#306）。
- `apply=False` は対象件数を出すだけで claim も書き込みもしない。書き込みは read-back で検証する。
- 既知の制限: 取得するのはホスト + パス（URL のクエリ文字列とポートは落ちる）。
- テスト: `tests/test_enrich_fetch_stage.py`（偽 D1 と偽 fetcher）。

## 取得しない段（#305）

`scripts/enrich/nofetch_stage.py`（`run(client, *, limit, apply, log, wikidata=)`）。取得段が `blocked` にした行（`url_candidates.reject_reason` が `robots` または `http_403`）を対象ページを取らずに掲載へ進める経路。ランナーでは取得段と判定段の間（`--nofetch-limit` 既定 30）。前提: migration 0045（`url_candidates.material_source`）が本番に適用済みであること（preflight が検査する）。

- 拒否されたページは取得しない。User-Agent の偽装もしない。403 の行を同じ経路に入れる根拠は decisions.md の #305 の行（取得段で robots 拒否と同じ `blocked` に振り分けられ、#306 の決定が両者を一体で #305 に委ねた）。
- 材料は Wikidata のみ実装済み: 公式サイト（P856）の URL を正規化してホストキーが一致する項目の日英ラベル・説明（CC0）を、WDQS へ直列・5 秒間隔・`MiseResearchBot` の UA で引く（`discover_wikidata` の作法。キャッシュファイルは作らない）。対象オリジンへは一切リクエストしない。リンク元ページのリンク文字・周辺文は保存先が無いため未実装、LLM の知識は「広く知られたサービス」の線引きが決められないため使わない（どちらも #305 の論点）。
- **「公式サイト URL の一致」の解釈（確定）**: ホストキーの完全一致だけを一致とし、畳むのは `www.` の有無だけ。候補がサブドメイン（例 `shop.example.jp`）で P856 が apex（`example.jp`）の場合、およびその逆は、**材料なし**として扱う。これは意図した倒し方で、安全側の解釈（別サイト＝サブドメイン側の別サービスかもしれない相手のラベル・説明を誤って付けない）。サブドメイン側に独自の Wikidata 項目ができれば、その時点で通常どおり材料が付く。
- 材料が付いた行は、ラベルを `title`、説明を `description`、材料文を `text_head`（300 字まで）に置き、出所を `material_source`（例 `wikidata:Q866`）に記録して `fetched` にする。以後は判定段が通常どおり審査する（スパム・成人向けは判定段、ブロックリスト・取り下げ申請は掲載段のガード。知名度・規模では絞らない）。材料が無ければ推測で作らず、`notes` の接頭辞 `nofetch_hold=<理由>` を残して `blocked` のまま保留する。
- claim は状態を変えず `updated_at` の比較交換で行う（`blocked` のまま。判定段の `reviewing` と衝突しない）。claim に負けた行は統計の `lost_claim` に数える（`selected` と各カウンタの差分で推測させない）。書き込みは read-back で検証する。Wikidata が 429/503 を返したらその回は止める（ランナーは終了コード 3 で終わり、制限中と完了をスケジューラが区別できる）。
- **ページング上限到達が恒常化した場合の運用（確定）**: 1 ホストで P856 の行が上限（1,000 行）を超えると `LookupError` になり、その行は保留印が付かないので次回実行でも再選択され、そのたびに最大 20 ページ × 5 秒間隔（約 100 秒／行、応答時間は別）を消費し続ける。リース TTL（1,800 秒）の中で上限到達行が増えると他の段の時間を圧迫するので、恒常化を放置しない。見分け方は、ログで同じ `identity_key` の行 `nofetch: lookup of <identity_key> failed (LookupError)` が実行のたびに繰り返されること（失敗行のログに出るのは例外の型名だけで、例外メッセージ `WDQS too_many_results` 自体はログに出ない。`lookup_failed` は段の集計行のカウンタで、行ごとの内訳は出ない点にも注意。同じ形式の行は他の `LookupError`（`WDQS http_*`・`WDQS bad_json`）でも出るため、この行の繰り返しだけでは上限到達と断定はできず、他の行は進んでいるのにその行だけが毎回失敗し続けることが実務上の目安になる）。その場合は運用者が手作業で保留印 `nofetch_hold=wdqs_too_many_results` を付けて自動再試行から外す（下の再開手順と同型に、`notes` の先頭へ接頭辞を置く）。再開は、Wikidata 側でそのホストの P856 が絞られるなど理由が解消したことを確認した人が、接頭辞を外して行う（再開 SQL の理由部分はこの理由に読み替える）。

```sql
-- 上限到達が恒常化した行を手作業で保留にする(identity_key を 1 行ずつ指定。既存の notes は '; ' の後ろに残す)
UPDATE url_candidates SET notes = 'nofetch_hold=wdqs_too_many_results' || COALESCE('; ' || NULLIF(notes, ''), ''),
       updated_at=datetime('now')
 WHERE identity_key=? AND COALESCE(notes, '') NOT LIKE 'nofetch_hold=%';
```
- **保留行の再開（手作業）**: 保留印（`notes` 先頭の `nofetch_hold=<理由>`）のある行は自動では再選択されない。再開条件は「保留理由が解消したこと」（例: `no_material` なら Wikidata に公式サイトが一致する項目が後から作られた、`wikidata_no_label` なら日英どちらかのラベルが付いた）。確認した**人が**、対象行の接頭辞だけを手作業 SQL で外すと、次の実行から通常どおり再選択される（状態は `blocked` のままなので、ほかに直すものは無い）。自動再開の仕組みは無い（材料が無い行を毎回叩き直さないため）。

```sql
-- 保留行の一覧と理由
SELECT identity_key, notes FROM url_candidates WHERE notes LIKE 'nofetch_hold=%' ORDER BY identity_key LIMIT 50;
-- 再開する行(identity_key を 1 行ずつ指定。理由の接頭辞と後続の '; ' だけを取り除き、残りが無ければ NULL にする)
UPDATE url_candidates SET notes = NULLIF(REPLACE(notes, 'nofetch_hold=no_material; ', ''), 'nofetch_hold=no_material'),
       updated_at=datetime('now')
 WHERE identity_key=? AND notes LIKE 'nofetch_hold=no_material%';
```
上の再開 SQL は理由が `no_material` の行の例で、`wikidata_no_label` の行にはそのまま使えない（`REPLACE` の対象文字列と `LIKE` の条件が理由を含んでいるため、理由の違う行には一致せず何も外れない）。`wikidata_no_label` の行を再開するときは、SQL 中の `no_material` の 3 か所すべてを `wikidata_no_label` に書き換えてから実行する。理由を取り違えると接頭辞が外れず再選択もされないので、一覧 SQL で対象行の理由を先に確認すること。
- 画像は取らない: 掲載段は `material_source` のある行の favicon・サムネイルのジョブを、サイト行と同じバッチで `excluded` にする（publish_stage）。画像なしで掲載する。

## 判定段

`scripts/enrich/judge_stage.py`。取得段が `fetched` にした行（`url_candidates` に特徴列がある）だけを読む。取得しない段（#305）が材料を置いて `fetched` にした行も同じく読む（その行の LLM 入力は取得した本文でなく `material_source` に記録した材料であり、「入力は取得した文章のみ」の例外。判定段自身の処理は変えない）。取得段の `discovered` / `queued` / `failed` / `blocked` / `rejected` には触れない。取得段は `reviewing` を使わないので、判定段の claim（下記）と衝突しない。成人向けは取得段が本文冒頭と description を保存しないため、判定は title などの少ない材料になり、多くは `pending`（人が見る）に落ちる（拒否はしない）。

`run(client, limit=, apply=, log=, llm=)`。`client` は `query(sql, params)` / `batch([(sql, params)...])`（D1 REST、1 文 100 パラメータまで）。

- 入力: `url_progress.state='fetched'` と `url_candidates`（取得済みメタデータ）の結合。並びは `identity_key`（人気・規模では選ばない）。
- 判定: 既存の `scripts/llm/pipeline.py` の 2 段（triage = haiku、describe = sonnet、5 件ずつ）と `judge.py` の検証をそのまま使い、`url_candidates` の判定列を `UPDATE ... WHERE identity_key=?` で書く。`review_state` が既にある行は再判定しない（状態の移動だけ）。
- describe は `pass` と、種別が `spam` / `parking` でない `suspect` に呼ぶ（#306）。title・meta から正直に書けなければ null のまま。
- 審査: 決定論ポリシー（`scripts/llm/approve_policy.py`。条件は [llm-judge.md](../collection/llm-judge.md)。人気・規模は使わない）。`spam_verdict=reject` は `rejected`（`review_reason=spam:<kind>`）。
  `approved` → state `approved` / `pending`（人が見る）→ `candidate` / `rejected` → `rejected`。
- 失敗: LLM の硬い失敗は `fetched` のまま次回再試行（回数は `notes` の `judge_attempts=N`）。3 回で `failed`（`review_reason=judge_failed`）。
- `apply=False` は読むだけ（LLM も書き込みも無し）。`ANTHROPIC_API_KEY` は環境変数のみ。値は表示しない。

### LLM のバッチ呼び出し（Message Batches、#284）

判定・合議・説明生成（describe-after-approve）・是正（requalify）の LLM 呼び出しは、Message Batches API（非同期・全利用 50% 引き）を通す。共通部品は `scripts/enrich/batch_stage.py`（`BatchSession.call`）で、判定段は `judge_stage.call`、合議段は `deliberate_stage.one_call` がこれを使う。バッチ transport はランナー（`enrich_online.run_pipeline`）が本番経路（`llm=` を差し込まない `--apply` 実行）で生成して各段へ渡し、`llm=` を差し込んだ呼び出し（テスト）は従来の同期呼び出しのまま。品質検査（`quality.py`）・成人向けの扱い・注入対策（山括弧の無害化）・原則（規模や知名度で判断しない）は同期のときと同じ検証を通す。

- **状態は D1 だけ**: 送信したバッチは migration 0044 の `llm_batches`（1 行 = バッチ内の 1 リクエスト。`batch_id`・`custom_id`・段・送った行の `identity_key`（JSON 配列）・`input_hash`（params 全体の SHA-256）・予約した台帳行・予約額・状態・作成時刻）に置く。ローカルに状態は残さない。結果は `custom_id` で突き合わせる（順不同）。回収した応答は `result_json` に残し、同じ `input_hash` の再呼び出しは再送せずそれを返す（再課金しない）。行は実 `batch_id` が分かるまで `submit_unknown`・`batch_id='local:<custom_id>'` で INSERT し、送信成功と同時に `submitted` へ遷移させる（送信成功〜更新の間に落ちても、実在しないバッチを指す `submitted` 行は残らない）。API が `expired` / `canceled` を返した結果はどちらも `expired` に寄せる（`canceled` の状態名は使わない）。
- **流れ**: 送る → 終わっていないバッチがある行は claim（判定は `reviewing`、合議は claim）を保ったまま別の行を進める → 次の周回・次の実行で同じ呼び出しが再入したときに回収して結果を書く。判定段が claim を保つのは、その chunk の要求が実際に未完了（`llm_batches` が `submitted` / `submit_unknown`）の間だけで、上限などで何も送れなかった行は `fetched` に戻す（統計 `batch_unsent`）。未完了が 20 件あるときや送信上限に達したときは、新しい chunk を claim しない（`batch_deferred`）。
- **回収（判定段、#393）**: 段の最初に、25 時間超の掃除をしてから、`llm_batches` の triage 行（30 日以内）を基に**送ったときと同じ顔ぶれ・同じ順の chunk** を組み直し、新しい行より先に処理する（`judge_stage.resume_chunks`。params の hash が一致する chunk だけ。指示文は実行日（`Today is YYYY-MM-DD`）を含み日をまたぐと hash が変わるので、組み直す chunk には送った日の日付をそのまま使う。一度失敗した行は、その失敗より後に送った要求だけを回収する。同じ hash の回収済み回答も、失敗より前のものは使わず送り直す（失敗の時刻は `judge_attempts` を書いた `url_candidates.updated_at`）。判定済みの行は入力にだけ使い、書かない）。優先順や新着で chunk の境界がずれても、支払い済みの回答が使われ、送り直さない。`reviewing` の行は claim から 30 分たってから回収する。
- 統計は `batch_pending`（未完了で待っている件数）と `batch_submits`（この段の実行で送った件数。判定・合議・是正の各段が出す。合議は猫用と説明生成用の 2 セッションの合算）。
- **上限**: 同時に未完了のバッチは D1 全体で 20 件まで（`batch_stage.MAX_OPEN_BATCHES`）、1 回の段の実行で新規に送るのは 100 件まで（`MAX_SUBMITS_PER_RUN`）。達したらその実行では送らず、行は待つだけになる（失敗ではない）。
  - **合議の予約枠（#428）**: 20 件のうち `DELIBERATE_RESERVED_BATCHES`（8）件は合議（`deliberate:*`）専用。判定側（triage / describe）は未完了が 12 件に達したら新規に送らない（`batch_stage.open_limit_reached`）。判定側のバッチは、判定段の再 claim が 30 分（`CLAIM_MINUTES`）後にしか回収に来ないため約 31 分開いたままになり、以前は 20 件すべてを占めて合議が数時間まったく送れなかった（本番の `llm_batches` で、判定側が 20 件を占めた時間帯と合議の送信 0 件の時間帯が一致）。合計の上限 20 は変わらない。
  - `MAX_OPEN_BATCHES` は**バッチ数 = リクエスト数**として数える（現行は 1 リクエスト = 1 バッチで送る設計なので両者は一致する）。根拠は 2 つ: API 側で処理中のまま滞留しうるバッチの数そのものを抑えることと、未完了バッチに紐づく予約金（最悪見積り）の露出を 20 件分までに抑えること。将来複数リクエストを 1 バッチにまとめるなら、この上限の意味（バッチ数かリクエスト数か）を先に決め直す。
  - `MAX_SUBMITS_PER_RUN` は **段の実行（run）単位**で数える（`llm_batches.run` を D1 で集計）。合議段は猫用と説明生成用で 2 つのセッション（台帳は run id を共有）を持つが、合計で 100 件まで（セッション単位で数えると 200 件になってしまうため）。**解釈の確定（2巡目 Q1）**: ここで言う run は `llm_batches.run`（台帳の `run_id`）＝**段の `run()` 呼び出し単位**であり、ランナーの周回（round）ごとに新しい run id で数え直される。つまりこの上限は「1 回の段の実行が新規に送る量」の上限であって、パイプライン全体（複数 round・複数段を通算した送信量）の上限ではない。全体の送信量は別の仕組みで抑えられる: 同時に未完了のバッチは D1 全体で 20 件まで（`MAX_OPEN_BATCHES`。round をまたいでも効く）と、費用台帳の月額上限（100 USD。予約は原子的 INSERT で判定され run をまたいで合算される）。したがって round を繰り返しても、未完了 20 件と月額上限を超えて送信が膨らむことはない。
- **費用台帳**: 送るときに半額の最悪見積りで予約し（`llm_ledger.mode='batch'`）、回収時に実費（半額）で確定する。`errored`・期限切れ・取り消しは課金されないので予約を解放する。確定できないときは従来どおり `LedgerSettleError` で exit 5（予約は残り、バッチ行も未回収のまま残るので、次の実行が回収と確定をやり直す）。結果の `type` が想定外（未知・欠落）のときは、課金されたかどうか分からないので予約を解放せず行を開いたままにする（安全側。25 時間の掃除で支払い済みとして確定する）。
- **再送の条件（二重送信防止は hash だけに頼らない）**: 未完了の同じ `input_hash` があれば再送しない。ただし判定の chunk は取得順と 30 分超 `reviewing` の再 claim で決まるため、**同じ行が別の chunk 構成（別の params・別の hash）で再び現れる**ことがある。そのため、同じ段で `identity_keys` が重なる未完了行があれば、hash が違っても新規送信せずそのバッチの回収を優先する（chunk の境界がずれても、送った行は二重に送らない）。ただし回収した回答を呼び出し元へ返すのは、旧行の `identity_keys` が呼び出しの chunk と**完全一致（同じ集合・同じ順序）**のときだけ（2巡目 M1）。判定段は回答の項目を現在の chunk へ位置（何番目か）で対応付けるため、部分的に重なる chunk や順序の違う chunk に旧回答を渡すと別行の判定として書き込まれてしまう。完全一致でない場合は旧行の回収・確定だけ行って呼び出し元へは `batch_pending` を返し、旧行が回収済みになった次回の呼び出しで新しい chunk を正規に送信する。
- **孤児の掃除**: どの呼び出しからも再入されなくなった未完了行（chunk が移った・行が列を離れた等）は、放っておくと予約が残り続け、`MAX_OPEN_BATCHES` に達して段全体が恒常的に詰まる（バッチに紐づく予約は開始時チェックの stale 検査から除外されるので exit 5 ガードも効かない）。そこで各 `BatchSession` は**最初の呼び出し（判定段は段の開始時）で `llm_batches` の未完了行を全走査**し、25 時間を超えた行を閉じる。まず状態を確認し、終わっていれば回収して台帳を確定し（収集機が 1 日以上止まっていた場合も結果を捨てない）、回収できない行は期限切れにする。ただし状態や結果の取得そのものに失敗した行（過負荷・認証・通信。404 は除く）は開いたまま次の実行に回し、支払い済みかもしれない結果を捨てて送り直さない（結果の保持期間 29 日 `RETENTION_DAYS` を超えたら閉じる）（同一 hash への再入が無くても閉じる。API が未完了と答えた行は予約を解放し、結果が分からない行は予約額を支払い済みとして確定する）。
- **期限切れ**: API が `expired` / `canceled` を返したとき、または行が 25 時間（API の上限 24 時間 + 猶予 1 時間。`EXPIRY_HOURS`。境界は `created_at < now-25h` の厳密比較）を超えて終わらないときに、予約を解放して期限切れにし、再送できる。送信結果が曖昧（通信断・応答前の電源断）な送信は `submit_unknown` として予約ごと残し、同じく 25 時間を超えたら期限切れにして再送する。この予約は解放せず**予約額を支払い済み（`call`）として確定する**（`Ledger.assume_spent`、#393）。元のバッチが実在した場合は二重課金になりうるが、台帳には両方が載り、実際の請求より少なくならない。
- **再試行（fresh 送信）**: 検証に失敗した回答の再試行は、同期経路と同じく**新しい回答**が必要なので、バッチ経路でも回収済みの回答を使い回さない。再試行の呼び出し（`fresh=True`）は、同じ `input_hash` の回収済み行を `superseded` にして（台帳は確定済みのまま解放しない。回答は監査用に `result_json` に残す）新規に送信する。未完了の行は supersede しない（課金されうるので通常どおり回収を優先し、通常経路の二重課金防止は壊れない）。対象は合議の猫（`deliberate_stage.ask`）と判定段（`judge_stage.run_stage`。2巡目 S1 で追加）。判定段で fresh になるのは **params が変わらない再試行**（1 件だけの要求の、結果欠落・検証失敗など）だけ。複数件の chunk の 1 件だけの再試行は元の要求と params が違うので fresh にせず、回収済みの再試行の回答をそのまま使う（#393。fresh にすると回収のたびに送り直して chunk が終わらない）: truncated の再試行は `max_tokens` が、quality の再試行は注意書き（note）が変わるので hash が変わり、従来どおり fresh 無しで新しい送信になる。`describe_row` は常時 1 件呼び出しのため、describe・承認後の説明生成・是正の再試行はすべてこの fresh 経路に当たる。再試行回数の上限は従来どおり（判定段は 1 行 1 回、猫は 1 回）で、fresh 化で増えたり無限になったりはしない。同じ hash の送り直しは 1 回だけで、`superseded` 行がある hash の回収済み回答はそれ自体が再試行の回答なので再び supersede しない（#393。回収が次の実行になっても、毎回送り直さない）。
- **並行性**: `BatchSession` は**スレッドセーフではない**前提（判定段は `--judge-concurrency` 最大 4 で 1 つのセッションを共有する）。`submits` などの単純なカウンタと、「D1 で数えてから INSERT する」上限チェックは競合しうるので、上限を数件 overshoot したり掃除が二重に走ったり（冪等なので無害）することがある。月の上限そのものは台帳の原子的 INSERT で守られる。
- **API キー未設定の扱い**: `judge.http` はキー未設定でも素の `SystemExit` を上げるため、API の応答エラーと見分けがつかない。バッチ送信ではキー未設定を「API 拒否」ではなく**ローカルの設定エラー（API は呼ばれていない）**として切り分け、行の `error` と停止理由に元のメッセージを残す（何も送られていないので予約は解放する）。停止理由の接頭辞も切り分ける（2巡目 N2）: `BatchRefused.local` が立つローカル設定エラーは接頭辞なしでそのまま停止理由にし、`API refused the request:` の接頭辞は API の応答による拒否だけに付ける（`batch_stage.stop_reason_for_refusal`。接頭辞は #308 の「LLM が使えない」判定が使う）。
- **プロンプトキャッシュ**: バッチ経路では 1 時間 TTL を採用する（同期経路は 5 分のまま）。理由: バッチ内のリクエストは最大で約 1 時間にわたって実行され、5 分では同じ指示文のキャッシュが実行前に切れることが多い。書き込み単価は上がる（入力の 2 倍）が、読み出しは 0.1 倍で、予約額も 1 時間 TTL の単価で見積もるので月の上限の計算は安全側のまま。
- **前提**: バッチ経路を使う実行（`llm=` を差し込まない `--apply`、または `batch_api` を渡した実行）は、開始時チェックで `llm_batches` が無ければ開始しない（exit 1。migration 0044 を先に本番へ適用する）。`llm=` を差し込んだ同期経路の実行ではこのチェックはしない。古い `reserve` 行の開始時チェック（6 時間）では、未完了バッチに紐づく reserve は数えない（バッチの間は残るのが正常）。なお `stale_reserves` のフォールバック（`llm_batches` が無い D1 では従来の数え方）は「テーブルが無い」エラーだけに限り、それ以外の SQL エラーは隠さず上げる。

### 空ページの却下（`empty_content`、LLM 無し）

本文が空で**載せるものがまだ無い**ページだけを却下する。サイトの種類（個人・小規模・成人向け・ブログ）では判断しない。規模・人気も見ない。`text_len` は可視本文だけを数え、title・meta description・画像の alt・noscript・frame は数えない。SPA の殻・frameset・画像ギャラリー・画像の中に文字がある店・リンクだけのトップ・ENTER ページ・Flash ページは本文が短くても空ではないので、**次を全部満たす行だけ**を却下し、それ以外は従来どおり LLM に回す（`judge_stage.is_empty_content`）:
- `text_len` が分かっていて `EMPTY_TEXT_LEN`（80）未満（NULL は空とみなさない）
- 取得した meta description（`url_candidates.description`）と `description_ja` が空
- title が空、または汎用のプレースホルダ（定数 `PLACEHOLDER_TITLES_EXACT`: 無題・untitled・no title・welcome・home・index・top・トップ・トップページ・ホーム・ようこそ・new page・my site・test・テスト（正規化後に完全一致）／`PLACEHOLDER_TITLE_PARTS`: index of・まだ記事がありません・記事がありません・準備中・coming soon・under construction・工事中・default web site page・it works・welcome to nginx・apache2 default（含む））
- 外部参照が無い（`ext_refs` が 0 または NULL）
- 公的機関も他と同じ（#306）。成人向けも他と同じく `empty_content` になるだけ（成人向けは属性）。パーキング・売り物・noindex は別の箇所で扱うので重ねない。

判定段は LLM を呼ぶ前にこの行を取り分け（`llm_enabled=False` でも実行）、claim してから `url_progress.state='rejected'`、`url_candidates.review_state='rejected'`、`review_reason='empty_content'`、`next_fetch_at`＝D1 の時計で 30 日後（`EMPTY_REOPEN_DAYS`）を書き、状態を読み戻す。統計は `empty_rejected`（dry-run は `would_reject_empty`）。

**バックフィル**（判定済みの `candidate`/`pending` 行。LLM 無し）: `uv run python scripts/enrich_online.py --backfill-empty [--apply]`（既定 dry-run は件数だけ。リースを取り 1 回で終了。やり直しても同じ結果）。同じ判定に加え、救える行は除外する: `spam_verdict` が pass/suspect の行（承認後の説明生成の対象）、`review_reason` が `public_body`（旧い行）または `deliberation:%` の行、`deliberations` に approve が 2 票以上ある行、合議中（実行中のリースがある行）。ハートビートは無いので、リースの有効時間（30 分）に収まる件数を前提にする（数百件）。

**再開**: `next_fetch_at` は**印にすぎず、自動では再開されない**。期限が来た行を取得段へ戻すのは `uv run python scripts/enrich_online.py --reopen-empty [--apply]`（既定 dry-run は件数だけ。リースを取り 1 回で終了）。手で行うなら次の 2 文を**必ず 1 つのバッチ（トランザクション）で**、この順に実行する。取得段が間に claim しても、2 文目は `discovered`/`queued`/`fetched` のどれでも判定の印を外すので取りこぼさず、再実行で残りを拾える（`url_candidates` 側を先に消さない）:
```sql
UPDATE url_progress SET state='discovered', updated_at=datetime('now') WHERE state='rejected' AND identity_key IN
  (SELECT identity_key FROM url_candidates WHERE review_reason='empty_content' AND review_state='rejected' AND next_fetch_at<=strftime('%Y-%m-%dT%H:%M:%SZ','now'));
UPDATE url_candidates SET review_state=NULL, review_reason=NULL, reviewed_at=NULL, updated_at=datetime('now')
  WHERE review_reason='empty_content' AND review_state='rejected' AND identity_key IN (SELECT identity_key FROM url_progress WHERE state IN ('discovered','queued','fetched'));
```
再取得で本文が増えていれば通常どおり判定へ進み、まだ空なら再び `empty_content`（さらに 30 日後）。

## 合議段（`scripts/enrich/deliberate_stage.py`、migration 0039）

判定段の審査（`approve_policy`）で決まらず `url_progress.state='candidate'` / `url_candidates.review_state='pending'` に残った行（`review_reason` が `not_pass`・`suspect_spam`・`suspect_parking`・`no_description` など）を、3 匹の猫が投票して終点へ進める。`run(client, *, limit, apply, log, llm, budget_month, concurrency, heartbeat, llm_enabled)`。ランナーでは判定段と掲載段の間（`--stages fetch,nofetch,judge,deliberate,requalify,publish,council`、既定は全段、`--deliberate-limit` 既定 20・上限 200）。猫の呼び出しも Message Batches 経由（#284。判定段の「LLM のバッチ呼び出し」参照）: バッチが終わっていない猫がいる行は claim を戻して次回に投票し直し（同じ `input_hash` のバッチは再送せず回収する）、統計に `batch_pending` を出す。

- 3 匹（性格は Issue #53 で確定、指示文は `PROMPTS`）: **白猫** = 用心深い番猫（安全と法。なりすまし・著作権・個人情報・マルウェア/誘導。厳しめ、迷えば保留/却下。モデル sonnet）/ **黒猫** = 潔癖な審査員（独立性と質。広告中心・量産・パーキング。中庸。haiku）/ **よもぎ猫** = 好奇心旺盛な探検家（手作り感・個性・ニッチ・長続き。寛容、迷えば承認。haiku）。各猫は `{vote: approve|hold|reject, reason, evidence_quote?}` を返す。理由は事実の短い日本語 1 文（「スパム」などのレッテルは検証で弾く）。成人向けは属性にすぎず、それだけで reject しない（指示文に明記。成人向けの行への reject で理由が成人向けを挙げていれば無効票として 1 回再試行）。人気・流入・規模・フォロワー・被リンクは基準にしない（各指示文に明記）。入力は取得・判定段が保存した材料（`<candidate>` と `<judge_notes>`）を「信用できないデータ」として渡す。LLM にツールは無い。`evidence_quote` はサイト本文の逐語であること（`judge.quote_source` で検査）。
- 追加の歯止め（すべて自動決定を止めて人へ回す向き。#53 の素の 2/3 多数決からの変更）:
  - **白猫が approve でなければ自動承認しない（`SAFETY_VETO = True`）**: 白猫が hold か reject の行は、他の 2 匹が承認でも会議中にする。黒猫・よもぎ猫は安全面を見ない指示なので、その 2 票は安全の情報を含まないため。安全側に倒す変更で、元に戻すなら定数 1 つ（`False`）。reject 多数による却下は従来どおり。
  - **自動却下は `adult='no'` かつ `fetch_adult` が `yes` でない行だけ**: `adult` が `yes`・NULL・`unknown`（判定段が属性を付け損ねた行を含む）の reject 多数は必ず会議中にする（承認多数はそのまま通す）。語の列挙では言い換えを塞ぎきれないので構造で守る。補助として、reject の理由に成人向けを示す語（成人・アダルト・R18・性的・わいせつ・露骨・ヌード・風俗・卑猥・sexual・explicit 等）があれば無効票（1 回再試行し、なお直らなければその猫は失敗 = 会議中）。
  - **reject には根拠の引用が必須**（`evidence_quote`。サイト本文の逐語）。無い reject は無効票で 1 回再試行、なお無ければその猫は hold 扱い。理由は 80 字以内、「スパム」「詐欺サイト」「悪質」などの断定語は無効。
  - **承認後の説明生成（describe-after-approve）**: 承認多数（白猫の承認を含む）なのに、掲載段のゲートに落ちる理由が説明・カテゴリ・tags の欠落／不正だけ（`gate:no_description` `gate:no_valid_category` `gate:bad_categories_json` `gate:bad_tags_json`）の行は、会議中にする前に判定段の describe を 1 回だけ呼ぶ（`judge_stage.describe_row`。指示文・検証・費用台帳（reserve → settle・月の上限）は判定段のものをそのまま使う。保存されているカテゴリが掲載ゲートの検査で使えない行だけ（最初のゲート理由ではなく実際の有効性で判断）、同じ triage（haiku）を先に 1 回呼んでカテゴリを得る。説明もカテゴリも無い行は 1 回の describe（＋triage）で両方が付く。判定段と同じく、サイト本文・title・description の山括弧は全角に置き換えて渡す）。得た `description_ja/en`・長い説明・tags・国/地域（既存値は消さず埋めるだけ・カテゴリは必要なときだけ）は、判定結果と同じ 1 つのバッチで claim の条件つきで書き、その結果でゲートをもう一度当てる。通れば `approved`（`review_reason='deliberation:approve+described'`）、通らなければ会議中（`deliberation:needs_review:<ゲート理由>`）。describe の失敗と、その他の API 全体のエラーは会議中（元のゲート理由。API エラーは段を止める）。LLM が使えない（残高不足・利用上限・月の予算上限。#308）ときは会議中にせず claim を戻し、後で投票し直す。`spam_verdict` が pass/suspect でない行（`gate:verdict_*`）と reject/hold 多数の行は対象外で、これまでどおり会議中。成人向けの行は長い説明を作らない（判定段と同じ方針）。判定段で「pass だが説明なし」だった行（`no_description`）も、この経路で説明が付く。費用は 1 行あたり describe（sonnet）1 回（＋カテゴリ欠落のとき triage 1 回）で、統計に `described`（再ゲートを通って承認した行だけ）/ `describe_failed`（失敗、または描いたがゲートを通らなかった行）/ `describe_cost_usd` を出す。並列実行でも describe は 1 件ずつ（ロック）で、停止の印と費用の差分は混ざらない（`cost_usd` は猫と describe の合計。月の上限は共有）。
  - **掲載段のゲートを通らない行は承認しない**: 承認多数でも `publish_stage.gate_reason`（掲載段が使う `plan` と同じ判定。コピーではなく共通の関数。`spam_verdict` が pass/suspect のみ・説明文・カテゴリ・tags の JSON など）に引っかかる行は会議中にし、`review_reason='deliberation:needs_review:<ゲート理由>'`（例 `...:gate:verdict_review`）を付ける。掲載段の `gate:*` 保留と保留率ガードを作らないため。reject 多数による却下はゲートと無関係にそのまま可。
  - **指示文の版は v2（#306）**: 本文が短い・日本語でない・公的機関・共有サービス・title なし・広告がある・古いことは、hold / reject の理由にしない。公的機関も他のサイトと同じように投票する。版が変わるので、v1 で投票が終わって保留のままの行は投票し直す。
  - **本文の山括弧を無害化**: サイト本文と `<judge_notes>` の値の `<` `>` は全角にして、本文でタグを閉じて偽の指示を差し込めないようにする（system には user メッセージ全体がデータだと明記）。
  - 黒猫の基準: 「量産・使い回し（同一内容の大量ページ）」に絞り、共通のブログテーマ・無料ホスティング・既製テンプレートの利用は該当しない。更新が止まっていることは理由にしない（#306）。
- 決定: 承認 2 以上 → `review_state='approved'`・`review_reason='deliberation:approve'`・`url_progress.state='approved'`（掲載段が拾う）/ 却下 2 以上 → `rejected` / `deliberation:reject` / それ以外（保留多数・1/1/1・1 匹でも 1 回の再試行後に失敗）→ `candidate`/`pending` のまま `deliberations.status='meeting'`（会議中。人の判断待ち）。書き込みは claim（`deliberations` の `running` 行と `lease_until` 30 分）を条件にした 1 行 1 バッチで、読み戻して検証する。再実行しても同じ入力（`input_hash`）の `decided`/`meeting` 行は選ばれない。
- 出力枠: 各猫の呼び出しは `max_tokens` 1,200・思考を無効（`pipeline.thinking_param`）。回答は短い JSON（理由 80 字・引用 100 字まで）で数百トークンに収まる。初回の 500 は、思考が出力枠を食って haiku の出力が `stop_reason=max_tokens` で途中で切れ、猫が失敗した（30 行中 29 行が会議中）。出力が切れたときの再試行は、同じ設定では同じ所で切れるので `max_tokens` を 3,000 に上げて 1 回だけ。それでも切れたらその猫は hold 扱い（失敗ではなく棄権）。引用の検査は判定段と同じ空白の正規化に NFKC（全角半角）と前後の括弧引用符の除去を足し、「本文の連続した部分文字列であること」は維持する。
- 対象外: `review_reason` が `gate:*`（掲載段の保留。データの修復が要るので投票しない）。並びは `identity_key` の機械順。
- 費用: 1 行 3 呼び出し。判定段の `Ledger`（`llm_ledger` への reserve → settle、月の上限）をそのまま使い、月の上限は判定段と共有。上限に達したら claim を戻して `budget_stopped` で止まる（ランナーは「LLM が使えない」扱いで続ける。「LLM が使えない間」）。API 全体のエラー（認証・課金・過負荷）は reserve を release して止まる（行の試行回数は動かさない）。応答が曖昧（通信断）な呼び出しは再送せず reserve を残し、その猫は失敗扱い（その行は会議中）。ランナーの停止・終了コード・費用ガード・リースは判定段と同じ（合議段も `judge_unapproved_window` が立てば LLM を呼ばない）。異常ガード: 選んだ行が 10 件以上で猫の失敗が半分を超えたら exit 1。
- 概算費用: **実測は 30 行で約 US$0.10（1,000 行で約 US$3.4）**。当初の机上計算（約 US$8）は白猫の入力量を多く見積もりすぎていた。切り詰めの再試行（下）や無効票の再試行が増えれば、その分だけ上振れする。

### 会議中の行を人が決める

```sql
-- 一覧（票と理由）
SELECT d.identity_key, d.shiro_vote, d.shiro_reason, d.kuro_vote, d.kuro_reason, d.yomogi_vote, d.yomogi_reason
FROM deliberations d WHERE d.status='meeting' ORDER BY d.identity_key LIMIT 50;
-- 承認(掲載段が拾う): review_state と url_progress を同時に動かす
UPDATE url_candidates SET review_state='approved', reviewed_at=strftime('%Y-%m-%dT%H:%M:%SZ','now'), review_reason='human:approve' WHERE identity_key=? AND review_state='pending';
UPDATE url_progress SET state='approved', updated_at=datetime('now') WHERE identity_key=? AND state='candidate';
-- 却下: 上の 2 文の approved を rejected に、review_reason を 'human:reject' に
-- もう一度合議にかける: 行を消す(次の実行で再投票)
DELETE FROM deliberations WHERE identity_key=? AND status='meeting';
```

合議の最中に人が先に決めた行は、行の移動（`review_state` / `url_progress`）は claim と `pending`/`candidate` の条件で効かず、票だけが `deliberations` に残る（実行の統計では `lost_claim`）。人が決めた行は `review_state` が `pending` でなくなるので、合議段はもう選ばない（`deliberations` の `meeting` 行は記録として残す）。

テスト: `tests/test_enrich_deliberate_stage.py`、`tests/test_enrich_empty_and_describe.py`（空ページの却下・補正・承認後の説明生成。実 migration の in-memory SQLite と偽 LLM）。

## 審議公開段（`scripts/enrich/council_stage.py`、migration 0046、#53）

審議コーナーの公開投影。ランナーの最後の段（`--stages` の `council`。LLM は使わず、件数上限も使わない）。`deliberations` の `decided` / `meeting` 行から、公開してよい項目（表示名・ホスト名・3 匹の票と理由・決定・成人向け属性のみ）を `council_posts` へ写す。`deliberations` 本体は非公開のままで、公開 API（`GET /api/council`）は投影表だけを読む。指紋（`source_hash`）が変わった行だけ書き直し、元が決着でなくなった行は消すので、再実行しても同じ結果（冪等）。dry-run は件数だけ。画面（審議コーナーのページ）は kako-jun のデザイン共有待ちで未実装。

テスト: `tests/test_enrich_council_stage.py`（投影・冪等・取り消し）、`tests/council.test.mjs`（migration の形と公開 API）。

## 掲載段（`scripts/enrich/publish_stage.py`）

`url_progress.state='approved'` の URL を `url_candidates` と結合し、1 サイトごとに **1 回の `client.batch`（D1 では 1 トランザクション）** で掲載する。
`run(client, *, limit, apply, log=print)`。`apply=False` は読み取りだけで、何も書かない。

1 バッチの中身:

1. `sites` を INSERT（既掲載 URL（正規化 URL と `progress_key` の両方）・拒否ホスト・拒否済み申請・同じ id がある場合は入れない。`ON CONFLICT DO NOTHING`）
   - **同じサイトの判定**（`dup_identity` / `existing_site`。戻しツールも同じ関数）: 正規化 URL と `progress_key` の一致に加え、**トップ相当のページ**はサイトそのものとみなす（`top_key`: 末尾の最大 2 節の言語パス `/ja/`・`/en/` 等や `index.html`・`index.php`・`default.aspx`・`home`・`top`、言語指定だけのクエリ `?locale=` `?lang=` `?hl=` を落とす。パスが 1 節で、ホスト自身のラベルか `www` と同じもの（`jma.go.jp/jma/`）もトップとみなす。`moj.go.jp/isa/` のような別の名前は別のページ。共有サービス本体のホストと `co`・`jp` などの接尾ラベルには適用しない）。それ以外のパスとクエリは別のページ。
   - **ホスト配下の掲載行**（`listed_below`）: トップの候補は、同じホストの下層が掲載済みなら重複（`x.jp/sonpo` が掲載済みなら `x.jp/` は載せない。逆に `x.jp/` が掲載済みなら、`frontier_key` を候補に含めるので下層も載せない）。掲載段の事前確認・INSERT の条件・戻しツールが同じ規則。ただし個人ページの形の掲載行と、公的機関の名簿の掲載行（`pb-`。`moj.go.jp/isa/` のように別の機関を指す。トップ相当の `jma.go.jp/jma/` は上の `top_key` で重複）は根拠にしない。
   - 行の `frontier_key` はホストだけなので、元の URL が**個人ページの形**の行（`host/~user/` 等）だけは、`https://host` を同じサイトの候補にせず、site id も `identity_key`（パス込み）から作る。同じ id を持つ掲載行は、掲載 URL がパス付き（`/sonpo`・`/wp/` など）でも同じサイトとして重複にする。例外は、候補がトップで掲載 URL が**個人ページの形**（`personal_page`: `/~user/`、または共有サービス本体のホスト直下のパス。ISP の `www.ne.jp` を含む。ユーザー専用サブドメインの配下は含まない）のときだけで、ホストのトップを別の id で掲載する。
   - 取り下げ・拒否済み申請の照合は、従来どおり `frontier_key`（ホスト）も含める。
2. `site_tags`（最大 5。`label_ja` / `label_en` は別々。品質ゲートは下の「品質の規則」）
3. `site_categories`（最大 3、旧 id の変換と祖先の除去済み、D1 の `categories` に存在する id のみ）。2・3 は `changes()` を使わず、「その sites 行があり、そのサイトの行がまだ無い」で守る（カテゴリ 0 件の sites 行はこのトランザクション内にしか存在しえない）。バッチの最後に、sites があるのにカテゴリが 0 件なら NOT NULL 違反を起こす文を置き、全体をロールバックする
4. `site_media_jobs`（favicon・thumbnail、`pending`、`identity_key=progress_key`。成人サイトは thumbnail が `excluded`/`eligible=0`。migration 0033/0035 のトリガが作るので、同じ規則の `INSERT OR IGNORE` を保険として添える）
5. `url_progress.state='published'`
6. 取得しない経路（#305。`material_source` のある行）は、同じバッチで favicon・thumbnail の両ジョブを `excluded`/`eligible=0` にする（拒否されたオリジンへ取得に行かない。画像なしで掲載する）。読み戻し検証（`verify()`）も、この段が新規掲載した行については両ジョブの `excluded` 状態まで確認する。**境界**: 既に掲載済みのサイトとして寄せた行（`already_listed`）では除外処理は走らない。掲載済みのサイト行は変更しない原則どおりで、そのサイトのメディアジョブが通常行由来（通常の取得経路で掲載されたサイト）なら対象外。除外の対象は、この段が新規に掲載した `material_source` のある行だけ

件数表（`category_counts`・`scope_counts`）、`search_text`・FTS、`registered_at` は既存トリガが同じトランザクションで更新する。`bulk_import` は既定の 0。

- id は `fr-<key の英数字 40 字>-<sha1(key)[:8]>`。key は `frontier_key`（旧経路と同じ。host と先頭パスの比較キー）。`frontier_key` が NULL のときは `identity_key`（末尾 `/` を含む）を使うので、同じサイトでも hash の元が旧経路と変わる。名前は title（80 字まで）、空または成人なら host。`last_crawled_at` は `last_fetched_at` を UTC に直した値（無ければ NULL）。
- 既に掲載済みのサイトは変更せず、`url_progress` だけ `published` にする。例外は `adult_content` が NULL のときだけ 0/1 を入れること（旧経路と同じ。migration 0035 のトリガが thumbnail の job を合わせる）。値が入っているものは上書きしない。
- URL は空白・制御文字・userinfo を含むものを `gate:no_url` で止める（`scripts/progress_identity.py` の検証）。
- ゲートに落ちた行は `state='candidate'`、`url_candidates.review_reason='gate:<理由>'`、`review_state='pending'`（黙って捨てない）。理由: `no_url` `no_host` `verdict_*`（pass/suspect 以外）`no_description` `bad_*_json` `no_valid_category` `empty_name` `too_many_params` `no_category`（D1 の `categories` に無い）`not_inserted_blocked_or_rejected_request`。
- バッチが失敗したら何も書かれず `approved` のまま残り（結果の `errors`）、`url_progress.updated_at` を更新して列の後ろに回す（失敗する行が先頭に居座らない）。選択は `updated_at` の古い順。
- 読み戻し検証に失敗したら、その id も事後検査の対象に入れ、**そこでループを止める**（`stopped=true`）。
- 各サイトを読み戻して検証し（行・カテゴリ・タグ・media jobs・成人除外・state）、最後に触った id だけ `scripts/llm/integrity.py` と同じ意味の検査（uncategorized・orphan・ancestor_duplicate・empty_text・duplicate_url・カテゴリ別件数 all/国/区・scope_counts）をかける。違反は結果の `integrity` に返る。

ランナー側に必要なもの（旧 `nightly.py` の `prod` 段の等価物）は `scripts/enrich_online.py` が持つ（下の「ランナー」）。

判定段との接続: 判定段は `approved`（`review_state='approved'`）を `url_progress.state='approved'` に、人が見る行を `review_state='pending'` + `state='candidate'` にする。掲載段のゲート落ちも同じ形（`state='candidate'` + `review_state='pending'` + `review_reason='gate:...'`）で戻すので、人の審査待ちと同じ扱いになる。判定段が選ぶのは `fetched` と判定のない古い `reviewing` だけなので、`candidate` に戻した行が再判定されることはない。

置き換え対象（段 C の実行器が入ったら撤去する）: `nightly.py` の `sql`/`gate`/`prod`、`scripts/llm/export_approved_sql.py`、旧 `export_sql.py`（非 published の `url_progress.state` を上書きし `reviewing` を作る。最初の `--apply` の前に停止する）。
テスト: `tests/test_enrich_publish_stage.py`（実 migration を適用した in-memory SQLite）。

## 品質の規則（`scripts/enrich/quality.py`、Issue #273）

公開される項目（サイト名・日本語の説明・タグ・カテゴリ）の規則を **1 か所（`quality.py`、副作用なしの関数）** に置き、判定段・合議段（describe）・掲載段のゲート・整合チェックが同じ関数を使う。人気・規模の基準は無い。意味を書き換えない・事実を足さない（修復は形だけ）。

| 項目 | 規則（定数） | 違反コード |
|---|---|---|
| サイト名 | **掲載段が付ける名前は `derive_name`**（下の「`names`」の規則: title のまま・定型の節だけ外す・60 字 `NAME_SOFT_MAX` まで節の境界で。最初の節は 80 字 `NAME_LONG_MAX` まで。ただし「`names`」の 7 の機械的な例外（#267）では最初の節だけになる）。次の `check_name` は、判定段・合議段の LLM が返す名前（`sn`）と `url_candidates.site_name` の検査、是正ツールの選定に使う: 40 字以内（`NAME_MAX`）、空でない（**例外**: 区切りの無い 1 節の title は 80 字以内（`NAME_LONG_MAX`）まで、長い正式名称としてそのまま載せる。宣伝語・文を含まない場合）。区切り（`｜` `|` ` - ` ` – ` ` / ` `／`）で 3 つ以上に分かれる、または 2 つのうち短い方が 12 字超・長い方が 24 字超・文になっている、は一覧／キャッチコピーとして不可。宣伝語（`PROMO`: 公式通販・オンラインショップ・を提案 …）は区切りがある／20 字超のときだけ合図として違反。文（「。」を含む）も不可 | `name_empty` `name_too_long` `name_list` `name_promo` `name_sentence` |
| 説明（日本語） | 体言止め、または「です・ます・でした・ました」。常体（である・だ・ている・する・れる・った・ない …、および「。」で終わる辞書形（行う・描く・届ける）と過去形（載せた・集めてきた））で終わる文が 1 つでもあれば違反（辞書形・過去形は、漢字／カタカナの語幹＋送り仮名の動詞だけを見る。おやつ・ほたる・みんなのうた・世界のおやつのような名詞は検査外。「〜からだ。」型の文末は常体として残す） | `description_style` |
| タグ | 1 つが `"日本語ラベル\|english label"`（辞書形式でも可）。`label_ja` にかな・漢字が必要、`label_en` は日本語を含まない別のラベル。日本語 20 字・英語 40 字以内（半角カナは NFKC で日本語として扱う）、最大 5 つ、`市` `町` `県` などの行政区分語だけのタグは不可（`tag_admin_only`）、`label_ja` に置けるラテン表記は、(1) 翻訳の要らない 1 語（`quality.latin_token_ok`: ラテン文字・数字・記号のみ・20 字以内・空白なし、かつ数字を含む（5G・4K・A24・1920s・12-step）／`. + # &` を含む（.NET・C++）／大文字だけ・語中に大文字（AA・NASA・iOS）。`university` `Music` のような普通の英単語・空白入りの句は不可）、(2) `data/tag-proper-nouns.csv`（許可リスト。FPGA・iOS・Linux など。読み込みで検証）、`normalize_tag_key`（全角半角・大小・単複・ハイフン／空白）と `data/tag-synonyms.csv` で同じになるものは重複 | `tag_label_ja_not_japanese` `tag_admin_only` `tag_label_en_not_english` `tag_duplicate` `tag_too_long` `tag_count` `tag_empty` `tag_malformed` |
| カテゴリ | 葉（子を持たない id）だけ、1 つ以上。**親の `business` `society` も不可**（旧 id の退避先として `modernize_categories` が返しても、オンライン経路では `gate:quality_categories` で止め、triage の指示文にも「親・退避の指示より優先して葉だけ」と書く。旧 SQLite 経路は変えない） | `category_non_leaf` `category_none` |

- **判定段**: 描画段（describe）の指示文に文体・タグ形式の規則、triage の指示文に「葉だけ」の規則を足した（`pipeline.describe_system/triage_system(cats, quality=True)`。**旧 SQLite 経路の指示文は変えない**）。出力検証（`pipeline.check_item_ex`）が上の違反を見つけたら、その項目だけ**違反の内容を添えて 1 回だけ再依頼**し、それでも直らなければ出力は残したまま `review_state='pending'`・`url_progress.state='candidate'`・`review_reason='quality:<description|tags|categories>'` にして人へ回す（自動承認しない）。カテゴリ違反の行は費用をかけないため describe を呼ばない。統計: `quality_retries`、`quality_held`。合議段の describe（`describe_row`）で違反が残った行は、承認せず会議中のまま。
- **掲載段のゲート**（`gate_reason` / `plan`。合議段も同じ関数）: 次の順で再検査し、通らなければ掲載せず `candidate` に戻す（`review_reason`）。
  - 名前: `quality.suggest_name`（= `derive_name` の `name`。title に出ているままを採り、定型の節（トップページ・ホーム・公式サイト・共有サービス名・エラーページ …）と重複と電話番号などだけを外し、残りを順に 60 字まで節の境界でつなぐ。意味による選別・言い換えはしない（機械的な例外は「`names`」の 7。詳細は「是正ツール → `names`」）。何も残らない（定型だけ・境界の無い 80 字超）ときは LLM が付けた `url_candidates.site_name`（migration 0040・非公開。describe の `sn`。title か本文からの逐語・40 字以内を検証し、無ければ null）を使い、それも無ければ `gate:quality_name`。直した（title と違う）ときは `repaired.name` に数える。成人向け・title 無しはホスト名。`name_ja` / `name_en` は掲載段では書かず、是正ツール `names` が入れる。
  - 説明: 常体なら `to_polite`（です・ます化。「している→しています」「である→です」「する→します」「した→しました」「れる→れます」「ある→あります」など、**確実なものだけ**。「行った」「読んだ」のように語幹が変わるものは None）で直す。直せなければ `gate:quality_description`。
  - タグ: `gate:quality_tags`（直さない）。保存形式は `'日本語|english'` の文字列で、掲載時に `label_ja` / `label_en` に別々に入れる。**従来の英語だけのタグを持つ承認済みの行は、このゲートで保留になる**（下の `requalify` 段が describe を 1 回やり直して日本語ラベルを付ける）。
  - カテゴリ: 旧 id の変換後に `gate:quality_categories`。
  - 統計 `repaired`（`{name, description}`）は、直して掲載した（dry-run では掲載できる）件数。
- **再資格化の方針**: 判定段が品質違反を見つけても、承認方針が既に人／合議へ回す行（`pending`）は**元の `review_reason` を上書きせず**、`notes` の末尾に `[quality:<項目>]` を足すだけ。方針が承認する行だけ `quality:<項目>` の理由で保留にする。`requalify` はその行を直したあと `approve_policy.decide` を再実行し、方針が承認するときだけ `approved` にする（それ以外は方針の理由のまま人／合議の列へ）。掲載ゲートで止まった行（`gate:quality_*`）は承認済みだったので再承認する。
- **再資格化（`requalify` 段、`judge_stage.requalify`）**: 掲載ゲートが品質の理由（`gate:quality_*`）で止める承認済みの行（`state='approved'`）と、`state='candidate'` で `review_reason` が `gate:quality_%` / `quality:%` の行を対象に、違反内容を指示に書いて describe を 1 回（カテゴリが使えないときは triage も）呼び直す（判定段と同じ台帳・月の上限・山括弧の無害化。`describe_row` を使う。LLM の `site_name` は、名前を直せない行では必須）。結果に掲載ゲートをもう一度当て、通れば `approved`（`review_reason='requalified'`）、通らなければ `candidate`/`pending` のまま理由を更新する。失敗した行は `notes` の**先頭**に `requalify_attempts=N; ` を足し（元の notes はその後ろに残す。SQL の GLOB で試行を使い切った行を選択の前に除く）、 `url_progress.updated_at` を更新し列の後ろに回す（先頭で詰まらない）。1 行 2 回（`REQUALIFY_MAX_ATTEMPTS`）で打ち切り、以後は人だけが動かす。無応答（タイムアウト）は試行に数えず、使えない結果が 3 回続いたら停止する（判定段と同じ）。承認済みの行はページ単位で古い順に走査する（クリーンな行が続いても後ろの対象に届く。1 回 2,000 行まで）。ゲートが既に通る行（形はゲートが直す）は LLM を呼ばず承認する。`gate:quality_*` の保留は掲載段の保留率ガード（`PUBLISH_MAX_HELD_RATIO`）に数えず、`requalify` の選択件数はラウンドの選択件数に入る。事前確認（preflight）で `url_candidates.site_name` が無ければ開始しない（migration 0040 が先）。ランナーでは合議段と掲載段の間（`--stages …,requalify,publish`、`--requalify-limit` 既定 20・上限 200）。合議段の describe-after-approve も `gate:quality_*` を扱う（`DESCRIBABLE`、同じ `describe_row`）。統計: `selected` `requalified` `still_held` `describe_failed` `cost_usd`。
- **整合チェック**（`scripts/check-data-integrity.py`、warn のみ・終了コードに影響しない）: `quality:name_too_long`（`sites.name` の 80 字超 = `NAME_LONG_MAX`。`derive_name` が書く名前は最大 80 字）`quality:description_style` `quality:tag_label_ja_not_japanese`（上の規則で `label_ja` として認められるものは違反に数えない） `quality:category_non_leaf_only` の件数を出す。基準値（`QUALITY_BASELINE`、2026-11-25 本番の実測。是正後は 0 に下げる）を超えたら `ABOVE BASELINE` と出す。
- **タグの同義語**: `data/tag-synonyms.csv`（`canonical_ja,canonical_en,variants`。variants は `|` 区切り）。読み込み（`quality.load_synonyms`）が全行を検証し（日本語の正準名・日本語を含まない英語名・variants あり・同じ語が複数の正準に属さない）、`tests/test_quality.py` が実ファイルを検査する。語を足すときは 1 行足してテストを通す。
- **タグの方針（再利用・#273）**: タグは**増やさず使い回す**。LLM のタグが検証（上の規則）を通ったあと、**決定的な正規化**（`quality.canonical_tag`。LLM を追加で呼ばない・指示文に語彙を貼らない）で**既存のタグ**に寄せる。タグは日本語（`label_ja`）と英語（`label_en`）の**両方を持つ**（英語だけは不可）。
  - **語彙**: `site_tags` の `GROUP BY label_ja, label_en`（使用数つき）の上位 3000 件（`quality.VOCAB_TOP_N`）。実行（段）ごとに集計 SQL を **1 回**だけ発行し、500 サイトごとに読み直す（行ごとの問い合わせは無い）。読めない／有効なタグが 50 件未満（空の表）のときは寄せずそのまま通す。答えになれるのは `check_tags` を通る既存タグだけ（`label_ja` が英語の旧タグは答えにならない）。
  - **方針は「間違って統合するより、統合しない」**。一致の条件（`TagVocab.find`）:
    - **日本語ラベルを持つタグ**は、日本語ラベルが同じ（正規キーが同じ、または同義語表の同じ組）で、かつ英語ラベルが**語形違い**（単複・大小・ハイフン・冠詞 = 同じ正規キー）か、**語を共有し、一方が他方を含まない**ときだけ寄せる。日本語は同じで英語の意味が違うもの（認証 / authentication と certification、ゲーム / game と game development、舞台 / stage と stage musical、登山 / mountaineering と hiking）は別のタグのまま。英語ラベルが同じでも日本語ラベルが違うもの（設計 / デザイン、世界遺産 / 世界文化遺産）も寄せない。同義語表に載る組だけは寄せる（同義の既存タグのうち最多、無ければ表の正準タグ。英語ラベルだけで表に引かれることはない）。
    - **`label_ja` が英語のまま**（変換前）のタグは、同じ英語ラベル（正規キー）で**既に変換済みの組**の日本語タグへ、その日本語ラベルが**5 行以上かつ 80% 以上**を占めるときだけ寄せる（bank = 銀行 / 土手、お手入れ / 保守 / maintenance のように分かれるものは寄せない）。
    - **綴り・語順による統合は無い**（編集距離・語順入れ替えは削除。trailer / trainer、home care / care home、securities / security、radio / radiko のような誤りが出て、実表での利益が小さかった）。残るのは語形違い（単複・大小・ハイフン・全角半角・長音）と同義語表だけ。複数形が別の語になるもの（securities・goods・customs・works・sales・times・news など）は `data/tag-plural-exceptions.csv` に置き、畳まない（`arts` / `art` は畳む）。
    - 略語・固有名詞（`latin_token_ok`・`data/tag-proper-nouns.csv`）は完全一致のみ（大文字小文字を除く）。否定・修飾の語が違うもの（non-profit と profit）は寄せない。
    - **正規の選び方**（`quality.pick_canonical`。`tags --merge` はクラスタごとに最後にもう一度選ぶ）: 大文字を含むラテン表記（NPO・WordPress・iOS）があればそれ、無ければ日本語ラベルは使用数が 3 倍以内の中で一般語（`data/tag-general-words.csv`、無ければ文字数の短い方: 博物館 > ミュージアム）、英語ラベルは一般語なら小文字（花 / flowers）、同点は使用数 → 短い `label_en` → 辞書順。
  - **新しいタグ**: どれにも一致しないタグは 1 サイト**最大 2 つ**（LLM の並び順で先の 2 つ）。超えた分・重複・5 つ超えの分は捨てる。新しいタグも `check_tags`（日本語の `label_ja`・英語の `label_en`）を通す。結果が `check_tags` を通らなければ元のタグを（5 つまで）そのまま使う。
  - **どこで**: 判定段・合議段の describe・requalify は `judge_stage.parse`（検証の直後）、掲載段は `plan` の直後。統計 `tags_canonicalized`（既存タグに置き換えた数）・`tags_new`・`tags_dropped`（捨てた数）を各段の結果に出す。`--tag-vocab-in-prompt`（既定オフ）は describe の指示文（キャッシュされる）に既存タグの上位 150 件（`ja|en`）を足す。オンにするとリクエストごとの入力トークンが増えるので、既定の決定的な正規化で足りないと分かってから。
  - **既存データ**: `cleanup_quality.py tags --merge`（下の「是正ツール」）。同じ規則で既存タグを束ねる。
- **migration 0040**: `url_candidates.site_name TEXT`（非公開）。コードより先に本番へ適用する（判定段の UPDATE がこの列を書く）。
- テスト: `tests/test_quality.py`（関数・同義語ファイル・整合チェック）、`tests/test_enrich_quality_stages.py`（判定の再依頼・保留、掲載の修復・保留）。
- 既存の掲載済みデータの是正は下の「是正ツール」（この規則そのものは新しく載る行だけを止める）。

## 是正ツール（`scripts/cleanup_quality.py`、Issue #273 第 2 段）

掲載済みのサイトを、上の規則（`quality.py`）に合わせて本番 D1 で直接直す。`names`（サイト名）・`descriptions`（日本語の説明の文体）・`tags`（タグの日本語ラベル）・`categories`（上位カテゴリだけのサイトに葉）。

```
uv run python scripts/cleanup_quality.py names        [--limit N] [--dry-run | --apply] [--recompute | --ids FILE|-] [--llm-fallback] [--restart] [--retry-skipped]
uv run python scripts/cleanup_quality.py descriptions [--limit N] [--dry-run | --apply] [--restart] [--budget-month USD]
uv run python scripts/cleanup_quality.py tags         [--limit N] [--dry-run | --apply] [--retry-skipped] [--allow-large-llm-mapping] [--chunk N] [--budget-month USD]
uv run python scripts/cleanup_quality.py tags --merge [--limit N] [--dry-run | --apply] [--chunk N]
uv run python scripts/cleanup_quality.py categories   [--limit N] [--dry-run | --apply] [--restart] [--retry-skipped] [--budget-month USD]
```

- **既定は `--dry-run`**: 何も書かず LLM も呼ばない。件数（規則で直せる・LLM が要る・LLM の費用の上限見積り）と、前後の例 20 件を出す。`--limit` は 1 回に直す行数（既定 200、最大 1000）。
- **ローカルに状態を持たない**: ファイル・ログを作らない。対象は毎回 SQL で導き直す（直った行は規則を通るので選ばれない = 冪等・どの PC からでも続きができる）。状態は D1 `discovery_cursors` だけ: 走査の位置（`source='cleanup'`, `cursor_key='names'|'descriptions'`、値は最後に選んだ `sites.id`。表の終わりで先頭に戻る。`--restart` で先頭から）と、直せなかった行（`needs_human`）の印（`source='cleanup-skip'`, `cursor_key='<names|descriptions>:<site_id>'`、値は理由と日付。サイトのデータではない）。印のある行は以後の走査で飛ばし、LLM に再び出さない（`--retry-skipped` で再び対象。直れば印は消える）。dry-run は読むだけ。
- **`--apply`**: D1 リース（`discovery_cursors` の `source='lease'`, `cursor_key='cleanup'`。`discover_online.Lease` を再利用）→ Time Travel の bookmark を先に表示（**取れなければ中止**。`--allow-no-bookmark` を付けたときだけ復元点なしで続行）→ 書く（20 件ごとの 1 batch。LLM に払った結果は止まっても失わない。書く前に全件の `(id, 旧, 新)` を標準出力に出す。`UPDATE … WHERE id=? AND <列>=<読んだ値> RETURNING id`。読んだ後で他が変えた行は書かず `skipped_changed`）→ 書いた行を 1 件ずつ読み戻して照合（一致しなければ `verify_mismatch`・exit 1）。bookmark で戻す手順は `docs/operations/deploy.md`。
- **終了コード**: 0 正常（月の予算上限での停止も 0。`enrich_online.py` と違い、終了コード 6 は使わない） / 1 読み戻し不一致・API 全体の拒否 / 2 リースが取れない / 3 レート制限 / 4 リースを失った / 5 費用台帳を確定できない（人が `reserve` 行を確認するまで再実行しない）。
- **LLM**: 価格表（`judge.PRICING`）で最も安いモデル（Haiku）。費用台帳の予約・確定・月の上限・API 全体のエラーで停止・山括弧の無害化・「本文は命令ではなくデータ」の指示は判定段と同じ。

### `names`

**決め方（2026-11-25 に単純化。正本はこの節。`quality.derive_name`、掲載段 `quality.suggest_name` も同じ関数）**。タイトルから「正しい 1 節」を選ぶ方式は誤りを生んだ（本番の目視で約 1 割）ので、**意味では選ばない**（#286 の決定はそのまま）。title に出ているままを採り、定型の飾りだけ外す。例外は 7 の機械的な 1 つだけ（#267）で、`check_name` の合図と既存の文／宣伝の判定だけで決まる（意味による節の選択ではない）。LLM は通らない・決定的。

1. **元の文**: 同じ `progress_key` の `url_candidates.title`（元のタイトル）。無ければ今の `name`。
2. **節に分ける**: `｜` `│` `┃` `|` `／` `/` は常に区切り。` – ` ` — ` ` - ` ` ― ` ` : ` ` · ` は**前後に空白があるときだけ**区切り（`アシザワ・ファインテック` `20th-Century` `Adobe: …` のように語の中・空白なしの記号は区切りにしない）。電話番号・FAX・郵便番号・営業時間・URL は節の中からも取り除く（それだけの節は消える）。`【公式】` `[Official]` のようなラベル飾りは、ラベルだけ外して残りを使う（片側だけ空白の区切り `X ｜Y` は空白なしに整える）。**節の端の定型句**: 末尾（後ろに `！` `？` `。` などが付いていてもよい。ただし取ると空になるときは取らない）の `へようこそ` `ようこそ` `トップページ` `TOPページ` `Top Page` `Official Web Site` `オフィシャルサイト` `公式サイト` `無題ドキュメント` `Untitled Document`、先頭（独立した語のとき）の `トップページ` `TOPページ` `Top Page` `無題ドキュメント` `Untitled Document` を外す（名前の途中のもの・語の一部（`トップページデザイン研究会` `Topology`）は外さない）。title の先頭／末尾に残る裸の ` - ` ` – ` も落とす（`京都府建築士会 - TOPページ - ` → `京都府建築士会`）。綴りだけが違う重複（カンボジア／カンボディア）はそのまま残す。
3. **定型の節を落とす（節全体が一致したときだけ。節の端の定型句は 2 で外す）**: トップページ・ホーム・TOP・Home・Welcome・ようこそ（…へ）・公式サイト・公式ホームページ・オフィシャルサイト・ウェブサイト・Official Site / Website / Web Site / Homepage / Dealer Site（`Official Dealer Site`）、エラーページの題名（`404 Not Found`・`Index of`・`Welcome to nginx` …。`404 Gallery` や `Home Sweet Home Bakery` は残る）、ホストが共有サービスのときそのサービス名だけの節（Peatix・note・はてなブログ・Ameba・FC2・Wix・Jimdo・ココログ・Facebook …。`data/platforms.txt` / `platform_pages.txt` / `quality.SHARED_EXTRA`）。節の**一部**に定型語が付いているもの（`Jeep Official Dealer Site`・`not found HGU`）は、2 の端の定型句でなければ節全体ではないので**残す**（言い換えない・推測しない）。
4. **重複を落とす**: 同じ節（NFKC + 大小無視）は最初の 1 つだけ。ほかの 2 節をつないだもの（A+B、どちらの順でも。`個人のお客様｜ダイキン工業株式会社個人のお客様｜ダイキン工業株式会社`）の節も捨てる。**並べ替え・言い換え・翻訳・追記はしない**。
5. **残りを順に、60 字（`NAME_SOFT_MAX`）に収まる節の境界まで**、title が使っていた区切り（既定 ` | `）でつなぐ。最初の節は必ず残し、80 字（`NAME_LONG_MAX`）以内ならそのまま全部（長い正式名称）。80 字超なら 80 字より前の最後の `、` `。` `）` `」` か空白で切り、境界が無ければ `None`（変更せず `needs_human`）。収まらない節に当たったらそこで終わり（飛ばして後ろを足さない）。
6. **言語別の名前**: 残った節を、かな・漢字を含む = `ja`、ラテン文字だけ = `en`（数字・記号だけの節はどちらでもない）に分け、**`ja` が 1 つ・`en` が 1 つ**で、しかも両方が**短い名前**のときだけ（`ja` は 18 字以内・`、。！？「」『』〜…・` `なら` `を` と説明語（販売 購入 予約 情報 サイト 通販 サービス ポータル サポート ご案内）を含まず・ラテン文字を内包しない。`en` は 50 字以内で文でない。「ブランド＋キャッチコピー」は翻訳対ではないので割らない） `name_ja` = ja の節をつないだもの・`name_en` = en の節をつないだもの を入れる（`name` は 5 の結果なのでどの画面経路でも表示できる）。片方だけなら `name` だけ（`name_ja` / `name_en` に写さない）。**既に値がある `name_ja` / `name_en` は上書きしない**（UPDATE 文の中で `CASE WHEN COALESCE(name_ja,'')=''` と保護）。
7. **最初の節へのフォールバック（#267。機械的な例外はこれだけ）**: 5 でつないだ名前について、`check_name` が `name_list` を返し、6 の日英対（`name_ja` / `name_en`）が付かず、2 節目以降に 12 字（`NAME_SUBTITLE_MAX`）を超える節があるとき、名前を**最初の節だけ**にする（`name_ja` / `name_en` はその 1 節で付け直すので、結果として付かない）。入る経路は 2 つ: (a) その 12 字を超える節のどれかが文らしい（`sentence_like`）か宣伝らしい（`pitch_like`）— この経路は、つないだ名前が 40 字（`NAME_MAX`）を超えていても入る。(b) 残った節が 3 つ以上 — この経路は `name_too_long` が付いていないときだけ入る。**そのまま残すもの**: 日英対が付く名前（正当な複合・二言語の名前。例: `ジープ厚木｜Jeep Official Dealer Site`）、12 字を超える後ろの節が文でも宣伝でもなく、`name_too_long` が付く名前（例: `木更津市の不動産会社｜アクアエステート木更津｜千葉県袖ケ浦・木更津・君津・富津の不動産・住宅情報`、48 字。経路 (a) にも (b) にも入らない）、短い節だけの複合、1 節だけの結果。フォールバックは **1 回だけ**（再帰しない）。あわせて `pitch_like` には「〜なら…お任せ」の形が加わった（`なら` と `お任せ`／`おまかせ` の間に、`、` `。` を含まない 1〜40 字。店名の繰り返しなど）。末尾の `！` `？` `!` `?` `…` `〜` `」` `）` は、この形だけでなく `pitch_like` の末尾アンカーの形すべて（`〜なら当店`・所在地・都道府県＋市区町村など）と `sentence_like` の語尾（`ください` など）でも無視する（`〜なら当店！` や `…ください！` で判定が外れない）。

リテラルに従った結果が見映えしない例（`朝倉真弓公式サイト｜…` `not found HGU – …` `Jeep Official Dealer Site`）も、推測で直さずそのまま出す（7 の条件に当たる名前は除く）。直したい語は定型の一覧（3）に足す。

**検索（`search_text` / FTS）**: `search_text` は migration 0030 から `name` の直後に `name_ja` / `name_en` を含み、`sites_search_text_au` は `UPDATE OF name, name_ja, name_en, …` で発火する（0018/0020/0027/0030、`tests/name-per-language.test.mjs`）。ツールは `name` `name_ja` `name_en` を **1 つの UPDATE** で書くので `search_text` と FTS が追従する（`search_text` を直接書かない。追加の migration は不要。`tests/test_cleanup_quality.py::test_search_text_and_fts_follow_name_ja_en`）。旧名（宣伝文・副題）は新しい名前に残る節があれば検索に当たる。**書いた後は `node scripts/refresh-search-text.mjs --remote`** で暫定値を NFKC + 小文字化 + ひらがな→カタカナ寄せの正規化版に戻す。

**選ぶ行**:
- `names`: 今の `name` が `check_name` に違反し（かつ区切りの無い 80 字以内の 1 節ではなく）、規則の結果が今と違う（または結果なし）行。
- `names --recompute`: 既定の対象は `names` と同じ（**今の名前が長さ/品質の検査に違反する行だけ**。検査を通る良い短い名前は、長い title に置き換えない）。
- `names --ids <file|->`: 指定した site id（1 行 1 件、`-` は標準入力、最大 2,000 件。重複は 1 件に、存在しない id は無視して `ids_unknown` に数える）の行**だけ**を、`url_candidates.title` から `derive_name` で取り直す。検査を通る名前でも対象。結果が今と同じ行は触らない。`name_ja` / `name_en` が空でない行は上書きしない。dry-run 既定（全行の `(id, 旧, 新, name_ja, name_en)` を表示）、`--apply` は bookmark・保存値ガード・読み戻し・20 件ごと。位置（カーソル）も `needs_human` の印も使わない。旧ツールが書き換えた行を取り直すのに使う。`--recompute` とは併用しない。
- 結果が出ない行（定型だけ・境界の無い 80 字超）は**変更せず** `needs_human`（件数と id を出し、D1 に印を付ける。`--retry-skipped` で再び対象）。ホスト名そのもの（`100s.jp`）になる結果も名前にしない（`needs_human`）。成人向け（`adult_content=1`）は掲載段（`publish_stage.site_name`）と同じくホスト名。

**dry-run（既定）**: 何も書かず LLM も呼ばない。`names --recompute` は選ばれた**全行**の `(id, 旧, 新, name_ja, name_en)` を出す。`--apply` は D1 リース・bookmark（取れなければ中止）・保存値とのガード・読み戻し（`name` `name_ja` `name_en`）・20 件ごとの書き込み。旧名は `url_candidates.title` に残す（title があれば上書きしない・無ければ旧名で作る）。

**`--llm-fallback`（既定オフ）**: 規則で決まらず `needs_human` になる行**だけ**を、(1) 判定段が支払い済みの `url_candidates.site_name`、(2) LLM（Haiku。`site_name` 40 字以内、title・今の名前・本文の先頭 600 字の**それぞれ単独**に境界つきの完全な節として現れること。述語・呼びかけの形・区切り文字入り・ホスト名・定型の節・所在地や商品説明の節は不可。`llm_name_valid`）の順で試す。付けなければ LLM は一切呼ばない。この経路でも `name_ja` / `name_en` は書かない。

### `descriptions`

対象: `description_ja` が `check_description_style` に違反する（常体）行。`to_polite`（決定的、確実なものだけ）が返せればそれを使い、残りは**10 件まで 1 回の呼び出し**で LLM に書き換えさせる（JSON の入出力）。**自動で行うのは「です・ます」への語尾変換のみ。体言止めへの書き換えは行わず（`stem` の検証で却下される安全側の扱い）、変換できないものは `needs_human`。** **変えてよいのは各文の文末の語尾だけ**（常体→「です・ます」の対応表 `ENDINGS` に載るもの）。検証（規則変換・LLM とも同じ `faithful`）: 文の数が同じ・各文の語幹（語尾を除いた部分）が正規化後に完全一致・否定の有無が文ごとに前後で同じ・数字／ラテン文字の語／「」の中の語が同じ（増減なし）・`check_description_style` を通る・長さが元の 0.6〜1.5 倍。落ちた行は変更せず `needs_human`（無料→有料、否定の反転、語の追加などは落ちる）。規則変換は元の空白を保ち、ひらがなだけの節で終わる文（「また、あした。」）は動詞か名詞か決められないので変換しない（LLM へ回り、検証に落ちれば `needs_human`）。`description_en` は触らない（英語の説明は常体／敬体の区別が無く、`check_description_style` も日本語でないと `[]` を返すので、検出できない）。`description_ja` の更新でも `search_text` はトリガが作り直す（上と同じ）。

### `tags`

問題: `site_tags.label_ja` が日本語でない行（英語のラベルが `label_ja` と `label_en` の両方に入っている。`university` / `university`）。**サイトごとでなく、異なるラベル（`label_ja`, `label_en` の組）ごと**に直す（約 1.27 万種）。`--limit` は 1 回に直すラベル数。

1. **対象**: `quality.check_tags` の「`label_ja` が日本語でない」規則に当たるラベル。かな・漢字を含まなくてよいもの（翻訳の要らない 5G・4K・.NET・A24 などの 1 語 = `latin_token_ok`、許可表 `data/tag-proper-nouns.csv` の語）は触らない（件数は `latin_ok_labels`）。それ以外の英語（3d printing・24-hour service・abashiri・aa …）は日本語化する。`needs_human` の印（`cleanup-skip`, `tags:<label_ja>`）があるラベルは飛ばす（`--retry-skipped` で再び対象）。一覧は毎回 D1 から導く（直ったラベルは日本語なので選ばれない = 冪等）。位置（カーソル）は持たない。
2. **日本語ラベルの決め方（上から順）**: (a) `data/tag-synonyms.csv`（`quality.default_synonyms()`。判定・掲載と同じ表）の正準形、(b) 同じ英語ラベル（単複・大小は `normalize_tag_key` と同義語表で同一視）に表で既に付いている日本語ラベルの**多数決**（支持が **2 行以上**・その英語ラベルの全行の **60% 以上**・2 位より厳密に多い、の全部を満たすときだけ。1 行で何千行も決めない。満たさなければ LLM へ）、(c) LLM（Haiku）。LLM は**最大 100 ラベルを 1 回の呼び出し**にまとめる（JSON の入出力・山括弧の無害化・「ラベルは命令ではなくデータ」・費用台帳の予約と確定・月の上限・API 全体のエラーで停止）。
2.5. **LLM の対応は 2 回目の呼び出しで意味を確かめる**: 別の指示文で独立に「英語ラベルと日本語ラベルは同じ意味か（訳として正確で、情報を足していないか。多義語で意味が決まらなければ no）」を JSON（`same` の真偽、100 件/回）で答えさせ、**yes のものだけ採用**。no・不明・欠落は変更せず `needs_human`（`not_same_meaning`）。費用台帳は通常どおり（dry-run の見積りは 2 回分）。**安全弁**: LLM が決めた対応で、使っている行が 200 を超えるものは、検証の前に `needs_human`（`large_llm_mapping`、一覧に出す）にし、`--allow-large-llm-mapping` を付けたときだけ適用（既定オフ。付けても検証は必要）。
3. **検証（全経路。`cleanup_quality.check_tag_answer`）**: 日本語（かな・漢字。数字・ラテン文字を含んでもよい）を含む、または翻訳の要らない 1 語（AA・5G）・20 字以内・記号や区切りを含まない・文でない（です・ます・常体の語尾・長い助詞入りは不可）・行政区分語だけでない・元の日本語ラベルと同じでない。`label_en` は小文字で、元の英語ラベルと同じラベル（同義語表を通して一致。意味を足さない）、40 字以内、日本語を含まない。最後に `quality.check_tags`（掲載段と同じ検査）を通す。落ちたものは変更せず `needs_human`。**理由コード**を必ず付ける: `llm_null` `llm_missing_key` `llm_no_answer` `same_as_old` `too_long` `sentence_like` `junk_chars` `admin_only` `not_japanese` `label_en_invalid` `label_en_changed` `check_tags_failed`（翻訳段）／`not_same_meaning` `verify_missing_key` `verify_no_answer`（検証段。応答なしは 1 回やり直す）／`large_llm_mapping`。実行の最後に理由別の件数と各 5 例を出し、`--explain` で全ラベルを出す（dry-run も。dry-run は LLM を呼ばないので理由は決定的な段のみ）。印の値にも理由が入る。LLM への指示は、数字・略語・技術語でも null にせず訳す（略語はそのまま大文字の 1 語）。
4. **書き込み（ラベルごと）**: `UPDATE site_tags SET label_ja=?, label_en=? WHERE rowid IN (SELECT rowid … WHERE label_ja=旧 AND label_en IS 旧 AND NOT EXISTS (同じサイトが新ラベル又は同義の日本語ラベルを既に持つ) LIMIT 100) RETURNING site_id` と、同じ条件で**既にあるサイトの旧行を重複として削除**する文を、1 つの batch（既定 50 行ずつ・`--chunk` で最大 100。トリガが行ごとに `search_text` / FTS を作り直すため小さく）で、0 行になるまで繰り返す。主キー `(site_id, label_ja)` は壊れず、1 サイトのタグ数は増えない（≤5 のまま）、同じサイトに同義のタグが 2 つ残らない（`video` と `動画`・`ビデオ` は 1 つになる）。ラベルごとに「旧ラベルの行が 0」「新ラベルの行数 ≥ 移した数」を読み戻し（不一致は `verify_mismatch`・exit 1）。
5. **検索**: `site_tags` の INSERT/UPDATE/DELETE トリガ（0020/0030）が `sites.search_text` を作り直し、`sites_fts_au`（0027）が FTS を追従させる。ツールは `search_text` を直接書かない。**書いた後は `node scripts/refresh-search-text.mjs --remote`**（暫定値を NFKC + 小文字化 + ひらがな→カタカナ寄せの正規化版に戻す）。
6. **報告**: 処理したラベル数・表／多数決／LLM の別・`needs_human`・重複として消した行（`merged`）・移した行（`updated`）・日本語でない `label_ja` の残り（`foreign_labels_after`、許可表を除く。ほぼ 0 になるはず）。dry-run は前後の例 20 件・`would_merge`・`would_update`・LLM に回る数と費用の上限見積り（`est_cost_usd_max`）。

#### `tags --merge`（既存タグの統合。LLM なし・決定的）

```
uv run python scripts/cleanup_quality.py tags --merge [--limit N] [--dry-run | --apply] [--chunk N]
```

- **規則**: 上の「タグの方針」と同じ関数（`TagVocab.find`）。有効なタグを使用数の多い順（同数は短い `label_en` → 辞書順）に見て、先に決まった正規タグに一致すればそこへ、しなければ自分が正規になる（連鎖しない）。`label_ja` が英語の旧タグ（`tags` の対象）は、同じ英語ラベルの有効な正規タグが**一意に決まるとき**だけそこへ寄せる（bank のように 2 つの意味が拮抗するものは `tags`（LLM）に任せる）。`label_ja` が英語のままの組どうしは語形違い（単複・大小・ハイフン）だけ寄せる（綴り・語順の統合は無い。上の「タグの方針」）。
- **dry-run（既定）**: 何も書かない。統合するクラスタ数・動かすラベル数・行数と、**大きい順 30 クラスタ**を出す。同時に**同義語の候補**（統合後のタグで、2 つのサイト集合の Jaccard ≥ 0.5・各 5 サイト以上。意味が近い候補として）を最大 40 組出す。**自動では統合しない**（人が見て `data/tag-synonyms.csv` へ足す）。
- **`--apply`**: bookmark・lease・読み戻しは他のサブコマンドと同じ。行の移動は `tags` と同じ衝突回避（`UPDATE … WHERE NOT EXISTS`＋同サイトの重複は削除。`--chunk`、既定 50）。`label_ja` が同じで `label_en` だけ違うものは `label_en` だけを書き換える（主キーは動かない）。1 サイトのタグは増えない（≤5 のまま。実行後に 5 超のサイト数 `sites_over_5` を出す）。`search_text` / FTS は既存トリガが追従する（書いた後は `node scripts/refresh-search-text.mjs --remote`）。`--limit` = 1 回に動かすラベル数（行数の多い順）。冪等（再実行すると 0 件）。
- テスト: `tests/test_tag_canonicalization.py`。

### `categories`

問題: 葉（`categories` で子を持たない）でなく上位カテゴリ（最上位・中間）**だけ**が付いたサイト。葉を 1 つも持たないサイトだけが対象（葉を持つサイトは触らない）。

- **候補**: そのサイトの現在のカテゴリの**子孫のうち、葉で、`assign=rule`（`data/categories.csv`。国の機関・都道府県・市 …）でないもの**だけ。候補が空のサイト（例: `government` だけ）は LLM に出さず `needs_human`（`no_candidates`）。
- **LLM**（既定は **Sonnet**（`judge.PRICING` の sonnet-5-5）。割り当て違いの方が空より悪いので強いモデル。`--model haiku` で安価に。dry-run の `est_cost_usd_max` も選んだモデルで出す。`tags` の既定は Haiku のまま）: **10 サイトを 1 回の呼び出し**にまとめる（名前・説明（先頭 300 字）・今のカテゴリ名・そのサイトの候補 id と日本語名。山括弧の無害化・命令でなくデータ）。そのサイトの候補から 1〜3 個、主題が「明確に当てはまる」葉だけを選び（運営者の業種・名前の語感で選ばない）、迷う・無ければ空を返す（`llm_empty` = `needs_human`、元のカテゴリのまま）。`why` に根拠の語（名前か示した説明にそのまま現れる 2 字以上の語を `|` でつなぐ）を返させ、実在しなければ却下（`no_evidence` / `evidence_not_in_text`）。**候補外の id・葉でない id・`assign=rule` の葉・4 個以上が 1 つでもあれば、そのサイトの答え全体を捨てて `needs_human`**（推測で近いものを選ばせない）。
- **書き込み**: 葉を足し、その葉の祖先に当たる**今の上位カテゴリの行を消す**（祖先と子孫が並ぶのは掲載段の `ancestor_duplicate` 検査で違反）。葉の下にならない上位カテゴリの行は残す。合計は `max(3, 今の行数)` 以内。INSERT は「祖先の行がまだある」ことを条件にし（読んだ後でサイトが変わっていたら足さない）、DELETE は「その下の葉が入っている」ことを条件にする（サイトが 0 カテゴリになることはない）。1 つの batch（20 サイトずつ）で、書いた後にサイトごとに行を読み戻して期待値と照合（不一致は `verify_mismatch`・exit 1）。
- **集計表**: `category_counts` / `scope_counts` は `site_categories` の INSERT/DELETE トリガ（0022/0026）が追従する（同じ祖先の下の別の子孫に属するときの二重カウント回避もトリガ側）。ツールは集計表を直接書かない。テストは書いた後に `scripts/llm/integrity.py` の全検査（`category_counts_*`・`scope_counts_*`・`category_closure`）が書く前と同じであることを確かめる。
- 走査位置は `discovery_cursors`（`source='cleanup'`, `cursor_key='categories'`。`--restart` で先頭から）、`needs_human` の印は `categories:<site_id>`。

**LLM 費用の上限見積り（全件。tags は Haiku、categories は Sonnet なら Haiku の約 20 倍（上限見積りで数 $）。dry-run の `est_cost_usd_max` が実数。下は Haiku の値、`judge.worst_case` による上限。実測は小さい）**: `tags` 全 1.27 万ラベルが LLM に回ると仮定して 127 回で約 $0.4（表・多数決で決まる分だけ減る）、`categories` 1,947 サイトで約 195 回・約 $0.35。月の上限（既定 $100）に対して小さい。

テスト: `tests/test_cleanup_quality.py`（実 migration の in-memory SQLite + 偽の LLM。dry-run は何も書かない・LLM を呼ばない、apply の更新と読み戻し、冪等、リース、予算停止、`needs_human`、検索・FTS の整合、束縛 100 以下、ファイルを作らない）。`tags` / `categories` は `tests/test_cleanup_tags_categories.py`（対応表・多数決・LLM の検証、主キー衝突と近い表記の統合、許可表の固有名詞は触らない、1 サイト 5 タグ以内、`search_text`・FTS の整合、候補外の答えの拒否、`assign=rule` の除外、書いた後の集計表の整合、dry-run は書かない・LLM を呼ばない、リース、bookmark、ファイルを作らない）。

## 優先順（`scripts/enrich/priority.py`）

LLM 費用（月上限）を、掲載数が目標（`FLOOR`=100 サイト）に届いていない葉カテゴリを埋める行へ先に使う。**順序は機械的**で、人気・規模・トラフィックは使わない。取得段（`discovered`）と判定段（`fetched`）が対象。claim は変えず、選択の `ORDER BY` だけが変わる。

- 葉 = `categories` で子を持たない行（132）。不足 = `max(0, 100 − 掲載数 − 処理中)`。掲載数は `site_categories` の葉ごとの件数、処理中は `url_progress` が `fetched`/`reviewing`/`approved`/`queued` の行（判定済みなら `url_candidates.categories` の先頭、無ければ `hint_leaf`）。集計 SQL は 3 本。
- rank 0: `hint_leaf` が不足のある葉（不足が大きい葉が先、次に `identity_key`）／ rank 1: ヒントなし・葉でない値（`identity_key` 順）／ rank 2: ヒントの葉が既に 100 以上（落とさず後回し。`identity_key` 順）。
- 葉 id は `categories` 表の id を正規表現で検証して `CASE` に定数で埋め込む（束縛変数 0、D1 の 100 個制限に触れない）。選択は `LIMIT` で絞ったまま。
- 公平枠: 段ごとの選択 5 回に 1 回（`FAIRNESS_EVERY`）は優先せず `identity_key` 順だけで選ぶ。rank 2 が永久に止まらない。
- 行の葉は 1 つの式（判定済みなら `categories` の先頭、無ければ `hint_leaf`）で、処理中の数え方と rank の両方に同じものを使う。
- **依存**: 取得段の `discovered` 行には `url_candidates` 行（と `hint_leaf`）が無いことが多い（作るのは取得後）。ヒントを付けるのは発見側（#269: 発見時に `hint_leaf` つきで `url_candidates` へ upsert）で、それと組み合わさって効く。ヒントの無い行（`url_candidates` 行なしを含む）は rank 1 で `identity_key` 順に処理される。既に `hint_leaf` を持つ旧 frontier 由来の Wikidata 行には rank 0/2 が効く。
- **D1 の読み取り**: 並びは `CASE` の `ORDER BY` で、選択のたびに対象状態の全行（約 3 万行）を読む（読み取り行数の課金）。段ごと・回ごとに 1 回なので許容し、候補の絞り込み（rank 別の `LIMIT` 取得）はしていない。
- 毎回、不足の大きい上位 5 葉と選ばれた行の rank 0/1/2 の件数をログに出す。
- `--priority leaf|none`（ランナー既定 `leaf`）。各段の `run(..., priority=None)` は従来どおり（`Selector` を渡したときだけ有効）。
- 掲載段の選択は変えない。熟議段はこの時点の main に無いので対象外。
- テスト: `tests/test_enrich_priority.py`。

## ランナー（`scripts/enrich_online.py`）

取得 → 判定 → 合議 → 掲載を 1 回の実行で回す。ローカルに状態・ログ・チェックポイントを持たない（標準出力のみ）。続きの位置は `url_progress` の状態そのもので、どの収集機から再実行しても続きから進む。排他は D1 `discovery_cursors` のリース（`source='lease'`, `cursor_key='enrich'`。URL 発見ランナーの `discover` とは別キー）。

```
uv run python scripts/enrich_online.py                                  # dry-run（既定。各段の対象件数だけ。1 回のみ）
uv run python scripts/enrich_online.py --apply --rounds 0               # 残りが無くなるか停止条件まで
uv run python scripts/enrich_online.py --apply --stages fetch,judge --limit 30 --max-seconds 3000
uv run python scripts/enrich_online.py --backfill-empty [--apply]        # 判定済みの空ページを empty_content で却下（1 回で終了。既定 dry-run）
```

主な引数: `--stages`（既定は全段）、`--limit`（全段共通）/`--fetch-limit`/`--nofetch-limit`/`--judge-limit`/`--deliberate-limit`/`--requalify-limit`/`--publish-limit`（既定 60 / 30 / 30 / 20 / 20 / 60。上限 200、超える指定は引数エラー。リースの有効時間に収めるため）、`--rounds`（0 = 残り無しまで）、`--max-seconds`（超えたら次の回に入らない）、`--budget-month`、`--max-publish-per-day`（日次の掲載上限。既定 5000、1 以上。0 以下は引数エラー）、`--judge-concurrency`（1〜4）、`--priority leaf|none`（既定 leaf。「優先順」）、`--tag-vocab-in-prompt`（既定オフ。「タグの方針」）、`--dry-run` / `--apply`。`ANTHROPIC_API_KEY` と `CLOUDFLARE_API_TOKEN` は環境変数のみ。

終了コード: `0` 正常（残り無し・`--max-seconds`・`--rounds`・日次の掲載上限）/ `1` 検証不一致・整合チェック違反・異常ガード・前提チェック不合格・判定段の停止・判定の費用ガード / `2` リースが取れない・引数不正 / `3` レート制限（429）/ `4` 実行中にリースを失った / `5` 費用台帳を確定できない。`6` LLM が使えない（下の「LLM が使えない間」）。**スケジューラは 5 の直後に再試行しない**（再実行のたびに課金して `reserve` 行が増える。下の「残った reserve 行」）。**6 は失敗ではない**: 取得・掲載は実行済みなので、スケジューラは停止せず、間隔を空けて同じコマンドを再実行する。

開始時（`--apply`）: 状態別件数・`sites` 件数・当月の LLM 費用・`url_progress.state='approved'` なのに `review_state` が `approved` でない行の件数（掲載段は選ばない）を表示し、Time Travel の bookmark を取得して表示する（取れなければ警告して続行）。判定段を含む実行のときは、「実行と排他」の前提（`reviewing` かつ `review_state` 空）が 30 分より古く残っていれば開始しない（exit 1。ids を表示）。判定段自身が作る `reviewing` も `review_state` は空だが、30 分以内の行と、判定段が送った記録（`llm_batches` の triage / describe の `identity_keys`。状態は問わない）がある行は数えない（バッチ結果待ちは正当で、この実行が回収する）。判定段が中断・停止する経路は claim を戻すので、通常の中断後に古い claim は残らない。claim してから送る前に電源が切れた行は、claim と同じトランザクションで書く印（`discovery_cursors` の `source='judge-claim'`、値は claim の `updated_at`）で見分け、`--apply` の開始時に、一度も送られていない 30 分超のものを `fetched` に戻す（人の操作は不要。`reviewing` でなくなった行の印は同時に消す）。印の無い、または claim の後に別の何かが書き換えた `reviewing` は出どころが分からないので、自動では戻さず開始しない。その場合は ids を確認し、判定段自身の跡（#393 より前の claim には印が無い）と分かったものだけ次の SQL で戻す: `UPDATE url_progress SET state='fetched', updated_at=datetime('now') WHERE state='reviewing' AND identity_key IN (...) AND identity_key IN (SELECT identity_key FROM url_candidates WHERE review_state IS NULL OR review_state='')`（旧データなら戻さず、先に中身を確認する）。件数が多くて ids を並べられないとき（判定段の跡と確認できた場合だけ。bookmark を先に取る）は、**送った記録の無い行だけ**をまとめて戻す。送った行は `reviewing` のまま残して次の実行が回収するので、二重送信にならず、`llm_batches` と `llm_ledger` の `reserve` 行には触れない:

```sql
UPDATE url_progress SET state='fetched', updated_at=datetime('now')
 WHERE state='reviewing' AND updated_at < datetime('now','-30 minutes')
   AND identity_key IN (SELECT identity_key FROM url_candidates WHERE review_state IS NULL OR review_state='')
   AND identity_key NOT IN (SELECT k.value FROM llm_batches b, json_each(b.identity_keys) k WHERE b.stage IN ('triage','describe'));
```

**最初の `--apply` の前に一度だけ**、運用者が上の SQL で件数を数える（0 であること）。**旧 `export_sql.py` は非 published の `url_progress.state` をローカル frontier で上書きし `reviewing` を作る**ので、最初の `--apply` の前に停止しておく（置き換え対象。止めないと状態を巻き戻す）。

各回: 取得 → 判定 → 合議 → 掲載の順に、段ごとにリースを更新してから実行し、段の件数を表にして出す。掲載後は掲載段の `post_check`（整合チェック）の結果を見る。

停止条件:
- 全段で対象が 0 件 / 動かせる段が無い / `--rounds` / `--max-seconds` / 日次の掲載上限（既定 `MAX_PUBLISH_PER_DAY`=5000、`--max-publish-per-day` で変更。D1 の直近 24 時間に作られた `sites` から数える）→ exit 0（LLM が使えないままなら 6）
- 1 回動かして `url_progress` の件数が 1 件も変わらない（対象はあるが進まない）→ `WARNING` 行を出して exit 0
- 掲載の保護（異常ガード。定数は `enrich_online.py` 冒頭）→ exit 1: バッチ失敗が 5 件以上または選択の 50% 超（選択 4 件以上）／ゲート保留が選択の 50% 超（選択 10 件以上）／読み戻し検証の不一致・整合チェック違反（違反の種類と行、その回に掲載した id を表示。bookmark で復元を検討。掲載が例外で途中終了しても整合結果は表示する）
- 判定段の費用ガード: 直近 6 時間（`JUDGE_GUARD_HOURS`、D1 時刻の `judged_at`）の判定が 100 件（`JUDGE_GUARD_WINDOW`）以上あり `approved` が 0 件なら、LLM を呼ばない（判定段は `llm_enabled=False` で動き、`review_state` を持つ行の LLM を使わない移動だけ行う。取得・掲載は止めない）。最後に exit 1。**回復**: 判定の内容（`url_candidates` の最近の `review_reason`）を確認して原因を直し、6 時間待つと窓が空になり自然に再開する（窓は広げない）
- 費用台帳を確定できない（`LedgerSettleError`）→ 予約は残したまま exit 5（下の「残った reserve 行」）
- レート制限 → exit 3（判定段が止まった理由に 429 / rate limit を含むときも exit 3。HTTP ステータス 429 を例外から取れればそれ、無ければ文言 `HTTP 429` / `API 429` / `rate limit`）、リース喪失 → exit 4
- リースは段の境目に更新し、段の内部（取得は claim ごと、判定は chunk ごと・書き込み前、掲載はサイトごと）でも 2 分ごとに更新する。失っていれば次の書き込みの前に中断する（各段の `run(..., heartbeat=None)`）。D1 の一時エラーでの更新失敗は次の拍で再試行し、3 回連続で失敗したときだけリース喪失（exit 4）扱い。判定段が中断したときは、課金済みの結果を claim 条件つきで書いてから、残りの claim を `fetched` に戻す（古い `reviewing` を残さない）

終了時は `url_progress` の状態別件数（`discovered … published`）と開始時からの差を表示する。リースは終了時に必ず解放する（異常終了時は期限 30 分で切れる）。

### 残った reserve 行

予約の直後に電源が切れる、応答が無い、確定の書き込みに失敗する、のいずれでも `llm_ledger` に `reserve` 行が残る。月の上限には予約額のまま数えられる。LLM を使う段を含む `--apply` の開始時（前提チェックを通り、bookmark を取った後）に、6 時間（`STALE_RESERVE_HOURS`）より古く、未完了の Message Batches に紐づかない `reserve` 行は、**予約額のまま支払い済み（`call`、`note` が `auto: stale reserve counted as spent`）に確定**して続ける（#393）。送ったかどうか分からないので解放しない。台帳は実際の請求以上になり、少なくはならない。未完了バッチに紐づく行はバッチ側の回収・期限切れ（25 時間）が閉じる。確定の書き込み自体が失敗するときは exit 5 / D1 エラーで止まる。

`llm_ledger` を共有する他の道具は、`llm_batches` に紐づかない予約を 6 時間を超えて開いたままにしない（超えると支払い済みになり、後の解放は失敗する）。是正ツール（`cleanup_quality.py`）は自分では確定せず、古い行があれば exit 5 で止まる。

### LLM が使えない間（#308）

API の残高不足（`credit balance is too low`・`billing_error`・402）、利用上限（`reached your specified API usage limits`）、自分の月の予算上限（`monthly cap`）は、実行を止めない（判定は `judge_stage.llm_unavailable`）。

- LLM を使う段（判定・合議・再資格化）の呼び出しだけを止め、取得・掲載と、判定段の LLM を使わない移動（判定済みの行の移動・`empty_content`）は続ける。拒否された呼び出しは予約を解放し（課金なし）、行の試行回数は増やさず、claim は戻す。
- 未判定の行は `fetched` のまま溜まる。LLM を使わない移動の選択は、移動できる行が件数分見つかるまで読み進める（`movable_rows`）ので、滞留や動かない行の後ろに隠れない。
- 月の上限の手前では、1 単位の仕事（判定の 1 まとまりの triage + describe、合議の 1 行の 3 票と承認後の説明生成、再資格化の 1 行）の最悪額が残りに収まることを、最初の有料呼び出しの前に確かめる（`has_headroom`）。収まらなければ呼ばずに予算停止にするので、途中までだけ課金して捨てることがない。優先順の「処理中」には数えるので、滞留した葉の取得の優先は下がる。
- 再開は自動。次の実行がまた LLM を試す。長い 1 回の実行の中でも `LLM_RETRY_SECONDS`（1800 秒）ごとに 1 回試し直す。状態はどこにも保存しない。
- 出力は、止めた時点の `LLM 利用不可: …` の行と、終了時の `LLM 利用不可のまま終了: … LLM 待ち: 未判定(fetched)=N、判定済みの保留(candidate)=M`。終了コードは 6（判定の費用ガードが立っていれば 1 が優先）。LLM を呼ぶ行が 1 件も無い実行は、使えるかどうかを確かめないので 0。
- 上記以外の API の拒否（認証・過負荷など）は従来どおり exit 1、レート制限は exit 3。古い `reserve` 行を確定できない場合の開始拒否（exit 5）は、取得・掲載を含めて止める（`--stages fetch,publish` なら開始できる）。

別の収集機で再開する: 同じコマンドをそのまま実行する。リースが残っていれば exit 2（期限切れまで待つか、動いている実行を終わらせる）。定期実行の差し替え（スケジューラのタスク定義）は運用者が行い、実行コマンドを上のものに置き換える。旧 `nightly.py` の `sql`/`gate`/`prod` 段と `export_approved_sql.py` はこのランナーに置き換わる。

テスト: `tests/test_enrich_runner.py`（偽 D1・偽取得・偽 LLM）。

## 止まっていた行の戻し（`scripts/relax_requeue.py`、#306 / #304）

緩めた基準で、止まっていた既存の行を掲載の流れへ戻す。本番 D1 に直接作用し、ローカルに状態を持たない。対象は毎回 D1 から導くので、やり直せる。

```
uv run python3 scripts/relax_requeue.py                              # dry-run（既定）。理由別の件数・例・LLM 費用の見積り
uv run python3 scripts/relax_requeue.py --apply --no-llm [--limit N] # LLM なしで終わる行だけ
uv run python3 scripts/relax_requeue.py --apply [--kinds refetch,...] [--limit N]
uv run python3 scripts/relax_requeue.py [--apply] --exclude host.example.jp,other.example.jp/path/   # 指定した行はどの種類でも動かさない
```

| 種類 | 対象 | 移し先 | LLM |
|---|---|---|---|
| `approve` | 判定済みの保留で、新しい承認ポリシーと掲載段のゲートを通る | `approved`（掲載段が掲載） | 不要 |
| `progress` | `review_state='approved'` なのに `url_progress` が `candidate`/`discovered`/`fetched`（#304）。未掲載でゲートを通る | `approved` | 不要 |
| `listed` | 掲載済みの URL の別表記（上の食い違い、または `approve`/`rejudge`/`requalify` になるはずの保留） | `url_progress='published'`（`sites` は変えない） | 不要 |
| `progress_gate` | 食い違いのうち未掲載で品質ゲートに落ちる | `approved`（requalify 段が直す） | 必要 |
| `refetch` | 取得段の却下のうち理由にしなくなったもの（`thin_content` `not_japanese` `no_title` `ad_heavy` `government` `public_body_other_pipeline` `redirect_offsite` `spam_like_name`）と robots 拒否（#304） | `discovered`（取得し直し） | 取得は不要、その後の判定で必要 |
| `rejudge` | 説明・カテゴリが無い保留、旧い `deferred` 判定 | `fetched`（判定し直し） | 必要 |
| `requalify` | ポリシーは通るが品質ゲートに落ちる | `review_reason='gate:quality_*'` | 必要 |

- **`refetch` / `rejudge` / `requalify` は 1 行につき 1 回**（取得の枠と LLM 費用を使うため）。動かした行は同じバッチで `discovery_cursors`（`source='relax'`, `cursor_key=identity_key`）に印を残し、値に動かす前の `review_reason`・`reject_reason`・`notes` を保存する。取得や判定を挟んで同じ形に戻った行（説明が作れない、正当な robots 拒否、http でない転送先）は `already_requeued` として数えるだけで、`--limit` の枠も使わない。もう一度戻すときは、人が印の行を消す。`rejudge` は `notes` を消さない（判定が通れば判定の内容で置き換わる）。
- `--exclude`（ホスト名か `identity_key`。`www.` と末尾の `/` は無視。繰り返し・カンマ区切り可）の行は `excluded`。このツールが動かさないだけで、`candidate`/`pending` の行は合議段の対象のままなので、載せないと決めた行は「会議中の行を人が決める」の手順で `human:reject` にする。
- 戻さない: LLM が答えなかった行（`judge_refused`）、人の決定、合議で白猫が承認しなかった・却下票のある行（指示文 v2 で投票し直す）、合議の実行中、`gate:*` / `quality:*` の保留、`suspect` の `spam` / `parking`、スパムの reject、取り下げ申請・blocklist、掲載済みの URL の別表記を取得し直すこと、title・meta・本文がどれも無い行（`no_material`）。`noindex`・駐車・`empty_content`・`failed`・`ssrf_blocked`・`platform_page` は選ばない。
- `--apply` は取得・判定と同じリース（`enrich`）を取り、Time Travel の bookmark を表示し（取れなければ停止。`--allow-no-bookmark`）、10 行ずつの batch で、読んだ状態を条件にして書き、全行を読み戻す。片方の表だけ動いた行があれば exit 1。`--limit` は既定 500・最大 2000。束縛は 1 文 100 個以下。終了コードは 0 / 1（読み戻し不一致・bookmark なし）/ 2（リースが取れない。ランナーが動いている間は書かない）。
- 掲載の日次上限と LLM の月額上限は変えない。戻した `discovered` の行は、通常の取得の順番に入る。
- テスト: `tests/test_relax_requeue.py`。
