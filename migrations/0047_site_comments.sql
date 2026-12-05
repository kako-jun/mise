-- 3 匹の猫（白猫 shiro・黒猫 kuro・よもぎ猫 yomogi）のサイトコメント（#307）。縦フィードで吹き出し表示する。
-- コメント生成は審査（deliberate 段・deliberations）とは別の周回で、審査を通ったサイトに後から付ける。生成側は
-- この表へ冪等に書く（主キーは (site_id, cat)。input_hash が変わったら作り直す）。詳細は docs/collection/cat-comments.md。
-- deliberations と違い公開データ: 公開 API（/api/sites・/api/feed-mix・/api/picks）が comments として出す（src/sites.js の shape）。
-- 外部キーは使わない（リポの流儀）。戻し方: DROP TABLE site_comments;（他から参照されない）
CREATE TABLE IF NOT EXISTS site_comments (
  site_id TEXT NOT NULL,
  cat TEXT NOT NULL CHECK (cat IN ('shiro', 'kuro', 'yomogi')),
  text_ja TEXT NOT NULL,            -- その猫の一言（取得できた事実だけ。感想は入れない）
  text_en TEXT,                     -- 英語版があれば。無ければ表示側が日本語に倒す
  input_hash TEXT,                  -- 生成が見た入力（材料・モデルを含む）のハッシュ。変われば再生成
  model TEXT,
  generated_at TEXT,                -- UTC ISO8601
  PRIMARY KEY (site_id, cat)
);
