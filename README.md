# mise（ミセ）

個人・企業のサイトを発見するディレクトリ型の検索エンジン。広告や大手サイトが多い検索に疲れた人が、まだ知らない独立サイトに出会える場を目指す。名前は「見せる」「店」と *mise en place* をかけている。

本番: <https://mise.llll-ll.com>

旧 Yahoo! JAPAN のディレクトリを参考に、カテゴリの階層移動、サイトの検索、ワイヤーフレームの 3D 地球を備える。日英・ライト/ダーク切替に対応し、選択はブラウザ内に保存する。言語は保存値を優先し、無ければブラウザ言語が日本語のときだけ日本語、それ以外は英語（#67）。

## ローカルで動かす

Node.js と npm が必要。

```sh
npm install
npm run db:migrate   # ローカル D1 に migrations を適用
npm run dev          # 表示されたローカル URL を開く
npm run check        # 構文確認 + API ヘッダ自己検査
```

検索の履歴挙動（#102）の実ブラウザ検証は `node scripts/e2e-search-back.mjs`（`npm run db:migrate` と `node scripts/dev-seed-sites.mjs 30` 済みのローカル D1 で `npx wrangler dev --local --port 8799` を起動し、`PLAYWRIGHT_DIR` で playwright を、必要なら `CHROMIUM_PATH` で Chromium を指す。`npm test` には入れない）。

範囲ナビの SSR と JS 描き直し後の DOM の一致（#177）は `node scripts/check-scope-nav-parity.mjs`（`npx wrangler dev --local --port 8799` 起動済みのローカル D1 が前提、`PLAYWRIGHT_DIR` / `CHROMIUM_PATH` も同様。`npm test` には入れない）。国ドロップダウン（#291）と全 ISO コードの旗の表示、ドロップダウンに下線・左線・ボタンの背景と枠が出ず、ダークの共通の文字色が漏れないこと（#296。ライト/ダーク）は `node scripts/e2e-country-dropdown.mjs`（同じ前提。国の数を変えて `WIDTH_FILE` / `COMPARE_WIDTH` で幅の不変も比べる）。

ピックアップの横スワイプ・ドラッグ・左右キー（#113）は `node scripts/e2e-pickup-swipe.mjs`（同じ前提のローカル D1 と `npx wrangler dev --local --port 8799`、`PLAYWRIGHT_DIR` / `CHROMIUM_PATH` も同様。`/api/picks` はページ内で固定するので seed の中身に依存しない。`npm test` には入れない）。

画面内の操作でカテゴリ画面を開くと先頭を表示すること（#295）は `node scripts/e2e-category-scroll.mjs`（`npm run db:migrate` と `node scripts/dev-seed-sites.mjs 300` 済みのローカル D1 で `npx wrangler dev --local --port 8799` を起動し、`PLAYWRIGHT_DIR` / `CHROMIUM_PATH` は上と同様。第 1 引数で接続先の URL を変えられる。`npm test` には入れない）。

収集・台帳のスクリプトは `uv run python3` で実行する（[docs/collection/procedures.md](docs/collection/procedures.md)）。

### Python テスト（pytest）

`tests/test_*.py` は pytest でも unittest でも実行できる。**全件実行は非常に遅い**（実測では 1 ファイルで数分かかるものがある: `tests/test_cleanup_quality.py`、`tests/test_llm_ledger.py`）。変更した実装に関係するファイルに絞って実行すること。

```sh
uv run --with pytest python3 -m pytest tests/test_nightly.py              # ファイル単位（基本）
uv run --with pytest python3 -m pytest tests/test_nightly.py -k favicon   # テスト名でさらに絞る
uv run --with pytest python3 -m pytest tests/                             # 全件（数十分かかることがある）
```

- ネットワークに依存するテストは分けて考える: `tests/test_discover_online.py` などのオンライン系と、`tests/test_favicon.py` の `RealLaunch`（`uv` 本体と Pillow の取得が要る）は、実行環境によっては失敗する（実装の退行とは限らない）。
- pytest が手元にある環境では `python3 -m pytest ...` でもよい（uv 経由でなくてよい）。

## 本番

Cloudflare Workers + D1。main へのマージで Workers Builds が自動デプロイし、migration はマージ前に手動で適用する。手順は [docs/operations/deploy.md](docs/operations/deploy.md)。

## ドキュメント

設計・収集・運用・決定・構想の入口は **[docs/README.md](docs/README.md)**。実装済みのことと構想（未実装）は分けて書いている。決定記録は [docs/decisions.md](docs/decisions.md)、用語は [docs/glossary.md](docs/glossary.md)。

## ライセンス

このリポジトリ自体のライセンスは未決（権利者が決める）。

## 同梱・利用している素材

- 3D 表示には同梱の Three.js を使用し、バンドルに表記を残す（[MIT License](public/THREE-LICENSE.txt)）。
- 国旗: [flag-icons](https://github.com/lipis/flag-icons)（[MIT License](public/licenses/flag-icons-MIT.txt)）。ISO 3166-1 の全 249 コード分を `public/flags/` に置いている（4x3、svgo 済み）。
- 区画名（県・州）: 名前・座標は [Wikidata](https://www.wikidata.org/)（CC0）から `scripts/collect-regions.py` で生成した `public/regions.js`。
- フォント: [Anton](https://github.com/google/fonts/tree/main/ofl/anton)（[SIL OFL](public/licenses/Anton-OFL.txt)、ロゴ）、[Noto Serif](https://github.com/google/fonts/tree/main/ofl/notoserif)（[SIL OFL](public/licenses/NotoSerif-OFL.txt)、発音記号）、[Press Start 2P](https://github.com/google/fonts/tree/main/ofl/pressstart2p)（[SIL OFL](public/licenses/PressStart2P-OFL.txt)、縦フィードの数字）。使う文字だけにサブセット化して `public/fonts/` に置いている。
- GitHub アイコン: [GitHub Octicons](https://github.com/primer/octicons)（[MIT License](public/licenses/octicons-MIT.txt)）。
- 官公庁の名簿は総務省・e-Gov・Wikidata を出典とする（J-LIS は出典にしない）（[利用条件](docs/collection/public-bodies.md)、[出典表記](public/licenses/public-data-credits.txt)）。
- 参考: [1996年当時のYahoo! JAPANトップページ](https://internet.watch.impress.co.jp/docs/news/755478.html)
