import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import { inlineScriptHashes, pageCsp } from '../src/security.js';
import { wantsNoindex, isFeedView } from '../src/seo.js';

// 縦フィードの試作ビュー(?view=feed。#52)。DOM を使う IIFE なので、通常表示を変えないこと・CSP と第三者アクセスの規約を静的に守らせる。
const read = f => readFileSync(new URL('../public/' + f, import.meta.url), 'utf8');
const feedCss = read('feed.css');
const html = read('index.html'), appJs = read('feed.js'), libJs = read('feed-lib.js'), css = read('feed.css');
const js = appJs + '\n' + libJs;
const lib = (() => { const ctx = { globalThis: null, URL, Date, Math, Number, Object, JSON, Array, String, Map }; ctx.globalThis = ctx; vm.runInNewContext(libJs, ctx); return ctx.MiseFeedLib; })();

test('index.html: 試作ビューの読み込みフックは ?view=feed のときだけ feed.css / feed.js を足す', () => {
  const hook = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes('feed.js'));
  assert.ok(hook, 'フックがある');
  assert.match(hook, /get\("view"\) === "feed"/);
  assert.match(hook, /feed-lib\.js[\s\S]*feed\.js/, 'lib を先に読む');
  assert.match(hook, /async = false/, '動的 script は順序保証のため async=false');
  assert.ok(!/<(link|script)[^>]+feed/.test(html), '通常表示は feed を静的に読み込まない');
  assert.ok(!/<(link|script)[^>]+feed\./.test(html), 'タグとして直接は読まない');
});

test('CSP: フックのインラインスクリプトはハッシュで許可され、feed.js は同一オリジン(script-src self)で読める', async () => {
  const hashes = await inlineScriptHashes(html);
  const csp = pageCsp(hashes);
  assert.match(csp, /script-src 'self' 'sha256-/);
  assert.ok(hashes.length >= 3);
  assert.match(csp, /style-src 'self'(;|$)/, 'インライン style は許さない');
});

test('feed.js: 第三者へアクセスしない(外部 URL・https サムネ・eval・インライン style 属性を持たない)', () => {
  const code = js.replace(/^\s*\/\/.*$/gm, '');
  const urls = [...code.matchAll(/https?:\/\/[^\s'"`)]+/g)].map(m => m[0]);
  assert.deepEqual(urls.filter(u => u !== 'http://www.w3.org/2000/svg'), [], 'SVG 名前空間以外の絶対 URL なし');
  assert.ok(!/\beval\(|new Function\(|setAttribute\('style'|\.cssText/.test(code));
  assert.ok(!/@import|url\(\s*['"]?https?:/.test(css), 'css も外部を読まない');
});

test('feed.js: 端末内保存は try/catch で包む(使えなくても動く)', () => {
  const direct = js.split('\n').filter(l => /\b(localStorage|sessionStorage|indexedDB)\s*[.[]/.test(l) && !/try\s*\{/.test(l) && !/^\s*\/\//.test(l));
  assert.deepEqual(direct, [], 'storage への直接アクセスは try の行だけ');
});

test('feed.js: public/ に画像を置かない規約(.webp は R2 経由)のため、モックのサムネ読み込みは持たない', () => {
  assert.ok(!/_mock-thumbs/.test(js));
});

test('thumbOf: 同一オリジンの絶対パスだけ(//host・/\\host・https・data は不可)', () => {
  const O = 'https://mise.example';
  for (const ok of ['/thumb/a.webp', '/thumb/a.webp?v=1x2y', '/x/y.png']) assert.equal(lib.thumbOf(ok, O), ok, ok);
  for (const ng of ['https://evil.example/a.png', '//evil.example/a.png', '/\\evil.example/a.png', '/\\\\evil.example/a.png', 'data:image/png;base64,AA', 'javascript:alert(1)', 'a.png', '', null, undefined, 5, '/a\n.png']) assert.equal(lib.thumbOf(ng, O), null, String(ng));
});

test('safeHttpUrl: http(s) だけ。javascript: / data: / vbscript: / 相対 / 不正は null。カードは安全な URL のときだけ開くリンクを作る', () => {
  assert.equal(lib.safeHttpUrl('https://example.jp/a'), 'https://example.jp/a');
  assert.equal(lib.safeHttpUrl('http://example.jp'), 'http://example.jp/');
  for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', ' javascript:alert(1)', 'data:text/html,x', 'vbscript:msgbox(1)', '/relative/path', 'example.jp', '//example.jp', 'not a url', '', null, undefined]) assert.equal(lib.safeHttpUrl(bad), null, String(bad));
  assert.match(appJs, /const href = L\.safeHttpUrl\(s\.url\);\s*if \(href\) \{[\s\S]*?a\.className = 'f-open'; a\.href = href;[\s\S]*?external\.className = 'f-open-new'; external\.href = href;/);
  assert.ok(!/\.href = s\.url/.test(appJs));
});

test('長文: 実データが無いカードに長文欄を出さない。ダミーは ?mock=1 のときだけ', () => {
  assert.match(appJs, /const useMock = params\.get\('mock'\) === '1';/);
  assert.match(appJs, /if \(!useMock\) return null;/);
  assert.match(appJs, /const lt = longText\(s\);\s*if \(lt\) \{/);
});

test('order: 同じ seed・now なら同じ並び。new は更新の新しい順。入力を壊さない', () => {
  const now = Date.parse('2026-11-18T00:00:00Z');
  const sites = Array.from({ length: 50 }, (_, i) => ({ id: 's' + String(i).padStart(2, '0'), source_updated_at: new Date(now - i * 86400000 * 5).toISOString() }));
  const o = (sort, seed) => Array.from(lib.order(sites, { sort, seed, now, boost: 1.5, halfLifeDays: 60 }), s => s.id);
  assert.deepEqual(o('mix', 'abc'), o('mix', 'abc'));
  assert.notDeepEqual(o('mix', 'abc'), o('mix', 'abd'));
  assert.deepEqual([...o('mix', 'abc')].sort(), sites.map(s => s.id).sort(), '全件を重複なく並べる');
  assert.deepEqual(o('new', 'x').slice(0, 3), ['s00', 's01', 's02']);
  assert.equal(sites[0].id, 's00');
  // 新しいサイトほど先頭に来やすい(多数の seed の平均順位)
  const avg = id => { let t = 0; for (let k = 0; k < 200; k++) t += o('mix', 'k' + k).indexOf(id); return t / 200; };
  assert.ok(avg('s00') < avg('s49'));
});

test('inScope / covers: 範囲の絞り込みと、取り直しが要るかの判定', () => {
  const tokyo = { country_code: 'JP', region_code: 'JP-13' }, us = { country_code: 'US', region_code: 'US-CA' };
  assert.ok(lib.inScope(tokyo, 'all') && lib.inScope(tokyo, 'jp') && lib.inScope(tokyo, 'jp-13'));
  assert.ok(!lib.inScope(us, 'jp') && !lib.inScope(tokyo, 'jp-14'));
  assert.ok(lib.covers('all', true, 'jp-13') && lib.covers('jp', true, 'jp-13') && lib.covers('jp-13', false, 'jp-13'));
  assert.ok(!lib.covers('all', false, 'jp'), '上限で切れた読み込みは範囲を含むとは言えない');
  assert.ok(!lib.covers('jp', true, 'all') && !lib.covers('jp', true, 'us') && !lib.covers('jp', true, 'jp2-1'));
  assert.ok(!lib.covers(null, false, 'jp'));
});

test('「見た」JSON の読み込み: 1MB 超・形違い・不正なキーは拒否/除外', () => {
  const ok = JSON.stringify({ v: 1, sites: { 'collected-a': '2026-11-01T00:00:00Z', 'dev-seed-00001': '2026-11-02T00:00:00Z' } });
  assert.deepEqual(Object.keys(lib.parseSeenImport(ok)), ['collected-a', 'dev-seed-00001']);
  const mixed = lib.parseSeenImport(JSON.stringify({ v: 1, sites: { 'ok-id': '2026-11-01', '<script>': '2026-11-01', 'a b': '2026-11-01', ['x'.repeat(129)]: '2026-11-01', 'bad-date': 'zzz', 'num': 5 } }));
  assert.deepEqual(Object.keys(mixed), ['ok-id']);
  assert.equal(lib.parseSeenImport('x'.repeat(lib.SEEN_MAX_BYTES + 1)), null);
  for (const bad of ['', 'not json', '[]', 'null', '{"v":2,"sites":{}}', '{"v":1,"sites":[]}', '{"v":1}', 5]) assert.equal(lib.parseSeenImport(bad), null, String(bad));
  assert.match(appJs, /f\.size > L\.SEEN_MAX_BYTES/);
});

test('seo: ?view=feed は noindex、無ければ付かない(検索結果の noindex は従来どおり)', () => {
  const sp = q => new URL('https://x.example/jp/' + q).searchParams;
  assert.equal(isFeedView(sp('?view=feed')), true);
  assert.equal(wantsNoindex(sp('?view=feed')), true);
  assert.equal(wantsNoindex(sp('?view=feed&category=x')), true);
  assert.equal(wantsNoindex(sp('')), false);
  assert.equal(wantsNoindex(sp('?category=government')), false);
  assert.equal(wantsNoindex(sp('?view=list')), false);
  assert.equal(wantsNoindex(sp('?q=abc')), true);
  assert.equal(wantsNoindex(sp('?tag=abc')), true);
  assert.match(readFileSync(new URL('../src/seo.js', import.meta.url), 'utf8'), /if \(wantsNoindex\(url\.searchParams\)\) rw\.on\('head'/);
});

// フックを疑似 document で実行する。scripts は head に積まれたもの、timers は setTimeout の予約
function runHook() {
  const hook = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes('feed.js'));
  const classes = new Set(), head = [], timers = [];
  const el = tag => ({ tag, remove() { this.removed = true; } });
  const document = { documentElement: { classList: { add: c => classes.add(c), remove: c => classes.delete(c) } }, head: { append: e => head.push(e) }, createElement: el, getElementById: () => null };
  vm.runInNewContext(hook, { URLSearchParams, document, location: { search: '?view=feed' }, setTimeout: (fn, ms) => timers.push({ fn, ms }) });
  return { classes, head, timers };
}

test('フック: 読み込みに失敗(onerror)・起動しない(タイムアウト)ときは feed-mode を外して通常表示に戻す', () => {
  const a = runHook();
  assert.ok(a.classes.has('feed-mode'));
  const scripts = a.head.filter(e => e.tag === 'script'); assert.equal(scripts.length, 2);
  scripts[1].onerror();
  assert.ok(!a.classes.has('feed-mode'), 'feed.js の失敗');
  assert.ok(a.head.find(e => e.tag === 'link').removed, 'feed.css も外す');
  const b = runHook(); b.head.filter(e => e.tag === 'script')[0].onerror();
  assert.ok(!b.classes.has('feed-mode'), 'feed-lib.js の失敗');
  const c = runHook(); assert.equal(c.timers.length, 1); assert.equal(c.timers[0].ms, 10000);
  c.timers[0].fn();
  assert.ok(!c.classes.has('feed-mode'), '起動しないまま 10 秒');
});

test('fmtCount: 表示言語に合わせた桁区切り。数でない値は NaN と出さず空文字', () => {
  assert.equal(lib.fmtCount(101868, 'en'), '101,868');
  assert.equal(lib.fmtCount(101868, 'ja'), '101,868');
  assert.equal(lib.fmtCount(0, 'ja'), '0');
  for (const bad of [undefined, null, NaN, '', 'x']) assert.equal(lib.fmtCount(bad, 'ja'), '', String(bad));
  assert.match(appJs, /String\(n\)\.padStart\(6, '0'\)/, 'SEEN の固定桁は変えない');
});

test('フォルダのフィードは API でカテゴリを絞り、一覧の並びを使う', () => {
  assert.match(appJs, /query\.set\('category', path\.at\(-1\)\)/);
  assert.match(appJs, /if \(requestedPath\.length \|\| filtered\) return all;/);
});

test('「最初に戻る」「並びを変えてもう一度」は先頭カードへフォーカスを移し、連続操作の基準も 0 にする', () => {
  assert.match(appJs, /top\.addEventListener\('click', \(\) => \{ navTarget = 0;.*const c = go\(0\); if \(c\) c\.focus\(\{ preventScroll: true \}\); \}\);/);
  assert.match(appJs, /renderList\(\); const c = go\(0, true\); if \(c\) c\.focus\(\{ preventScroll: true \}\); \}\); row\.append\(re\);/);
});

test('feed.js: feed-mode が無い（フックが通常表示へ戻した後に届いた）ときは #feed を作らず keydown も奪わない', () => {
  const calls = { created: 0, listeners: [], appended: 0, fetched: 0 };
  const doc = { readyState: 'complete', documentElement: { classList: { contains: () => false } },
    createElement: () => { calls.created++; return {}; }, body: { append: () => calls.appended++ }, addEventListener: (...a) => calls.listeners.push(a[0]), querySelector: () => null };
  const ctx = { document: doc, MiseFeedLib: lib, matchMedia: () => ({ matches: false }), navigator: {}, location: { search: '?view=feed', pathname: '/', origin: 'https://x.example' },
    URLSearchParams, URL, Date, Math, JSON, Number, Object, Array, String, Map, Set, Promise, setTimeout, clearTimeout, fetch: () => { calls.fetched++; return Promise.reject(Error('no')); },
    addEventListener: (...a) => calls.listeners.push(a[0]), ResizeObserver: class {}, IntersectionObserver: class {}, CustomEvent: class {} };
  ctx.window = ctx;
  vm.runInNewContext(appJs, ctx);
  assert.deepEqual(calls.listeners, [], 'window/document にリスナーを足さない');
  assert.equal(calls.created, 0); assert.equal(calls.appended, 0); assert.equal(calls.fetched, 0);
});

// サムネのパン(#173)
test('panGeometry: 見切れ幅が 8px 以上のときだけ移動量を返す(境界・枠より狭い・縦長・0/NaN)', () => {
  const g = lib.panGeometry;
  // 枠 390x445 に 320x200(1.6:1)→ 画像の実幅 712、見切れ 322、片側 161
  assert.deepEqual({ ...g(390, 445, 320, 200) }, { w: 712, px: 161 });
  assert.deepEqual({ ...g(100, 100, 108, 100) }, { w: 108, px: 4 }, 'ちょうど 8px は動かす');
  assert.equal(g(100, 100, 107.99, 100), null, '8px 未満は動かさない');
  assert.equal(g(500, 100, 160, 100), null, '画像が枠より狭い(枠幅 500 > 160)');
  assert.equal(g(400, 400, 100, 200), null, '縦長画像(幅が枠に届かない)');
  for (const bad of [[0, 100, 320, 200], [100, 0, 320, 200], [100, 100, 0, 200], [100, 100, 320, 0], [NaN, 100, 320, 200], [100, 100, 320, NaN], [100, 100, Infinity, 200], [-1, 100, 320, 200], ['100', 100, 320, 200]]) assert.equal(g(...bad), null, JSON.stringify(bad));
});

test('feed.css: パンは prefers-reduced-motion: no-preference の中だけ。離れたカードは paused で止めた位置に留め、表示中(.is-active)だけ running', () => {
  const uses = [...css.matchAll(/animation\s*:[^;}]*f-pan[^;}]*/g)];
  assert.equal(uses.length, 1, 'f-pan を使う animation は 1 か所');
  const at = css.indexOf(uses[0][0]);
  const media = css.lastIndexOf('@media', at), open = css.indexOf('{', media), close = (() => { let d = 0; for (let i = open; i < css.length; i++) { if (css[i] === '{') d++; else if (css[i] === '}' && --d === 0) return i; } return -1; })();
  assert.ok(media >= 0 && at > open && at < close, '@media の中');
  assert.match(css.slice(media, open), /prefers-reduced-motion:\s*no-preference/);
  const inner = css.slice(open, close);
  assert.match(inner, /#feed \.f-hero\s*>\s*img\[data-pan\]\s*\{[^}]*animation-play-state:\s*paused/, '基本は paused(消すと translate が 0 に戻って飛ぶ)');
  assert.match(inner, /#feed \.f-card\.is-active \.f-hero\s*>\s*img\[data-pan\]\s*\{\s*animation-play-state:\s*running/, '.is-active のときだけ running');
  assert.ok(!/\.is-active[^{]*\{[^}]*animation\s*:/.test(inner), '.is-active 側で animation 自体は付け外ししない');
  // 入場時に飛ばない: 半周期ぶんの負の delay で中央から始める
  assert.match(uses[0][0], /ease-in-out\s+calc\(var\(--pan-sec\)\s*\/\s*-2\)\s+infinite\s+alternate/, '負の animation-delay で中央から始める');
  const kf = css.match(/@keyframes f-pan\s*\{([\s\S]*?\})\s*\}/);
  assert.ok(kf, 'keyframes がある');
  assert.ok(!/transform/.test(kf[1]) && /translate/.test(kf[1]), 'keyframes 全体が translate だけ(transform を重ねない)');
});

test('feed.js: 寸法が変わったら、表示中でないカードの data-pan と --pan-w/--pan-px を消してから表示中のカードだけ測り直す', () => {
  const ro = appJs.match(/new ResizeObserver\(\(\) => \{([^}]*)\}\)\.observe\(scroller\)/);
  assert.ok(ro, 'scroller の ResizeObserver がある');
  assert.match(ro[1], /clearIdlePan\(\);\s*panFit\(activeHeroes\(\)\)/, '解除→表示中だけ再計算の順');
  const fn = appJs.match(/function clearIdlePan\(\) \{([^\n]*)\}\n/);
  assert.ok(fn, 'clearIdlePan がある');
  assert.match(fn[1], /\.f-card:not\(\.is-active\) \.f-hero/);
  assert.match(fn[1], /delete el\.dataset\.pan/);
  assert.match(fn[1], /removeProperty\('--pan-w'\)/);
  assert.match(fn[1], /removeProperty\('--pan-px'\)/);
  assert.ok(!/clientWidth|clientHeight|getBoundingClientRect|offsetWidth|offsetHeight/.test(fn[1]), '読まない(強制レイアウトを起こさない)');
});

test('feed(#198): ヘッダーに帯(背景・ぼかし・下線)がなく、検索欄は通常画面と同じ作り、猫サーフィンのカウンターがある', () => {
  const bar = css.match(/#feed \.f-bar \{[^}]*\}/)[0];
  assert.ok(!/background|backdrop-filter|border-bottom/.test(bar), '帯の見た目を持たない');
  assert.match(css, /#feed \.f-card \{[^}]*height: 100dvh/, 'カードは全画面');
  assert.match(appJs, /placeholder: ' '/, '通常画面と同じ空白の placeholder(「サイトを検索」を見せない)');
  assert.match(appJs, /f-search-clear/, 'クリアボタン');
  assert.match(appJs, /surfCounter\(\)/); assert.match(appJs, /padStart\(6, '0'\)/, '6 桁ゼロ埋め');
  const motion = css.match(/@media \(prefers-reduced-motion: no-preference\) \{[^@]*f-surf-rig[\s\S]*?\n\}/)[0];
  assert.match(motion, /f-surf-hop/, '猫の動きは reduced-motion では付かない');
  assert.ok(existsSync(new URL('../public/fonts/mise-dot-digits-v1.woff2', import.meta.url)) && existsSync(new URL('../public/licenses/PressStart2P-OFL.txt', import.meta.url)), 'フォントとライセンスを同梱');
});

test('feed(#277): 「見た」は 60% 以上のカードが現在になった瞬間(キー・ボタン)か、止まって境界に揃った瞬間(指・ホイール)に数え、通過点・二重は数えない', () => {
  assert.match(appJs, /IN_VIEW_THRESHOLD = 0\.6;/); assert.ok(!/SEEN_DWELL_MS|dwell/.test(appJs), '滞在待ちを置かない');
  assert.match(appJs, /settled = navTarget === current;/, '即時はキー・ボタンの送り先に着いたときだけ');
  assert.match(appJs, /if \(settled\) countSeen\(\); else scheduleSeen\(\);/);
  assert.match(appJs, /scroller\.addEventListener\('scrollend', \(\) => \{ lastScrollAt = -1e9; seenIfSettled\(\); \}\)/, 'scrollend で即確定');
  assert.match(appJs, /Math\.abs\(c\.offsetTop - scroller\.scrollTop\) > 2\) return false/, '境界に揃っていなければ数えない');
  assert.match(appJs, /scroller\.scrollTop === y\) seenIfSettled\(\); else scheduleSeen\(\)/, '位置が動いている間は待つ');
  assert.match(appJs, /function markSeen\(site\) \{\s*if \(!site \|\| seen\.sites\[site\.id\]\) return;/, '二重に数えない');
});

test('feed(#292): 「自動」ボタンはなく自動送りは常に有効・保存値は読まない・手動操作の待ちを入れずバーは止まった瞬間に始まる', () => {
  assert.ok(!/f-auto\b|autoOn|setAuto|autoLabel|autoName|AUTO_KEY|mise-feed-auto/.test(appJs), 'feed.js にボタン・オン/オフ・保存キーを残さない');
  assert.ok(!/f-auto\b/.test(feedCss), 'CSS にも残さない');
  assert.ok(!/auto(Label|Name|On|Off|Title)/.test(appJs), '全言語の文言から外す');
  assert.ok(!/poke/.test(appJs) && !/poke/.test(read('feed-lib.js')), 'wheel/touch/pointerdown/keydown で待ちを入れない(遅れの原因)');
  assert.match(appJs, /visibilitychange', \(\) => \{ if \(!document\.hidden\) \{ auto\.restart\(\)/, 'タブ復帰は待たず 0 から');
  assert.match(appJs, /\|\| reduced\.matches;/, '動きを減らす設定では自動送りしない'); assert.match(appJs, /reduced\.addEventListener\('change', kick\)/);
  assert.match(appJs, /role: 'button', tabindex: '0', 'aria-label': t\('autoPause'\), 'aria-pressed': 'false'/, 'バーが一時停止の操作になる(WCAG 2.2.2)');
  assert.match(appJs, /ae !== c && c\.contains\(ae\)\) return true/, 'カード内のフォーカスで進めない(:focus-visible の条件なし)');
  assert.ok(/\.f-progress \{[^}]*pointer-events: none/.test(feedCss) && !/f-progress::before/.test(feedCss), 'バーはポインタを受けない(下端のスワイプを飲み込まない)');
  assert.match(appJs, /AUTO_TAP_PX = 24/); assert.match(appJs, /scroller\.addEventListener\('click'/, '下端のタップはスクロール面で拾う'); assert.match(appJs, /progress\.inert = true/, '最初から inert');
  assert.match(appJs, /moving: !atEnd && autoMoving\(now\)/); assert.match(appJs, /!!touch \|\| !!settleRaf \|\| now - lastScrollAt < 150/);
  assert.match(feedCss, /\.f-progress\[data-state="moving"\]/);
});

test('feed(#276): 戻る矢印(.f-directory)とスコア(.f-surf)に枠・輪郭・背景の枠を付けない', () => {
  const cssRule = sel => feedCss.split('\n').filter(l => l.startsWith(sel)).join('\n');
  for (const sel of ['#feed .f-directory, ', '#feed .f-surf { ']) { const r = cssRule(sel); assert.match(r, /border: 0;/, sel); assert.match(r, /background: transparent;/, sel); assert.ok(!/backdrop-filter|border: 1px|box-shadow/.test(r), sel); }
});

test('feed.js: 国・地域は一覧と同じ規則(国名テキストを出さない)・タグは一覧の宛先へのリンク(#202)', () => {
  const place = appJs.slice(appJs.indexOf('function place(s)'), appJs.indexOf('// ---- カード ----'));
  assert.ok(!/info\[language\]/.test(place), '国名を表示テキストにしない');
  assert.match(place, /MiseCountry.el/, '旗は MiseCountry に集約（旗が無いコードは国コードのバッジ）');
  assert.match(place, /region\[language\]/, '区画名だけを出す');
  assert.match(place, /aria-label/);
  assert.match(appJs, /className = 'f-tag'[\s\S]*a\.href = tagHref\(tg\.ja\)/, 'タグは a.f-tag で tagHref へ');
  assert.match(appJs, /searchParams\.append\('tag', key\)/, '一覧の tagUrl と同じ ?tag=');
  assert.match(css, /#feed \.f-tag[^{]*\{[^}]*padding: 9px 0; margin: -9px 0/, '押せる範囲 36px(#238)');
  assert.match(css, /#feed \.f-tag::before \{ content: '#'/, '# 表記を維持');
  assert.match(css, /#feed \.f-place\[hidden\] \{ display: none; \}/);
});

// 縦フィードの現在位置(#204): 読み込み済み件数を分母にし、続き・失敗では + を付けて不正確な分数を出さない
test('navPosition は分母が確定しないとき + を付け、範囲に丸める', () => {
  assert.equal(lib.navPosition(0, 120, false, 'ja').text, '1 / 120');
  assert.equal(lib.navPosition(2, 1200, false, 'en').text, '3 / 1,200');
  assert.equal(lib.navPosition(2, 500, true, 'ja').text, '3 / 500+');
  assert.equal(lib.navPosition(120, 120, false, 'ja').cur, 120, '終了カード(current=件数)は分母に丸める');
  assert.equal(lib.navPosition(-5, 10, false, 'ja').cur, 1);
  assert.equal(lib.navPosition(0, 0, false, 'ja'), null);
  assert.equal(lib.navPosition(0, NaN, true, 'ja'), null);
});
test('縦フィードの位置表示は押せない・読み上げ控えめ・ボタンは44px以上', () => {
  assert.match(appJs, /'f-pos', \{ 'aria-live': 'off' \}/);
  assert.match(css, /\.f-pos \{[^}]*pointer-events: none/);
  assert.match(css, /\.f-nav button \{ width: 44px; height: 44px/);
});
test('index.html は feed.css / feed-lib.js / feed.js を ?v= 付きで参照する(キャッシュ版の上げ忘れ防止は変更時に手で上げる)', () => {
  for (const f of ['feed.css', 'feed-lib.js', 'feed.js']) assert.match(html, new RegExp('/' + f.replace('.', '\\.') + '\\?v=\\d+'));
  assert.equal(lib.navPosition(0, 500, true, 'en').denom, '500+');
});

test('makeAutoAdvance: 間隔で進み、停止・手動操作・終了で止まり、restart・paused・moving・held の挙動(#199, #292)', () => {
  const a = lib.makeAutoAdvance({ interval: 1000, resumeDelay: 300 });
  const run = { paused: false, held: false, moving: false, atEnd: false };
  let now = 0, adv = 0, last;
  const frames = (ms, ctx = run) => { for (let i = 0; i < ms / 50; i++) { now += 50; last = a.tick(now, ctx); if (last.advance) adv++; } };
  a.tick(now, run);
  frames(950); assert.equal(adv, 0); assert.ok(last.progress > .9 && last.state === 'running');
  frames(100); assert.equal(adv, 1); // 1000ms で 1 回
  frames(850); assert.equal(adv, 1); frames(100); assert.equal(adv, 2); // 続けて進む
  // restart(タブ復帰): 進行を捨て、待たずに 0 から interval 数え直す
  adv = 0; frames(500); a.restart(); frames(50); assert.equal(last.state, 'running'); assert.ok(last.progress <= .06);
  frames(900); assert.equal(adv, 0); frames(100); assert.equal(adv, 1);
  // paused(読んでいる人が止めた): 位置で凍り、解けたらその位置から続く(待ち無し・巻き戻さない)
  adv = 0; frames(500); const pp = last.progress; frames(5000, { ...run, paused: true }); assert.equal(adv, 0); assert.equal(last.state, 'paused'); assert.equal(last.progress, pp);
  frames(50); assert.equal(last.state, 'running'); assert.ok(last.progress > pp); frames(350); assert.equal(adv, 0); frames(150); assert.equal(adv, 1);
  // moving(指・スクロール・寄せ中, #292): 進行を 0 に捨てて待ち、止まった瞬間に待ち無しで 0 から数え直す(resumeDelay を挟まない)
  adv = 0; frames(500); frames(5000, { ...run, moving: true }); assert.equal(adv, 0); assert.equal(last.state, 'moving'); assert.equal(last.progress, 0);
  frames(50); assert.equal(last.state, 'running'); assert.ok(last.progress > 0 && last.progress <= .06, '止まった次のフレームから伸びる'); frames(900); assert.equal(adv, 0); frames(100); assert.equal(adv, 1);
  // held: 進めず進行を保つ。解けたら resumeDelay 待って最初から
  adv = 0; frames(500); const p = last.progress; frames(5000, { ...run, held: true }); assert.equal(adv, 0); assert.equal(last.state, 'held'); assert.equal(last.progress, p);
  frames(250); assert.equal(last.state, 'quiet'); frames(950); assert.equal(adv, 0); frames(350); assert.equal(adv, 1);
  // オフ・終了カードでは進まず 0。巻き戻しの合図も出さない
  adv = 0; frames(5000, { ...run, atEnd: true }); assert.equal(adv, 0); assert.equal(last.state, 'off');
  // reset(カード切替)で進行だけ 0 に
  frames(500); a.reset(); frames(600); assert.equal(adv, 0);
  // 長い空白(タブ復帰)でも 1 フレームは 100ms までしか進めない
  a.tick(now += 60000, run); assert.equal(adv, 0);
});

test('makeAutoAdvance: 長い隙間(タブ非表示・画面ロック)の後は待たず 0 から数え直す・時間ぴったりで進む(#199)', () => {
  const run = { paused: false, held: false, moving: false, atEnd: false };
  const a = lib.makeAutoAdvance({ interval: 1000, resumeDelay: 300 });
  let now = 0; a.tick(now, run);
  for (let i = 0; i < 10; i++) { now += 50; a.tick(now, run); } // 500ms 進む
  now += 60000; let r = a.tick(now, run); // 隙間
  assert.equal(r.advance, false); assert.equal(r.state, 'running'); assert.ok(r.progress <= .1, '隙間の後は 0 から数え直す(待たない)');
  let adv = 0; for (let i = 0; i < 30; i++) { now += 50; r = a.tick(now, run); if (r.advance) adv++; }
  assert.equal(adv, 1, '隙間から 1000ms 経つと 1 回だけ');
  // 時間ぴったり(>=)
  const b = lib.makeAutoAdvance({ interval: 100, resumeDelay: 0 });
  b.tick(0, run); assert.equal(b.tick(50, run).advance, false); assert.equal(b.tick(100, run).advance, true);
  // 隙間が gap ちょうどなら保留しない
  const c = lib.makeAutoAdvance({ interval: 1000, resumeDelay: 300, gap: 1000 });
  c.tick(0, run); assert.equal(c.tick(1000, run).progress, 1 / 10 * 1, 'gap ちょうどは 100ms 進む(隙間扱いにならない)');
});

test('makeAutoAdvance: gap の境界(999ms は保留しない・1001ms は 0 から数え直す)(#199)', () => {
  const run = { paused: false, held: false, moving: false, atEnd: false };
  const mk = () => lib.makeAutoAdvance({ interval: 5000, resumeDelay: 400, gap: 1000 });
  const a = mk(); a.tick(0, run); assert.equal(a.tick(999, run).state, 'running');
  const b = mk(); b.tick(0, run); const r = b.tick(1001, run);
  assert.equal(r.state, 'running'); assert.ok(r.progress <= 100 / 5000 + 1e-9, '待たず 0 付近から');
});

test('windowRange: 現在の前後を描き、離れたものだけ捨て、端では範囲に収める(#278)', () => {
  assert.deepEqual({ ...lib.windowRange(10, 100) }, { lo: 8, hi: 13, dropBelow: 5, dropAbove: 16 });
  const top = lib.windowRange(0, 100); assert.equal(top.lo, 0); assert.equal(top.hi, 3);
  const end = lib.windowRange(99, 100); assert.equal(end.hi, 99); assert.equal(end.lo, 97);
  assert.equal(lib.windowRange(0, 2).hi, 1, '総数より先は描かない');
  // 描く範囲と捨てる範囲の間に余白があり、境目で描く・捨てるを繰り返さない
  const w = lib.windowRange(50, 100); assert.ok(w.lo - w.dropBelow > 1 && w.dropAbove - w.hi > 1);
});

test('settleTarget: 半分を越えたら次・手前なら元・速い flick は 1 枚・2 枚以上は飛ばさない(#278)', () => {
  const o = { startIdx: 3, h: 800, count: 10, v: 0 };
  assert.equal(lib.settleTarget({ ...o, pos: 3 * 800 + 200 }), 3, '25% は元');
  assert.equal(lib.settleTarget({ ...o, pos: 3 * 800 + 399 }), 3, '50% 手前は元');
  assert.equal(lib.settleTarget({ ...o, pos: 3 * 800 + 401 }), 4, '50% 超は次');
  assert.equal(lib.settleTarget({ ...o, pos: 3 * 800 + 600 }), 4, '75% は次');
  assert.equal(lib.settleTarget({ ...o, pos: 3 * 800 - 200 }), 3, '上へ 25% は元');
  assert.equal(lib.settleTarget({ ...o, pos: 3 * 800 - 500 }), 2, '上へ 62% は前');
  assert.equal(lib.settleTarget({ ...o, pos: 3 * 800 + 100, v: 1.2 }), 4, '速い下向き flick は 10% でも次');
  assert.equal(lib.settleTarget({ ...o, pos: 3 * 800 - 100, v: -1.2 }), 2, '速い上向き flick は前');
  assert.equal(lib.settleTarget({ ...o, pos: 3 * 800 + 5, v: 1.2 }), 3, '動いていないのに速度だけ大きくても動かさない');
  assert.equal(lib.settleTarget({ ...o, pos: 3 * 800 + 2000, v: 3 }), 4, 'どれだけ進んでも触り始めから 1 枚まで');
  assert.equal(lib.settleTarget({ ...o, pos: 3 * 800 - 2000, v: -3 }), 2);
  assert.equal(lib.settleTarget({ ...o, startIdx: 0, pos: -100, v: -1 }), 0, '先頭より前へは行かない');
  assert.equal(lib.settleTarget({ ...o, startIdx: 9, pos: 9 * 800 + 300, v: 1 }), 9, '末尾より先へは行かない');
});

test('releaseVelocity / settleMs / easeOutCubic(#278)', () => {
  assert.equal(lib.releaseVelocity([], 100), 0);
  assert.equal(lib.releaseVelocity([{ t: 0, y: 500 }, { t: 50, y: 400 }], 60), 2, '指が上へ 100px/50ms = 下へ進む向きで +2');
  assert.equal(lib.releaseVelocity([{ t: 0, y: 400 }, { t: 50, y: 500 }], 60), -2);
  assert.equal(lib.releaseVelocity([{ t: 0, y: 500 }, { t: 50, y: 400 }], 400), 0, '離す直前に止まっていたら 0');
  for (const d of [0, 10, 400, 800, 5000]) { const ms = lib.settleMs(d, 800); assert.ok(ms >= 150 && ms <= 300, `${d}px → ${ms}ms`); }
  assert.equal(lib.easeOutCubic(0), 0); assert.equal(lib.easeOutCubic(1), 1); assert.ok(lib.easeOutCubic(0.5) > 0.8, '最初に大きく動き、終わりに減速する');
});

test('縦フィードの窓(#278): 全カードは高さ固定の枠 + snap、中身は窓の中だけで、寄せは snap と同時にかけない', () => {
  assert.match(css, /#feed \.f-scroll \{[^}]*scroll-snap-type: y mandatory/);
  assert.match(css, /#feed \.f-card \{[^}]*scroll-snap-align: start; scroll-snap-stop: always/);
  assert.match(appJs, /function fillCard\(/); assert.match(appJs, /function dropCard\(/);
  assert.match(appJs, /img\.decode\(\)/, '描く前にサムネを decode する');
  assert.ok(!/renderMore|FIRST_BATCH/.test(appJs), '100 枚ずつ足す旧方式は残さない');
  // 寄せている間だけ snap を外し、終わったら必ず戻す(奪い合い防止)
  assert.match(appJs, /scrollSnapType = 'none'/); assert.match(appJs, /scrollSnapType = ''/);
  assert.match(appJs, /function cancelSettle\(/);
});

test('settleTarget: ゴムバンドで範囲外でも先頭〜末尾の中へ丸める・空の枠は inert・reduced でも overflow を保つ(#278)', () => {
  assert.equal(lib.settleTarget({ startIdx: 0, pos: -300, h: 800, v: 0, count: 5 }), 0);
  assert.equal(lib.settleTarget({ startIdx: 4, pos: 4 * 800 + 300, h: 800, v: 0, count: 5 }), 4);
  assert.match(appJs, /art\.inert = true/); assert.match(appJs, /art\.inert = false/);
  assert.match(appJs, /reduced\.matches\) \{ scroller\.scrollTop = to; let n = 0/);
});

// ---- #312: サーフィン猫の波タイルとボード同期 ----
const surfSvg = appJs.match(/const surfSvg = '([^']*)'/)?.[1];
assert.ok(surfSvg, 'feed.js に surfSvg がある');

test('surfSvg(#312): 波 path は 60px 周期でタイルしている(flow の -60px ループが継ぎ目なく繋がる)', () => {
  const wave = surfSvg.match(/<g class="f-surf-wave">([\s\S]*?)<\/g>/)?.[1];
  assert.ok(wave, '.f-surf-wave がある');
  const paths = [...wave.matchAll(/<path fill="[^"]+" d="([^"]+)"\/>/g)].map(m => m[1]);
  assert.equal(paths.length, 2, '波は本体+泡の 2 path');
  paths.forEach((d, i) => {
    const cells = new Set();
    for (const m of d.matchAll(/M(-?\d+) (-?\d+)h(\d+)v(\d+)/g)) {
      const [x, y, w, h] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
      for (let dx = 0; dx < w; dx++) for (let dy = 0; dy < h; dy++) cells.add(`${x + dx},${y + dy}`);
    }
    assert.ok(cells.size > (i === 0 ? 100 : 0), '波のセルが描かれている');
    // 可視範囲(0..40)を含む窓で、60px ずらした模様が一致すること
    for (let x = -5; x < 45; x++) {
      for (let y = 19; y < 28; y++) {
        assert.equal(cells.has(`${x},${y}`), cells.has(`${x + 60},${y}`), `(${x},${y}) と (${x + 60},${y}) が一致する`);
      }
    }
  });
});

test('feed.css(#312): f-surf-bob と f-surf-flow は同じ 3.3s 周期で、bob の最大傾きは 78% の左上がり', () => {
  const bobAnim = css.match(/#feed \.f-surf-rig \{[^}]*animation: f-surf-bob ([\d.]+)s/)?.[1];
  const flowAnim = css.match(/#feed \.f-surf-wave \{[^}]*animation: f-surf-flow ([\d.]+)s/)?.[1];
  assert.equal(bobAnim, '3.3', 'bob は 3.3s');
  assert.equal(flowAnim, '3.3', 'flow も 3.3s で波とボードが同期する');
  const bobBlock = css.slice(css.indexOf('@keyframes f-surf-bob'), css.indexOf('@keyframes f-surf-flow'));
  const frames = [...bobBlock.matchAll(/([\d.]+)% \{ transform: translateY\((-?[\d.]+)(?:px)?\) rotate\((-?[\d.]+)(?:deg)?\); \}/g)]
    .map(m => ({ at: Number(m[1]), ty: Number(m[2]), rot: Number(m[3]) }));
  assert.ok(frames.length >= 5, 'bob のキーフレームが複数ある');
  const peak = frames.reduce((a, b) => (b.rot > a.rot ? b : a));
  assert.equal(peak.at, 78, '最大傾きは 78% 時点');
  assert.equal(peak.rot, 5, '最大傾きは rotate(5deg)');
  assert.equal(peak.ty, -3.5, '78% で translateY(-3.5px) rotate(5deg) = 左上がりのピーク');
});

test('surfSvg(#312): 波しぶき .f-surf-splash が存在し、bob と同じ 3.3s でアニメーションする', () => {
  assert.ok(surfSvg.includes('class="f-surf-splash"'), 'surfSvg に .f-surf-splash がある');
  assert.match(css, /#feed \.f-surf-splash \{[^}]*animation: f-surf-splash 3\.3s/, 'splash も 3.3s 周期');
});

test('feed.css(#312): しぶき f-surf-splash は 0%〜84% で opacity 0、93% で 1、100% で 0(出るのは 84〜100% 区間だけ)', () => {
  const line = css.split('\n').find(l => l.includes('@keyframes f-surf-splash'));
  assert.ok(line, '@keyframes f-surf-splash がある');
  // 「0%, 84% { opacity: 0; … }」形式も展開して パーセント→opacity の対応を作る
  const frames = new Map();
  for (const m of line.matchAll(/((?:\d+(?:\.\d+)?%\s*,\s*)*\d+(?:\.\d+)?%)\s*\{[^}]*opacity:\s*([\d.]+)/g)) {
    for (const p of m[1].split(',').map(s => Number(s.trim().replace('%', '')))) frames.set(p, Number(m[2]));
  }
  assert.equal(frames.get(0), 0, '0% は opacity 0');
  assert.equal(frames.get(84), 0, '84% は opacity 0');
  assert.equal(frames.get(93), 1, '93% は opacity 1');
  assert.equal(frames.get(100), 0, '100% は opacity 0');
  for (const [at, op] of frames) assert.ok(op === 0 || (at > 84 && at < 100), `${at}% の opacity ${op} は 84〜100% 区間でのみ非 0`);
});

test('feed.css(#312): f-surf-hop の 30% は rotate(10deg)(左上がり。旧 -10deg からの符号反転を固定する回帰テスト)', () => {
  const line = css.split('\n').find(l => l.includes('@keyframes f-surf-hop'));
  assert.ok(line, '@keyframes f-surf-hop がある');
  const at30 = line.match(/30% \{[^}]*rotate\((-?[\d.]+)deg\)/)?.[1];
  assert.equal(Number(at30), 10, '30% の傾きは rotate(10deg)');
  assert.ok(Number(at30) > 0, '符号は正(左上がり)。-10deg への逆戻りを検出する');
});
