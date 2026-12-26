-- 進捗画面の詳細で「見送りの理由」を出すための公開用理由列（#434）。
-- url_progress は従来「審査理由は保存しない」（0032）だったが、理由が来訪者に伝わらず
-- 「なぜ見送られたか分からない」という指摘を受けた。そこで、公開してよい形に整えた理由だけを
-- 状態遷移の瞬間に各段がここへ書く（非公開表 url_candidates / deliberations を公開側が読む
-- ことは従来どおり絶対にしない。書くのは遷移を起こした段自身）。
-- reason_code: 短コード（取得段の reject コード、spam:<kind>、review_reason のコード等）。
--   表示側（public/progress.js）が来訪者向け文言へ変換する。内部コードをそのまま出さない。
-- reason_text: そのまま出してよい事実文だけ（判定段の spam_reason。判定プロンプトが事実の
--   言い方で作る前提。0046 の合議理由と同じ扱い）。それ以外は NULL。
-- 既存行の埋め戻しは scripts/progress/backfill_reasons.sql（ops が D1 へ流す。冪等）。
-- 戻し方: ALTER TABLE url_progress DROP COLUMN reason_text; ALTER TABLE url_progress DROP COLUMN reason_code;
ALTER TABLE url_progress ADD COLUMN reason_code TEXT;
ALTER TABLE url_progress ADD COLUMN reason_text TEXT;
