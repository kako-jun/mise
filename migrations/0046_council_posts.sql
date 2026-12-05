-- 審議コーナー(#53)の公開投影。合議(deliberations、0039・非公開)のうち公開してよい項目だけを、
-- 合議段の後段(scripts/enrich/council_stage.py)が写してくる表。公開 API・SSR が読んでよいのは
-- この表だけで、deliberations 本体は従来どおり絶対に SELECT しない(tests が src/ を検査する)。
-- 載せるのは表示名・ホスト名・3 匹の猫の票と理由・決定・成人向け属性(題材の詳細は書かない。
-- 理由文は合議段が事実の言い方で作る前提)。モデル名・申請者情報・内部メモは入れない。
-- 取り下げ申請はこの表に入れない(公開は件数・状態・一般的な理由のみで、別途扱う)。
-- 本番未適用(この変更では D1 へ適用しない)。
-- 戻し方: DROP TABLE council_posts;(他から参照されない)
CREATE TABLE IF NOT EXISTS council_posts (
  identity_key TEXT PRIMARY KEY,    -- url_progress / deliberations と同じ
  url TEXT NOT NULL,                -- url_progress.url(表示用)
  host TEXT NOT NULL,               -- 表示用ホスト名(小文字。先頭の www. は畳まない: 表示名の一部)
  name TEXT,                        -- 表示名(掲載済みは sites.name、未掲載は url_candidates.site_name。どちらも無ければ NULL で、表示側はホスト名で代替)
  status TEXT NOT NULL CHECK (status IN ('decided','meeting')),  -- decided=2/3 以上で決定 / meeting=会議中(保留)
  decision TEXT CHECK (decision IS NULL OR decision IN ('approve','reject')),
  shiro_vote TEXT, shiro_reason TEXT,
  kuro_vote TEXT, kuro_reason TEXT,
  yomogi_vote TEXT, yomogi_reason TEXT,
  adult TEXT,                       -- url_candidates.adult(yes/no/unknown)。属性のみ
  decided_at TEXT,                  -- deliberations.decided_at(meeting は NULL のことがある)
  source_hash TEXT NOT NULL,        -- 投影元(票・理由・状態・名前・属性)の指紋。変わった行だけ書き直す
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_council_posts_status ON council_posts(status);
