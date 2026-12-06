# 定期処理・鍵・LLM 予算・巡回作法

## 定期処理

**運用（mise-ops）の正本は [runbook.md](runbook.md)**（現行方式: 正本は本番 D1/R2 のみ、D1 駆動の継続収集）。[nightly.md](nightly.md)（`scripts/nightly.py`。発見・取得・判定・承認・SQL・整合チェック・本番反映）は旧方式の記録で、現行でも有効なのは画像キューと URL 発見ランナーの節だけ。**cron は未登録**（登録は kako-jun が行い、最初は `--apply-prod` なしで数夜回して確認する）。以下は個別段を単独で cron に載せる場合の参考（旧方式）。

登録するなら、手元 PC または Raspberry Pi で、リポジトリを置いたユーザーの crontab に次のような形にする想定（登録は台帳の規模・実行時間を見てから）。Workers やエージェントでは回さない。**この節の cron は旧方式（ローカル台帳前提）のもので、現行方式（D1 駆動の継続収集）の定期実行ではない**。現行の運用手順は [runbook.md](runbook.md) を見ること。

```cron
# 毎日 03:10: 取得前→取得(上限つき・failed の再試行込み)→判定。発見は週1で別ジョブ
10 3 * * *  cd /path/to/mise && flock -n var/pipeline.lock sh -c 'uv run python3 scripts/pipeline/run.py triage && uv run python3 scripts/pipeline/run.py fetch --limit 300 --workers 3 && uv run python3 scripts/pipeline/run.py judge' >> var/pipeline.log 2>&1
30 2 * * 0  cd /path/to/mise && flock -n var/pipeline.lock uv run python3 scripts/pipeline/run.py discover-cc --sample-every 1000 --limit 2000 >> var/pipeline.log 2>&1
```

1 回の `fetch` は `--limit` で打ち切り、残りは翌日以降に `queued` から引く。`failed` はバックオフ（[pipeline.md](../collection/pipeline.md)）で再試行される。同時に複数起動しない（`flock`）。`var/` は再生成可能なので、バックアップは任意。

再巡回（[recrawl.md](../collection/recrawl.md)）は週 1 程度で `recrawl.py run --limit 50` を回す想定（cron は未登録。`flock` で単独起動）。

官公庁の名簿は月 1 回程度、差分追従を手動で回す（[public-bodies.md](../collection/public-bodies.md#廃止合併新設名称変更url-変更への追従)）。

## 巡回作法（共通）

[procedures.md](../collection/procedures.md#共通の作法) と [pipeline.md](../collection/pipeline.md#取得作法) が正本。要点: UA 明示、robots.txt 遵守、ホスト別に待機、低い同時実行数、内部 IP 拒否、取得上限。

## 鍵・クレジット・LLM 予算

LLM 判定工程（紹介文・長い紹介文・一次判定・分類候補）は `scripts/llm/`（仕様・使い方は [collection/llm-judge.md](../collection/llm-judge.md)。判定結果の台帳への取り込み・承認・承認済み SQL の書き出し〔API を呼ばない手元作業〕は実装済みで、本番 D1 への投入は kako-jun の承認後に別途。定期実行は [nightly.md](nightly.md) の骨格まで実装済みで、構想の残りは [ideas/llm-judging.md](../ideas/llm-judging.md)）。工程を動かすときに守る運用ルール:

- LLM は手元の PC/Raspberry Pi から API で呼ぶ。**公開サーバーからは呼ばない**。Claude Code の対話利用のトークンは使わない。
- API キーはリポジトリの外のユーザー設定ファイル（権限 600）に置き、環境変数として読む。**キーの値をログ・出力・コミット・Issue・PR・docs に書かない**。
- 鍵は `~/.config/mise/anthropic.env` に `ANTHROPIC_API_KEY=...` として置き、`set -a; . ~/.config/mise/anthropic.env; set +a` で環境変数に読む。スクリプトは環境変数からのみ読み、値を出さない。
- 費用は 1 件ごとの usage から `~/.config/mise/llm-ledger.jsonl`（`--var-dir` に依存しない共有の1本）へ記録し、呼ぶ前に最悪費用を予約して、実行ごとの上限と全体の上限（予算ガード）を超えたら停止する。台帳が無いのに結果が残っているときは停止する（`--init-ledger` で明示）。開いたままの予約は `scripts/llm/ledger_release.py --list` で確認する。入力ハッシュで結果をキャッシュし、再実行で課金しない。
- 月額クレジット（$100）は毎月 6 日ごろに復活し、使い切れなかった分はその同日に失効する（繰り越しなし。kako-jun 明言 2026-12-06。2026-12-06 復活分の期限は 2027-01-06 前後）。2026-11-13 に観測した「2026-12-08 UTC」は旧付与の期限で、現在の期限ではない。期限に間に合わせるために全件を急ぐ必要はない。
