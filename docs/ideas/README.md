# 構想（未実装・検証中）

ここに書くのは**実装済みではない**こと。実装が main にマージされ本番で動いたら、該当部分を `concept/` `design/` `collection/` `operations/` の文書に移し、ここからは削る。決定した方針は [decisions.md](../decisions.md) に日付つきで集約している。

| 構想 | 状態 | 出典 Issue / PR |
|---|---|---|
| [surf-feed.md](surf-feed.md) サーフモード・縦フィード・長い紹介文 | 縦フィードは試作ビューとして本番に実装済み（`?view=feed`・noindex。PR #54 でマージ）。サーフモードの「リンクをたどる」等は未実装 | #52 |
| [browser-and-thumbnails.md](browser-and-thumbnails.md) 画面内でサイトを開く・サムネイル・3D 町 | 実測と撮影の試験のみ。撮影の試験用スクリプトは実装済み（PR #56）。画面内パネル・R2・D1・カード統合は構想 | #41, #6 |
| [scope-and-search.md](scope-and-search.md) エンドレススクロール、検索の拡張、PWA | 設計合意または調査前 | #51, #31, #9, #10 |
| [requests.md](requests.md) 推薦・取り下げ・訂正の申請 | 受付と、手元スクリプトでの巡回候補への取り込みは実装済み。掲載への反映の自動化などが未実装 | #4, #29 |
| [exchange-and-deliberation.md](exchange-and-deliberation.md) 証券取引所の比喩、状態遷移、審議コーナー、初期発見の喜び、見たサイトの累計 | 設計案、未実装（PR なし） | #53, #55, #58, #2 |
| [attention-feasibility.md](attention-feasibility.md) 注目度の積み上げグラフの実現性検証（Wayback 累計・Common Crawl 最高順位） | 検証のみ、未実装 | #55 |
| [llm-judging.md](llm-judging.md) LLM 判定工程 | 構想の残りだけ置く（判定の実装と台帳への取り込み・承認・SQL 書き出しは実装済み。正本は [collection/llm-judge.md](../collection/llm-judge.md)） | #48 |
| [listing-priority.md](listing-priority.md) 掲載の優先順に沿った発見の重みづけ（段階 4） | 設計のみ、未実装 | #181 |

この他、共有サービス配下の保留の見直し（#50 の結論は決定済み）、官公庁のカテゴリ設計、継続巡回の運用（#2）が未決。
