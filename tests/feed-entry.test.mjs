// 縦ビューのフォルダ階層、新着、SSR の入口。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import app from '../src/index.js';
import '../public/vertical-link.js';
const { feedEntryHref } = globalThis.MiseFeedEntry;
const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('縦ビューの URL に範囲・フォルダの全階層・一覧のページが残る', () => {
  const { directoryHref } = globalThis.MiseFeedEntry;
  const path = ['computing', 'programming'];
  assert.equal(feedEntryHref('jp-13', path, 2), '/jp/13/?category=computing&category=programming&page=2&view=feed');
  assert.equal(directoryHref('jp-13', path, 2), '/jp/13/?category=computing&category=programming&page=2');
  assert.equal(feedEntryHref('all', ['recent']), '/all/?category=recent&view=feed');
  assert.equal(feedEntryHref('../x', ['a b']), '/jp/?view=feed');
  assert.equal(feedEntryHref('us-ca', ['books', 'bad id', 'other']), '/us/ca/?category=books&view=feed');
});

// Workers の HTMLRewriter の #id に対する処理だけを Node で再現する。
globalThis.HTMLRewriter = class {
  handlers = [];
  on(sel, handler) { if (/^#[\w-]+$/.test(sel) && handler.element) this.handlers.push([sel.slice(1), handler.element]); return this; }
  transform(res) {
    const handlers = this.handlers;
    return new Response(new ReadableStream({ async start(ctl) {
      let html = await res.text();
      for (const [id, fn] of handlers) {
        html = html.replace(new RegExp(`<([a-z0-9]+)([^>]*\\sid="${id}"[^>]*)>([\\s\\S]*?)<\\/\\1>`), (all, tag, attrs, body) => {
          const a = new Map([...attrs.matchAll(/\s([\w-]+)(?:="([^"]*)")?/g)].map(m => [m[1], m[2] ?? '']));
          fn({
            setAttribute: (k, v) => a.set(k, String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;')),
            removeAttribute: k => a.delete(k),
            setInnerContent: (v, opts) => { if (opts?.html) body = v; },
            append() {},
          });
          return `<${tag}${[...a].map(([k, v]) => v === '' && k === 'hidden' ? ` ${k}` : ` ${k}="${v}"`).join('')}>${body}</${tag}>`;
        });
      }
      ctl.enqueue(new TextEncoder().encode(html)); ctl.close();
    } }), { status: res.status, headers: res.headers });
  }
};
const MIG = new URL('../migrations/', import.meta.url);
const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)');
for (const f of readdirSync(MIG).filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(f, MIG), 'utf8'));
const d = { prepare: sql => { const mk = args => ({ bind: (...a) => mk(a), all: async () => ({ results: db.prepare(sql).all(...args) }), first: async () => db.prepare(sql).get(...args) }); return mk([]); }, batch: async stmts => Promise.all(stmts.map(s => s.all())) };
const ASSETS = { fetch: async () => new Response(read('public/index.html'), { headers: { 'content-type': 'text/html' } }) };

const request = p => app.request(p, { redirect: 'manual' }, { DB: d, ASSETS });
const ssr = async p => { const r = await request(p); assert.equal(r.status, 200, p); return r.text(); };
const hrefOf = e => e.match(/href="([^"]*)"/)[1].replace(/&amp;/g, '&');
const top = db.prepare("SELECT p.id pid, c.id cid FROM categories p JOIN categories c ON c.parent_id = p.id WHERE p.parent_id IS NULL LIMIT 1").get();
const folder = '/jp/?category=' + top.pid + '&category=' + top.cid;

test('SSR: 新着が最初で縦ビューへ入り、隣に別リンクはない', async () => {
  const html = await ssr('/jp/');
  const first = html.match(/<div class="category category-recent">.*?<\/h2>/)?.[0];
  assert.match(first, /<div class="category category-recent">/);
  assert.equal(hrefOf(first.match(/<a class="recent-feed"[^>]*>/)[0]), '/jp/?category=recent&view=feed');
  assert.doesNotMatch(html, /class="recent-list"/);
});

test('SSR: 進捗への入口は新着の直下にだけ出て、フッタには無い (#415)', async () => {
  const html = await ssr('/jp/');
  assert.match(html, /<\/h2><\/div><\/div><div class="category category-progress">/, '新着ブロックの直後に進捗ブロックが続く');
  assert.match(html, /<a class="progress-entry" href="\/progress\/">Under review<\/a>/);
  assert.doesNotMatch(html, /progress-link/, 'フッタ下部の仮リンクは廃止');
  const sub = await ssr(folder);
  assert.doesNotMatch(sub, /category-progress/, '下の階層には出さない（新着フォルダのあるトップ階層だけ）');
});

test('SSR: 縦ビューの切り替えは範囲トップ・フォルダ・検索結果のすべてに表示する（#178）', async () => {
  for (const [url, link] of [
    ['/jp/', '/jp/?view=feed'],
    ['/', '/jp/?view=feed'],
    ['/?q=blog', '/jp/?q=blog&view=feed'],
    ['/jp/?tag=blog', '/jp/?tag=blog&view=feed'],
    ['/jp/13/', '/jp/13/?view=feed'],
    ['/jp/?page=2', '/jp/?view=feed'],
    ['/all/?q=blog&page=2', '/all/?q=blog&page=2&view=feed'],
    ['/all/', '/all/?view=feed'],
    ['/all/?q=blog', '/all/?q=blog&view=feed'],
    [folder + '&tag=blog', folder + '&tag=blog&view=feed'],
    [folder, folder + '&view=feed'],
    ['/jp/?category=recent', '/jp/?category=recent&view=feed'],
  ]) {
    const entry = (await ssr(url)).match(/<a id="feed-entry"[^>]*>/)[0];
    assert.equal(/\shidden(?:\s|>|=)/.test(entry), false, url);
    assert.equal(hrefOf(entry), link, url);
    assert.match(entry, /rel="nofollow"/, url);
  }
});

test('app.js: syncFeedEntry は範囲トップでも入口を隠さない（#178）', () => {
  const app = read('public/app.js');
  const block = app.match(/function syncFeedEntry\(\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(block, 'syncFeedEntry がある');
  assert.match(block, /a\.hidden=false;/, '状態によらず表示する');
  assert.doesNotMatch(block, /currentSearch===null && !currentPath\.length/, '範囲トップで隠す条件は残っていない');
  assert.match(block, /url\.searchParams\.set\('view','feed'\)/, 'href に view=feed を付ける');
  assert.match(block, /\(currentSearch!==null \|\| currentPath\.length\) && pageFromLocation\(\)>1/, 'ページの引き継ぎはフォルダ・絞り込みがあるときだけ（範囲トップでは付けない）');
});

test('新着 API は登録日時で絞り、同日時でもページをまたいで順序を維持する', async () => {
  const now = db.prepare("SELECT datetime('now') AS stamp").get().stamp;
  const insert = db.prepare("INSERT INTO sites (id, url, name, description_ja, country_code, registered_at, bulk_import, source_updated_at) VALUES (?, ?, 'feed-fixture-marker', 'fixture', ?, datetime(?, ?), ?, datetime(?, ?))");
  for (const [id, country, registered, bulk, updated] of [
    ['recent-a', 'JP', '-1 hour', 0, '-2 months'],
    ['recent-b', 'JP', '-1 hour', 0, '-2 months'],
    ['recent-c', 'JP', '-2 hours', 0, '-5 minutes'],
    ['recent-bulk', 'JP', '-5 minutes', 1, '-5 minutes'],
    ['recent-old', 'JP', '-31 days', 0, '-5 minutes'],
    ['recent-future', 'JP', '+2 hours', 0, '-5 minutes'],
    ['recent-foreign', 'US', '-5 minutes', 0, '-5 minutes'],
  ]) insert.run(id, 'https://' + id + '.example/', country, now, registered, bulk, now, updated);

  const endpoint = '/api/sites?scope=jp&category=recent&q=feed-fixture-marker&limit=1';
  const ids = [];
  let cursor;
  do {
    const response = await request(endpoint + (cursor ? '&cursor=' + cursor : ''));
    assert.equal(response.status, 200);
    const data = await response.json();
    if (!cursor) assert.equal(data.total, 3);
    ids.push(...data.items.map(s => s.id));
    cursor = data.next_cursor;
  } while (cursor);
  assert.deepEqual(ids, ['recent-a', 'recent-b', 'recent-c']);
  const listing = await ssr('/jp/?category=recent');
  assert.match(listing, /https:\/\/recent-a\.example\//);
});

test('最終チェック日: last_crawled_at だけを見て、無い・不正なら出さない（登録日・更新日で代用しない。#201）', () => {
  const { checkedDate } = globalThis.MiseFeedEntry;
  assert.equal(checkedDate({ last_crawled_at: '2026-11-20T06:50:10Z', registered_at: '2020-01-01', source_updated_at: '2021-01-01' }), '2026-11-20');
  assert.equal(checkedDate({ last_crawled_at: null, registered_at: '2026-11-01 00:00:00', source_updated_at: '2026-10-01' }), null);
  assert.equal(checkedDate({ registered_at: '2026-11-01' }), null);
  assert.equal(checkedDate({ last_crawled_at: 'garbage' }), null);
  assert.equal(checkedDate({ last_crawled_at: '' }), null);
  assert.equal(checkedDate(null), null);
  // 未来日（現在 + 1 日より先）は出さない。ちょうど今・直近は出す
  const iso = ms => new Date(Date.now() + ms).toISOString();
  assert.equal(checkedDate({ last_crawled_at: iso(3 * 86400000) }), null);
  assert.equal(checkedDate({ last_crawled_at: iso(-60000) }), iso(-60000).slice(0, 10));
  // 画面側は日付の意味を『最終チェック』『Last checked』に統一している（旧「登録」「更新」「最終巡回」に戻さない）
  const feed = read('public/feed.js'), app = read('public/app.js');
  assert.match(feed, /checked: '最終チェック'/); assert.match(feed, /checked: 'Last checked'/);
  assert.match(app, /checked:'最終チェック'/); assert.match(app, /checked:'Last checked'/);
  assert.doesNotMatch(feed, /registered_at|source_updated_at/);
});

test('feedEntryHref(#323): 祖先 id が 63/64 文字なら累積 href にそのまま残る(TC-19)', () => {
  const a63 = 'a'.repeat(63), b64 = 'b'.repeat(64);
  assert.equal(feedEntryHref('jp', [a63]), `/jp/?category=${a63}&view=feed`);
  assert.equal(feedEntryHref('jp', [a63, b64]), `/jp/?category=${a63}&category=${b64}&view=feed`, '階層ごとの累積パスに両方残る');
});

test('feedEntryHref(#323): 65 文字の id では directoryHref が break し、それより浅い階層までの href になる現挙動(TC-20)', () => {
  const tooLong = 'x'.repeat(65);
  assert.equal(feedEntryHref('jp', [tooLong]), '/jp/?view=feed', '先頭が 65 文字ならカテゴリ無し');
  assert.equal(feedEntryHref('jp', ['books', tooLong, 'other']), '/jp/?category=books&view=feed', '65 文字の手前で止まり、後続の有効な id も含めない');
});

test('新着の共有定数(#398): RECENT_CATEGORY は MiseFeedEntry の単一定義で recentFolder の id と一致し、サーバーも同じ定義を引く', () => {
  const entry = globalThis.MiseFeedEntry;
  assert.equal(entry.RECENT_CATEGORY, 'recent');
  assert.equal(entry.recentFolder.id, entry.RECENT_CATEGORY, '新着フォルダの id は共有定数そのもの');
  const sites = read('src/sites.js');
  assert.match(sites, /export const \{ RECENT_CATEGORY, RECENT_DAYS, PAGE_SIZE, parsePage \} = globalThis\.MiseFeedEntry;/, 'src/sites.js は MiseFeedEntry から RECENT_CATEGORY を取り出す');
  assert.doesNotMatch(sites, /RECENT_CATEGORY\s*=\s*'recent'/, "src/sites.js に 'recent' の再宣言は無い");
});

test('continueListHref(#403): 読み込み済み件数から一覧の続きのページと行アンカーを出す', () => {
  const { continueListHref } = globalThis.MiseFeedEntry;
  // PAGE_SIZE は 40。一覧のページは (開始ページ - 1) * 40 + 読み込み件数 の位置で決まる
  assert.equal(continueListHref('jp', ['computing'], 1, 40), '/jp/?category=computing&page=2#site-row-41', 'ちょうど 1 ページ分読んだら次のページの先頭行');
  assert.equal(continueListHref('jp', ['computing'], 1, 10), '/jp/?category=computing#site-row-11', '1 ページに収まる位置なら page は省くが、アンカーは付ける');
  assert.equal(continueListHref('jp', ['computing'], 1, 500), '/jp/?category=computing&page=13#site-row-501', '上限 500 件では 13 ページ目の先頭行');
  assert.equal(continueListHref('jp', ['computing'], 2, 40), '/jp/?category=computing&page=3#site-row-81', '開始ページ 2 は 40 件分ずらして数える');
  assert.equal(continueListHref('jp', ['computing'], 2, 500), '/jp/?category=computing&page=14#site-row-541', '開始ページ 2 + 500 件では 14 ページ目');
});

test('continueListHref(#403): 新着(recent)のパスでも同じ形で続きを出す', () => {
  const { continueListHref } = globalThis.MiseFeedEntry;
  assert.equal(continueListHref('jp', ['recent'], 1, 40), '/jp/?category=recent&page=2#site-row-41');
});

test('directoryHref(#403): カテゴリが無ければ page は落とし、あれば page= を残す', () => {
  const { directoryHref } = globalThis.MiseFeedEntry;
  assert.equal(directoryHref('jp', [], 2), '/jp/', 'カテゴリ無しでは page を付けない（page はカテゴリ付きのときだけ意味を持つ）');
  assert.equal(directoryHref('jp', ['computing'], 2), '/jp/?category=computing&page=2');
});

test('parsePage(#403): 欠落・空は 1、不正な値は null、正の整数だけを通す', () => {
  const { parsePage } = globalThis.MiseFeedEntry;
  assert.equal(parsePage(null), 1, 'パラメータが無いときは 1 ページ目');
  assert.equal(parsePage(''), 1, '空文字も 1 ページ目');
  assert.equal(parsePage('abc'), null, '数字でないものは null（呼び出し側が ?? 1 で倒す）');
  assert.equal(parsePage('0'), null, '0 はページとして無効');
  assert.equal(parsePage('-1'), null, '負数は無効');
  assert.equal(parsePage('2.5'), null, '小数は無効');
  assert.equal(parsePage('1000000'), null, '7 桁は上限（6 桁まで）を超えるので無効');
  assert.equal(parsePage('2'), 2);
});
