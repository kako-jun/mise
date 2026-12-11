import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { querySites, planQuery, cleanQuery, decodeCursor, normalizeSearch, searchText, relevanceKeys, relevanceLiteralKeys, feedMix } from '../src/sites.js';
import { SEARCH_SYNONYM_GROUPS, synonymForms } from '../src/search-synonyms.js';
import { SQL, chunkRanges } from '../scripts/build-search-fts.mjs';

// 検索の同義・読み展開（#348）: 辞書の整合、展開した一致（肯定・除外・複数語 AND）、FTS を使わない判断、
// 関連度（#301）の完全一致の段の候補と総件数（outsideHits の二重数えなし）、縦フィード mix の JS 照合を検査する。
// 期待値はリテラルで固定する（実装自身をオラクルにしない）。フィクスチャの search_text は「埋め直し済み」の状態に揃える。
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

// ---- (A) 辞書の整合 ----
test('辞書: 全ての形は正規化済みで、重複がなく、各グループは 2 形以上', () => {
  const seen = new Set();
  for (const g of SEARCH_SYNONYM_GROUPS) {
    assert.ok(g.length >= 2, `グループは 2 形以上: ${g}`);
    for (const f of g) {
      assert.equal(normalizeSearch(f), f, `正規化済みの形で書く: ${f}`);
      assert.ok(!seen.has(f), `形の重複: ${f}`);
      seen.add(f);
      assert.ok(!/\s/.test(f), `空白を含む形はキーにできない: ${f}`);
    }
  }
});

test('辞書: 照合の形は最小集合（他の形の部分文字列になっている形は落とす）。キーは全形から引ける', () => {
  assert.deepEqual(synonymForms('猫'), ['猫', 'ネコ', 'cat']);
  assert.deepEqual(synonymForms('ネコ'), ['猫', 'ネコ', 'cat']);
  assert.deepEqual(synonymForms('cats'), ['猫', 'ネコ', 'cat'], 'cats と打っても同じグループ（照合は cat で足りる）');
  assert.deepEqual(synonymForms('写真'), ['写真', 'フォト', 'photo']);
  assert.deepEqual(synonymForms('photographs'), ['写真', 'フォト', 'photo']);
  assert.deepEqual(synonymForms('数学'), ['数学', 'math'], 'mathematics / maths は math で当たる');
  assert.deepEqual(synonymForms('工芸'), ['工芸', 'クラフト', 'craft'], 'handicraft は craft で当たる');
  assert.deepEqual(synonymForms('図書館'), ['図書館', 'library', 'libraries'], 'library は libraries の部分文字列でないので両方残る');
  assert.deepEqual(synonymForms('りんご'), ['りんご'], '辞書に無い語はその語自身だけ');
  for (const g of SEARCH_SYNONYM_GROUPS) for (const f of g) {
    const m = synonymForms(f);
    for (const x of m) for (const y of m) assert.ok(x === y || !x.includes(y), `最小集合に部分文字列の関係が残っている: ${x} / ${y}`);
  }
});

test('関連度の候補: 辞書の語には同義の形とそのひらがな形が足される', () => {
  assert.deepEqual(relevanceKeys('猫'), ['猫', 'ネコ', 'cat', 'ねこ']);
  assert.deepEqual(relevanceKeys('りんご'), ['りんご'], '辞書に無い語は従来どおり');
});

test('関連度の字面の候補: 同義の形は含まず、検索語そのものとそのひらがな形だけ', () => {
  assert.deepEqual(relevanceLiteralKeys('猫'), ['猫']);
  assert.deepEqual(relevanceLiteralKeys('ネコ'), ['ネコ', 'ねこ']);
  assert.deepEqual(relevanceLiteralKeys('cat'), ['cat'], '英語の語はひらがな形が付かない');
});

test('辞書: 出典 CSV から文書化した規則で導いた組と一致する（ドリフト検知）', () => {
  // 導出規則（src/search-synonyms.js 冒頭の判断をテスト側でも再現する）:
  //   組 = CSV の正本（canonical_ja・canonical_en）と variants（| 区切り）の全部の形。
  //   空白を含む形はキーにできないので除く（video game・hot spring・art museum・photo book など）。
  //   残りを normalizeSearch で正規化（ねこ→ネコ・お寺→オ寺）して重複を落とし、2 形未満になった組は採らない
  //   （美術館は英語の相方が空白入りだけなので組ごと落ちる）。
  //   規則で表しきれない除外は下の例外リストに理由つきで明示する。CSV を直したら辞書も追随させること。
  const DROP_FORMS = new Map([['gaming', '賭博の意味もあるため、検索の等価には入れない（タグ付けより厳しく取る）']]);
  const lines = readFileSync(new URL('../data/tag-synonyms.csv', import.meta.url), 'utf8').trim().split('\n').slice(1);
  const derived = lines.map((line, i) => {
    const cols = line.split(',');
    assert.equal(cols.length, 3, `CSV ${i + 2} 行目の列数が 3 でない（列数が変わったら導出も追随させる）: ${line}`);
    const [ja, en, variants = ''] = cols;
    const forms = [ja, en, ...variants.split('|')].filter(f => f && !/\s/.test(f) && !DROP_FORMS.has(f)).map(f => normalizeSearch(f));
    return [...new Set(forms)];
  }).filter(g => g.length >= 2);
  const canon = gs => gs.map(g => [...g].sort().join('\n')).sort();
  assert.deepEqual(canon(SEARCH_SYNONYM_GROUPS), canon(derived), 'CSV と辞書がずれている（CSV を直したら辞書を追随させる。導出できない判断は search-synonyms.js の冒頭と、このテストの DROP_FORMS に理由を書く）');
  assert.equal(SEARCH_SYNONYM_GROUPS.length, 38, '組の数（CSV 39 行 − 美術館）');
});

// ---- 共通フィクスチャ（refresh 済み） ----
const db = mkDb(), d = wrap(db);
const insS = db.prepare('INSERT INTO sites (id,url,name,name_ja,name_en,description_ja,description_en,registered_at,country_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
const add = (id, name, { ja = null, en = null, desc = 'せつめい', descEn = null, reg = '2026-01-01T00:00:00Z' } = {}) => {
  const u = `https://${id}.example/`;
  insS.run(id, u, name, ja, en, desc, descEn, reg, 'JP', 0, searchText({ name, name_ja: ja, name_en: en, description_ja: desc, description_en: descEn, url: u }));
};
db.exec('BEGIN');
add('w1', '猫の雑貨屋', { desc: '手作りの品', reg: '2026-01-01T00:00:00Z' }); // 「猫」の形だけ
add('w2', 'ネコ雑貨', { desc: '手作りの品', reg: '2026-01-02T00:00:00Z' }); // 「ネコ」の形だけ
add('w3', 'Happy Paws', { desc: 'ペット用品', descEn: 'cat goods shop', reg: '2026-01-03T00:00:00Z' }); // 「cat」の形だけ
add('w4', '犬の店', { desc: '犬用品', reg: '2026-01-04T00:00:00Z' }); // 犬のグループだけ
add('w5', '雑貨屋', { desc: 'いろいろ', reg: '2026-01-05T00:00:00Z' }); // どの辞書の形も含まない
add('w6', 'ネコカフェ', { desc: '飲み物', reg: '2026-01-06T00:00:00Z' }); // 「ネコカフェ」は辞書の語でない（全体一致の確認用）
add('w7', '猫カフェ', { desc: '飲み物', reg: '2026-01-07T00:00:00Z' });
add('w8', 'ネコと旅する店', { desc: 'トラベルの話', reg: '2026-01-08T00:00:00Z' }); // ネコ × トラベル（旅行のグループ）
add('w9', '猫と犬の店', { desc: '両方いる', reg: '2026-01-09T00:00:00Z' }); // 猫 × 犬（除外の確認用）
add('w10', 'りんごや', { desc: 'あおもりの店', reg: '2026-01-10T00:00:00Z' }); // 辞書外の語（FTS 回帰用）
db.exec('COMMIT');
const ids = async q => (await querySites(d, { q: cleanQuery(q), limit: 100 })).items.map(r => r.id).sort();

// ---- (B) 展開した一致 ----
test('一致: 猫・ねこ・ネコ・cat・cats のどれで探しても、3 つの形のサイト全部に届く', async () => {
  const want = ['w1', 'w2', 'w3', 'w6', 'w7', 'w8', 'w9']; // ネコ・猫を含む w6・w7・w8・w9 も部分一致で入る
  for (const q of ['猫', 'ねこ', 'ネコ', 'cat', 'cats']) assert.deepEqual(await ids(q), want, `q=${q}`);
});

test('一致: 犬のグループも等価（犬・イヌ・dog）', async () => {
  for (const q of ['犬', 'いぬ', 'イヌ', 'dog']) assert.deepEqual(await ids(q), ['w4', 'w9'], `q=${q}`);
});

test('全体一致: 辞書の語でない「猫カフェ」は展開されず、部分一致のまま', async () => {
  assert.deepEqual(await ids('猫カフェ'), ['w7'], 'ネコカフェ（w6）は展開では届かない');
  assert.deepEqual(await ids('ネコカフェ'), ['w6']);
});

test('複数語 AND: 各語が別々に展開される（猫 旅行）', async () => {
  assert.deepEqual(await ids('猫 旅行'), ['w8'], 'ネコ × トラベル の w8 だけ');
  assert.deepEqual(await ids('猫 トラベル'), ['w8']);
});

test('除外（#349 との組み合わせ）: 除外語も展開される', async () => {
  assert.deepEqual(await ids('猫 -犬'), ['w1', 'w2', 'w3', 'w6', 'w7', 'w8'], '犬を含む w9 が落ちる');
  assert.deepEqual(await ids('猫 -イヌ'), ['w1', 'w2', 'w3', 'w6', 'w7', 'w8'], '除外語イヌでも犬の形に届く');
  assert.deepEqual(await ids('猫 -dog'), ['w1', 'w2', 'w3', 'w6', 'w7', 'w8']);
  assert.deepEqual(await ids('-ネコ'), ['w10', 'w4', 'w5'], '除外だけの検索: 猫のグループ（猫・ネコ・cat）を除く全件');
});

// ---- (C) FTS の判断 ----
test('計画: 展開する語があるときは FTS を使わず、辞書外の語は従来どおり FTS', async () => {
  buildFts(db);
  assert.equal((await planQuery(d, { q: cleanQuery('cat') })).qMode, 'instr', 'cat は 3 文字だが展開するので instr');
  assert.equal((await planQuery(d, { q: cleanQuery('猫') })).qMode, 'instr');
  assert.equal((await planQuery(d, { q: cleanQuery('りんご') })).qMode, 'fts', '辞書外の 3 文字は FTS のまま');
  assert.deepEqual(await ids('猫'), ['w1', 'w2', 'w3', 'w6', 'w7', 'w8', 'w9'], 'FTS 構築後も結果は同じ');
  assert.deepEqual(await ids('cat'), ['w1', 'w2', 'w3', 'w6', 'w7', 'w8', 'w9']);
});

// ---- (D) 関連度の段と総件数 ----
test('関連度: 名前が同義の形と完全一致するサイトが段に入り、総件数は二重に数えない', async () => {
  const db2 = mkDb(), d2 = wrap(db2);
  const ins2 = db2.prepare('INSERT INTO sites (id,url,name,name_ja,name_en,description_ja,description_en,registered_at,country_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  const add2 = (id, name, { desc = 'せつめい', descEn = null, reg = '2026-01-01T00:00:00Z' } = {}) => {
    const u = `https://${id}.example/`;
    ins2.run(id, u, name, null, null, desc, descEn, reg, 'JP', 0, searchText({ name, name_ja: null, name_en: null, description_ja: desc, description_en: descEn, url: u }));
  };
  db2.exec('BEGIN');
  add2('n1', 'ネコ', { desc: '雑貨', reg: '2020-01-01T00:00:00Z' }); // 名前が同義形と完全一致（古い）
  add2('n2', 'cat', { desc: '雑貨', reg: '2020-06-01T00:00:00Z' }); // 名前が英語形と完全一致（古い）
  add2('n3', '新しい店', { desc: '猫がいる', reg: '2026-06-01T00:00:00Z' }); // 部分一致だけの新しい競合
  db2.exec('COMMIT');
  const r = await querySites(d2, { q: cleanQuery('猫'), limit: 100 });
  assert.deepEqual(r.items.map(x => x.id), ['n2', 'n1', 'n3'], '完全一致の段（同義形の名前）が日付より前に来る');
  assert.equal(r.total, 3, '段のサイトは展開で集合にも入るので、outsideHits の足し込みは 0（二重数えなし）');
  assert.equal(r.total_capped, false);
});

test('関連度: 完全一致の段では字面の一致が同義の形だけの一致より前に来る（#348 レビュー指摘）', async () => {
  const db3 = mkDb(), d3 = wrap(db3);
  const ins3 = db3.prepare('INSERT INTO sites (id,url,name,name_ja,name_en,description_ja,description_en,registered_at,country_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  const add3 = (id, url, name, desc, reg) => ins3.run(id, url, name, null, null, desc, null, reg, 'JP', 0, searchText({ name, name_ja: null, name_en: null, description_ja: desc, description_en: null, url }));
  db3.exec('BEGIN');
  add3('lit', 'https://lit.example/', 'ネコ', '雑貨', '2020-01-01T00:00:00Z'); // 名前が字面どおり「ネコ」（rank 4・字面）
  add3('syn', 'https://cat.example/', '別の店', '雑貨', '2020-06-01T00:00:00Z'); // ドメインの主要部が同義形 cat（rank 2・同義だけ）。字面より rank は小さい
  add3('rest', 'https://rest.example/', '新しい店', 'ネコがいる', '2026-01-01T00:00:00Z'); // 部分一致だけの新しい競合
  db3.exec('COMMIT');
  const want = ['lit', 'syn', 'rest']; // 字面の名前一致が、同義形のドメイン一致より前に来る（集合は従来と同じ）
  assert.deepEqual((await querySites(d3, { q: cleanQuery('ネコ'), limit: 100 })).items.map(x => x.id), want);
  const paged = []; let cur = null; // 段つきカーソル（段の値 4 → 7 → その他）を 1 件ずつまたいでも同じ
  for (let g = 0; g < 10; g++) { const r = await querySites(d3, { q: cleanQuery('ネコ'), limit: 1, cursor: cur ? decodeCursor(cur) : null }); paged.push(...r.items.map(x => x.id)); cur = r.next_cursor; if (!cur) break; }
  assert.deepEqual(paged, want, 'カーソルをまたいでも同じ');
});

// ---- (E) 縦フィード mix ----
test('feed-mix: exact 経路でも展開が効く', async () => {
  const r = await feedMix(d, { q: cleanQuery('猫'), seed: 'syn', limit: 100 });
  assert.equal(r.sampled, false);
  assert.equal(r.total, 7);
  assert.deepEqual(r.items.map(x => x.id).sort(), ['w1', 'w2', 'w3', 'w6', 'w7', 'w8', 'w9']);
});

test('feed-mix: sampled 経路の JS 照合でも展開が効く（字面の「猫」が無い行にも届き、無関係な行は混ざらない）', async () => {
  const db3 = mkDb(), d3 = wrap(db3);
  const ins3 = db3.prepare('INSERT INTO sites (id,url,name,name_ja,name_en,description_ja,description_en,registered_at,country_code,bulk_import,search_text) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  const put = (id, desc) => {
    const u = `https://${id}.example/`;
    ins3.run(id, u, 'ふつうの店', null, null, desc, null, '2026-01-01T00:00:00Z', 'JP', 0, searchText({ name: 'ふつうの店', name_ja: null, name_en: null, description_ja: desc, description_en: '', url: u }));
  };
  db3.exec('BEGIN');
  for (let i = 0; i < 6500; i++) put(`f${i}`, 'ネコの話'); // 「猫」の字面は無く、同義形「ネコ」だけ（母集団 6,500 > 6,000 で sampled 経路）
  for (let i = 0; i < 100; i++) put(`g${i}`, '犬の話'); // 猫のグループには当たらない
  db3.exec('COMMIT');
  const r = await feedMix(d3, { q: cleanQuery('猫'), seed: 'syn2', limit: 500 });
  assert.equal(r.sampled, true);
  assert.equal(r.total, null);
  assert.equal(r.items.length, 500, 'JS 照合が字面どおりなら 0 件になる（展開が効いている証拠）');
  assert.ok(r.items.every(it => it.id.startsWith('f')), '犬の行（g*）は混ざらない');
});
