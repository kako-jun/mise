-- /api/progress の並び（ORDER BY datetime(updated_at) DESC, identity_key）用の式インデックス（#431）。
-- 目的: updated_at には空白区切り（'2026-11-24 03:00:00'）と T 区切り（'2026-11-24T03:00:00.000Z'）の
--   書式が混在するため、並びは datetime() でそろえる必要がある。しかし datetime() で包むと
--   0032 の通常インデックス（updated_at DESC, identity_key）が使えず、一覧・件数取得のたびに
--   url_progress 全件（本番 6 万行超）を走査して並べ替える形になり、D1 で時間切れの 500 を招いていた。
--   datetime(updated_at) そのものをキーにする式インデックスを足し、索引の走査だけで並びが済むようにする。
-- 旧 Worker はこの索引を読まない（索引の追加だけなので、コードより先に適用しても壊れない）。
-- 派生物。消すには DROP INDEX idx_url_progress_updated_expr。
CREATE INDEX IF NOT EXISTS idx_url_progress_updated_expr ON url_progress (datetime(updated_at) DESC, identity_key);
