import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { querySites, planQuery, decodeCursor, cleanQuery, splitQuery, searchText, RECENT_CATEGORY, TOTAL_CAP } from '../src/sites.js';
import { SQL, chunkRanges } from '../scripts/build-search-fts.mjs';

// 除外検索（#349）: 語の先頭の `-` を付けた語を含むサイトを除く。
//  (1) 分割の規則（splitQuery / cleanQuery）: 先頭の `-` だけが記号・`-` だけの語は捨てる・`--猫` は先頭 1 つだけ剥がして `-猫` を除外語にする・全角マイナスは NFKC で効く
//  (2) instr 経路・FTS 経路で結果と total が一致し、参照（素の SQL）と一致する
//  (3) 関連度（#301）の段に除外語は入らず、段の中でも除外が効く
//  (4) 除外だけの検索は「絞り込み内の全件 − 除外分」で、段なし・通常の並び
//  (5) 除外があるとき総件数の上限付きショートカット（qOver）で件数がずれない
//  ※ #348（同義・読み展開）以降、このフィクスチャの語（ネコ・犬・cat.example のドメイン鍵）は辞書と重なる。
//     除外の同義展開と、関連度の候補への同義形の追加で変わった期待値には、その旨を各テストに注記してある。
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
  // 並び: 完全一致の段 → その他（新しい順）。#348 以降は「ネコ」の候補に同義形「cat」が入るが、
  // 完全一致の段の中では字面の候補が同義の候補より前に来る（#348 レビュー指摘）ため、名前が字面どおり「ネコ」の
  // exact（rank 4・字面）が、ドメインの主要部が同義形 cat の cat（cat.example。rank 2・同義だけ）より前に来る。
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
  // 除外語の中のハイフンもリテラル（hyph だけが落ちる。並びは完全一致の段 → 前方一致の段（鍵の短い順）→ その他。
  // #348 以降は cat が同義形の候補で完全一致の段に入るが、字面の候補が同義の候補より前に来るため、
  // 名前が字面どおり「ネコ」の exactdog・exact（新しい順）が同義形 cat の cat より前に来る）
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

// ================= 追加テスト（追1〜追35） =================
// 補助フィクスチャ（追5・12・23・25・26・27・29 で共有。mkDb は migrations の適用が重いので 1 回だけ作る）。
// name_en・description_en・region_code・カテゴリまで入れられる。語・タグ・区画はテストごとに重ならない値にしてある。
// search_text はタグのトリガで暫定値に戻るので、既存フィクスチャと同じく最後に埋め直してから FTS を構築する。
// ※ 追29 がこの DB の site_search_keys を DROP するので、段を使う補助テストはすべて追29 より前に置く。
const auxDb = mkDb(), auxD = wrap(auxDb);
const auxLeafIds = auxDb.prepare(`SELECT id FROM categories c WHERE NOT EXISTS (SELECT 1 FROM categories k WHERE k.parent_id = c.id) ORDER BY id`).all().map(r => r.id);
const AUX_BIG = auxLeafIds[0], AUX_SMALL = auxLeafIds[1];
const daysAgo = n => new Date(Date.now() - n * 864e5).toISOString();
const auxRows = [
  // 追5: 正規化（喫茶の店）
  { id: 'gaku', name: '喫茶ガクセイ', desc: '喫茶の店' },
  { id: 'keep5', name: '喫茶キープ', desc: '喫茶の店' },
  // 追12: フィールド別（カフェの店）
  { id: 'urlrow', url: 'https://urlonlyword.example/', name: 'カフェユー', desc: 'カフェの店' },
  { id: 'enrow', name: 'カフェイー', desc: 'カフェの店', descEn: 'englishonlyword cafe' },
  { id: 'nerow', name: 'カフェエヌ', desc: 'カフェの店', en: 'nameenonlyword' },
  { id: 'keep12', name: 'カフェキープ', desc: 'カフェの店' },
  { id: 'gaku12', name: 'カフェガクセイ', desc: 'カフェの店' },
  // 追23: loose な段
  { id: 'loose-t', url: 'https://abc.example/', name: 'Abc', desc: '除外対象語のある店', reg: '2020-01-01T00:00:00Z' },
  { id: 'loose-u', url: 'https://www.abc.example/other', name: 'Other', desc: 'www.abc.example の店', reg: '2021-01-01T00:00:00Z' },
  // 追25: カテゴリ併用（大きいカテゴリはフィラー 38 件で母数を稼ぐ）
  { id: 'big-t1', name: 'カテ対象1', desc: 'カテ共通語 除外甲', cats: [AUX_BIG] },
  { id: 'big-t2', name: 'カテ対象2', desc: 'カテ共通語', cats: [AUX_BIG] },
  { id: 'small-t1', name: 'カテ対象3', desc: 'カテ共通語 除外甲', cats: [AUX_SMALL] },
  { id: 'small-t2', name: 'カテ対象4', desc: 'カテ共通語', cats: [AUX_SMALL] },
  ...Array.from({ length: 38 }, (_, i) => ({ id: 'big-f' + i, name: 'フィラー' + i, desc: 'フィラー', cats: [AUX_BIG] })),
  // 追26: region・タグ併用
  { id: 'r1', name: '地域1', desc: '地域タグ語 除外乙', region: 'JP-13' },
  { id: 'r2', name: '地域2', desc: '地域タグ語', region: 'JP-13' },
  { id: 'r3', name: '地域3', desc: '地域タグ語', region: 'JP-27' },
  { id: 't1', name: 'タグ1', desc: '地域タグ語 除外乙', tags: ['稀タグ'] },
  { id: 't2', name: 'タグ2', desc: '地域タグ語', tags: ['稀タグ'] },
  // 追27: recent（登録日は実行時点からの相対）
  { id: 'old27', name: '新着オールド', desc: '新着語', reg: daysAgo(100) },
  { id: 'ex27', name: '新着除外', desc: '新着語 除外丙', reg: daysAgo(1) },
  ...Array.from({ length: 5 }, (_, i) => ({ id: 'new' + i, name: '新着' + i, desc: '新着語', reg: daysAgo(i + 2) })),
  // 追29: site_search_keys を落とす前提の 2 件
  { id: 'k1', name: 'ドロップ語', desc: 'ドロップ語 除外乙', reg: '2020-01-01T00:00:00Z' },
  { id: 'k2', name: 'ベツ', desc: 'ドロップ語の紹介', reg: '2026-01-01T00:00:00Z' },
];
{
  const ins = auxDb.prepare('INSERT INTO sites (id,url,name,name_ja,name_en,description_ja,description_en,registered_at,country_code,region_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  const insC = auxDb.prepare('INSERT INTO site_categories (site_id,category_id) VALUES (?,?)');
  const insT2 = auxDb.prepare('INSERT INTO site_tags (site_id,label_ja,label_en) VALUES (?,?,?)');
  auxDb.exec('BEGIN');
  for (const r of auxRows) {
    const url = r.url ?? `https://${r.id}.example/`;
    ins.run(r.id, url, r.name, r.ja ?? null, r.en ?? null, r.desc ?? '', r.descEn ?? null, r.reg ?? '2026-01-01T00:00:00Z', r.cc ?? 'JP', r.region ?? null, 0,
      searchText({ name: r.name, name_ja: r.ja, name_en: r.en, description_ja: r.desc ?? '', description_en: r.descEn, url }));
    for (const c of r.cats ?? []) insC.run(r.id, c);
    for (const t of r.tags ?? []) insT2.run(r.id, t, t);
  }
  auxDb.exec('COMMIT');
  for (const r of auxRows) {
    const row = auxDb.prepare('SELECT name, name_ja, name_en, description_ja, description_en, url FROM sites WHERE id = ?').get(r.id);
    auxDb.prepare('UPDATE sites SET search_text = ? WHERE id = ?').run(searchText({ ...row, tags: (r.tags ?? []).map(t => ({ label_ja: t, label_en: t })) }), r.id);
  }
  buildFts(auxDb);
}
const qAux = (raw, o = {}) => querySites(auxD, { q: cleanQuery(raw), limit: 100, ...o });
const qAuxIds = async (raw, o = {}) => (await qAux(raw, o)).items.map(i => i.id);

// ---- 分割・正規化 ----
test('追1: splitQuery(null)/splitQuery(\'\')/cleanQuery(全角空白のみ) はクラッシュせず空・null', () => {
  assert.deepEqual(splitQuery(null), { include: [], exclude: [] });
  assert.deepEqual(splitQuery(''), { include: [], exclude: [] });
  assert.equal(cleanQuery('　'), null);
  assert.equal(cleanQuery(''), null);
});

test('追2: ---猫 の除外語は --猫（剥がすのは常に 1 つ）', () => {
  assert.deepEqual(splitQuery('---猫'), { include: [], exclude: ['--猫'] });
  assert.deepEqual(splitQuery(cleanQuery('---猫')), { include: [], exclude: ['--猫'] });
});

test('追3: 区切り混在（全角空白・タブ・改行）で区切った -犬 も除外語になる', () => {
  assert.deepEqual(splitQuery(cleanQuery('猫　-犬\t鳥\n-兎')), { include: ['猫', '鳥'], exclude: ['犬', '兎'] });
});

test('追4: 除外語の英字正規化（-DOG 大文字・全角 -ＤＯＧ）が小文字化・NFKC されて同じ行を落とす', async () => {
  // dog は catdog・dog の URL（…dog.example）にだけ現れる英字。カフェの該当から両方落ちて cat だけが残る
  const want = await qids('カフェ -犬');
  assert.deepEqual(await qids('カフェ -DOG'), want);
  assert.deepEqual(await qids('カフェ -ＤＯＧ'), want);
  assert.deepEqual(want, ['cat']);
});

test('追5: 除外語の半角カナ・分解形（か+結合濁点）が肯定語と同じ正規化で落ちる', async () => {
  const half = '-ｶﾞｸｾｲ'; // 半角カナ + 半角濁点 → NFKC で ガクセイ
  const decomposed = '-か\u3099くせい'; // か + 結合濁点 + ひらがな → ガクセイ
  for (const raw of [`喫茶 ${half}`, `喫茶 ${decomposed}`]) {
    assert.deepEqual(await qAuxIds(raw), ['keep5'], raw);
  }
});

// ---- 同値・矛盾・重複 ----
test('追6: 同一語の肯定＋除外 猫 -猫 は 0 件・total=0・capped=false・next_cursor=null', async () => {
  const r = await q('猫 -猫');
  assert.deepEqual(r.items, []);
  assert.equal(r.total, 0);
  assert.equal(r.total_capped, false);
  assert.equal(r.next_cursor, null);
});

test('追7: 除外語が何にも当たらない場合、結果・並び・total が除外なしと完全一致', async () => {
  const plain = await q('ネコ');
  const withEx = await q('ネコ -存在シナイ語');
  assert.deepEqual(withEx.items.map(i => i.id), plain.items.map(i => i.id));
  assert.equal(withEx.total, plain.total);
  assert.equal(withEx.total_capped, plain.total_capped);
});

test('追8: 複数除外語は全ての除外が AND で効く（ネコ -犬 -well-being）', async () => {
  // -犬 で catdog・exactdog、-well-being で hyph が落ちる。片方だけでは残る行が両方で落ちる
  // （並びは完全一致の段の中で字面の候補が同義の候補より前に来るため、名前が字面どおり「ネコ」の exact が
  //   同義形 cat で段に入る cat より前に来る。#348 レビュー指摘で変更）
  assert.deepEqual(await qids('ネコ -犬 -well-being'), ['exact', 'cat', 'minuscat']);
});

test('追9: 複数肯定語＋除外（肯定 AND が先に絞り、除外がさらに引く）', async () => {
  assert.deepEqual((await qids('ネコ カフェ')).sort(), ['cat', 'catdog'], '肯定 AND の母数');
  assert.deepEqual(await qids('ネコ カフェ -犬'), ['cat']);
});

test('追10: 重複した除外語 -犬 -犬 は 1 つ指定と等価', async () => {
  const one = await q('ネコ -犬'), two = await q('ネコ -犬 -犬');
  assert.deepEqual(two.items.map(i => i.id), one.items.map(i => i.id));
  assert.equal(two.total, one.total);
});

// ---- 対象フィールド ----
test('追11: 除外語がタグ名にだけ現れる行（-動物）が落ちる', async () => {
  // cat・catdog の名前・紹介文に「動物」は無く、タグにだけある。カフェの該当から両方が落ち dog だけ残る
  assert.deepEqual(await qids('カフェ -動物'), ['dog']);
});

test('追12: 除外語が URL・英語紹介文・name_en にだけ現れる行が落ちる', async () => {
  const all = (await qAuxIds('カフェ')).sort();
  assert.deepEqual(all, ['enrow', 'gaku12', 'keep12', 'nerow', 'urlrow'], '母数');
  assert.ok(!(await qAuxIds('カフェ -urlonlyword')).includes('urlrow'), 'URL にだけ現れる語');
  assert.ok(!(await qAuxIds('カフェ -englishonlyword')).includes('enrow'), '英語紹介文にだけ現れる語');
  assert.ok(!(await qAuxIds('カフェ -nameenonlyword')).includes('nerow'), 'name_en にだけ現れる語');
  for (const raw of ['カフェ -urlonlyword', 'カフェ -englishonlyword', 'カフェ -nameenonlyword']) {
    assert.equal((await qAux(raw)).total, 4, raw);
  }
});

// ---- 経路・境界（小さいもの） ----
test('追13: 肯定 2 文字＋除外 3 文字以上 → 計画は instr（qMode）、結果は除外込みで正しい', async () => {
  const plan = await planQuery(d, { q: cleanQuery('ネコ -カフェ') });
  assert.equal(plan.qMode, 'instr', '肯定語が 2 文字では FTS の対象にならない');
  assert.deepEqual(await qids('ネコ -カフェ'), ['exactdog', 'exact', 'minuscat', 'hyph']);
});

test('追14: 除外だけ＋除外語 3 文字以上＋ready=1 でも FTS 経路に入らず instr 参照と一致', async () => {
  const want = ['plain', 'minuscat', 'hyph', 'exactdog', 'exact'];
  for (const ready of [1, 0]) {
    setReady(db, ready);
    assert.equal((await planQuery(d, { q: cleanQuery('-カフェ') })).qMode, 'instr', `ready=${ready}`);
    assert.deepEqual(await qids('-カフェ'), want, `ready=${ready}`);
  }
  setReady(db, 1);
});

// ---- 件数境界用の大きな DB（追15〜追20）。語ごとに母数を変え、除外後の件数を境界に合わせる ----
const dbB = mkDb(), dB = wrap(dbB);
{
  const ins = dbB.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at,country_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?)');
  let g = 0;
  const group = (term, n, exclN, exclWord) => {
    for (let i = 0; i < n; i++) {
      const id = 'g' + (g++), desc = `${term} row ${i}${i < exclN ? ' ' + exclWord : ''}`;
      ins.run(id, `https://${id}.example/`, 'n' + id, desc, '2026-01-01T00:00:00Z', 'JP', 0, searchText({ name: 'n' + id, description_ja: desc, description_en: null, url: `https://${id}.example/` }));
    }
  };
  dbB.exec('BEGIN');
  group('bnd0999', 999, 10, 'xbnd0999');   // 追15: 肯定 999
  group('bnd1000', 1000, 10, 'xbnd1000'); // 追15: 肯定 1000
  group('bnd1001', 1001, 10, 'xbnd1001'); // 追15: 肯定 1001
  group('aft1000', 1010, 10, 'xaft1000'); // 追16: 除外後ちょうど 1000
  group('aft1001', 1011, 10, 'xaft1001'); // 追16: 除外後 1001
  group('prb3000', 3000, 2100, 'xprb3000'); // 追17: 肯定 3000（FTS_EXTRA_PROBE ちょうど）・除外後 900
  group('prb3001', 3001, 2100, 'xprb3001'); // 追17: 肯定 3001・除外後 901
  group('ovrterm', 1001, 0, 'xovrterm');  // 追18: 肯定が上限超え
  { // 追19: 2 つの肯定語の AND が 1500 件・除外後 900 件
    for (let i = 0; i < 1500; i++) {
      const id = 'g' + (g++), desc = `mlt19a mlt19b row ${i}${i < 600 ? ' xmlt19' : ''}`;
      ins.run(id, `https://${id}.example/`, 'n' + id, desc, '2026-01-01T00:00:00Z', 'JP', 0, searchText({ name: 'n' + id, description_ja: desc, description_en: null, url: `https://${id}.example/` }));
    }
  }
  // 追20: 名前が検索語と完全一致するサイトが 100 件 / 101 件の境界。紹介文だけに語を含む新しいサイトを 1 件ずつ足す
  for (const [term, n, exclWord] of [['exact100x', 100, 'xexact100x'], ['exact101x', 101, 'xexact101x']]) {
    for (let i = 0; i < n; i++) {
      const id = 'g' + (g++), desc = `紹介 ${i}${i < 10 ? ' ' + exclWord : ''}`;
      ins.run(id, `https://${id}.example/`, term, desc, '2020-01-01T00:00:00Z', 'JP', 0, searchText({ name: term, description_ja: desc, description_en: null, url: `https://${id}.example/` }));
    }
    const id = 'g' + (g++), desc = `${term} の紹介だけ`;
    ins.run(id, `https://${id}.example/`, 'desc-note-' + term, desc, '2026-06-01T00:00:00Z', 'JP', 0, searchText({ name: 'desc-note-' + term, description_ja: desc, description_en: null, url: `https://${id}.example/` }));
  }
  dbB.exec('COMMIT');
  buildFts(dbB);
}
const qB = (raw, o = {}) => querySites(dB, { q: cleanQuery(raw), limit: 100, ...o });
const planB = (raw, o = {}) => planQuery(dB, { q: cleanQuery(raw), ...o });

test('追15: TOTAL_CAP 境界 — 肯定 999/1000 件は FTS 経路で total 正確、1001 件は instr＋qOver=false で total 正確', async () => {
  for (const [term, excl, after] of [['bnd0999', 'xbnd0999', 989], ['bnd1000', 'xbnd1000', 990]]) {
    const plan = await planB(`${term} -${excl}`);
    assert.equal(plan.qMode, 'fts', `${term}: 肯定が上限以下なら FTS`);
    const r = await qB(`${term} -${excl}`);
    assert.equal(r.total, after, term); assert.equal(r.total_capped, false, term);
  }
  const plan = await planB('bnd1001 -xbnd1001');
  assert.equal(plan.qMode, 'instr', '肯定 1001 件は instr');
  assert.equal(plan.qOver, false, '除外があるので上限付きショートカットは使わない');
  const r = await qB('bnd1001 -xbnd1001');
  assert.equal(r.total, 991); assert.equal(r.total_capped, false);
});

test('追16: 除外後件数 1000/1001 件 — 1000 は正確・capped=false、1001 は total=1000・capped=true', async () => {
  const a = await qB('aft1000 -xaft1000');
  assert.equal(a.total, TOTAL_CAP); assert.equal(a.total_capped, false, '除外後ちょうど 1000 は上限付きにしない');
  const b = await qB('aft1001 -xaft1001');
  assert.equal(b.total, TOTAL_CAP); assert.equal(b.total_capped, true, '除外後 1001 は上限付き');
});

test('追17: FTS_EXTRA_PROBE 境界 — 併用ありで肯定 3000→qCountViaFts=true、3001→false かつ total は通常カウントで正しい', async () => {
  const p1 = await planB('prb3000 -xprb3000', { cc: 'JP' });
  assert.equal(p1.qCountViaFts, true, '肯定 3000 = FTS_EXTRA_PROBE ちょうどは索引で数える');
  assert.equal(p1.qOver, false);
  const r1 = await qB('prb3000 -xprb3000', { cc: 'JP' });
  assert.equal(r1.total, 900); assert.equal(r1.total_capped, false);
  const p2 = await planB('prb3001 -xprb3001', { cc: 'JP' });
  assert.equal(p2.qCountViaFts, false, '肯定 3001 は索引で数えない');
  assert.equal(p2.qOver, false);
  const r2 = await qB('prb3001 -xprb3001', { cc: 'JP' });
  assert.equal(r2.total, 901, '通常カウントでも除外後の件数が正しい'); assert.equal(r2.total_capped, false);
});

test('追18: 有効な除外語なし（末尾の - だけ）＋肯定ヒット上限超では qOver=true の従来動作に戻る', async () => {
  assert.deepEqual(splitQuery(cleanQuery('ovrterm -')).exclude, [], '前提: 除外語は無い');
  const plan = await planB('ovrterm -');
  assert.equal(plan.qOver, true);
  const r = await qB('ovrterm -');
  assert.equal(r.total, TOTAL_CAP); assert.equal(r.total_capped, true);
});

test('追19: 複数肯定語＋除外＋上限超＋併用で、qOver/qCountViaFts どちらも立たず通常カウントの total が正しい', async () => {
  const plan = await planB('mlt19a mlt19b -xmlt19', { cc: 'JP' });
  assert.equal(plan.qOver, false);
  assert.equal(plan.qCountViaFts, false, '複数肯定語では索引で数える経路に入らない');
  assert.equal(plan.qMode, 'instr');
  const r = await qB('mlt19a mlt19b -xmlt19', { cc: 'JP' });
  assert.equal(r.total, 900); assert.equal(r.total_capped, false);
});

test('追20: RELEVANCE_MAX 境界 — 完全一致 101 件では段は付かず、100 件では段が付き段内で除外が効く（判定は肯定語だけ）', async () => {
  const p101 = await planB('exact101x -xexact101x');
  assert.equal(p101.relevance, false, '完全一致 101 件（肯定語だけの判定）では段を使わない');
  const r101 = await qB('exact101x -xexact101x');
  assert.equal(r101.total, 92);
  assert.ok(r101.items[0].name.startsWith('desc-note-'), '段なし: 紹介文だけの新しいサイトが通常の並びで先頭');
  const p100 = await planB('exact100x -xexact100x');
  assert.equal(p100.relevance, true, '完全一致 100 件では段を使う');
  const r100 = await qB('exact100x -xexact100x', { limit: 100 });
  assert.equal(r100.total, 91);
  assert.equal(r100.items.length, 91);
  assert.ok(r100.items.slice(0, 90).every(i => i.name === 'exact100x'), '段の 90 件（100 − 除外 10）が先');
  assert.ok(r100.items[90].name.startsWith('desc-note-'), '紹介文だけのサイトは段の後ろ');
});

test('追21: cleanQuery 100 字境界 — 除外記号が 100 字目に来て語が切れる入力で、その語は肯定にも除外にもならない', () => {
  const raw = '猫 ' + 'a'.repeat(96) + ' -犬'; // 101 コードポイント目が「犬」。100 字で切れると '-' だけの語になり捨てられる
  const cleaned = cleanQuery(raw);
  assert.equal([...cleaned].length, 100);
  assert.deepEqual(splitQuery(cleaned), { include: ['猫', 'a'.repeat(96)], exclude: [] });
});

// ---- 関連度の段 ----
test('追22: 前方一致の段の中でも除外が効く（除外対象は段から落ち、「その他」にも出ない）', async () => {
  // #348 以降: 除外語「イヌ」は同義形（犬・dog）にも広がるため、犬を含む exactdog も落ちる（以前は catdog だけ）。
  // また「ネコ」の候補に同義形「cat」が入るため cat は完全一致の段に残る。catdog は段の候補から除外で落ちる。
  // 段の中の順は字面の候補が同義の候補より前（#348 レビュー指摘）: 字面の exact が同義形の cat より前に来る。
  const ids = await qids('ネコ -イヌ');
  assert.deepEqual(ids, ['exact', 'cat', 'minuscat', 'hyph']);
  assert.ok(!ids.includes('catdog'), '段から落ちたサイトは「その他」にも出ない');
  assert.ok(!ids.includes('exactdog'), '除外の同義展開（#348）で犬を含む exactdog も落ちる');
  assert.ok(ids.indexOf('cat') < ids.indexOf('minuscat'), 'cat は段に残る（「その他」の新しい minuscat より前）');
});

test('追23: loose な段（URL 形の語）＋除外 — 部分一致の外にある段のサイトが除外対象なら一覧に出ず、outsideHits にも入らない', async () => {
  const plain = await qAux('www.abc.example');
  assert.deepEqual(plain.items.map(i => i.id), ['loose-t', 'loose-u'], '前提: loose-t は部分一致の外から段で入る');
  assert.equal(plain.total, 2, '前提: 部分一致 1 件 + outsideHits 1 件');
  const r = await qAux('www.abc.example -除外対象語');
  assert.deepEqual(r.items.map(i => i.id), ['loose-u']);
  assert.equal(r.total, 1, '除外された分は outsideHits にも足し込まれない');
});

test('追24: ?page=N（offset）が段を跨ぐ位置＋除外で、参照の区切りと一致する', async () => {
  const want = ['exact', 'cat', 'minuscat', 'hyph']; // ネコ -犬 の段つき並び（既存テストで固定。完全一致の段では字面の exact が同義形の cat より前。#348 レビュー指摘で変更）
  for (const offset of [0, 1, 2, 3]) {
    const r = await querySites(d, { q: cleanQuery('ネコ -犬'), limit: 2, offset });
    assert.deepEqual(r.items.map(i => i.id), want.slice(offset, offset + 2), `offset=${offset}`);
    assert.equal(r.total, 4, `offset=${offset}`);
  }
});

// ---- 絞り込み併用 ----
test('追25: カテゴリ併用・小さいカテゴリ（IN 形）と大きいカテゴリ（EXISTS 形）の両方で除外が効く', async () => {
  assert.equal((await planQuery(auxD, { q: cleanQuery('カテ共通語 -除外甲'), category: AUX_BIG })).categoryMode, 'exists', '前提: 大きいカテゴリは EXISTS 形');
  assert.equal((await planQuery(auxD, { q: cleanQuery('カテ共通語 -除外甲'), category: AUX_SMALL })).categoryMode, 'in', '前提: 小さいカテゴリは IN 形');
  assert.deepEqual(await qAuxIds('カテ共通語 -除外甲', { category: AUX_BIG }), ['big-t2']);
  assert.deepEqual(await qAuxIds('カテ共通語 -除外甲', { category: AUX_SMALL }), ['small-t2']);
});

test('追26: region 併用、および driveTag になるタグ併用（FTS プローブをしない経路）で除外が効く', async () => {
  assert.deepEqual(await qAuxIds('地域タグ語 -除外乙', { region: 'JP-13' }), ['r2']);
  const plan = await planQuery(auxD, { q: cleanQuery('地域タグ語 -除外乙'), tags: ['稀タグ'] });
  assert.equal(plan.driveTag, '稀タグ', '前提: 稀なタグは索引から引く計画');
  assert.deepEqual(await qAuxIds('地域タグ語 -除外乙', { tags: ['稀タグ'] }), ['t2']);
});

test('追27: recent（新着カテゴリ）併用で除外が効き、RECENT_SORT_KEYS のカーソルで全ページたどれる', async () => {
  const want = ['new0', 'new1', 'new2', 'new3', 'new4']; // registered_at の新しい順
  const ids = []; let cur = null, first;
  for (let g = 0; g < 20; g++) {
    const r = await querySites(auxD, { category: RECENT_CATEGORY, q: cleanQuery('新着語 -除外丙'), limit: 2, cursor: cur ? decodeCursor(cur, true) : null });
    if (g === 0) first = r;
    ids.push(...r.items.map(i => i.id)); cur = r.next_cursor; if (!cur) break;
  }
  assert.deepEqual(ids, want);
  assert.equal(first.total, 5);
  assert.equal(first.total_capped, false);
});

// ---- 状態遷移・異常系・その他 ----
// 追28/追30 用: 肯定 120 件・除外後 60 件の DB（FTS 経路に入る母数）。3 テストで共有する。
// 実行順は 追28a（ready=0 化。終わりに FTS を再構築して戻す）→ 追30（無傷で使う）→ 追28b（sites_fts を DROP するので最後）。
const dbP = mkDb(), dP = wrap(dbP);
{
  const ins = dbP.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at,country_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?)');
  dbP.exec('BEGIN');
  for (let i = 0; i < 120; i++) {
    const id = 'p' + String(i).padStart(3, '0'), desc = `遷移共通 ${i}${i % 2 ? ' 遷移除外' : ''}`;
    ins.run(id, `https://${id}.example/`, 'n' + id, desc, '2026-01-01T00:00:00Z', 'JP', 0, searchText({ name: 'n' + id, description_ja: desc, description_en: null, url: `https://${id}.example/` }));
  }
  dbP.exec('COMMIT');
  buildFts(dbP);
}
const refExcl = (xdb, pos, excl) => xdb.prepare(`SELECT s.id FROM sites s WHERE instr(s.search_text, ?) > 0 AND instr(s.search_text, ?) = 0 ${'ORDER BY s.bulk_import ASC, datetime(COALESCE(s.source_updated_at, s.registered_at)) DESC, s.id ASC'}`).all(pos, excl).map(r => r.id);

test('追28a: 先頭ページ後に FTS ready=0 化が起きても、除外検索の続きページが instr で同一結果（0 件化しない）', async () => {
  const want = refExcl(dbP, '遷移共通', '遷移除外');
  assert.equal(want.length, 60);
  const q = cleanQuery('遷移共通 -遷移除外');
  assert.equal((await planQuery(dP, { q })).qMode, 'fts', '前提: 先頭ページは FTS 経路');
  const p1 = await querySites(dP, { q, limit: 40 });
  dbP.exec(`UPDATE fts_state SET ready = 0 WHERE name = 'sites_fts'`);
  const ids = p1.items.map(i => i.id); let cur = p1.next_cursor;
  while (cur) { const r = await querySites(dP, { q, limit: 40, cursor: decodeCursor(cur) }); ids.push(...r.items.map(i => i.id)); cur = r.next_cursor; }
  assert.deepEqual(ids, want);
  buildFts(dbP); // 共有 DB を元に戻す（ready = 1・索引再構築）
});

test('追30: FTS 経路のページ送り（limit=1）で除外検索を全ページたどり、重複・欠落なし', async () => {
  const want = refExcl(dbP, '遷移共通', '遷移除外');
  const q = cleanQuery('遷移共通 -遷移除外');
  assert.equal((await planQuery(dP, { q })).qMode, 'fts', '前提: FTS 経路');
  const ids = []; let cur = null;
  for (let g = 0; g < 200; g++) { const r = await querySites(dP, { q, limit: 1, cursor: cur ? decodeCursor(cur) : null }); ids.push(...r.items.map(i => i.id)); cur = r.next_cursor; if (!cur) break; }
  assert.deepEqual(ids, want);
  assert.equal(new Set(ids).size, ids.length);
});

test('追28b: 先頭ページ後に sites_fts DROP が起きても、除外検索の続きページが instr で同一結果（0 件化しない）', async () => {
  const want = refExcl(dbP, '遷移共通', '遷移除外');
  const q = cleanQuery('遷移共通 -遷移除外');
  const p1 = await querySites(dP, { q, limit: 40 });
  dbP.exec('DROP TRIGGER sites_fts_ai; DROP TRIGGER sites_fts_ad; DROP TRIGGER sites_fts_au; DROP TABLE sites_fts;');
  const ids = p1.items.map(i => i.id); let cur = p1.next_cursor;
  const origErr = console.error; console.error = () => {}; // フォールバックのログは想定内（追32 は通常経路だけを見る）
  try { while (cur) { const r = await querySites(dP, { q, limit: 40, cursor: decodeCursor(cur) }); ids.push(...r.items.map(i => i.id)); cur = r.next_cursor; } }
  finally { console.error = origErr; }
  assert.deepEqual(ids, want);
});

test('追29: site_search_keys が無い状態で段つき検索語＋除外が、例外なく段なし＋除外込みで返る', async () => {
  // 共有の補助 DB を使う最後のテスト（ここで site_search_keys を落とす。段を使う補助テストはすべてこれより前）
  auxDb.exec('DROP TRIGGER sites_search_keys_ai; DROP TRIGGER sites_search_keys_au; DROP TRIGGER sites_search_keys_ad; DROP TABLE site_search_keys;');
  assert.equal((await planQuery(auxD, { q: cleanQuery('ドロップ語 -除外乙') })).relevance, false, '表が無ければ段なし');
  const r = await qAux('ドロップ語 -除外乙');
  assert.deepEqual(r.items.map(i => i.id), ['k2']);
  assert.equal(r.total, 1);
});

test('追31: 除外語に " や FTS 演算子様・SQL 断片様文字列を含めてもリテラルとして扱われエラーにならない', async () => {
  const base = await q('ネコ');
  for (const raw of ['ネコ -"', 'ネコ -OR', "ネコ -'or'1'='1", 'ネコ -NEAR(', 'ネコ -");drop']) {
    const r = await q(raw); // 例外にならないこと
    assert.deepEqual(r.items.map(i => i.id), base.items.map(i => i.id), raw);
    assert.equal(r.total, base.total, raw);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sites').get().n, 8, 'sites テーブルは無事');
});

test('追32: 正常な除外検索（全経路）で console.error が呼ばれない', async () => {
  let calls = 0; const orig = console.error; console.error = () => { calls++; };
  try {
    setReady(db, 1);
    await q('カフェ -犬');            // FTS 経路
    await q('ネコ -犬');              // 関連度の段
    await q('-犬');                   // 除外だけ
    setReady(db, 0);
    await q('カフェ -犬');            // instr 経路
    setReady(db, 1);
    await querySites(d2, { q: cleanQuery('共通語 -除外語'), cc: 'JP', limit: 100 }); // qCountViaFts 経路
    await querySites(d2, { q: cleanQuery('共通語 -除外語'), limit: 100 });           // 通常カウント経路
  } finally { console.error = orig; }
  assert.equal(calls, 0);
});

test('追33: 計画キャッシュ — 除外なしで先に検索した後、同じ肯定語＋除外ありを検索しても計画（特に qOver）が混線しない', async () => {
  const before = await querySites(d2, { q: cleanQuery('共通語'), limit: 100 });
  assert.equal(before.total_capped, true, '前提: 除外なしは上限付き（qOver）');
  assert.equal((await planQuery(d2, { q: cleanQuery('共通語') })).qOver, true);
  const plan = await planQuery(d2, { q: cleanQuery('共通語 -除外語') });
  assert.equal(plan.qOver, false, '除外ありの計画はキャッシュの qOver を引き継がない');
  const r = await querySites(d2, { q: cleanQuery('共通語 -除外語'), limit: 100 });
  assert.equal(r.total, 600); assert.equal(r.total_capped, false);
});

// ---- characterization（現行仕様の固定） ----
test('追34: ダッシュ様文字 U+2212 −・U+2010 ‐ は記号にならない（現行仕様の固定）', () => {
  assert.deepEqual(splitQuery(cleanQuery('猫 \u2212犬')), { include: ['猫', '\u2212犬'], exclude: [] });
  assert.deepEqual(splitQuery(cleanQuery('猫 \u2010犬')), { include: ['猫', '\u2010犬'], exclude: [] });
});

test('追35: 猫 - 犬（- と語が空白で離れた入力）では - が捨てられ 犬 は肯定語になる（現行仕様の固定）', async () => {
  assert.deepEqual(splitQuery(cleanQuery('猫 - 犬')), { include: ['猫', '犬'], exclude: [] });
  assert.deepEqual(await qids('ネコ - 犬'), await qids('ネコ 犬'), '肯定 AND と同じ検索になる');
});

// ================= 追加テスト（追36〜追38: レビュー should 指摘） =================
// 追36・追37 共有の DB（語・カテゴリ・タグは既存フィクスチャと重ならない値にしてある）。
const dbC = mkDb(), dC = wrap(dbC);
const LEAF_C = dbC.prepare(`SELECT id FROM categories c WHERE NOT EXISTS (SELECT 1 FROM categories k WHERE k.parent_id = c.id) ORDER BY id`).all().map(r => r.id)[0];
const cRows = [
  // 追36: abcdef（FTS 経路・関連度の段あり）。段ごとに除外対象を 1 件ずつ置く
  { id: 'xact', name: 'abcdef', desc: 'abcdef の店', reg: '2026-01-01T00:00:00Z' },
  { id: 'xactx', name: 'abcdef', desc: 'abcdef 除外x の店', reg: '2026-01-02T00:00:00Z' },
  { id: 'pref', name: 'abcdefg', desc: 'abcdef の店', reg: '2026-01-01T00:00:00Z' },
  { id: 'prefx', name: 'abcdefh', desc: 'abcdef 除外x の店', reg: '2026-01-02T00:00:00Z' },
  { id: 'rest', name: 'ソノタ', desc: 'abcdef の紹介', reg: '2026-01-01T00:00:00Z' },
  { id: 'restx', name: 'ベツノ', desc: 'abcdef 除外x の紹介', reg: '2026-01-02T00:00:00Z' },
  // 追37: 除外だけ＋カテゴリ / タグ
  { id: 'cat-a', name: 'カテ甲', desc: 'カテゴリ内 除外z', reg: '2026-01-04T00:00:00Z', cats: [LEAF_C] },
  { id: 'cat-b', name: 'カテ乙', desc: 'カテゴリ内', reg: '2026-01-03T00:00:00Z', cats: [LEAF_C] },
  { id: 'cat-c', name: 'カテ丙', desc: 'カテゴリ内', reg: '2026-01-02T00:00:00Z', cats: [LEAF_C] },
  { id: 'cat-out', name: 'カテ外', desc: 'カテゴリ外', reg: '2026-01-05T00:00:00Z' },
  { id: 'tag-a', name: 'タグ甲', desc: 'タグ内 除外z', reg: '2026-01-04T00:00:00Z', tags: ['除外テスト用タグ'] },
  { id: 'tag-b', name: 'タグ乙', desc: 'タグ内', reg: '2026-01-03T00:00:00Z', tags: ['除外テスト用タグ'] },
  { id: 'tag-c', name: 'タグ丙', desc: 'タグ内', reg: '2026-01-02T00:00:00Z', tags: ['除外テスト用タグ'] },
  { id: 'tag-out', name: 'タグ外', desc: 'タグ外', reg: '2026-01-05T00:00:00Z' },
];
{
  const ins = dbC.prepare('INSERT INTO sites (id,url,name,name_ja,name_en,description_ja,description_en,registered_at,country_code,region_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  const insC = dbC.prepare('INSERT INTO site_categories (site_id,category_id) VALUES (?,?)');
  const insT = dbC.prepare('INSERT INTO site_tags (site_id,label_ja,label_en) VALUES (?,?,?)');
  dbC.exec('BEGIN');
  for (const r of cRows) {
    const url = `https://zz-${r.id}.example/`;
    ins.run(r.id, url, r.name, null, null, r.desc, null, r.reg, 'JP', null, 0,
      searchText({ name: r.name, description_ja: r.desc, description_en: null, url }));
    for (const c of r.cats ?? []) insC.run(r.id, c);
    for (const t of r.tags ?? []) insT.run(r.id, t, t);
  }
  dbC.exec('COMMIT');
  for (const r of cRows) {
    const row = dbC.prepare('SELECT name, name_ja, name_en, description_ja, description_en, url FROM sites WHERE id = ?').get(r.id);
    dbC.prepare('UPDATE sites SET search_text = ? WHERE id = ?').run(searchText({ ...row, tags: (r.tags ?? []).map(t => ({ label_ja: t, label_en: t })) }), r.id);
  }
  buildFts(dbC);
}
const qC = (raw, o = {}) => querySites(dC, { q: cleanQuery(raw), limit: 100, ...o });

test('追36: FTS 経路 × 関連度の段 × カーソルページング（limit=1）× 除外 — 全ページで [完全一致, 前方一致, その他] の順と total が固定される', async () => {
  const plan = await planQuery(dC, { q: cleanQuery('abcdef -除外x') });
  assert.equal(plan.qMode, 'fts', '前提: 索引経路');
  assert.equal(plan.relevance, true, '前提: 関連度の段あり');
  const p = await pagesOf({ q: cleanQuery('abcdef -除外x') }, 1, dC);
  assert.deepEqual(p.ids, ['xact', 'pref', 'rest'], '段ごとに置いた除外対象（xactx・prefx・restx）はどの段にも出ない');
  assert.equal(p.first.total, 3);
  assert.equal(p.first.total_capped, false);
});

test('追37: 除外だけの検索 × 絞り込み併用 — カテゴリ併用・タグ併用とも「絞り込み内全件 − 除外分」で total が一致する', async () => {
  const rc = await qC('-除外z', { category: LEAF_C });
  assert.deepEqual(rc.items.map(i => i.id), ['cat-b', 'cat-c'], 'カテゴリ外の cat-out は絞り込みの時点で入らない');
  assert.equal(rc.total, 2);
  assert.equal(rc.total_capped, false);
  const rt = await qC('-除外z', { tags: ['除外テスト用タグ'] });
  assert.deepEqual(rt.items.map(i => i.id), ['tag-b', 'tag-c'], 'タグの無い tag-out は絞り込みの時点で入らない');
  assert.equal(rt.total, 2);
  assert.equal(rt.total_capped, false);
});

// 追38 用: 肯定語の FTS 該当が TOTAL_CAP 超〜FTS_EXTRA_PROBE 以下（qCountViaFts）で、
// 部分一致の外から段で入るサイト（outsideHits）と、その段の除外対象を置く。
const dbD = mkDb(), dD = wrap(dbD);
{
  const ins = dbD.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at,country_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?)');
  dbD.exec('BEGIN');
  for (let i = 0; i < 1100; i++) {
    const id = 'f' + i, desc = `www.abc.example の店 ${i}${i < 200 ? ' 除外q' : ''}`;
    ins.run(id, `https://${id}.example/`, 'f' + i, desc, '2026-01-01T00:00:00Z', 'JP', 0, searchText({ name: 'f' + i, description_ja: desc, description_en: null, url: `https://${id}.example/` }));
  }
  // 部分一致（www.abc.example）には入らないが鍵 abc.example が完全一致するサイト = outsideHits の対象
  ins.run('tierout', 'https://abc.example/', 'ティア', '別の店', '2026-01-01T00:00:00Z', 'JP', 0, searchText({ name: 'ティア', description_ja: '別の店', description_en: null, url: 'https://abc.example/' }));
  // 同じく段のサイトだが除外語を含むので、段にも outsideHits にも入らない
  ins.run('tieroutx', 'https://abc.example/sub', 'ティア除外', '除外q の店', '2026-01-01T00:00:00Z', 'JP', 0, searchText({ name: 'ティア除外', description_ja: '除外q の店', description_en: null, url: 'https://abc.example/sub' }));
  dbD.exec('COMMIT');
  buildFts(dbD);
}

test('追38: qCountViaFts × loose な段 × outsideHits × 除外 — 総件数は「FTS カウント（除外後 900）＋段外分（1）」の合算で 901', async () => {
  const plan = await planQuery(dD, { q: cleanQuery('www.abc.example -除外q'), cc: 'JP' });
  assert.equal(plan.qCountViaFts, true, '前提: 総件数だけ索引から数える経路');
  assert.equal(plan.qOver, false, '前提: 除外があるので上限付きショートカットは使わない');
  assert.equal(plan.relevance, true, '前提: 関連度の段あり（URL 形の語なので loose）');
  const r = await querySites(dD, { q: cleanQuery('www.abc.example -除外q'), cc: 'JP', limit: 100 });
  assert.equal(r.items[0].id, 'tierout', '部分一致の外の段のサイトが先頭に出る');
  assert.ok(!r.items.some(i => i.id === 'tieroutx'), '除外された段のサイトは出ない');
  assert.equal(r.total, 901, '900（FTS カウント・除外後）+ 1（outsideHits。除外された tieroutx は足されない）');
  assert.equal(r.total_capped, false);
});

// 追39（2巡目レビュー nit）: 追38 は total の合算と先頭ページ（limit=100）しか見ていないので、
// 同じ検索をカーソルで全ページ走査し、一覧側でも段外サイト tierout がちょうど 1 回だけ・
// 除外された tieroutx が 0 回現れることを固定する。
// 位置の固定は「先頭ページ内（＝段の範囲内）」までに留める: 先頭そのもの（items[0]）は
// 追38 が固定済みで、全走査での厳密な通し番号まで固定すると段内の並び替えに脆くなるため。
test('追39: qCountViaFts × 除外 — 追38 と同じ検索を全ページ走査すると 901 件・重複なしで tierout は先頭ページ内に 1 回だけ、tieroutx は 0 回', async () => {
  const plan = await planQuery(dD, { q: cleanQuery('www.abc.example -除外q'), cc: 'JP' });
  assert.equal(plan.qCountViaFts, true, '前提: 総件数だけ索引から数える経路');
  assert.equal(plan.relevance, true, '前提: 関連度の段あり（loose）');
  const p = await pagesOf({ q: cleanQuery('www.abc.example -除外q'), cc: 'JP' }, 100, dD);
  assert.equal(p.first.total, 901, '先頭ページの total は追38 と同じ合算 901');
  assert.equal(p.ids.length, 901, '全ページ走査の件数が total と一致する');
  assert.equal(new Set(p.ids).size, 901, '全ページ通して重複が無い');
  assert.equal(p.ids.filter(id => id === 'tierout').length, 1, '段外サイト tierout はちょうど 1 回だけ現れる');
  assert.ok(p.ids.indexOf('tierout') < 100, 'tierout は先頭ページ内（段の範囲内）に出る');
  assert.equal(p.ids.filter(id => id === 'tieroutx').length, 0, '除外された段のサイト tieroutx は 1 回も現れない');
});
