-- 既存の見送り行へ公開用理由を埋め戻す（#434、ops が手で流す一回もの。冪等）。
-- migration 0050 で url_progress に reason_code / reason_text が足された後、理由の正本である
-- 非公開表 url_candidates から、公開してよい形（短コード＋spam 却下の事実文）だけを写す。
-- 公開コード（src/）は非公開表を読まない。このファイルは ops の手元でのみ実行する。
--
-- 実行（本番）:
--   npx wrangler d1 execute mise --remote --file scripts/progress/backfill_reasons.sql
-- 実行前に対象件数だけ見たいとき:
--   SELECT state, COUNT(*) FROM url_progress WHERE state IN ('rejected','blocked','failed') AND reason_code IS NULL GROUP BY state;
--
-- 優先順位は「いまの状態を作った理由」を先にする:
--   blocked / failed（取得段が作った状態）: frontier の reject_reason → review_reason → spam 却下
--   rejected（判定段が作った状態）: spam 却下（コード+事実文）→ review_reason → frontier の reject_reason
-- reason_text は spam 却下の事実文だけ（それ以外の自由文は写さない）。
-- reason_code が既に入っている行は触らない（段が書いた新しい理由を古い写しで潰さない）。
UPDATE url_progress
SET reason_code = (
      SELECT CASE
        WHEN url_progress.state IN ('blocked', 'failed') THEN
          CASE WHEN c.reject_reason IS NOT NULL AND c.reject_reason <> '' THEN c.reject_reason
               WHEN c.review_reason IS NOT NULL AND c.review_reason <> '' THEN c.review_reason
               WHEN c.spam_verdict = 'reject' THEN 'spam:' || COALESCE(NULLIF(c.spam_kind, ''), 'other')
          END
        ELSE
          CASE WHEN c.spam_verdict = 'reject' THEN 'spam:' || COALESCE(NULLIF(c.spam_kind, ''), 'other')
               WHEN c.review_reason IS NOT NULL AND c.review_reason <> '' THEN c.review_reason
               ELSE c.reject_reason
          END
      END
      FROM url_candidates c WHERE c.identity_key = url_progress.identity_key),
    reason_text = (
      SELECT CASE
        WHEN url_progress.state IN ('blocked', 'failed') THEN
          CASE WHEN (c.reject_reason IS NULL OR c.reject_reason = '')
                AND (c.review_reason IS NULL OR c.review_reason = '')
                AND c.spam_verdict = 'reject' THEN c.spam_reason
          END
        WHEN c.spam_verdict = 'reject' THEN c.spam_reason
      END
      FROM url_candidates c WHERE c.identity_key = url_progress.identity_key)
WHERE state IN ('rejected', 'blocked', 'failed')
  AND reason_code IS NULL
  AND EXISTS (
    SELECT 1 FROM url_candidates c
    WHERE c.identity_key = url_progress.identity_key
      AND (c.spam_verdict = 'reject'
           OR (c.review_reason IS NOT NULL AND c.review_reason <> '')
           OR (c.reject_reason IS NOT NULL AND c.reject_reason <> '')));
