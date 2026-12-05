-- 国（country_code）で絞った一覧用の部分索引（#160。区画用〔0026〕と同型）。
-- 目的: 件数の少ない国・県相当の範囲（例: US 7 件）でも、並びの索引（bulk_import 先頭）を全件走査して
--   country_code で絞る形（10 万件で 1 回約 10 万行読み。実測は docs/operations/usage-guard.md）をやめ、
--   国の索引を直接引いて該当行だけを読む（同じ実測で 7 件の国が約 40 行）ようにする。
-- 並びの列は src/sites.js の SORT_KEYS と同じ（countrySortIndexSql() が出力する文字列。scripts/check-api-headers.mjs が一致を検査する）。
-- 国が無い行（country_code IS NULL）は範囲の絞り込みに出ないので載せない（部分索引）。大きさは「国ありのサイト数」分。
-- 派生物。消すには DROP INDEX idx_sites_country_sort。
CREATE INDEX IF NOT EXISTS idx_sites_country_sort ON sites (country_code, bulk_import, datetime(COALESCE(source_updated_at, registered_at)) DESC, id) WHERE country_code IS NOT NULL;
