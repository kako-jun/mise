// 一覧の行（#166）: ファビコンはサイト名の左だけ・枠なし／サイト名より下は常に左端／リンク先ホスト名の表示。
// DOM の実測は実ブラウザで行う（PR に記録）。ここでは表示ホスト名の変換と、構造・CSS の取り決めを静的に守らせる。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';
import workerApp from '../src/index.js';

const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const hostJs = read('public/site-host.js'), css = read('public/style.css'), app = read('public/app.js');
const ctx = { URL, String, Error }; ctx.globalThis = ctx; vm.runInNewContext(hostJs, ctx);
const siteHost = ctx.MiseSiteHost;

test('siteHost: href と同じ URL のホスト名だけ（パス・クエリ・ポート・資格情報は出さない。www. はそのまま）', () => {
  assert.equal(siteHost('https://kinpusen.or.jp/'), 'kinpusen.or.jp');
  assert.equal(siteHost('https://www.example.com/a/b?q=1#x'), 'www.example.com');
  assert.equal(siteHost('http://example.com:8080/'), 'example.com');
  assert.equal(siteHost('https://user:pw@example.com/'), 'example.com');
  assert.equal(siteHost('https://EXAMPLE.com/'), 'example.com');
  assert.equal(siteHost('https://example.com/blog/'), 'example.com'); // サブディレクトリのサイトでもホスト名だけ
});

test('siteHost: 国際化ドメインは Unicode に戻す', () => {
  assert.equal(siteHost('https://日本語.jp/'), '日本語.jp');
  assert.equal(siteHost('https://例え.テスト/'), '例え.テスト');
  assert.equal(siteHost('https://xn--r8jz45g.xn--zckzah/'), '例え.テスト');
  assert.equal(siteHost('https://日本語-abc.co.jp/'), '日本語-abc.co.jp'); // 漢字+ラテン+ハイフンの混在は可
  assert.equal(siteHost('https://한국.example/'), '한국.example'); // ラテンと紛らわしくない 1 文字体系
  assert.equal(siteHost('https://xn--wgv71a119e.jp/'), '日本語.jp');
  assert.equal(siteHost('https://bücher.example/'), 'bücher.example');
  assert.equal(siteHost('https://xn--bcher-kva.example/'), 'bücher.example');
  assert.doesNotThrow(() => siteHost('https://xn--a-.example/')); // 壊れた punycode でも例外にしない
});

test('siteHost: 偽装になりうる IDN は punycode のまま（ホスト名全体）', () => {
  assert.equal(siteHost('https://xn--80ak6aa92e.com/'), 'xn--80ak6aa92e.com'); // キリル文字の apple 偽装
  assert.equal(siteHost('https://аррӏе.com/'), 'xn--80ak6aa92e.com');
  assert.equal(siteHost('https://www.xn--80ak6aa92e.com/'), 'www.xn--80ak6aa92e.com'); // 安全なラベルが混じっても全体を戻さない
  assert.equal(siteHost('https://pаypal.com/'), new URL('https://pаypal.com/').hostname); // キリル a がラテンに混在
  assert.match(siteHost('https://pаypal.com/'), /^xn--/);
  assert.match(siteHost('https://ηλ.example/'), /^xn--/); // ギリシャ
  assert.match(siteHost('https://日本語.xn--80ak6aa92e.com/'), /^日本語\.xn--|^xn--/); // 偽装ラベルを 1 つでも含めば全体を戻さない
  assert.equal(siteHost('https://日本語.xn--80ak6aa92e.com/'), 'xn--wgv71a119e.xn--80ak6aa92e.com');
  assert.equal(siteHost('https://ｅｘａｍｐｌｅ.com/'), 'example.com'); // 全角英数は URL の正規化で ASCII になる
});

test('siteHost: 不正・空・http(s) 以外は null（何も出さない）', () => {
  for (const v of [null, undefined, '', 'not a url', '/relative', 'javascript:alert(1)', 'data:text/html,x', 'ftp://example.com/']) assert.equal(siteHost(v), null, String(v));
});

test('行の構造: ファビコンは 1 行目（.site-head）のサイト名の左。説明文・タグ・所属は .site-content 直下（インデントしない）', () => {
  assert.match(app, /head\.append\(bullet,icon,title\)/);
  assert.match(app, /content\.append\(head\)/);
  assert.doesNotMatch(app, /li\.append\(icon/);
  assert.match(app, /li\.append\(content\)/);
  assert.match(app, /img\.width=16; img\.height=16/);
  assert.match(app, /icon\.setAttribute\('aria-hidden','true'\)/);
  assert.match(app, /img\.alt=''/);
  assert.match(app, /img\.addEventListener\('error',\(\)=>\{icon\.hidden=true/);
});

const rule = sel => { const out = []; for (const m of css.matchAll(/^([^{}\n]+)\{([^}]*)\}/gm)) if (m[1].split(',').map(s => s.trim()).includes(sel)) out.push(m[2]); return out.join(' '); };

test('CSS: .site-icon とその画像に枠・角丸・縁・下地を付けない（ダーク用の下地も無い）', () => {
  for (const sel of ['.site-icon', '.site-icon img']) {
    const r = rule(sel);
    assert.match(r, /border:\s*0/); assert.match(r, /border-radius:\s*0/); assert.match(r, /box-shadow:\s*none/); assert.match(r, /background:\s*none/);
  }
  assert.doesNotMatch(css, /html\[data-theme="dark"\] \.site-icon/);
  assert.doesNotMatch(css, /\.site-icon[^{]*\{[^}]*(?:rgba\(|#[0-9a-f]{3,6})/i);
  assert.match(rule('.site-icon'), /width:\s*16px/);
});

test('CSS: 行頭の中点は li::before（フォント依存）でなく、1 行目の flex 内の要素を文字のベースライン基準（align-items:baseline + 大文字高の半分 .357em だけ上げる）にそろえる（#183）', () => {
  assert.doesNotMatch(css, /(?:#directory-sites|#result-list) li::before/);
  assert.match(rule('.site-head'), /display:\s*flex/); assert.match(rule('.site-head'), /align-items:\s*baseline/); assert.match(rule('.site-bullet'), /translateY\(calc\(2\.5px - \.357em\)\)/); assert.match(rule('.site-icon'), /align-items:\s*center/); assert.match(rule('.site-icon'), /translateY\(calc\(8px - \.357em\)\)/);
  assert.doesNotMatch(css, /(?:#directory-sites|#result-list|#pick-list) li \{[^}]*display:\s*flex/);
});

test('ホスト名: サイト名の直後（同じ行）に 1 つだけ。aria-hidden にしない。案 B・切替は無い', () => {
  assert.doesNotMatch(css, /data-url-layout|site-host-below/); assert.doesNotMatch(app, /urllayout|urlLayout|site-host-below/);
  assert.equal((app.match(/className='site-host'/g) || []).length, 1);
  assert.match(rule('.site-host'), /overflow-wrap:\s*anywhere/);
  assert.doesNotMatch(rule('.site-host'), /break-all/); // 短いホスト名を文字単位に割らない
  assert.match(app, /globalThis\.MiseSiteHost \? globalThis\.MiseSiteHost\(value\) : null/); // site-host.js が無くても一覧は出す
  assert.match(app, /const host=siteHost\(site\.url\)/);
  assert.doesNotMatch(app, /site-host[^;\n]*aria-hidden/);
});

test('CSS: 行の高さは文字サイズに追従する（px 固定にしない）。サイト名の line-height も単位なし', () => {
  assert.match(rule('.site-head'), /line-height:\s*1\.46\b(?!\s*px)/);
  assert.doesNotMatch(css, /\.site-title[^{]*\{[^}]*line-height:\s*\d+px/);
  assert.match(rule('.site-bullet'), /height:\s*5px/); assert.match(rule('.site-icon'), /height:\s*16px/); // 中点・ファビコンの位置は em（.357em）で文字サイズに追従する
});

test('1 行目の並び: 名前・新規タブ・NEW・国旗・ホスト名', () => {
  const i = app.indexOf('function renderSite');
  const body = app.slice(i, app.indexOf('target.append(li)', i));
  const pos = k => body.indexOf(k);
  assert.ok(pos('newTabButton(href,site.name)') < pos("tag.textContent=' NEW'") && pos("tag.textContent=' NEW'") < pos('title.append(flag)') && pos('title.append(flag)') < pos("hs.className='site-host'"));
});

test('SSR: 一覧の行の構造はブラウザ描画と同じ（中点・サイト名・ホスト名、説明文は次の行）。ホスト名は 1 回だけ計算', () => {
  const seo = read('src/seo.js');
  assert.match(seo, /class="site-head"><span class="site-bullet" aria-hidden="true">/);
  assert.match(seo, /<p>\$\{s\.description_en/);
  assert.equal((seo.match(/MiseSiteHost\(/g) || []).length, 1);
});

test('縦フィード: カードにホスト名を 1 行（共有の site-host.js を使い、無くても動く）', () => {
  const feed = read('public/feed.js');
  assert.match(feed, /globalThis\.MiseSiteHost && globalThis\.MiseSiteHost\(s\.url\)/);
  assert.match(feed, /hs\.className = 'f-host'/);
  assert.match(read('public/feed.css'), /#feed \.f-host/);
});

// カテゴリ見出し行（#182）: サイト行と同じ構造（中点・16px 枠のフォルダ絵・本文）。SSR とクライアントで同じクラス構成。
test('カテゴリ見出し行: 中点とフォルダ絵（mask・currentColor・装飾）がサイト行と同じ構造で、SSR と app.js が一致する', () => {
  const seo = read('src/seo.js');
  const ssr = seo.match(/<div class="category\$\{[^}]*\}[^`]*?<\/h2><\/div>/)[0];
  assert.match(ssr, /<div class="site-head"><span class="site-bullet" aria-hidden="true"><\/span><span class="site-icon cat-icon" aria-hidden="true"><\/span><h2>/);
  assert.match(app, /hd\.className='site-head'/);
  assert.match(app, /bl\.className='site-bullet'; bl\.setAttribute\('aria-hidden','true'\)/);
  assert.match(app, /ci\.className='site-icon cat-icon'; ci\.setAttribute\('aria-hidden','true'\)/);
  assert.match(app, /hd\.append\(bl,ci,h\)/);
  assert.match(css, /\.site-icon\.cat-icon \{[^}]*background: currentColor;/);
  assert.match(css, /\.site-icon\.cat-icon \{[^}]*-webkit-mask: url\("data:image\/svg\+xml/);
  assert.match(css, /\.site-icon\.cat-icon \{[^}]*(?<!-webkit-)mask: url\("data:image\/svg\+xml/); // 無印の mask も別に検査（-webkit- に当たらせない）
  assert.match(css, /@media \(forced-colors: active\) \{[^}]*\.site-icon\.cat-icon[^}]*\.site-bullet::before[^}]*background: CanvasText;[^}]*forced-color-adjust: none;/);
  assert.doesNotMatch(css, /\.category::before/); // 旧い文字の中点は持たない
  assert.doesNotMatch(css, /\.category \{[^}]*padding-left/);
});

// サイト名の表示短縮（#267）: 可視テキスト（リンク文字・ピックアップのステータス行）だけを短縮し、正式名は aria-label・title にフルで残す
test('表示名(#267): 一覧のリンク文字とピックアップのステータス行は siteDisplayName 経由（共有 JS が無い場合は短縮せず正式名を出す）', () => {
  assert.match(app, /const siteDisplayName = site => globalThis\.MiseSiteDisplayName \? globalThis\.MiseSiteDisplayName\(site, language\) : siteName\(site\);/);
  const i = app.indexOf('function renderSite');
  const body = app.slice(i, app.indexOf('target.append(li)', i));
  assert.match(body, /const displayName=siteDisplayName\(site\); a\.textContent=displayName;/); // リンクの可視テキストは短縮
  assert.match(body, /newTabButton\(href,siteName\(site\)\)/); // 新規タブボタンの aria-label・title は正式名フル
  assert.match(app, /pickStatus\.textContent=`\$\{t\('picks'\)\} \$\{pickIndex%n\+1\} \/ \$\{n\}: \$\{siteDisplayName\(pickedSites\[pickIndex%n\]\)\}`;/); // ピックアップのステータス行も可視テキストなので短縮
});

test('表示名(#267)・名前の規則(#347): SSR のリンク文字は esc(MiseSiteDisplayName(s, SSR_LANG)) の形で、共有 JS を import で読む', () => {
  const seo = read('src/seo.js');
  assert.match(seo, /import '\.\.\/public\/site-name\.js';/);
  assert.match(seo, /esc\(globalThis\.MiseSiteDisplayName\(s, SSR_LANG\)\)/);
  assert.doesNotMatch(seo, /s\.name_en \|\| s\.name/); // 英語固定の直書きに戻さない（#347）
});

test('名前の規則(#347): SSR のカテゴリ名・国名・区画名・範囲ナビ文言も SSR_LANG 経由で選ぶ（英語の列・表を直書きしない）', () => {
  const seo = read('src/seo.js');
  assert.match(seo, /const SSR_LANG = 'en';/);
  assert.match(seo, /const categoryName = c => \[c\[SSR_LANG === 'ja' \? 'name_ja' : 'name_en'\], c\[SSR_LANG === 'ja' \? 'name_en' : 'name_ja'\]\]\.find\(v => v && v\.trim\(\)\) \|\| '';/); // app.js の name と同形（第一言語 → 第二言語、空白のみは欠け扱い）
  assert.match(seo, /const fmtCount = n => Number\(n\)\.toLocaleString\(SSR_LANG\);/); // 件数のロケールも SSR_LANG から導く
  assert.doesNotMatch(seo, /toLocaleString\('en-US'\)/); // 数値ロケールの直書きに戻さない
  assert.match(seo, /MISE_COUNTRIES\?\.\[code\]\?\.\[SSR_LANG\]/);
  assert.match(seo, /Intl\.DisplayNames\(\[SSR_LANG\]/);
  assert.match(seo, /MISE_REGIONS\?\.\[code\]\?\.\[SSR_LANG\]/);
  assert.match(seo, /MISE_SCOPE_DD_WORDS\[SSR_LANG\]/);
  assert.doesNotMatch(seo, /\)\.name_en/); // カテゴリ名の .name_en 直読みに戻さない（SQL の列名 c.name_en は対象外）
  assert.doesNotMatch(seo, /ch\.name_en|x\.name_en/);
});

// SSR の実行テスト（上の静的マッチだけでは「短縮→esc の順で実体参照が割れない」ことを固定できないため、実コード経路で確かめる）。
// 土台は tests/feed-entry.test.mjs と同じ: Workers の HTMLRewriter の #id に対する処理だけを Node で再現し、実 DB（migrations 適用済み）で app を叩く。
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
const ssrDb = new DatabaseSync(':memory:');
ssrDb.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)');
const MIG = new URL('../migrations/', import.meta.url);
for (const f of readdirSync(MIG).filter(f => f.endsWith('.sql')).sort()) ssrDb.exec(readFileSync(new URL(f, MIG), 'utf8'));
const ssrD1 = { prepare: sql => { const mk = args => ({ bind: (...a) => mk(a), all: async () => ({ results: ssrDb.prepare(sql).all(...args) }), first: async () => ssrDb.prepare(sql).get(...args) }); return mk([]); }, batch: async stmts => Promise.all(stmts.map(s => s.all())) };
const ssrAssets = { fetch: async () => new Response(read('public/index.html'), { headers: { 'content-type': 'text/html' } }) };
const ssrHtml = async p => { const r = await workerApp.request(p, { redirect: 'manual' }, { DB: ssrD1, ASSETS: ssrAssets }); assert.equal(r.status, 200, p); return r.text(); };

test('表示名(#267) SSR 実行: & を含む長い名前は、短縮された後に esc され、実体参照が途中で割れない', async () => {
  ssrDb.exec("INSERT INTO categories VALUES ('test-ssr-name',NULL,'テスト','Test SSR Name',999)");
  const add = ssrDb.prepare('INSERT INTO sites (id,url,name,description_ja,country_code,region_code) VALUES (?,?,?,?,?,?)');
  const join = ssrDb.prepare('INSERT INTO site_categories (site_id,category_id) VALUES (?,?)');
  // 節切りされず 40 文字で切る経路: 先頭 40 文字の中に & があり、esc を先にすると &amp; の途中（41 文字目付近）で切れてしまう形
  add.run('amp-cap', 'https://amp-cap.example/', 'Tom & Jerry ' + 'x'.repeat(40), 'fixture', 'JP', 'JP-13');
  join.run('amp-cap', 'test-ssr-name');
  // 先頭節だけに節切りされる経路: 先頭節の中に & がある形
  add.run('amp-clause', 'https://amp-clause.example/', 'Fish & Chips | Tasty seafood dishes and more from the harbour', 'fixture', 'JP', 'JP-13');
  join.run('amp-clause', 'test-ssr-name');
  const html = await ssrHtml('/all/?category=test-ssr-name');
  const anchors = [...html.matchAll(/<span class="site-title"><a href="[^"]*">([^<]*)<\/a>/g)].map(m => m[1]);
  // 短縮（コードポイント 40 文字＋…）→ esc の順なので、& は丸ごと &amp; になり、参照の途中で切れた欠片（&am… 等）は出ない
  assert.ok(anchors.includes('Tom &amp; Jerry ' + 'x'.repeat(28) + '…'), anchors.join(' / '));
  assert.ok(anchors.includes('Fish &amp; Chips'), anchors.join(' / '));
  assert.doesNotMatch(html, /&(?:a|am|amp)?…/); // 切断で生じた実体参照の欠片
  assert.doesNotMatch(html, /Tom & Jerry|Fish & Chips/); // 生の & のまま出ていない
});

test('名前の規則(#347) SSR 実行: 共有の #167 規則に SSR の言語（英語）を渡す — name_en があればそれ、無ければ共通名 name、日本語名は出ない', async () => {
  ssrDb.exec("INSERT INTO categories VALUES ('test-ssr-lang',NULL,'テスト言語','Test SSR Lang',998)");
  const add = ssrDb.prepare('INSERT INTO sites (id,url,name,name_ja,name_en,description_ja,country_code,region_code) VALUES (?,?,?,?,?,?,?,?)');
  const join = ssrDb.prepare('INSERT INTO site_categories (site_id,category_id) VALUES (?,?)');
  add.run('lang-en', 'https://lang-en.example/', 'Common Name A', '日本語の名前A', 'English Name A', 'fixture', 'JP', 'JP-13');
  join.run('lang-en', 'test-ssr-lang');
  add.run('lang-fallback', 'https://lang-fallback.example/', 'Common Name B', '日本語の名前B', null, 'fixture', 'JP', 'JP-13');
  join.run('lang-fallback', 'test-ssr-lang');
  const html = await ssrHtml('/all/?category=test-ssr-lang');
  const anchors = [...html.matchAll(/<span class="site-title"><a href="[^"]*">([^<]*)<\/a>/g)].map(m => m[1]);
  assert.ok(anchors.includes('English Name A'), anchors.join(' / ')); // name_en（SSR の言語の名前）が優先
  assert.ok(anchors.includes('Common Name B'), anchors.join(' / ')); // name_en が無ければ共通名へフォールバック（#167）
  assert.doesNotMatch(html, /日本語の名前A|日本語の名前B/); // 日本語名は SSR に出ない（ページ言語が英語のため。規則は画面側と同一）
  assert.match(html, /› Test SSR Lang/); // カテゴリ名（パンくず）も SSR の言語の名前
  assert.doesNotMatch(html, /テスト言語/);
});

test('名前の規則(#347) SSR 実行: カテゴリ名は app.js と同じ規則 — name_en が空・空白のみなら name_ja へフォールバックする', async () => {
  ssrDb.exec("INSERT INTO categories VALUES ('test-cat-empty-en',NULL,'空カテゴリ','',995)");
  ssrDb.exec("INSERT INTO categories VALUES ('test-cat-blank-en',NULL,'空白カテゴリ','   ',994)");
  const add = ssrDb.prepare('INSERT INTO sites (id,url,name,description_ja,country_code,region_code) VALUES (?,?,?,?,?,?)');
  const join = ssrDb.prepare('INSERT INTO site_categories (site_id,category_id) VALUES (?,?)');
  add.run('cat-empty-site', 'https://cat-empty.example/', 'Cat Empty Site', 'fixture', 'JP', 'JP-13');
  join.run('cat-empty-site', 'test-cat-empty-en');
  add.run('cat-blank-site', 'https://cat-blank.example/', 'Cat Blank Site', 'fixture', 'JP', 'JP-13');
  join.run('cat-blank-site', 'test-cat-blank-en');
  const htmlEmpty = await ssrHtml('/all/?category=test-cat-empty-en');
  assert.match(htmlEmpty, /› 空カテゴリ/); // name_en が空文字なら name_ja を出す（app.js の name と同じ）
  const htmlBlank = await ssrHtml('/all/?category=test-cat-blank-en');
  assert.match(htmlBlank, /› 空白カテゴリ/); // 空白のみも欠け扱いで name_ja を出す
});
