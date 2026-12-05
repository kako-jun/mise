-- オンライン補強: 取得しない経路(#305)の材料の出所。robots 拒否・HTTP 403 でページを取得しなかった行に、
-- 名前と説明の材料がどこから来たかを残す(例: 'wikidata:Q866'。材料が複数なら ',' 区切り。通常の取得行は NULL)。
-- 判定段の書き込み(JUDGE_SQL)はこの列に触れないので、再処理・訂正でも出所で区別できる。掲載段はこの列がある行の
-- favicon / サムネイル取得ジョブを作らない(拒否されたオリジンへ取得に行かない)。
-- 非公開: 公開 API・SSR は絶対に SELECT しない(url_candidates の他の列と同じ)。
-- 本番未適用(この変更では D1 へ適用しない)。
-- 戻し方: ALTER TABLE url_candidates DROP COLUMN material_source;
ALTER TABLE url_candidates ADD COLUMN material_source TEXT;
