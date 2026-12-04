import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// ---- #327: カテゴリ階層辿りの循環参照ガード ----
// 対象は3関数: 一覧 public/app.js の categoryPath、縦フィード public/feed.js の categoryPath と rootCat。
// 記法「a→b」は「a の parent_id = b」。循環時は categoryPath は辿れた分だけ（重複なし・根→自身の順）を返し、
// rootCat は循環の入口（外から入った場合）／開始ノード自身（循環内から始めた場合）を返す。orphan では rootCat=null（従来仕様）。
// ハング対策: ガードが外れると同期無限ループでテストプロセス自体が止まるため、対象関数の実行はすべて
// vm.runInNewContext に { timeout: 1000 } を渡す経路に寄せる（vm の timeout は同期ループでも強制終了でき、通常のテスト失敗になる）。
const read = f => readFileSync(new URL('../public/' + f, import.meta.url), 'utf8');
const appJs = read('app.js');
const feedJs = read('feed.js');
const TIMEOUT = { timeout: 1000 };

// app.js の categoryPath は複数行実装なので1行正規表現では切り出せない。関数開始〜行頭 `}` までを slice で抽出する。
const APP_PATH_SRC = (() => {
  const start = appJs.indexOf('function categoryPath(id) {');
  assert.ok(start >= 0, 'app.js に categoryPath がある');
  const end = appJs.indexOf('\n}', start);
  assert.ok(end > start, 'app.js の categoryPath の終端（行頭 }）が見つかる');
  return appJs.slice(start, end + 2);
})();
// feed.js の2関数は1行実装なので既存流儀（#323）の1行正規表現で切り出す。
const FEED_PATH_SRC = (() => {
  const m = feedJs.match(/function categoryPath\(id\) \{[^\n]*\}/);
  assert.ok(m, 'feed.js に categoryPath がある');
  return m[0];
})();
const FEED_ROOT_SRC = (() => {
  const m = feedJs.match(/function rootCat\(id\) \{[^\n]*\}/);
  assert.ok(m, 'feed.js に rootCat がある');
  return m[0];
})();
// build() は複数行実装なので rootCat と同じく関数開始〜終端（2字下げの行頭 `}`）までを slice で抽出する。
const FEED_BUILD_SRC = (() => {
  const start = feedJs.indexOf('function build(rows) {');
  assert.ok(start >= 0, 'feed.js に build がある');
  const end = feedJs.indexOf('\n  }', start);
  assert.ok(end > start, 'feed.js の build の終端が見つかる');
  return feedJs.slice(start, end + 4);
})();

// categories を差し替えた vm 環境を作る。同じ環境で複数回呼べる（状態非漏洩の確認にも使う）。
const makeEnv = (srcs, categories) => {
  const ctx = { categories };
  ctx.globalThis = ctx;
  vm.runInNewContext(srcs.join('\n'), ctx, TIMEOUT);
  return ctx;
};
const appEnv = categories => makeEnv([APP_PATH_SRC], categories);
const feedEnv = categories => makeEnv([FEED_PATH_SRC, FEED_ROOT_SRC], categories);
// 式の評価自体を vm 内（timeout 付き）で行う。対象関数の呼び出しを Node 側から直接行わないこと。
const run = (ctx, expr) => { vm.runInNewContext(`globalThis.__r = (${expr});`, ctx, TIMEOUT); return ctx.__r; };
const pathIn = (ctx, id) => Array.from(run(ctx, `categoryPath(${JSON.stringify(id)})`)); // vm 側の配列を自 realm に移してから deepEqual する
const rootIn = (ctx, id) => run(ctx, `(() => { const r = rootCat(${JSON.stringify(id)}); return r ? r.id : null; })()`);
// 両 categoryPath 実装（app.js / feed.js）について同じ期待値を確かめる。
const assertBothPaths = (categories, id, expected) => {
  assert.deepEqual(pathIn(appEnv(categories), id), expected, `app.js categoryPath(${id})`);
  assert.deepEqual(pathIn(feedEnv(categories), id), expected, `feed.js categoryPath(${id})`);
};
const assertRoot = (categories, id, expected) => {
  assert.equal(rootIn(feedEnv(categories), id), expected, `feed.js rootCat(${id})`);
};

const cat = (id, parent_id) => ({ id, parent_id });

// 全ケース共通のフィクスチャ表（一貫性・重複なしの横断確認に使う）。ids は path / rootCat を引く対象。
const FIXTURES = [
  { name: '2者循環', cats: [cat('a', 'b'), cat('b', 'a')], ids: ['a', 'b'] },
  { name: '自己循環', cats: [cat('a', 'a')], ids: ['a'] },
  { name: '合流', cats: [cat('x', 'a'), cat('a', 'b'), cat('b', 'a')], ids: ['x', 'a', 'b'] },
  { name: '3者循環', cats: [cat('a', 'b'), cat('b', 'c'), cat('c', 'a')], ids: ['a', 'b', 'c'] },
  { name: '自己循環が頂点', cats: [cat('x', 'a'), cat('a', 'a')], ids: ['x', 'a'] },
  { name: '通常データ', cats: [cat('root', null), cat('child', 'root'), cat('leaf', 'child')], ids: ['root', 'child', 'leaf'] },
  { name: 'orphan', cats: [cat('m', 'gone'), cat('l', 'm')], ids: ['m', 'l', 'gone'] },
  { name: 'parent_id 無し', cats: [{ id: 'solo' }], ids: ['solo'] },
  { name: '空', cats: [], ids: ['a'] },
];

test('feed(#327): 2者循環 a→b, b→a では categoryPath は辿れた分だけを返す（両実装）', () => {
  const cats = FIXTURES[0].cats;
  assertBothPaths(cats, 'a', ['b', 'a']);
  assertBothPaths(cats, 'b', ['a', 'b']);
});

test('feed(#327): 2者循環の rootCat は開始ノード自身を返す', () => {
  const cats = FIXTURES[0].cats;
  assertRoot(cats, 'a', 'a');
  assertRoot(cats, 'b', 'b');
});

test('feed(#327): 自己循環 a→a では path は [a]、rootCat は a（3関数）', () => {
  const cats = FIXTURES[1].cats;
  assertBothPaths(cats, 'a', ['a']);
  assertRoot(cats, 'a', 'a');
});

test('feed(#327): 合流 x→a, a→b, b→a では path(x) は循環の辿れた分まで、rootCat(x) は循環の入口 a', () => {
  const cats = FIXTURES[2].cats;
  assertBothPaths(cats, 'x', ['b', 'a', 'x']);
  assertRoot(cats, 'x', 'a');
});

test('feed(#327): 3者循環 a→b, b→c, c→a では path(a) は全員を1回ずつ、rootCat は開始ノード自身', () => {
  const cats = FIXTURES[3].cats;
  assertBothPaths(cats, 'a', ['c', 'b', 'a']);
  assertRoot(cats, 'a', 'a');
  assertRoot(cats, 'b', 'b');
});

test('feed(#327): 自己循環が頂点 x→a, a→a では path(x) は [a, x]、rootCat(x) は a', () => {
  const cats = FIXTURES[4].cats;
  assertBothPaths(cats, 'x', ['a', 'x']);
  assertRoot(cats, 'x', 'a');
});

test('feed(#327): 長い非循環チェーン（深さ1000）でも path は根→自身の全要素、rootCat は根', () => {
  const depth = 1000;
  const cats = Array.from({ length: depth }, (_, i) => cat(`c${i}`, i === 0 ? null : `c${i - 1}`));
  const expected = Array.from({ length: depth }, (_, i) => `c${i}`);
  assertBothPaths(cats, `c${depth - 1}`, expected);
  assertRoot(cats, `c${depth - 1}`, 'c0');
});

test('feed(#327): 通常データの回帰: path(root) は [root]、path(leaf) は根→自身、rootCat(leaf) は root', () => {
  const cats = FIXTURES[5].cats;
  assertBothPaths(cats, 'root', ['root']);
  assertBothPaths(cats, 'leaf', ['root', 'child', 'leaf']);
  assertRoot(cats, 'leaf', 'root');
});

test('feed(#327): orphan m→gone, l→m では path は辿れた分だけを返す', () => {
  const cats = FIXTURES[6].cats;
  assertBothPaths(cats, 'l', ['m', 'l']);
  assertBothPaths(cats, 'm', ['m']);
});

test('feed(#327): orphan の rootCat は null（従来仕様）', () => {
  const cats = FIXTURES[6].cats;
  assertRoot(cats, 'l', null);
  assertRoot(cats, 'm', null);
});

test('feed(#327): 存在しない id・空 categories では path は []、rootCat は null', () => {
  const cats = FIXTURES[5].cats;
  assertBothPaths(cats, 'missing', []);
  assertRoot(cats, 'missing', null);
  assertBothPaths([], 'a', []);
  assertRoot([], 'a', null);
});

test('feed(#327): 一貫性: app.js と feed.js の categoryPath は全ケースで完全一致する', () => {
  for (const f of FIXTURES) {
    const app = appEnv(f.cats), feed = feedEnv(f.cats);
    for (const id of f.ids) assert.deepEqual(pathIn(app, id), pathIn(feed, id), `${f.name}: categoryPath(${id})`);
  }
});

test('feed(#327): 一貫性: 非循環では rootCat(id) は path の先頭（根）と一致する', () => {
  for (const f of FIXTURES.filter(x => ['通常データ', 'parent_id 無し'].includes(x.name))) {
    const feed = feedEnv(f.cats);
    for (const id of f.ids) {
      const path = pathIn(feed, id);
      assert.ok(path.length > 0, `${f.name}: path(${id}) は空でない`);
      assert.equal(rootIn(feed, id), path[0], `${f.name}: rootCat(${id}) === path[0]`);
    }
  }
});

test('feed(#327): 一貫性: 循環では rootCat と path 先頭が意図的に不一致になる仕様を固定する（合流ケース）', () => {
  const cats = FIXTURES[2].cats;
  const feed = feedEnv(cats);
  const path = pathIn(feed, 'x');
  assert.equal(path[0], 'b', 'path(x) の先頭は b');
  assert.equal(rootIn(feed, 'x'), 'a', 'rootCat(x) は循環の入口 a');
  assert.notEqual(rootIn(feed, 'x'), path[0], '循環時は rootCat ≠ path[0] が仕様');
});

test('feed(#327): path の要素に重複はない（全ケース）', () => {
  for (const f of FIXTURES) {
    for (const ctx of [appEnv(f.cats), feedEnv(f.cats)]) {
      for (const id of f.ids) {
        const path = pathIn(ctx, id);
        assert.equal(new Set(path).size, path.length, `${f.name}: categoryPath(${id}) に重複なし`);
      }
    }
  }
});

test('feed(#327): 呼び出し間で状態は漏れない: 同じ categories で複数 id を連続で呼んでも結果は同一', () => {
  const cats = FIXTURES[2].cats;
  const app = appEnv(cats), feed = feedEnv(cats);
  const first = { ax: pathIn(app, 'x'), aa: pathIn(app, 'a'), fx: pathIn(feed, 'x'), rx: rootIn(feed, 'x'), ra: rootIn(feed, 'a') };
  // 別の id を挟んでから同じ id を引き直しても、初回と完全に同じ結果になる（seen 等の状態が残らない）。
  pathIn(app, 'b'); pathIn(feed, 'b'); rootIn(feed, 'b');
  assert.deepEqual(pathIn(app, 'x'), first.ax);
  assert.deepEqual(pathIn(app, 'a'), first.aa);
  assert.deepEqual(pathIn(feed, 'x'), first.fx);
  assert.equal(rootIn(feed, 'x'), first.rx);
  assert.equal(rootIn(feed, 'a'), first.ra);
  // 別環境（作り直し）でも同じ結果になる。
  assert.deepEqual(pathIn(appEnv(cats), 'x'), first.ax);
  assert.equal(rootIn(feedEnv(cats), 'x'), first.rx);
});

test('feed(#327): parent_id プロパティ自体が無いノードでは path は [solo]、rootCat は solo', () => {
  const cats = FIXTURES[7].cats;
  assertBothPaths(cats, 'solo', ['solo']);
  assertRoot(cats, 'solo', 'solo');
});

test('feed(#327): build() 経由でも循環カテゴリで例外なく、roots に循環の入口 id が入る', () => {
  const cats = FIXTURES[2].cats; // x→a, a→b, b→a
  const ctx = makeEnv([FEED_ROOT_SRC, FEED_BUILD_SRC], cats);
  const rootsOf = site => Array.from(run(ctx, `(() => { const out = build([${JSON.stringify(site)}]); return Array.from(out[0].roots); })()`));
  assert.deepEqual(rootsOf({ id: 's1', category_ids: ['x'] }), ['a'], '循環の外の x からは入口 a が根になる');
  assert.deepEqual(rootsOf({ id: 's2', category_ids: ['a'] }), ['a'], '循環内の a からは a 自身が根になる');
  assert.deepEqual(rootsOf({ id: 's3', category_ids: ['missing'] }), [], '実在しない所属は根を持たない');
});
