import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import vm from 'node:vm';
import app from '../src/index.js';
import { feedMix, mixOrder, FEED_MIX_MAX } from '../src/sites.js';

// 縦フィード「おまかせ」のサーバー側抽選 /api/feed-mix（#160）。
//  (1) 決定論: 同じ seed・同じデータなら同じ並び。seed が違えば並びが変わる
//  (2) 入力検証: seed 欠落・不正・limit 範囲外は 400、未知カテゴリは 404、不正な範囲は 400
//  (3) 絞り込み: scope（国・区画）・category（末端フォルダ・recent）・tag（複数 AND）・q が効き、結果は limit を超えない
//  (4) 母集団全体から引く: 新しい方だけに偏らず、古い登録のサイトも結果に入りうる
//  (5) 重みは従来のクライアント抽選（feed-lib.js の order。FRESH_BOOST=1.5・半減期 60 日）と一致する
//  (6) 母集団が 6,000 件を超えたら棄却抽選の経路（sampled）に切り替わり、絞り込みは JS 照合でも効く
// ローカル sqlite のみ（本番 D1/R2 には触れない）。DB の作り方と D1 ラッパは tests/search-fts.test.mjs と同じ。
const MIG = new URL('../migrations/', import.meta.url);
const mkDb = () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)');
  for (const f of readdirSync(MIG).filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(f, MIG), 'utf8'));
  return db;
};
const wrap = db => ({ prepare: sql => { const mk = args => ({ bind: (...a) => mk(a), all: async () => ({ results: db.prepare(sql).all(...args) }), first: async () => db.prepare(sql).get(...args) }); return mk([]); } });
const leafOf = db => db.prepare(`SELECT id FROM categories c WHERE NOT EXISTS (SELECT 1 FROM categories k WHERE k.parent_id = c.id) ORDER BY id LIMIT 1`).get().id;

// ---- 小母集団（全読み経路。120 件） ----
// i: 0..119 / id m000..m119。登録年 = 2019 + i%7（古いサイトを混ぜる）、国 = i%4==0 が US（30 件）・他は JP、
// 区画 JP-13 = JP かつ i%3==0（30 件）、末端カテゴリ所属 = i%2==0（60 件）、
// タグ alpha = i%3==0（40 件）・beta = i%6==0（20 件。alpha との AND は 20 件）、検索語 zzmatch = i%5==0（24 件）。
const db = mkDb(), d = wrap(db);
const LEAF = leafOf(db);
{
  db.exec('DELETE FROM site_categories; DELETE FROM site_tags; DELETE FROM sites;');
  const insS = db.prepare('INSERT INTO sites (id,url,name,description_ja,description_en,registered_at,source_updated_at,country_code,region_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  const insC = db.prepare('INSERT INTO site_categories (site_id,category_id) VALUES (?,?)');
  const insT = db.prepare('INSERT INTO site_tags (site_id,label_ja,label_en) VALUES (?,?,?)');
  db.exec('BEGIN');
  for (let i = 0; i < 120; i++) {
    const id = 'm' + String(i).padStart(3, '0');
    const cc = i % 4 === 0 ? 'US' : 'JP';
    insS.run(id, `https://${id}.example/`, 'n' + id, '説明' + i, 'desc' + i,
      `${2019 + (i % 7)}-0${1 + (i % 9)}-15T00:00:00Z`, null, cc, cc === 'JP' && i % 3 === 0 ? 'JP-13' : null, i % 7 === 0 ? 1 : 0, '');
    if (i % 2 === 0) insC.run(id, LEAF);
    if (i % 3 === 0) insT.run(id, 'alpha', 'Alpha');
    if (i % 6 === 0) insT.run(id, 'beta', 'Beta');
  }
  db.exec('COMMIT');
  // タグ INSERT のトリガが search_text を暫定値で作り直すので、search-fts.test.mjs と同じく最後に埋め直す
  const upd = db.prepare('UPDATE sites SET search_text = ? WHERE id = ?');
  for (let i = 0; i < 120; i++) { const id = 'm' + String(i).padStart(3, '0'); upd.run(`site ${id} ${i % 5 === 0 ? 'zzmatch' : 'plain'} number ${i}`, id); }
}
const ids = r => r.items.map(i => i.id);

test('feed-mix: 同じ seed・同じデータでは同じ並びが返る（決定論）。seed が違えば並びが変わる', async () => {
  const a = await feedMix(d, { seed: 'seed-a', limit: 50 });
  const b = await feedMix(d, { seed: 'seed-a', limit: 50 });
  assert.deepEqual(ids(a), ids(b));
  assert.equal(a.total, 120); assert.equal(a.more, true); assert.equal(a.sampled, false);
  const c = await feedMix(d, { seed: 'seed-b', limit: 50 });
  assert.notDeepEqual(ids(c), ids(a), 'seed が違えば並びも変わる');
  const allA = await feedMix(d, { seed: 'seed-a', limit: 500 }), allB = await feedMix(d, { seed: 'seed-b', limit: 500 });
  assert.deepEqual([...ids(allB)].sort(), [...ids(allA)].sort(), '母集団（全件）そのものは seed に依らない');
  assert.notDeepEqual(ids(allB), ids(allA), '全件でも並びは seed で変わる');
});

test('feed-mix: 結果は limit を超えず、limit 省略時は上限 FEED_MIX_MAX で全件返る', async () => {
  const r = await feedMix(d, { seed: 's', limit: 10 });
  assert.equal(r.items.length, 10); assert.equal(r.more, true);
  const all = await feedMix(d, { seed: 's' });
  assert.equal(FEED_MIX_MAX, 500);
  assert.equal(all.items.length, 120); assert.equal(all.more, false);
  assert.equal(new Set(ids(all)).size, 120, '重複しない');
});

test('feed-mix: scope（国・区画）の絞り込みが効く', async () => {
  const us = await feedMix(d, { cc: 'US', seed: 's1', limit: 500 });
  assert.equal(us.total, 30); assert.ok(us.items.every(i => i.country_code === 'US'));
  const reg = await feedMix(d, { cc: 'JP', region: 'JP-13', seed: 's1', limit: 500 });
  assert.equal(reg.total, 30); assert.ok(reg.items.every(i => i.region_code === 'JP-13'));
});

test('feed-mix: category（末端フォルダ）の絞り込みが効く', async () => {
  const r = await feedMix(d, { category: LEAF, seed: 's1', limit: 500 });
  assert.equal(r.total, 60);
  assert.ok(r.items.every(i => i.category_ids.includes(LEAF)));
});

test('feed-mix: tag は複数 AND で効く', async () => {
  const both = await feedMix(d, { tags: ['alpha', 'beta'], seed: 's1', limit: 500 });
  assert.equal(both.total, 20);
  assert.ok(both.items.every(i => { const n = Number(i.id.slice(1)); return n % 6 === 0; }), 'alpha(i%3==0) かつ beta(i%6==0) のサイトだけ');
  const one = await feedMix(d, { tags: ['alpha'], seed: 's1', limit: 500 });
  assert.equal(one.total, 40);
});

test('feed-mix: q の絞り込みが効く', async () => {
  const r = await feedMix(d, { q: 'zzmatch', seed: 's1', limit: 500 });
  assert.equal(r.total, 24);
  assert.ok(r.items.every(i => Number(i.id.slice(1)) % 5 === 0));
});

test('feed-mix: 古い登録のサイトも母集団に入る（新しい方だけに偏らない）', async () => {
  const all = await feedMix(d, { seed: 's', limit: 500 });
  assert.ok(all.items.some(i => i.registered_at.startsWith('2019')), '最古（2019 年登録）のサイトが全件取得では必ず入る');
  const union = new Set();
  for (const seed of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']) for (const it of (await feedMix(d, { seed, limit: 20 })).items) union.add(it.id);
  assert.ok([...union].some(id => Number(id.slice(1)) % 7 === 0), 'limit が小さくても、seed を変えれば 2019 年登録のサイトが出る');
});

test('feed-mix: mixOrder は従来のクライアント抽選（feed-lib.js の order）と完全に同じ並び', () => {
  const libJs = readFileSync(new URL('../public/feed-lib.js', import.meta.url), 'utf8');
  const ctx = { globalThis: null, URL, Date, Math, Number, Object, JSON, Array, String, Map }; ctx.globalThis = ctx;
  vm.runInNewContext(libJs, ctx);
  const rows = db.prepare('SELECT id, source_updated_at, registered_at FROM sites ORDER BY id').all().map(r => ({ ...r }));
  const now = Date.parse('2026-12-05T00:00:00Z');
  for (const seed of ['seed-x', 'another-seed', '0']) {
    assert.deepEqual(
      mixOrder(rows, seed, now).map(r => r.id),
      ctx.MiseFeedLib.order(rows, { sort: 'mix', seed, now, boost: 1.5, halfLifeDays: 60 }).map(r => r.id),
      `seed=${seed}: 重み（Efraimidis-Spirakis・FRESH_BOOST=1.5・半減期 60 日）と乱数がクライアントと一致`);
  }
});

// ---- recent（新着フォルダ） ----
const dbR = mkDb(), dR = wrap(dbR);
{
  dbR.exec('DELETE FROM site_categories; DELETE FROM site_tags; DELETE FROM sites;');
  const ins = dbR.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at,country_code,bulk_import) VALUES (?,?,?,?,?,?,?)');
  const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString();
  ins.run('r-new1', 'https://r-new1.example/', 'r-new1', '説明', daysAgo(1), 'JP', 0);
  ins.run('r-new2', 'https://r-new2.example/', 'r-new2', '説明', daysAgo(2), 'JP', 0);
  ins.run('r-bulk', 'https://r-bulk.example/', 'r-bulk', '説明', daysAgo(1), 'JP', 1); // 一括投入は新着に入らない
  ins.run('r-old', 'https://r-old.example/', 'r-old', '説明', daysAgo(40), 'JP', 0); // 30 日より前は入らない
  ins.run('r-future', 'https://r-future.example/', 'r-future', '説明', new Date(Date.now() + 2 * 3600000).toISOString(), 'JP', 0); // 未来の登録は入らない（#398）
}
test('feed-mix: category=recent は直近 30 日・一括投入でないサイトだけ', async () => {
  const r = await feedMix(dR, { category: 'recent', seed: 's1', limit: 500 });
  assert.equal(r.total, 2);
  assert.deepEqual([...ids(r)].sort(), ['r-new1', 'r-new2']);
});
test('feed-mix: category=recent はカテゴリ所属の無いサイトも含む（#398: クライアントの roots 再絞り込みで全件落ちた形）', async () => {
  assert.equal(dbR.prepare('SELECT COUNT(*) AS n FROM site_categories WHERE site_id = ?').get('r-new1').n, 0, '前提: r-new1 は site_categories を 1 行も持たない（クライアント側 roots は空になる）');
  const r = await feedMix(dR, { category: 'recent', seed: 's1', limit: 500 });
  const item = r.items.find(i => i.id === 'r-new1');
  assert.ok(item, 'カテゴリ所属が無くても新着に入る');
  assert.deepEqual(item.category_ids, [], 'category_ids は空のまま返る');
  assert.equal(r.total, 2, 'total にも数える');
});
test('feed-mix: category=recent は未来に登録されたサイトを含まない（#398）', async () => {
  const r = await feedMix(dR, { category: 'recent', seed: 's1', limit: 500 });
  assert.ok(!ids(r).includes('r-future'), '登録日時が未来（+2 時間）のサイトは入らない');
});

// ---- HTTP（src/index.js のルート）: 入力検証と応答の形 ----
const req = p => app.request(p, {}, { DB: d });
test('GET /api/feed-mix: 正常系は seed を返し、成功時だけ共有キャッシュ可（max-age）', async () => {
  const r = await req('/api/feed-mix?seed=abc&limit=10');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Cache-Control'), 'public, max-age=30');
  const body = await r.json();
  assert.equal(body.seed, 'abc');
  assert.equal(body.items.length, 10); assert.equal(body.total, 120); assert.equal(body.more, true); assert.equal(body.sampled, false);
  const again = await (await req('/api/feed-mix?seed=abc&limit=10')).json();
  assert.deepEqual(again.items.map(i => i.id), body.items.map(i => i.id), 'HTTP でも同じ seed は同じ並び');
});
test('GET /api/feed-mix: seed 欠落・不正は 400（no-store）', async () => {
  for (const p of ['/api/feed-mix', '/api/feed-mix?seed=', '/api/feed-mix?seed=' + 'a'.repeat(65), '/api/feed-mix?seed=a%20b', '/api/feed-mix?seed=a.b']) {
    const r = await req(p);
    assert.equal(r.status, 400, p);
    assert.equal(r.headers.get('Cache-Control'), 'no-store', p);
  }
  assert.equal((await req('/api/feed-mix?seed=' + 'a'.repeat(64))).status, 200, '64 文字は上限として通る');
  assert.equal((await req('/api/feed-mix?seed=a-b_c')).status, 200, '英数字・ハイフン・アンダースコアは通る');
});
test('GET /api/feed-mix: limit の範囲外・非数は 400、境界（1・500）は 200', async () => {
  for (const p of ['limit=0', 'limit=501', 'limit=abc', 'limit=1.5', 'limit=-1', 'limit=1000']) {
    assert.equal((await req('/api/feed-mix?seed=abc&' + p)).status, 400, p);
  }
  for (const p of ['limit=1', 'limit=500']) assert.equal((await req('/api/feed-mix?seed=abc&' + p)).status, 200, p);
});
test('GET /api/feed-mix: 未知カテゴリは 404、不正な scope・tag は 400', async () => {
  const nf = await req('/api/feed-mix?seed=abc&category=nope');
  assert.equal(nf.status, 404); assert.equal(nf.headers.get('Cache-Control'), 'no-store');
  assert.equal((await req('/api/feed-mix?seed=abc&category=' + LEAF)).status, 200, '実在の末端カテゴリは通る');
  assert.equal((await req('/api/feed-mix?seed=abc&category=recent')).status, 200, 'recent はカテゴリ照合の対象外');
  assert.equal((await req('/api/feed-mix?seed=abc&scope=xx1')).status, 400, 'scope の形が不正');
  assert.equal((await req('/api/feed-mix?seed=abc&tag=' + 'x'.repeat(200))).status, 400, '長すぎる tag は不正');
});

// ---- 大母集団（棄却抽選の経路。7,000 件） ----
// 先頭 6,500 件: 区画 JP-13・末端カテゴリ所属・検索語 zzwide を含む。半分は 2020 年登録（古いサイト）。
// 残り 500 件: 区画なし・カテゴリなし・zzwide なし。絞り込みの母集団が 6,500 件 > 6,000 件なので sampled 経路に入り、
// JS 照合が効かなければ残り 500 件が混ざる（混ざる確率は 500 件中ほぼ確実）ことで検出できる。
const dbB = mkDb(), dB = wrap(dbB);
const LEAF_B = leafOf(dbB);
{
  dbB.exec('DELETE FROM site_categories; DELETE FROM site_tags; DELETE FROM sites;');
  const insS = dbB.prepare('INSERT INTO sites (id,url,name,description_ja,description_en,registered_at,source_updated_at,country_code,region_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  const insC = dbB.prepare('INSERT INTO site_categories (site_id,category_id) VALUES (?,?)');
  dbB.exec('BEGIN');
  for (let i = 0; i < 7000; i++) {
    const id = 'b' + String(i).padStart(5, '0'), inPop = i < 6500;
    insS.run(id, `https://${id}.example/`, (inPop ? 'zzwide ' : '') + 'n' + id, '説明', 'desc',
      inPop && i % 2 === 0 ? '2020-03-01T00:00:00Z' : '2026-11-01T00:00:00Z', null, 'JP', inPop ? 'JP-13' : null, 0,
      `site ${id} ${inPop ? 'zzwide' : 'plain'}`);
    if (inPop) insC.run(id, LEAF_B);
  }
  dbB.exec('COMMIT');
}
test('feed-mix: 母集団が 6,000 件を超えたら sampled 経路（total は null・上限まで集まれば more）', async () => {
  const r = await feedMix(dB, { seed: 'big-1', limit: 500 });
  assert.equal(r.sampled, true); assert.equal(r.total, null);
  assert.equal(r.items.length, 500); assert.equal(r.more, true);
  assert.equal(new Set(ids(r)).size, 500, '重複しない');
  const again = await feedMix(dB, { seed: 'big-1', limit: 500 });
  assert.deepEqual(ids(again), ids(r), 'sampled 経路でも同じ seed は同じ並び');
  assert.ok(r.items.some(i => i.registered_at.startsWith('2020')), '古い登録（2020 年）のサイトも母集団全体から引かれる');
});
test('feed-mix: sampled 経路でも scope（区画）・q・category の絞り込みが JS 照合で効く', async () => {
  const reg = await feedMix(dB, { cc: 'JP', region: 'JP-13', seed: 'big-1', limit: 50 });
  assert.equal(reg.sampled, true); assert.equal(reg.items.length, 50);
  assert.ok(reg.items.every(i => i.region_code === 'JP-13'), '区画なしの 500 件が混ざらない');
  const q = await feedMix(dB, { q: 'zzwide', seed: 'big-1', limit: 50 });
  assert.equal(q.sampled, true);
  assert.ok(q.items.every(i => i.name.includes('zzwide')), '検索語に合わない 500 件が混ざらない');
  const cat = await feedMix(dB, { category: LEAF_B, seed: 'big-1', limit: 50 });
  assert.equal(cat.sampled, true);
  assert.ok(cat.items.every(i => i.category_ids.includes(LEAF_B)), 'カテゴリ外の 500 件が混ざらない');
});
test('feed-mix: sampled 経路でも除外語（マイナス検索）が JS 照合で効く', async () => {
  // 'site' は全 7,000 件に一致し、除外語 'plain' は母集団外 500 件だけが持つ。
  // 除外後の母集団は 6,500 件 > 6,000 件で sampled 経路に入り、除外が効かなければ母集団外が混ざる。
  // 注意: このテストは次のタグのテストより前に置く（タグを入れるとトリガが search_text を名前・URL 等から作り直し、'site' を含まなくなるため）。
  const r = await feedMix(dB, { q: 'site -plain', seed: 'big-1', limit: 50 });
  assert.equal(r.sampled, true); assert.equal(r.items.length, 50);
  assert.ok(r.items.every(i => i.region_code === 'JP-13' && i.name.includes('zzwide')), '除外されたサイトが混ざらない');
});
test('feed-mix: sampled 経路でもタグの絞り込みが JS 照合で効く', async () => {
  // タグ「星空」は母集団 6,500 件全部と、母集団外の先頭 100 件（b06500〜b06599）に付ける。
  // タグ該当は 6,600 件 > 6,000 件で sampled 経路に入り、タグの無い b06600 以降が混ざれば検出できる。
  const insT = dbB.prepare('INSERT INTO site_tags (site_id,label_ja,label_en) VALUES (?,?,?)');
  dbB.exec('BEGIN');
  for (let i = 0; i < 6600; i++) insT.run('b' + String(i).padStart(5, '0'), '星空', 'stars');
  dbB.exec('COMMIT');
  const r = await feedMix(dB, { tags: ['星空'], seed: 'big-1', limit: 50 });
  assert.equal(r.sampled, true); assert.equal(r.items.length, 50);
  assert.ok(r.items.every(i => Number(i.id.slice(1)) < 6600), 'タグの無いサイトが混ざらない');
  const en = await feedMix(dB, { tags: ['stars'], seed: 'big-1', limit: 50 });
  assert.deepEqual(ids(en), ids(r), '英語ラベルでも同じタグとして引ける');
});

// ---- recent の sampled 経路（#398） ----
// 新着の該当 6,500 件 > 6,000 件で sampled 経路に入る。recent 条件を満たさないおとり
// （一括投入・40 日前・未来を各 500 件）を混ぜ、JS 照合が効かなければ結果に混ざる形にする
// （おとりは SQL 側の件数には数えられないので、sampled 判定は該当 6,500 件だけで決まる）。
const dbS = mkDb(), dS = wrap(dbS);
{
  dbS.exec('DELETE FROM site_categories; DELETE FROM site_tags; DELETE FROM sites;');
  const ins = dbS.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at,country_code,bulk_import) VALUES (?,?,?,?,?,?,?)');
  const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString();
  const future = new Date(Date.now() + 2 * 3600000).toISOString();
  dbS.exec('BEGIN');
  for (let i = 0; i < 6500; i++) { const id = 's' + String(i).padStart(5, '0'); ins.run(id, `https://${id}.example/`, 'n' + id, '説明', daysAgo(1), 'JP', 0); }
  for (let i = 0; i < 500; i++) { const id = 'sb' + String(i).padStart(4, '0'); ins.run(id, `https://${id}.example/`, 'bulk', '説明', daysAgo(1), 'JP', 1); }
  for (let i = 0; i < 500; i++) { const id = 'so' + String(i).padStart(4, '0'); ins.run(id, `https://${id}.example/`, 'old', '説明', daysAgo(40), 'JP', 0); }
  for (let i = 0; i < 500; i++) { const id = 'sf' + String(i).padStart(4, '0'); ins.run(id, `https://${id}.example/`, 'future', '説明', future, 'JP', 0); }
  dbS.exec('COMMIT');
}
test('feed-mix: sampled 経路でも category=recent の条件（直近 30 日・一括投入でない・未来でない）が JS 照合で効く（#398）', async () => {
  const r = await feedMix(dS, { category: 'recent', seed: 'recent-big', limit: 50 });
  assert.equal(r.sampled, true); assert.equal(r.total, null);
  assert.equal(r.items.length, 50);
  const now = Date.now();
  assert.ok(r.items.every(i => /^s\d{5}$/.test(i.id)), '該当（s + 数字 5 桁）だけが返り、おとり（sb/so/sf）が混ざらない');
  assert.ok(r.items.every(i => i.bulk_import === 0), '一括投入でない');
  assert.ok(r.items.every(i => { const t = Date.parse(i.registered_at); return t <= now && t > now - 29 * 86400000; }), '全件が直近 30 日以内・未来でない（境界ちょうどは見ない）');
});
