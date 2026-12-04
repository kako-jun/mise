// サイト名の表示短縮（#267）: 共有ヘルパー public/site-name.js（MiseSiteName＝正式名／MiseSiteDisplayName＝短縮表示名）の規則を固定する。
// 短縮は可視テキストだけに使う表示専用の変換で、正式名（aria-label・title 用）はフルで保つ前提。純関数は site-host.js の読み込み（tests/site-row.test.mjs）と同型に vm で実測し、配線は各ファイル側のテストで静的に守る。
// 規則: 空白を畳む → quality.py の SEP で節分割 → 2 節以上で「全体 40 文字超」または「第 2 節以降の合計 20 文字以上」のとき先頭節のみ → なお 40 文字超なら 40 文字＋…。文字数はコードポイント数。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const ctx = {}; ctx.globalThis = ctx; vm.runInNewContext(read('public/site-name.js'), ctx);
const siteName = ctx.MiseSiteName, displayName = ctx.MiseSiteDisplayName;
const I20 = 'い'.repeat(20); // 第 2 節以降の合計がちょうど REST_MIN(20) になる節

test('境界: 単一節は 40 文字ちょうどまで切らず、41 文字で 40 文字＋…になる', () => {
  assert.equal(displayName('a'.repeat(40)), 'a'.repeat(40));
  assert.equal(displayName('a'.repeat(41)), 'a'.repeat(40) + '…');
  assert.equal(displayName('あ'.repeat(40)), 'あ'.repeat(40));
});

test('境界: 全体 40 文字ちょうどでも、第 2 節以降の合計が 20 文字なら先頭節だけになる', () => {
  assert.equal(displayName('あ'.repeat(19) + '｜' + I20), 'あ'.repeat(19)); // 全体 40・rest 20
});

test('境界: 全体 40 文字ちょうど・第 2 節以降の合計 19 文字なら切らない', () => {
  const n = 'あ'.repeat(20) + '｜' + 'い'.repeat(19); // 全体 40・rest 19
  assert.equal(displayName(n), n);
});

test('境界: 全体 41 文字なら、第 2 節以降の合計が 19 文字でも全体超の条件で先頭節だけになる', () => {
  assert.equal(displayName('あ'.repeat(21) + '｜' + 'い'.repeat(19)), 'あ'.repeat(21)); // 全体 41・rest 19
});

test('境界: 第 2 節以降の合計は合算で見る（3 節・各節 20 未満でも合計 20 で切り、合計 19 では切らない）', () => {
  assert.equal(displayName('あ'.repeat(10) + '｜' + 'い'.repeat(10) + '｜' + 'う'.repeat(10)), 'あ'.repeat(10)); // rest 10+10=20
  const n = 'あ'.repeat(10) + '｜' + 'い'.repeat(10) + '｜' + 'う'.repeat(9); // rest 10+9=19
  assert.equal(displayName(n), n);
});

test('短い 2 節名は切らない（全体も第 2 節以降も短い名前はそのまま）', () => {
  for (const n of ['ことほむ｜時代考証', 'Foo | Home', '木工房 たろう - 作品集', 'たろう工房｜公式', 'A｜B｜C']) assert.equal(displayName(n), n, n);
});

test('先頭節がちょうど 40 文字で第 2 節以降が 20 文字以上なら、…なしで先頭節だけになる', () => {
  assert.equal(displayName('あ'.repeat(40) + '｜' + I20), 'あ'.repeat(40));
});

test('先頭節自体が 40 文字を超えるときは、節で切った後に 40 文字＋…になる', () => {
  assert.equal(displayName('あ'.repeat(45) + '｜' + I20), 'あ'.repeat(40) + '…');
});

test('区切り: 全角バー類（｜ | │ ┃ ／）は前後の空白なしでも区切る', () => {
  for (const sep of ['｜', '|', '│', '┃', '／']) assert.equal(displayName('名前' + sep + I20), '名前', sep);
  assert.equal(displayName('名前 | ' + I20), '名前'); // 空白を伴っても区切る
});

test('区切り: ダッシュ・コロン・中点・スラッシュは前後の空白を伴うとき区切る', () => {
  for (const sep of ['-', '−', '–', '—', '―', ':', '：', '・', '/']) assert.equal(displayName(`名前 ${sep} ` + I20), '名前', sep);
});

test('区切り: ダッシュ類（– — ―）は空白なしの単独でも区切るが、- と − は単独では区切らない', () => {
  for (const sep of ['–', '—', '―']) assert.equal(displayName('名前' + sep + I20), '名前', sep);
  for (const sep of ['-', '−']) assert.equal(displayName('名前' + sep + I20), '名前' + sep + I20, sep); // 単語中のハイフンとして残す
});

test('区切り: 単語中の / ・ - は切らない（AC/DC・e-mail・Name/R25・名前・R25）', () => {
  for (const n of ['AC/DC', 'AC/DC Fan Club', 'e-mail', 'Name/R25', '名前・R25']) assert.equal(displayName(n), n, n);
});

test('区切り: コロン・中点は前に空白が要る（前だけ・後ろだけの空白では区切らず、長い場合は節でなく 40 文字で切る）', () => {
  assert.equal(displayName('Yamada Tools: R25 is the best place to buy tools'), 'Yamada Tools: R25 is the best place to b…'); // ':' の前に空白が無い
  assert.equal(displayName('名前・' + 'い'.repeat(25)), '名前・' + 'い'.repeat(25)); // '・' の前後に空白が無い
  assert.equal(displayName('名前 ・' + 'い'.repeat(25)), '名前 ・' + 'い'.repeat(25)); // '・' の前にだけ空白（後ろにも要る）
});

test('区切り: 中点は U+30FB のみ（U+00B7 は区切りでなく、GitHub の実例は節切りされず 40 文字＋…になる）', () => {
  assert.equal(displayName('GitHub · Build and ship software on a single, collaborative platform'), 'GitHub · Build and ship software on a si…');
});

test('区切り: 閉じ括弧（) ） 」 』 】）直後の / は空白なしでも区切る', () => {
  assert.equal(displayName('Foo (Bar)/' + I20), 'Foo (Bar)');
  assert.equal(displayName('名前）/' + I20), '名前）');
  assert.equal(displayName('「名前」/R25 の説明文がここに入ります。さらに追加の説明文です'), '「名前」');
  assert.equal(displayName('『名前』/' + I20), '『名前』');
  assert.equal(displayName('【名前】/' + I20), '【名前】');
  // 実例（JLPA）: 閉じ括弧直後の / で先頭節だけになる
  assert.equal(displayName('一般社団法人日本エルピーガスプラント協会（JLPA）/LPガス・LNGの自主保安、保安の確保と防災のための活動'), '一般社団法人日本エルピーガスプラント協会（JLPA）');
  assert.equal(displayName('日本エルピーガスプラント協会（JLPA）'), '日本エルピーガスプラント協会（JLPA）'); // 区切りが無ければそのまま
});

test('区切り: 半角 " や開き括弧の直後の空白なし / は区切らない（閉じ括弧だけが例外）', () => {
  assert.equal(displayName('Foo "Bar/' + I20), 'Foo "Bar/' + I20);
  assert.equal(displayName('Foo (Bar/' + I20), 'Foo (Bar/' + I20);
});

test('空節: 連続区切り・空白だけの節は節数と第 2 節以降の計算から除く', () => {
  assert.equal(displayName('名前｜｜' + I20), '名前'); // 間の空節を除いて 2 節・rest 20 として切る
  assert.equal(displayName('名前｜ ｜' + I20), '名前'); // 空白だけの節も除く
  assert.equal(displayName('あ'.repeat(41) + '｜'), 'あ'.repeat(40) + '…'); // 末尾の区切りだけでは 2 節にならず、単一節として 40 文字で切る
});

test('空節: 切らない場合は再結合せず、空白を畳んだ元の文字列をそのまま返す', () => {
  for (const n of ['｜名前だけ', '名前だけ｜', '｜R25', '名前｜｜R25']) assert.equal(displayName(n), n, n); // 先頭・末尾の区切りも残る（1 節扱い）
});

test('空白: 連続空白・全角空白・改行・タブを半角 1 つに畳んでから文字数を数える（畳む前 42 文字→畳んだ後 40 文字で…なし）', () => {
  const want = 'あ'.repeat(20) + ' ' + 'い'.repeat(19); // 畳んだ後 40 文字
  assert.equal(displayName('あ'.repeat(20) + '   ' + 'い'.repeat(19)), want);
  assert.equal(displayName('あ'.repeat(20) + '　　 ' + 'い'.repeat(19)), want); // 全角空白の連続も 1 つに
  assert.equal(displayName('あ'.repeat(20) + '\n\t ' + 'い'.repeat(19)), want); // 改行・タブも空白として畳む
});

test('空白: 畳んだ空白が区切りの前後空白になる（改行を挟んだ - で切る）', () => {
  assert.equal(displayName('名前 \n - \n R25 の説明文がここに長く続きますねえ'), '名前');
});

test('サロゲートペア: 1 文字と数え、切断でペアを割らない', () => {
  assert.equal(displayName('𐮷'.repeat(40)), '𐮷'.repeat(40)); // 40 文字ちょうどはそのまま
  assert.equal(displayName('𐮷'.repeat(41)), '𐮷'.repeat(40) + '…');
  assert.equal(displayName('a'.repeat(39) + '𐮷' + 'b'.repeat(5)), 'a'.repeat(39) + '𐮷' + '…'); // 40 文字目はペア丸ごと
});

test('空・null・undefined・site が null でも例外なく空文字を返す', () => {
  for (const v of ['', null, undefined]) { assert.equal(displayName(v), '', String(v)); assert.equal(siteName(v), '', String(v)); }
  assert.equal(siteName(null, 'ja'), '');
  assert.equal(displayName({}), ''); // 名前を何も持たない site
  assert.equal(displayName({ name: null, name_ja: null, name_en: null }, 'ja'), '');
});

test('汎用語ガード: 先頭節が汎用語だけの名前は節切りせず、40 文字キャップだけを適用する', () => {
  // 「公式サイト｜株式会社…」を「公式サイト」だけにするとサイトを同定できないため、節切りをせず全体を 40 文字で切る
  const capped = '公式サイト｜' + '株'.repeat(34) + '…'; // 全体 46 文字 → 先頭 40 文字＋…
  assert.equal(displayName('公式サイト｜' + '株'.repeat(40)), capped);
  assert.equal(displayName('ホームページ｜' + '株'.repeat(40)), 'ホームページ｜' + '株'.repeat(33) + '…'); // 全体 47 文字
  assert.equal(displayName('公式｜' + I20), '公式｜' + I20); // 短ければ切らずにそのまま（「公式」も汎用語）
  assert.equal(displayName('Official Site | ' + 'x'.repeat(40)), 'Official Site | ' + 'x'.repeat(24) + '…'); // 英語の汎用語も、大文字小文字を問わず当たる
  assert.equal(displayName('公式ＨＰ｜' + '株'.repeat(40)), '公式ＨＰ｜' + '株'.repeat(35) + '…'); // 全角の ＨＰ は NFKC で寄せて当たる
});

test('汎用語ガード: 汎用語を一部に含む固有名はガードに当たらず、従来どおり節切りされる（完全一致のみ）', () => {
  assert.equal(displayName('公式サイトウエダ｜' + I20), '公式サイトウエダ');
  assert.equal(displayName('ホームページ制作の店｜' + I20), 'ホームページ制作の店');
});

test('既知の限界: 先頭節が短い略称（AB 等）の名前は汎用語と区別できないため、従来どおり節切りされる', () => {
  // 「通助｜…」のような短い正式名を切るのが #267 の本命なので、短さ自体はガード条件にしない。略称も同じ扱いになる。
  assert.equal(displayName('AB｜' + I20), 'AB');
});

test('空白の集合は Python の re \\s と同じ（\\x85・\\x1c は空白として畳み・区切り、U+FEFF は空白でない）', () => {
  assert.equal(displayName('あ\x85い'), 'あ い'); // NEL は Python の \s に含まれる（JS の \s には含まれない）
  assert.equal(displayName('あ\x1cい'), 'あ い'); // FS も Python の \s に含まれる
  assert.equal(displayName('名前\x85-\x85' + I20), '名前'); // 区切りの前後の空白としても効く
  assert.equal(displayName('あ\ufeffい'), 'あ\ufeffい'); // U+FEFF は Python の \s に含まれないので畳まない（JS の \s との微差を寄せた結果）
});

test('実データ回帰: 長い <title> 由来の名前が先頭節だけになる', () => {
  assert.equal(displayName('Infigo online｜新感覚アートブランドが提案する、美しい発色のグラフィックアイテム｜インフィゴのオンラインショップ'), 'Infigo online');
  assert.equal(displayName('通助｜地域活性化・地域ブランド・マーケティング支援の会社'), '通助'); // 第 2 節中の '・' は空白を伴わないので節は増えない
});

test('実データ回帰: うぶごえナビの実例（26 文字）は JS では切らずにそのまま出す', () => {
  // 注意: Python 側（quality.py の check_name）はこの名前を name_list と判定するが、表示側の短縮条件は
  // 「全体 40 文字超」または「第 2 節以降の合計 20 文字以上」（REST_MIN=20）で、この実例は全体 26 文字・
  // 第 2 節 19 文字のためどちらの条件にも当たらず、JS の表示名としては切らないのが正しい結論になる。
  const n = 'うぶごえナビ｜産声が響く場所を、探そう。沖縄鹿児島…';
  assert.equal(displayName(n), n);
});

test('正式名: #167 の規則（画面の言語の名前があればそれ、無ければ言語共通の name。空文字は欠落扱い）', () => {
  const s = { name: '共通名', name_ja: '日本名', name_en: 'English Name' };
  assert.equal(siteName(s, 'ja'), '日本名');
  assert.equal(siteName(s, 'en'), 'English Name');
  assert.equal(siteName({ name: '共通名', name_ja: null, name_en: null }, 'ja'), '共通名');
  assert.equal(siteName({ name: '共通名', name_ja: '', name_en: '' }, 'en'), '共通名'); // 空文字は欠落と同じ
  assert.equal(siteName({ name: '共通名' }, 'ja'), '共通名');
});

test('表示名: site オブジェクト経由でも、言語の名前を選んでから短縮する', () => {
  const s = { name: '共通名', name_ja: '通助｜地域活性化・地域ブランド・マーケティング支援の会社', name_en: 'Foo | Home' };
  assert.equal(displayName(s, 'ja'), '通助');
  assert.equal(displayName(s, 'en'), 'Foo | Home'); // 英語名は短い 2 節名なので切らない
  assert.equal(displayName({ name: 'あ'.repeat(41) }, 'ja'), 'あ'.repeat(40) + '…'); // 言語名が無ければ name を短縮
});

test('別名: 文字列経路は MiseSiteName.display === MiseSiteDisplayName', () => {
  assert.equal(siteName.display, displayName);
  assert.equal(siteName.display('通助｜地域活性化・地域ブランド・マーケティング支援の会社'), '通助');
});

test('読み込み順と検査対象: index.html で /site-name.js?v=2 が app.js より前に読まれ、package.json の check に入っている', () => {
  const html = read('public/index.html');
  const nameAt = html.indexOf('/site-name.js?v=2'), appAt = html.indexOf('/app.js?v=');
  assert.ok(nameAt >= 0 && appAt > nameAt, 'site-name.js を app.js より前に読む（defer は記載順に実行される）');
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.scripts.check, /node --check public\/site-name\.js/);
});

test('検索経路に表示名を持ち込まない: MiseSiteDisplayName は src では seo.js（SSR の可視テキスト）だけに現れる', () => {
  for (const f of ['src/sites.js', 'src/index.js', 'src/intake.js']) assert.doesNotMatch(read(f), /MiseSiteDisplayName/, f);
  assert.match(read('src/seo.js'), /MiseSiteDisplayName/); // SSR のリンク文字だけは短縮の対象
});
