-- オンライン補強パイプラインの LLM 呼び出しを Message Batches API(非同期・半額)へ作り替えるためのバッチ管理表(#284)。
-- 正本は本番 D1 のみ(ローカルに状態を残さない)。1 行 = バッチ内の 1 リクエスト(custom_id 単位)。
-- 送信前に status='submit_unknown'・batch_id='local:<custom_id>'(仮)で INSERT する(実 ID が分かるまでは送信結果は不明、が実態)。
-- API が実 batch_id を返した時点で batch_id を実 ID に、status を 'submitted' に更新する。送信成功〜更新の間に落ちても行は
-- 'submit_unknown' のまま正直に残る。送信結果が曖昧(通信断など)も同じく status='submit_unknown' のまま残し、予約(llm_ledger)も残す。
-- 回収時: 成功は台帳を実費(半額)で確定して status='collected'、errored は予約を解放して 'failed'、
-- expired / canceled は課金されないので予約を解放して 'expired' に寄せる('canceled' は CHECK に残すだけの予備で、実装は使わない)。
-- 合議の再試行が回収済みの回答を検証で弾いて送り直すときは、旧行を 'superseded' にする(台帳は確定済みのまま。解放しない)。
-- input_hash は params 全体の SHA-256 で、未完了の同じ hash があれば再送せずそのバッチを回収する(二重送信・二重課金の防止)。
-- identity_keys は送った行の identity_key の JSON 配列(判定は 1 リクエストに複数行をまとめるため配列)。
-- 戻し方: DROP TABLE llm_batches;（llm_ledger.ledger_id 参照は文字列のみで外部キーなし）
CREATE TABLE IF NOT EXISTS llm_batches (
  batch_id TEXT NOT NULL,                 -- Anthropic の batch id。送信確定までは 'local:<custom_id>'
  custom_id TEXT NOT NULL,                -- バッチ内のリクエスト識別子(結果 JSONL との突き合わせ。順不同)
  stage TEXT NOT NULL,                    -- 'triage' | 'describe' | 'deliberate:shiro' | 'deliberate:kuro' | 'deliberate:yomogi'
  run TEXT,                               -- judge.new_run_id()
  identity_keys TEXT NOT NULL,            -- JSON 配列: 送った行の identity_key
  input_hash TEXT NOT NULL,               -- params 全体の SHA-256(再送防止の突き合わせキー)
  model TEXT,
  ledger_id TEXT,                         -- llm_ledger の reserve 行の id
  reserved_usd REAL NOT NULL DEFAULT 0,   -- 予約額(半額の最悪見積り)
  status TEXT NOT NULL CHECK (status IN ('submitted','submit_unknown','collected','failed','expired','canceled','superseded')),
  result_json TEXT,                       -- status='collected' のときの応答メッセージ全体(同じ input_hash の再呼び出しはこれを返し、再送・再課金しない)
  error TEXT,
  created_at TEXT NOT NULL,               -- D1 の時計(UTC ISO8601)
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_llm_batches_batch_custom ON llm_batches(batch_id, custom_id);
CREATE INDEX IF NOT EXISTS idx_llm_batches_input_hash ON llm_batches(input_hash);
CREATE INDEX IF NOT EXISTS idx_llm_batches_status ON llm_batches(status, created_at);
CREATE INDEX IF NOT EXISTS idx_llm_batches_ledger ON llm_batches(ledger_id);
