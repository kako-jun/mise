import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { querySites, planQuery, decodeCursor, siteOrder, cleanQuery, normalizeSearch, searchText, relevanceKeys } from '../src/sites.js';
import { SQL, chunkRanges } from '../scripts/build-search-fts.mjs';
import { changedRows } from '../scripts/refresh-search-text.mjs';

// 検索のかな同一視（#230）: normalizeSearch のひらがな→カタカナ畳み込み、空白区切りの複数語 AND、
// 関連度（#301）の鍵の両形候補を、全 migration を適用したメモリ SQLite で検査する。
//  (A) normalizeSearch 単体はリテラル期待値で固定する（実装自身をオラクルにしない）
//  (B) 部分一致は「ひらがな表記の対象 × カタカナ入力」「カタカナ表記の対象 × ひらがな入力」の異形同士を必ず含める
//      （同形一致だけでは、正規化を消しても通ってしまうため）
//  (C) 複数語 AND、(D) 経路（FTS / instr / 表なし）、(E) 関連度の段、(F) search_text の状態遷移（暫定 → refresh）、(G) 回帰
// フィクスチャの search_text は全て「埋め直し済み（refresh 後）」の状態に揃える。暫定状態は (F) で別 DB で作る。
// ケース番号の欠番: 38 は完全一致 100/101 件境界（RELEVANCE_MAX）のかな版で、英字の境界テスト
//   （tests/search-relevance.test.mjs の「完全一致ちょうど RELEVANCE_MAX 件 / +1 件」）で代替して省略。
//   44 は全角数字の NFKC のリテラル固定で、(A) の末尾に置く（番号は追加順）。全角英字・英字大小の維持は
//   既存の行列テスト（tests/search-fts.test.mjs の terms 行列の「全角英字（NFKC）」= ＰＲＯＧＲＡＭ・
//   「英語・大小無視」= apple 等のケース）でカバー済み。
//   47 は再レビュー（2巡目）の指摘で追加した (F) のケースのため、(F) の末尾に置く（番号は追加順）。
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
// refresh-search-text と同じ埋め直し（タグ込みで searchText を作り直す）
const refresh = (db, id) => {
  const r = db.prepare('SELECT * FROM sites WHERE id = ?').get(id);
  r.tags = db.prepare('SELECT label_ja, label_en FROM site_tags WHERE site_id = ? ORDER BY label_ja').all(id);
  db.prepare('UPDATE sites SET search_text = ? WHERE id = ?').run(searchText(r), id);
};

// ---- 共通フィクスチャ（refresh 済み） ----
const db = mkDb(), d = wrap(db);
const leafIds = db.prepare(`SELECT id FROM categories c WHERE NOT EXISTS (SELECT 1 FROM categories k WHERE k.parent_id = c.id) ORDER BY id`).all().map(r => r.id);
const BIG = leafIds[0], SMALL = leafIds[1];
const insS = db.prepare('INSERT INTO sites (id,url,name,name_ja,name_en,description_ja,description_en,registered_at,country_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
const insC = db.prepare('INSERT INTO site_categories (site_id,category_id) VALUES (?,?)'), insT = db.prepare('INSERT INTO site_tags (site_id,label_ja,label_en) VALUES (?,?,?)');
const SITES = [];
const add = (id, name, { ja = null, en = null, desc = 'せつめい', descEn = null, reg = '2026-01-01T00:00:00Z', cc = 'JP', cat = null, tags = [], url = null } = {}) => {
  SITES.push({ id, tags });
  const u = url ?? `https://${id}.example/`;
  insS.run(id, u, name, ja, en, desc, descEn, reg, cc, 0, searchText({ name, name_ja: ja, name_en: en, description_ja: desc, description_en: descEn, url: u }));
  if (cat) insC.run(id, cat);
  for (const t of tags) insT.run(id, t.label_ja, t.label_en);
};
db.exec('BEGIN');
add('nm-hira', 'りんごや', { desc: 'あおもりの店', reg: '2020-01-01T00:00:00Z' }); // 名前がひらがな。完全一致の段の対象（古い日付）
add('cp-ringo', 'アオモリ堂', { desc: 'りんごやの紹介', reg: '2026-06-01T00:00:00Z' }); // 部分一致だけの新しい競合
add('nm-kata', 'ミカンヤ', { desc: 'えひめの店', reg: '2020-02-01T00:00:00Z' }); // 名前がカタカナ
add('cp-mikan', 'エヒメ堂', { desc: 'みかんやの紹介', reg: '2026-06-02T00:00:00Z' });
add('cp-mikan2', 'エヒメ二号', { desc: 'ミカンヤの紹介', reg: '2026-06-03T00:00:00Z' });
add('cp-mikan3', 'エヒメ三号', { desc: 'みかんやの紹介', reg: '2026-06-04T00:00:00Z' });
add('nj-hira', 'エヌジェー', { ja: 'ぶどうや', desc: 'やまなしの店' });
add('nj-kata', 'エヌジェーカタ', { ja: 'モモヤ', desc: 'おかやまの店' });
add('nj-en', 'エヌイー', { en: 'モモハウス', desc: 'せつめい' });
add('desc-hira', 'デスク', { desc: 'いちごのせつめい', descEn: 'plain' });
add('desc-kata', 'デスクカタ', { desc: 'せつめい', descEn: 'ストロベリーの店' });
add('tag-hira', 'タグヒラ', { tags: [{ label_ja: 'かきタグ', label_en: 'Kaki' }] });
add('tag-kata', 'タグカタ', { tags: [{ label_ja: 'パインタグ', label_en: 'Pine' }] });
add('url-hira', 'ユーアールエルヒラ', { url: 'https://ぶどうえん.example/' }); // URL（ドメイン）がひらがな。検索語は URL にだけ現れる
add('url-kata', 'ユーアールエルカタ', { url: 'https://パイナップル.example/' }); // URL（ドメイン）がカタカナ。検索語は URL にだけ現れる
add('mix-word', 'まぜごはん', { desc: 'りんごジュースの店' }); // ひらがな+カタカナの混在語を含む紹介文
add('iwiwo', 'イヰヲ', { desc: 'ゐゑをの店' });
add('and-both', 'アンドリョウホウ', { desc: 'りんご と ジュース の店' });
add('and-one', 'アンドカタホウ', { desc: 'りんごだけの店' });
add('cf-hit', 'さくらんぼ堂', { tags: [{ label_ja: 'やまがたタグ', label_en: 'Yamagata' }] });
add('cf-miss', 'さくらんぼ屋', {});
add('cb-hit', 'コンボヒット', { desc: 'ぶどうの店', cat: BIG, tags: [{ label_ja: 'コンボタグ', label_en: 'Combo' }] });
add('cb-notag', 'コンボナシ', { desc: 'ぶどうの店', cat: BIG });
add('cb-us', 'コンボユーエス', { desc: 'ぶどうの店', cc: 'US', cat: BIG, tags: [{ label_ja: 'コンボタグ', label_en: 'Combo' }] });
add('cb-cat', 'コンボキャット', { desc: 'ぶどうの店', cat: SMALL, tags: [{ label_ja: 'コンボタグ', label_en: 'Combo' }] });
add('oa1', 'オアヒット', { desc: 'りんごの店', descEn: 'or みかん' });
add('oa2', 'オアミス', { desc: 'りんご みかんの店', descEn: 'plain' });
add('pfx-kata', 'サクラヤ', { reg: '2020-03-01T00:00:00Z' }); // カタカナ名（前方一致の段に入る）
add('pfx-other', 'ソメイヨシノ', { desc: 'さくらの名所', reg: '2026-06-05T00:00:00Z' }); // 部分一致だけの新しい競合
add('pfx-hira', 'はなや', { reg: '2020-04-01T00:00:00Z' }); // ひらがな名（前方一致の段には入らない = 制限の固定）
add('pfx-hira-other', 'ミセハナ', { desc: 'はなの店', reg: '2026-06-06T00:00:00Z' });
add('mix-name', 'りんごジュース店', { reg: '2020-05-01T00:00:00Z' }); // かな混在名（完全一致の段に入らない = 仕様として固定）
add('mix-cp', 'アオモリジュース', { desc: 'りんごジュース店の紹介', reg: '2026-06-07T00:00:00Z' });
add('len-a', 'レンナ', { desc: 'みかんジュースの店' });
add('len-b', 'レンビ', { desc: 'みかんの店' });
add('len-c', 'レンシ', { desc: 'ジュースの店' });
add('kanji', '金沢市役所', { desc: 'せつめい' });
add('trunc-a', 'トルンカ', { desc: 'ア'.repeat(99) + ' ミカン' });
add('trunc-b', 'トルンキ', { desc: 'ア'.repeat(99) + 'ノ店' });
for (let i = 0; i < 5; i++) add('cur-' + i, 'カーソル' + i, { desc: `りんごカーソル${i}の店`, reg: `2026-02-0${i + 1}T00:00:00Z` });
db.exec('COMMIT');
// タグ INSERT のトリガが search_text を暫定値（lower のみ）へ作り直すので、全サイトを埋め直し済みの状態に揃える
for (const s of SITES) refresh(db, s.id);

const ids = async o => (await querySites(d, { ...o, limit: 100 })).items.map(i => i.id);
const qids = async raw => ids({ q: cleanQuery(raw) });
const pagesOf = async (o, limit) => {
  const out = []; let cur = null, first;
  for (let g = 0; g < 50; g++) { const r = await querySites(d, { ...o, limit, cursor: cur ? decodeCursor(cur) : null }); if (g === 0) first = r; out.push(...r.items.map(i => i.id)); cur = r.next_cursor; if (!cur) break; }
  return { ids: out, first };
};

// ---- A. normalizeSearch 単体（リテラル期待値） ----
test('ケース1 normalizeSearch: 畳み込み範囲の境界（ぁ→ァ・あ→ア・ゕ→ヵ・ゖ→ヶ）', () => {
  assert.equal(normalizeSearch('ぁあゕゖ'), 'ァアヵヶ');
});
test('ケース2 normalizeSearch: 範囲外の繰返し記号 ゝゞ は変換されず、ヽヾ と同一視されない', () => {
  assert.equal(normalizeSearch('ゝゞ'), 'ゝゞ');
  assert.equal(normalizeSearch('ヽヾ'), 'ヽヾ');
  assert.notEqual(normalizeSearch('ゝ'), normalizeSearch('ヽ'));
});
test('ケース3 normalizeSearch: ゔ は ヴ になる（ゔぁ → ヴァ）', () => {
  assert.equal(normalizeSearch('ゔ'), 'ヴ');
  assert.equal(normalizeSearch('ゔぁ'), 'ヴァ');
});
test('ケース4 normalizeSearch: 長音符 ー はそのまま（ひらがな/カタカナ共通なので元から同一視される）', () => {
  assert.equal(normalizeSearch('らーめん'), 'ラーメン');
  assert.equal(normalizeSearch('ー'), 'ー');
});
test('ケース5 normalizeSearch: 濁点・半濁点は落とさない（が と か は別の語）', () => {
  assert.equal(normalizeSearch('がくせい'), 'ガクセイ');
  assert.notEqual(normalizeSearch('が'), normalizeSearch('か'));
  assert.equal(normalizeSearch('ぱ'), 'パ');
});
test('ケース6 normalizeSearch: 小書きかなも畳む（ゃゅょっゎ → ャュョッヮ）', () => {
  assert.equal(normalizeSearch('ゃゅょっゎ'), 'ャュョッヮ');
});
test('ケース7 normalizeSearch: 分解形（か + 結合濁点）は NFKC 合成で ガ になる', () => {
  assert.equal(normalizeSearch('か\u3099'), 'ガ');
  assert.equal(normalizeSearch('は\u309a'), 'パ');
});
test('ケース8 normalizeSearch: 半角カナ由来は NFKC でカタカナになり、ひらがな入力と同一視される', () => {
  assert.equal(normalizeSearch('ﾘﾝｺﾞ'), 'リンゴ');
  assert.equal(normalizeSearch('ﾊﾟ'), 'パ');
});
test('ケース9 normalizeSearch: 冪等（2 回かけても同じ結果）', () => {
  const once = normalizeSearch('まぜごはんＡＢＣゔぁ');
  assert.equal(once, 'マゼゴハンabcヴァ');
  assert.equal(normalizeSearch(once), once);
});
test('ケース10 normalizeSearch: null・undefined・空文字は空文字', () => {
  assert.equal(normalizeSearch(null), '');
  assert.equal(normalizeSearch(undefined), '');
  assert.equal(normalizeSearch(''), '');
});
test('ケース11 normalizeSearch: ゐゑを は ヰヱヲ になる', () => {
  assert.equal(normalizeSearch('ゐゑを'), 'ヰヱヲ');
});
test('ケース12 normalizeSearch: ゟ（U+309F）は NFKC で「より」に展開され ヨリ になる（既存の NFKC の振る舞いを固定）', () => {
  assert.equal(normalizeSearch('ゟ'), 'ヨリ');
});
test('ケース44 normalizeSearch: 全角数字は NFKC で半角数字になる（１２３ → 123）', () => {
  assert.equal(normalizeSearch('１２３'), '123');
  assert.equal(normalizeSearch('１２３４５６７８９０'), '1234567890');
});

// ---- B. 部分一致の双方向（フィールド別。対象の語はそのフィールドにだけ現れる） ----
test('ケース13 部分一致: 名前 — ひらがな名はカタカナ入力で、カタカナ名はひらがな入力で当たる', async () => {
  assert.ok((await qids('リンゴ')).includes('nm-hira'), 'ひらがな名 × カタカナ入力');
  assert.ok((await qids('りんご')).includes('nm-hira'), 'ひらがな名 × ひらがな入力');
  assert.ok((await qids('みかん')).includes('nm-kata'), 'カタカナ名 × ひらがな入力');
  assert.ok((await qids('ミカン')).includes('nm-kata'), 'カタカナ名 × カタカナ入力');
});
test('ケース14 部分一致: name_ja / name_en — ひらがなの name_ja はカタカナ入力で、カタカナの name_ja・name_en はひらがな入力で当たる', async () => {
  assert.ok((await qids('ブドウ')).includes('nj-hira'), 'name_ja ひらがな × カタカナ入力');
  assert.ok((await qids('もも')).includes('nj-kata'), 'name_ja カタカナ × ひらがな入力');
  assert.ok((await qids('ももはうす')).includes('nj-en'), 'name_en カタカナ × ひらがな入力');
});
test('ケース15 部分一致: 紹介文 — ひらがなの紹介文はカタカナ入力で、カタカナの紹介文（英字側）はひらがな入力で当たる', async () => {
  assert.ok((await qids('イチゴ')).includes('desc-hira'), 'description_ja ひらがな × カタカナ入力');
  assert.ok((await qids('すとろべりー')).includes('desc-kata'), 'description_en カタカナ × ひらがな入力');
});
test('ケース16 部分一致: タグ — ひらがなのタグ名はカタカナ入力で、カタカナのタグ名はひらがな入力で当たる（search_text 経由）', async () => {
  assert.ok((await qids('カキ')).includes('tag-hira'), 'タグ ひらがな × カタカナ入力');
  assert.ok((await qids('ぱいん')).includes('tag-kata'), 'タグ カタカナ × ひらがな入力');
});
test('ケース17 部分一致: 混在語（りんごジュース）は全カタカナ入力でも全ひらがな入力でも当たる', async () => {
  assert.ok((await qids('リンゴジュース')).includes('mix-word'), '全カタカナ入力');
  assert.ok((await qids('りんごじゅーす')).includes('mix-word'), '全ひらがな入力');
});
test('ケース18 部分一致: ゐゑを は ヰヱヲ 入力でも ゐゑを 入力でも当たる', async () => {
  assert.ok((await qids('ヰヱヲ')).includes('iwiwo'), 'カタカナ入力');
  assert.ok((await qids('ゐゑを')).includes('iwiwo'), 'ひらがな入力');
});
test('ケース19 部分一致: URL フィールド — ひらがな URL はカタカナ入力で当たる（search_text 経由）', async () => {
  assert.ok((await qids('ブドウエン')).includes('url-hira'), 'URL ひらがな × カタカナ入力');
  assert.ok((await qids('ぶどうえん')).includes('url-hira'), 'URL ひらがな × ひらがな入力');
});
test('ケース20 部分一致: URL フィールド — カタカナ URL はひらがな入力で当たる（search_text 経由）', async () => {
  assert.ok((await qids('ぱいなっぷる')).includes('url-kata'), 'URL カタカナ × ひらがな入力');
  assert.ok((await qids('パイナップル')).includes('url-kata'), 'URL カタカナ × カタカナ入力');
});

// ---- C. 複数語 AND ----
test('ケース21 複数語 AND: かな異形の 2 語は両方含むサイトだけに当たる（片方だけのサイトは外れる）', async () => {
  const got = await qids('リンゴ じゅーす');
  assert.ok(got.includes('mix-word') && got.includes('and-both'), '両語を含むサイト');
  assert.ok(!got.includes('and-one'), '第 1 語だけのサイトは外れる');
});
test('ケース22 複数語 AND: 同じ語をひらがなとカタカナで重複指定しても、単一語と同じ集合', async () => {
  const single = (await qids('りんご')).sort();
  const dup = (await qids('りんご リンゴ')).sort();
  assert.deepEqual(dup, single);
});
test('ケース23 複数語 AND: フィールド跨ぎ（名前の語 + タグの語）でも AND になる', async () => {
  assert.deepEqual(await qids('サクランボ やまがた'), ['cf-hit']);
});
test('ケース24 複数語・絞り込み併用: かな異形クエリ × tag × category × scope は全条件 AND で、total は二重にならない', async () => {
  for (const raw of ['ぶどう', 'ブドウ']) {
    const r = await querySites(d, { q: cleanQuery(raw), tags: ['コンボタグ'], category: BIG, cc: 'JP', limit: 100 });
    assert.deepEqual(r.items.map(i => i.id), ['cb-hit'], raw);
    assert.equal(r.total, 1, `${raw}: loose（両形候補）でも total は二重にならない`);
  }
  // どれか 1 条件でも欠けるサイトは外れる（上のフィクスチャで担保: cb-notag=タグなし / cb-us=範囲違い / cb-cat=カテゴリ違い）
  // tag パラメータ自体は正規化されない（従来仕様）: ひらがなで書いたタグ名は一致しない
  assert.deepEqual(await ids({ tags: ['こんぼたぐ'] }), []);
});
test('ケース25 cleanQuery の 100 コードポイント切り捨て: 99/100/101 の境界と、切り捨てられた第 2 語は AND に効かない', async () => {
  assert.equal([...cleanQuery('あ'.repeat(99))].length, 99);
  assert.equal([...cleanQuery('あ'.repeat(100))].length, 100);
  assert.equal([...cleanQuery('あ'.repeat(101))].length, 100);
  // 第 2 語（みかん）が 101 文字目以降にあると切り捨てられ、第 1 語だけの検索になる（第 1 語だけを含むサイトも当たる）
  const got = await qids('あ'.repeat(99) + ' みかん');
  assert.ok(got.includes('trunc-a') && got.includes('trunc-b'), '第 2 語が落ちたので trunc-b（第 1 語のみ）も当たる');
  assert.deepEqual(got.sort(), (await qids('あ'.repeat(99))).sort(), '第 1 語だけの検索と同じ集合');
});

// ---- D. 経路 ----
const mkFtsDb = () => {
  const db2 = mkDb(), d2 = wrap(db2);
  const ins = db2.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at,search_text) VALUES (?,?,?,?,?,?)');
  ins.run('f1', 'https://f1.example/', 'りんごや', 'せつめい', '2026-01-01T00:00:00Z', searchText({ name: 'りんごや', description_ja: 'せつめい', url: 'https://f1.example/' }));
  ins.run('f2', 'https://f2.example/', 'ミカンヤ', 'せつめい', '2026-01-02T00:00:00Z', searchText({ name: 'ミカンヤ', description_ja: 'せつめい', url: 'https://f2.example/' }));
  buildFts(db2);
  return { db2, d2 };
};
test('ケース26 経路: FTS 構築済み（ready=1）でも未構築（ready=0）でも、異形かな語の結果は同じ', async () => {
  const { db2, d2 } = mkFtsDb();
  for (const ready of [1, 0]) {
    setReady(db2, ready);
    assert.deepEqual((await querySites(d2, { q: cleanQuery('リンゴヤ') })).items.map(i => i.id), ['f1'], `ready=${ready} カタカナ入力 × ひらがな名`);
    assert.deepEqual((await querySites(d2, { q: cleanQuery('みかんや') })).items.map(i => i.id), ['f2'], `ready=${ready} ひらがな入力 × カタカナ名`);
  }
  setReady(db2, 1);
});
test('ケース27 経路: 語長の境界（2 文字 = instr のみ / 3 文字 = FTS）でも異形一致する', async () => {
  const { d2 } = mkFtsDb();
  assert.equal((await planQuery(d2, { q: cleanQuery('りん') })).qMode, 'instr', '2 文字は instr');
  assert.equal((await planQuery(d2, { q: cleanQuery('りんご') })).qMode, 'fts', '3 文字は FTS');
  assert.deepEqual((await querySites(d2, { q: cleanQuery('りん') })).items.map(i => i.id), ['f1'], '2 文字・異形');
  assert.deepEqual((await querySites(d2, { q: cleanQuery('リンゴ') })).items.map(i => i.id), ['f1'], '3 文字・異形');
});
test('ケース28 経路: 短語 + 長語の混在でも total は正確（短語は instr、長語は FTS 対象でも結果は同じ）', async () => {
  for (const raw of ['み ジュース', 'みかん ジュース']) {
    const r = await querySites(d, { q: cleanQuery(raw), limit: 100 });
    assert.deepEqual(r.items.map(i => i.id), ['len-a'], raw);
    assert.equal(r.total, 1, `${raw}: total`);
    assert.equal(r.total_capped, false, raw);
  }
});
test('ケース29 経路: かな語 + 演算子様の語（OR）は演算子でなく通常の語として AND で当たる', async () => {
  // 'りんご OR みかん' の OR は小文字化されて通常の検索語 'or' になる。'or' を含まない oa2 は外れる
  assert.deepEqual(await qids('りんご OR みかん'), ['oa1']);
});
test('ケース30 経路: 索引の表が無い（ロールバック後）フォールバックでも、かな異形が一致する', async () => {
  const db2 = mkDb(), d2 = wrap(db2);
  db2.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at,search_text) VALUES (?,?,?,?,?,?)')
    .run('x1', 'https://x1.example/', 'りんごや', 'せつめい', '2026-01-01T00:00:00Z', searchText({ name: 'りんごや', description_ja: 'せつめい', url: 'https://x1.example/' }));
  assert.deepEqual((await querySites(d2, { q: cleanQuery('リンゴ') })).items.map(i => i.id), ['x1'], '未構築（ready=0）');
  db2.exec('DROP TRIGGER sites_fts_ai; DROP TRIGGER sites_fts_ad; DROP TRIGGER sites_fts_au; DROP TABLE sites_fts; DROP TABLE fts_state;');
  assert.deepEqual((await querySites(d2, { q: cleanQuery('リンゴ') })).items.map(i => i.id), ['x1'], 'DROP 後（ロールバック）');
});

// ---- E. 関連度 ----
test('ケース31 関連度: 完全一致は名前の形 × 入力形の全 4 通りで段に入る（古い日付でも先頭）', async () => {
  for (const raw of ['りんごや', 'リンゴヤ']) assert.equal((await qids(raw))[0], 'nm-hira', `ひらがな名 × ${raw}`);
  for (const raw of ['みかんや', 'ミカンヤ']) assert.equal((await qids(raw))[0], 'nm-kata', `カタカナ名 × ${raw}`);
});
test('ケース32 関連度: 完全一致の段があっても全ページ連結に重複はなく、総件数は部分一致の件数と変わらない', async () => {
  const { ids: got, first } = await pagesOf({ q: cleanQuery('ミカンヤ') }, 2);
  assert.equal(got[0], 'nm-kata', '完全一致の段が先頭');
  assert.deepEqual([...got].sort(), ['cp-mikan', 'cp-mikan2', 'cp-mikan3', 'nm-kata']);
  assert.equal(new Set(got).size, got.length, '重複なし');
  assert.equal(first.total, 4, 'loose（両形候補）でも total は部分一致の件数のまま');
  assert.equal(first.total_capped, false);
});
test('ケース33 関連度: 前方一致の制限の固定 — ひらがな名は前方一致の段に入らず、「その他」に今の並びで出る', async () => {
  const plan = await planQuery(d, { q: cleanQuery('はな') });
  assert.equal(plan.prefixT, 0, 'ひらがな表記の鍵はカタカナ形の前方一致では引けない');
  assert.equal(plan.relevance, false, '段そのものができない');
  const got = await qids('はな');
  assert.ok(got.includes('pfx-hira'), '部分一致の「その他」には出る');
  assert.ok(got.indexOf('pfx-hira-other') < got.indexOf('pfx-hira'), '段に入らないので、新しい部分一致サイトの後ろ（今の並び）');
});
test('ケース34 関連度: カタカナ名の前方一致は従来どおり段に入る（古い日付でも部分一致だけの新しいサイトより先）', async () => {
  const plan = await planQuery(d, { q: cleanQuery('さく') });
  assert.ok(plan.prefixT > 0, '前方一致の段ができる');
  const got = await qids('さく');
  assert.equal(got[0], 'pfx-kata');
  assert.ok(got.indexOf('pfx-kata') < got.indexOf('pfx-other'));
});
test('ケース35 関連度: かな混在名は完全一致の段に入らない（仕様として固定。前方一致の制限と同じ扱い）', async () => {
  const plan = await planQuery(d, { q: cleanQuery('りんごジュース店') });
  assert.equal(plan.relevance, false, '混在名の鍵は両形候補のどちらとも等値で一致しない');
  const got = await qids('りんごジュース店');
  assert.deepEqual(got, ['mix-cp', 'mix-name'], '段に入らないので今の並び（新しい部分一致サイトが先）。部分一致では出る');
});
test('ケース36 関連度: かな語の検索でも 1 リクエストの D1 の文の数は上限付き（先頭ページ・段の途中のページ）', async () => {
  const count = async o => { let n = 0; const dd = { prepare: sql => { n++; return d.prepare(sql); } }; await querySites(dd, o); return n; };
  assert.ok(await count({ q: cleanQuery('りんごや'), limit: 1 }) <= 12, '先頭ページ');
  const p1 = await querySites(d, { q: cleanQuery('ミカンヤ'), limit: 1 });
  assert.ok(await count({ q: cleanQuery('ミカンヤ'), limit: 1, cursor: decodeCursor(p1.next_cursor) }) <= 12, '段の途中のページ');
});
test('ケース37 relevanceKeys 単体: かな語はカタカナ形 + ひらがな形の 2 候補、かな無しは従来どおり、URL 形 + かなで最大 4 候補（重複排除）', () => {
  assert.deepEqual(relevanceKeys('リンゴ'), ['リンゴ', 'りんご'], 'かな語は 2 候補');
  assert.deepEqual(relevanceKeys('x.com'), ['x.com'], 'かな無しは従来どおり 1 候補');
  assert.deepEqual(relevanceKeys('github'), ['github']);
  assert.deepEqual(relevanceKeys('https://リンゴ.example/'), ['https://リンゴ.example/', 'https://りんご.example/', 'リンゴ.example', 'りんご.example'], 'URL 形 + かな = 最大 4 候補');
  assert.deepEqual(relevanceKeys('ヶ'), ['ヶ', 'ゖ'], 'toHiragana の範囲の上限 U+30F6 は変換される');
  assert.deepEqual(relevanceKeys('ヷ'), ['ヷ'], 'U+30F7（ヷ）は toHiragana の範囲外で変換されない');
  assert.deepEqual(relevanceKeys('ー'), ['ー'], '長音符は両形とも同じなので 1 候補');
});

// ---- F. 状態遷移・refresh ----
const mkProvDb = () => {
  const db2 = mkDb(), d2 = wrap(db2);
  // search_text 未指定で INSERT すると、トリガが暫定値（lower のみ）を作る
  db2.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at) VALUES (?,?,?,?,?)').run('p1', 'https://p1.example/', 'りんごの店', 'りんごの紹介', '2026-01-01T00:00:00Z');
  db2.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at) VALUES (?,?,?,?,?)').run('p2', 'https://p2.example/', 'リンゴの店', 'リンゴの紹介', '2026-01-02T00:00:00Z');
  return { db2, d2 };
};
const qidsIn = (d2) => async raw => (await querySites(d2, { q: cleanQuery(raw), limit: 100 })).items.map(i => i.id);
test('ケース39 状態遷移: 暫定 search_text（lower のみ）では、ひらがな表記の対象は入力形によらず不一致、カタカナ表記の対象は一致（非対称の固定）', async () => {
  const { d2 } = mkProvDb(), q = qidsIn(d2);
  assert.deepEqual(await q('りんご'), ['p2'], 'ひらがな入力: ひらがな表記の p1 は当たらず、カタカナ表記の p2 だけ');
  assert.deepEqual(await q('リンゴ'), ['p2'], 'カタカナ入力でも同じ（検索語側だけカタカナ化されるため）');
});
test('ケース40 状態遷移: refresh（埋め直し）後はひらがな表記の対象も双方向に一致する', async () => {
  const { db2, d2 } = mkProvDb(), q = qidsIn(d2);
  refresh(db2, 'p1');
  assert.deepEqual((await q('りんご')).sort(), ['p1', 'p2']);
  assert.deepEqual((await q('リンゴ')).sort(), ['p1', 'p2']);
});
test('ケース41 状態遷移: タグ追加で search_text が暫定値へ逆戻りすると、かなは再び合わなくなり、再 refresh で復帰する', async () => {
  const { db2, d2 } = mkProvDb(), q = qidsIn(d2);
  refresh(db2, 'p1');
  assert.ok((await q('りんご')).includes('p1'), 'refresh 後は当たる');
  db2.prepare('INSERT INTO site_tags (site_id,label_ja,label_en) VALUES (?,?,?)').run('p1', 'タグ', 'Tag'); // タグ INSERT のトリガが暫定値で作り直す
  assert.ok(!(await q('りんご')).includes('p1'), '暫定値へ逆戻りすると、かなは埋め直しまで合わない');
  refresh(db2, 'p1');
  assert.ok((await q('りんご')).includes('p1'), '再 refresh で復帰');
  assert.ok((await q('タグ')).includes('p1'), 'タグの語でも当たる');
});
test('ケース42 changedRows: 埋め直し対象になるのは、ひらがなを含む行（暫定値）と未設定の行だけ（カタカナのみ・埋め直し済みは対象外）', () => {
  const mk = (id, name, st) => ({ id, name, name_ja: null, name_en: null, description_ja: 'せつめい', description_en: null, url: `https://${id}.example/`, tags: [], search_text: st });
  const prov = mk('h', 'りんごや', 'りんごや せつめい  https://h.example/'); // 暫定値（lower のみ。かなは元の形）
  const kata = mk('k', 'ミカンヤ', null); kata.search_text = searchText(kata); // カタカナのみは暫定値 = 埋め直し後
  const done = mk('r', 'りんごや', null); done.search_text = searchText(done); // ひらがなでも埋め直し済みなら対象外
  const unset = mk('n', 'ミカンヤ', null); // search_text 未設定
  assert.deepEqual(changedRows([prov, kata, done, unset]).map(r => r.id), ['h', 'n']);
});
test('ケース43 状態遷移: FTS 構築済みの状態で refresh した後も、索引の経路で異形かな語が一致する', async () => {
  const db2 = mkDb(), d2 = wrap(db2);
  buildFts(db2); // 空の索引を ready = 1 にしてから暫定値のサイトを登録する
  // 紹介文のかなで引く（名前の完全一致の段は鍵側が元の形で残るので、暫定値でも段に入ってしまう。ここでは部分一致 = 索引の経路だけを見る）
  db2.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at) VALUES (?,?,?,?,?)').run('g1', 'https://g1.example/', 'ジーワン', 'りんごの紹介', '2026-01-01T00:00:00Z');
  assert.deepEqual((await querySites(d2, { q: cleanQuery('りんごの') })).items.map(i => i.id), [], '暫定値の間は索引の経路でも当たらない');
  refresh(db2, 'g1');
  assert.equal((await planQuery(d2, { q: cleanQuery('りんごの') })).qMode, 'fts', '索引の経路');
  assert.deepEqual((await querySites(d2, { q: cleanQuery('りんごの') })).items.map(i => i.id), ['g1'], 'refresh 後は索引の経路で当たる');
});

test('ケース47 状態遷移: 暫定 search_text でも、ひらがな名のサイトはかな検索で完全一致の段に入り、部分一致に入らなくても total は 1 件で合う', async () => {
  const db2 = mkDb(), d2 = wrap(db2);
  // search_text 未指定で INSERT すると、トリガが暫定値（lower のみ）を作る（mkProvDb と同じ作り方）。名前はひらがな表記そのもの
  db2.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at) VALUES (?,?,?,?,?)').run('pv1', 'https://pv1.example/', 'りんごや', 'あおもりの店', '2026-01-01T00:00:00Z');
  const st = db2.prepare('SELECT search_text FROM sites WHERE id = ?').get('pv1').search_text;
  assert.ok(st.includes('りんごや') && !st.includes('リンゴヤ'), '前提: search_text は暫定値でひらがなのまま（カタカナ化されていない）');
  assert.equal(db2.prepare('SELECT COUNT(*) AS n FROM sites WHERE instr(search_text, ?) > 0').get('リンゴヤ').n, 0, '前提: カタカナ化された検索語では部分一致に入らない');
  for (const raw of ['りんごや', 'リンゴヤ']) {
    const r = await querySites(d2, { q: cleanQuery(raw), limit: 100 });
    assert.deepEqual(r.items.map(i => i.id), ['pv1'], `${raw}: 鍵は原文（ひらがな形）で生成され relevanceKeys の両形候補が当たるので、完全一致の段に重複なく出る`);
    assert.equal(r.total, 1, `${raw}: 部分一致に入らない分が outsideHits で足し込まれ、total は 1 件で合う`);
    assert.equal(r.total_capped, false, raw);
  }
});

// ---- G. 回帰 ----
test('ケース45 回帰: かな変換は英数字・漢字を巻き込まない（正規化と検索の両方）', async () => {
  assert.equal(normalizeSearch('abcXYZ019'), 'abcxyz019');
  assert.equal(normalizeSearch('金沢市役所'), '金沢市役所');
  assert.equal(normalizeSearch('東京スカイツリー'), '東京スカイツリー');
  assert.ok((await qids('金沢市')).includes('kanji'), '漢字の検索は従来どおり当たる');
});
test('ケース46 回帰: かな語でもカーソルで全ページをたどれる（重複・欠落なし、参照実装の並びと一致）', async () => {
  const q = cleanQuery('りんごカーソル');
  const want = db.prepare(`SELECT s.id FROM sites s WHERE instr(s.search_text, ?) > 0 ${siteOrder()}`).all(q).map(r => r.id);
  assert.equal(want.length, 5);
  const { ids: got } = await pagesOf({ q }, 2);
  assert.deepEqual(got, want);
  assert.equal(new Set(got).size, got.length);
});
