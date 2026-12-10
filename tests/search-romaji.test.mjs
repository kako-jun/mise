// ローマ字検索（#9）: ブラウザ側の変換辞書 public/romaji.js（MiseRomaji）の規則と、app.js・index.html への配線を固定する。
// 変換は純関数なので vm で実測し、期待値はすべてリテラルで書く（実装自身をオラクルにしない。search-kana.test.mjs と同じ流儀）。
// サーバー側（src/sites.js）は変換を持たないことも静的に守る（変換辞書はブラウザ側だけ、が #9 の決定）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const ctx = {}; ctx.globalThis = ctx; vm.runInNewContext(read('public/romaji.js'), ctx);
const { toKatakana, expandQuery } = ctx.MiseRomaji;

// ---- A. toKatakana 単体（リテラル期待値） ----
test('ケース1 toKatakana: 基本の音節（neko・inu・sushi・hon）', () => {
  assert.equal(toKatakana('neko'), 'ネコ');
  assert.equal(toKatakana('inu'), 'イヌ');
  assert.equal(toKatakana('sushi'), 'スシ');
  assert.equal(toKatakana('hon'), 'ホン');
  assert.equal(toKatakana('a'), 'ア');
  assert.equal(toKatakana('n'), 'ン');
});

test('ケース2 toKatakana: 訓令式などの揺れ（si/ti/tu/hu/zi/di/du・sya/tya/zya）も同じカタカナになる', () => {
  assert.equal(toKatakana('si'), 'シ');
  assert.equal(toKatakana('shi'), 'シ');
  assert.equal(toKatakana('ti'), 'チ');
  assert.equal(toKatakana('chi'), 'チ');
  assert.equal(toKatakana('tu'), 'ツ');
  assert.equal(toKatakana('tsu'), 'ツ');
  assert.equal(toKatakana('hu'), 'フ');
  assert.equal(toKatakana('fu'), 'フ');
  assert.equal(toKatakana('zi'), 'ジ');
  assert.equal(toKatakana('ji'), 'ジ');
  assert.equal(toKatakana('du'), 'ヅ');
  assert.equal(toKatakana('sya'), 'シャ');
  assert.equal(toKatakana('tya'), 'チャ');
  assert.equal(toKatakana('zya'), 'ジャ');
  assert.equal(toKatakana('jya'), 'ジャ');
});

test('ケース3 toKatakana: 拗音と外来語の音節（kya・ja・fa・vu・she・wi・we）', () => {
  assert.equal(toKatakana('kya'), 'キャ');
  assert.equal(toKatakana('ja'), 'ジャ');
  assert.equal(toKatakana('fa'), 'ファ');
  assert.equal(toKatakana('vu'), 'ヴ');
  assert.equal(toKatakana('she'), 'シェ');
  assert.equal(toKatakana('che'), 'チェ');
  assert.equal(toKatakana('je'), 'ジェ');
  assert.equal(toKatakana('wi'), 'ウィ');
  assert.equal(toKatakana('we'), 'ウェ');
  assert.equal(toKatakana('nyi'), 'ニィ'); // ny 行は a/i/u/e/o がそろう（ui.md の撥音の記述どおり）
  assert.equal(toKatakana('nye'), 'ニェ');
  assert.equal(toKatakana('wo'), 'ヲ');
});

test('ケース4 toKatakana: 促音は音節の頭になる子音の重なりと tch だけ（gakkou・zasshi・matcha・itchi・kippu）', () => {
  assert.equal(toKatakana('gakkou'), 'ガッコウ');
  assert.equal(toKatakana('zasshi'), 'ザッシ');
  assert.equal(toKatakana('matcha'), 'マッチャ');
  assert.equal(toKatakana('itchi'), 'イッチ');
  assert.equal(toKatakana('kippu'), 'キップ');
});

test('ケース5 toKatakana: 撥音 n/m の規則（kinen は音節優先、kan\'i・shimbun・gamma は ン）', () => {
  assert.equal(toKatakana('kinen'), 'キネン'); // アポストロフィが無ければ ni/ne の音節として読む
  assert.equal(toKatakana("kan'i"), 'カンイ'); // n' は撥音の明示
  assert.equal(toKatakana('shimbun'), 'シンブン'); // m は b の前で ン
  assert.equal(toKatakana('gamma'), 'ガンマ'); // m は m の前で ン
});

test('ケース6 toKatakana: 長音は伸ばさない（toukyou → トウキョウ。search_text のかな表記に合わせる）', () => {
  assert.equal(toKatakana('toukyou'), 'トウキョウ');
  assert.equal(toKatakana('banana'), 'バナナ');
});

test('ケース7 toKatakana: 大文字は小文字にして変換する（NEKO → ネコ）', () => {
  assert.equal(toKatakana('NEKO'), 'ネコ');
  assert.equal(toKatakana('Neko'), 'ネコ');
});

test('ケース8 toKatakana: 変換できない語は null（音節で割れない・英字以外を含む・空）', () => {
  assert.equal(toKatakana('hello'), null); // ll は音節の頭にならないので促音にもしない
  assert.equal(toKatakana('github'), null); // th は音節表に無い
  assert.equal(toKatakana('search'), null);
  assert.equal(toKatakana('abc'), null);
  assert.equal(toKatakana('tch'), null); // tch だけでは音節にならない
  assert.equal(toKatakana('neko1'), null); // 数字を含む
  assert.equal(toKatakana("don't"), null); // ' は n の後ろでだけ意味を持つ
  assert.equal(toKatakana('猫'), null);
  assert.equal(toKatakana('ネコ'), null);
  assert.equal(toKatakana(''), null);
  assert.equal(toKatakana(null), null);
});

test('ケース9 toKatakana: ローマ字として読める英単語は変換される（youtube → ヨウツベ。固有名詞の受け皿は app.js 側の再検索）', () => {
  assert.equal(toKatakana('youtube'), 'ヨウツベ');
});

// ---- B. expandQuery（検索語全体。語ごと変換・除外記号の保持・無変換なら入力そのまま） ----
test('ケース10 expandQuery: 変換できる語だけ置き換える（混在・複数語）', () => {
  assert.equal(expandQuery('neko'), 'ネコ');
  assert.equal(expandQuery('neko inu'), 'ネコ イヌ');
  assert.equal(expandQuery('猫 neko'), '猫 ネコ');
  assert.equal(expandQuery('sushi 寿司'), 'スシ 寿司');
  assert.equal(expandQuery('NEKO'), 'ネコ');
});

test('ケース11 expandQuery: 除外検索（#349）の先頭の - は保持し、残りだけ変換する（全角 － も - として扱う）', () => {
  assert.equal(expandQuery('-neko'), '-ネコ');
  assert.equal(expandQuery('neko -inu'), 'ネコ -イヌ');
  assert.equal(expandQuery('－neko'), '-ネコ'); // 全角マイナスはサーバー側 NFKC で - になるので同じ記号
  assert.equal(expandQuery('猫 -犬'), '猫 -犬'); // 変換できない除外語はそのまま
  assert.equal(expandQuery('--neko'), '--neko'); // 先頭 - を 1 つ剥がした残り（-neko）は変換できないので入力のまま
  assert.equal(expandQuery('-'), '-');
});

test('ケース12 expandQuery: 1 語も変換できなければ入力をそのまま返す（空白の形も変えない）', () => {
  assert.equal(expandQuery('github'), 'github');
  assert.equal(expandQuery('github   pixiv'), 'github   pixiv');
  assert.equal(expandQuery('猫'), '猫');
  assert.equal(expandQuery(''), '');
  assert.equal(expandQuery('  '), '  ');
});

// ---- C. 配線（静的） ----
test('配線: index.html は romaji.js を app.js より前に読み、package.json の check に入っている', () => {
  const html = read('public/index.html');
  const romajiAt = html.indexOf('/romaji.js?v=2'), appAt = html.indexOf('/app.js?v=77');
  assert.ok(romajiAt >= 0, 'index.html に /romaji.js?v=2 がある');
  assert.ok(appAt > romajiAt, 'romaji.js を app.js より前に読む（defer は記載順に実行される）');
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.scripts.check, /node --check public\/romaji\.js/);
});

test('配線: app.js は API へ渡す q だけを変換し、見出し・URL は入力のまま（変換 0 件時の受け皿の再検索つき）', () => {
  const app = read('public/app.js');
  assert.match(app, /MiseRomaji\.expandQuery\(query\)/, '検索へ渡す前に expandQuery で変換する');
  assert.match(app, /params:\{q,/, '一覧の params の q は変換後の変数');
  assert.match(app, /setResultTitle\(query\)/, '見出しは利用者の入力（query）のまま');
  assert.match(app, /if\(retry\) run\(query,true\)/, '変換した検索が 0 件なら変換前の入力で再検索する');
});

test('配線: 縦フィード（feed.js）も ?q= に同じ変換と受け皿を通し、フックが romaji.js を feed.js より先に読む', () => {
  const feed = read('public/feed.js');
  assert.match(feed, /MiseRomaji\.expandQuery\(filterQuery\)/, 'フィードも URL の q を変換してから API へ渡す');
  assert.match(feed, /if \(!rows\.length && convertedQuery !== filterQuery\) return loadSites\(filterQuery\);/, '変換した検索が 0 件なら変換前の入力で読み直す（一覧の受け皿と同じ）');
  const html = read('public/index.html');
  const hook = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes('feed.js'));
  assert.ok(hook, 'フィードの読み込みフックがある');
  const romajiAt = hook.indexOf('/romaji.js?v=2'), feedAt = hook.indexOf('/feed.js?v=48');
  assert.ok(romajiAt >= 0 && feedAt > romajiAt, 'フックは romaji.js を feed.js より先に読む（動的挿入でも MiseRomaji の読込順を担保）');
});

test('配線: サーバー側（src/）に変換辞書を持たない（#9 の決定どおりブラウザ側だけ）', () => {
  for (const f of ['src/sites.js', 'src/index.js', 'src/seo.js', 'src/intake.js']) assert.doesNotMatch(read(f), /MiseRomaji|romaji/i, f);
});
