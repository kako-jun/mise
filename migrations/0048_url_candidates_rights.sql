-- オンライン補強: LLM 一次判定が付ける権利侵害の兆候（#427。基準の除外は #414 で追加済み）。
-- 値: suspect（無許諾配信の兆候あり）/ clear / unknown。属性のみで、自動却下には使わない。
-- suspect の行は approve_policy が保留し、人・合議（白猫）の審査へ回る。既存行は NULL（未判定）。
-- 非公開: 公開 API・SSR は絶対に SELECT しない（url_candidates の他の列と同じ）。
-- 戻し方: ALTER TABLE url_candidates DROP COLUMN rights;
ALTER TABLE url_candidates ADD COLUMN rights TEXT CHECK (rights IN ('suspect','clear','unknown'));
