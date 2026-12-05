import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { querySites, planQuery, decodeCursor, cleanQuery, splitQuery, searchText } from '../src/sites.js';
import { SQL, chunkRanges } from '../scripts/build-search-fts.mjs';

// 除外検索（#349）: 語の先頭の `-` を付けた語を含むサイトを除く。
//  (1) 分割の規則（splitQuery / cleanQuery）: 先頭の `-` だけが記号・`-` だけの語は捨てる・`--猫` は先頭 1 つだけ剥がして `-猫` を除外語にする・全角マイナスは NFKC で効く
//  (2) instr 経路・FTS 経路で結果と total が一致し、参照（素の SQL）と一致する
//  (3) 関連度（#301）の段に除外語は入らず、段の中でも除外が効く
//  (4) 除外だけの検索は「絞り込み内の全件 − 除外分」で、段なし・通常の並び
//  (5) 除外があるとき総件数の上限付きショートカット（qOver）で件数がずれない
const MIG = new URL('../migrations/', import.meta.url);
const mkDb = () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)');
  for (const f of readdirSync(MIG).filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(f, MIG), 'utf8'));
  db.exec('DELETE FROM site_categories; DELETE FROM site_tags; DELETE FROM sites;');
  return db;
};
const wrap = db => ({ prepare: sql => { const mk = args => ({ bind: (...a) => mk(a), all: async () => ({ results: db.prepare(sql).all(...args) }), first: async () => db.prepare(sql).get(...args) }); return mk([]); } });
const buildFts = db => { db.exec(SQL.begin); const { lo, hi } = db.prepare(SQL.range).get(); for (const [a, b] of chunkRanges(lo, hi, 500)) db.exec(SQL.chunk(a, b)); db.exec(SQL.integrity); db.exec(SQL.ready); };
const setReady = (db, v) => db.exec(`UPDATE fts_state SET ready = ${v} WHERE name = 'sites_fts'`);

const db = mkDb(), d = wrap(db);
const insS = db.prepare('INSERT INTO sites (id,url,name,description_ja,description_en,registered_at,country_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?,?)');
const insT = db.prepare('INSERT INTO site_tags (site_id,label_ja,label_en) VALUES (?,?,?)');
const SITES = [];
const add = (id, name, desc, reg, tags = []) => {
  const url = `https://${id}.example/`;
  SITES.push({ id, tags });
  insS.run(id, url, name, desc, null, reg, 'JP', 0, searchText({ name, description_ja: desc, description_en: null, url }));
  for (const t of tags) insT.run(id, t, t);
};
db.exec('BEGIN');
add('cat', 'ネコカフェ', 'ネコの店', '2026-01-03T00:00:00Z', ['動物']);
add('catdog', 'ネコイヌカフェ', 'ネコとイヌと犬の店', '2026-01-02T00:00:00Z', ['動物']);
add('dog', 'イヌカフェ', '犬の店', '2026-01-01T00:00:00Z');
add('exact', 'ネコ', 'ネコの店', '2020-01-01T00:00:00Z');
add('exactdog', 'ネコ', 'ネコと犬の店', '2020-01-02T00:00:00Z');
add('hyph', 'ハイフン', 'well-being とネコの店', '2026-01-04T00:00:00Z');
add('minuscat', 'マイナス', '-猫 の店 ネコ', '2026-01-05T00:00:00Z');
add('plain', 'フツウ', '何もない店', '2026-01-06T00:00:00Z');
db.exec('COMMIT');
for (const s of SITES) { // タグのトリガが search_text を暫定値に作り直すので埋め直す（search-kana と同じ）
  const r = db.prepare('SELECT name, description_ja, description_en, url FROM sites WHERE id = ?').get(s.id);
  db.prepare('UPDATE sites SET search_text = ? WHERE id = ?').run(searchText({ ...r, tags: s.tags.map(t => ({ label_ja: t, label_en: t })) }), s.id);
}
buildFts(db);

const q = async (raw, o = {}) => querySites(d, { q: cleanQuery(raw), limit: 100, ...o });
const qids = async (raw, o = {}) => (await q(raw, o)).items.map(i => i.id);
const pagesOf = async (o, limit, dw = d) => {
  const out = []; let cur = null, first;
  for (let g = 0; g < 50; g++) { const r = await querySites(dw, { ...o, limit, cursor: cur ? decodeCursor(cur) : null }); if (g === 0) first = r; out.push(...r.items.map(i => i.id)); cur = r.next_cursor; if (!cur) break; }
  return { ids: out, first };
};

test('分割の規則: 先頭の - だけが記号、- だけの語は捨てる、-- は 1 つだけ剥がす', () => {
  assert.deepEqual(splitQuery('猫 -犬'), { include: ['猫'], exclude: ['犬'] });
  assert.deepEqual(splitQuery('--猫'), { include: [], exclude: ['-猫'] });
  assert.deepEqual(splitQuery('a-b - c-d'), { include: ['a-b', 'c-d'], exclude: [] }); // 途中のハイフンは記号にしない・- だけの語は捨てる
  assert.deepEqual(splitQuery('-well-being'), { include: [], exclude: ['well-being'] }); // 剥がした残りの中のハイフンはそのまま
  assert.equal(cleanQuery('-猫'), '-猫', '除外だけの検索は null にしない');
  assert.equal(cleanQuery('-'), null, '有効な語が無い入力は検索語なし');
  assert.equal(cleanQuery('- -'), null);
  assert.equal(cleanQuery('－猫'), '-猫', '全角マイナスは NFKC で - になる');
  assert.deepEqual(splitQuery(cleanQuery('猫 －犬')), { include: ['猫'], exclude: ['犬'] });
});

test('基本: 猫 -犬 = 猫を含むが犬を含まない（instr / FTS の両経路・total 一致）', async () => {
  for (const ready of [1, 0]) {
    setReady(db, ready);
    const r = await q('カフェ -犬'); // カフェは 3 文字（FTS 対象）、犬を含む catdog・dog を除く
    assert.deepEqual(r.items.map(i => i.id), ['cat'], `ready=${ready}`);
    assert.equal(r.total, 1, `ready=${ready} total`);
    assert.equal(r.total_capped, false);
  }
  setReady(db, 1);
  assert.equal((await planQuery(d, { q: cleanQuery('カフェ -犬') })).qMode, 'fts', '肯定語だけで FTS 経路に入る');
});

test('除外語にも肯定語と同じ正規化がかかる（ひらがなで除外）', async () => {
  assert.deepEqual(await qids('カフェ -いぬ'), ['cat']); // -いぬ → イヌ に寄せて catdog・dog（イヌを含む）を除く
});

test('関連度の段: 除外語は段に入らず、完全一致の段の中でも除外が効く', async () => {
  // exact / exactdog はどちらも名前が「ネコ」で完全一致の段の候補。犬を含む exactdog は段からも落ちる。
  // 並びは従来どおり: 完全一致の段（exact）→ 前方一致の段（cat = ネコカフェ）→ その他（新しい順）。
  const r = await q('ネコ -犬');
  assert.deepEqual(r.items.map(i => i.id), ['exact', 'cat', 'minuscat', 'hyph']);
  assert.equal(r.total, 4);
  const p = await pagesOf({ q: cleanQuery('ネコ -犬') }, 2); // 段つきカーソルをまたいでも同じ
  assert.deepEqual(p.ids, ['exact', 'cat', 'minuscat', 'hyph']);
  assert.equal(p.first.total, 4);
});

test('除外だけの検索: 全件から除外分を引き、段なし・通常の並び', async () => {
  const plan = await planQuery(d, { q: cleanQuery('-犬') });
  assert.equal(plan.relevance, false, '肯定語なしでは段を使わない');
  const r = await q('-犬');
  assert.deepEqual(r.items.map(i => i.id), ['plain', 'minuscat', 'hyph', 'cat', 'exact']);
  assert.equal(r.total, 5);
});

test('--猫: 除外語は -猫（リテラル）になり、それを含む行だけが落ちる', async () => {
  const r = await q('--猫');
  assert.equal(r.total, 7);
  assert.ok(!r.items.some(i => i.id === 'minuscat'));
  assert.ok(r.items.some(i => i.id === 'cat'), '猫（漢字）でなく -猫 を含まない行は残る');
});

test('語の途中のハイフンは肯定語としてそのまま効く', async () => {
  assert.deepEqual(await qids('well-being'), ['hyph']);
  // 除外語の中のハイフンもリテラル（hyph だけが落ちる。並びは従来どおり 完全一致の段 → 前方一致の段（鍵の短い順）→ その他）
  assert.deepEqual(await qids('ネコ -well-being'), ['exactdog', 'exact', 'cat', 'catdog', 'minuscat']);
});

test('全角マイナスの除外が半角と同じ結果になる', async () => {
  assert.deepEqual(await qids('ネコ －犬'), await qids('ネコ -犬'));
});

test('タグ絞り込みと併用しても除外が効く', async () => {
  assert.deepEqual(await qids('ネコ -犬', { tags: ['動物'] }), ['cat']);
});

// ---- 総件数の上限まわり（別 DB: 肯定語のヒットが TOTAL_CAP 超） ----
const db2 = mkDb(), d2 = wrap(db2);
{
  const ins = db2.prepare('INSERT INTO sites (id,url,name,description_ja,description_en,registered_at,country_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?,?)');
  db2.exec('BEGIN');
  for (let i = 0; i < 1200; i++) {
    const id = 'b' + i, url = `https://${id}.example/`, desc = `共通語 ${i}${i < 600 ? ' 除外語' : ''}`;
    ins.run(id, url, 'b' + i, desc, null, '2026-01-01T00:00:00Z', 'JP', 0, searchText({ name: 'b' + i, description_ja: desc, description_en: null, url }));
  }
  db2.exec('COMMIT');
  buildFts(db2);
}

test('除外があるとき qOver の上限付きショートカットで総件数がずれない', async () => {
  const plan = await planQuery(d2, { q: cleanQuery('共通語 -除外語') });
  assert.equal(plan.qOver, false, '除外で上限以下になりうるので数えずに上限付きにはしない');
  const r = await querySites(d2, { q: cleanQuery('共通語 -除外語'), limit: 100 });
  assert.equal(r.total, 600);
  assert.equal(r.total_capped, false);
  const p = await pagesOf({ q: cleanQuery('共通語 -除外語') }, 100, d2);
  assert.equal(p.ids.length, 600);
  assert.equal(new Set(p.ids).size, 600);
});

test('併用ありの qCountViaFts の総件数にも除外が反映される', async () => {
  const plan = await planQuery(d2, { q: cleanQuery('共通語 -除外語'), cc: 'JP' });
  assert.equal(plan.qCountViaFts, true);
  const r = await querySites(d2, { q: cleanQuery('共通語 -除外語'), cc: 'JP', limit: 100 });
  assert.equal(r.total, 600);
  assert.equal(r.total_capped, false);
});
