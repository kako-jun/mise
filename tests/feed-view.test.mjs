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
// markSeen 本体の切り出し(開始・終端 index の有効性を assert してから本体の文字列を返す)
const sliceMarkSeen = () => {
  const markSeenStart = appJs.indexOf('function markSeen(site)');
  const markSeenEnd = appJs.indexOf('function updateSeenBadge');
  assert.ok(markSeenStart >= 0 && markSeenEnd > markSeenStart, 'markSeen の抽出境界(function markSeen(site) 〜 function updateSeenBadge)が有効');
  return appJs.slice(markSeenStart, markSeenEnd);
};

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
  const scripts = a.head.filter(e => e.tag === 'script'); assert.equal(scripts.length, 3);
  assert.match(scripts[0].src, /\/romaji\.js\?v=\d+/, 'romaji.js を最初に読む（feed.js のローマ字変換が MiseRomaji を使うため。#9）');
  scripts[2].onerror();
  assert.ok(!a.classes.has('feed-mode'), 'feed.js の失敗');
  assert.ok(a.head.find(e => e.tag === 'link').removed, 'feed.css も外す');
  const b = runHook(); b.head.filter(e => e.tag === 'script')[1].onerror();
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
  assert.match(appJs, /String\(sn\)\.padStart\(6, '0'\)/, 'SEEN の固定桁は変えない(表示はヘッダの .f-surf カウンター)');
});

test('フォルダのフィードは API でカテゴリを絞り、一覧の並びを使う', () => {
  assert.match(appJs, /query\.set\('category', path\.at\(-1\)\)/);
  assert.match(appJs, /if \(categoryRequested \|\| filtered\) return all;/);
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
  assert.ok(!/f-auto\b|autoOn|setAuto|autoLabel|autoName|AUTO_KEY|mise:feed-auto/.test(appJs), 'feed.js にボタン・オン/オフ・保存キーを残さない');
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
  // 版数は完全文字列で固定する(上げ忘れ・上げすぎの検出)
  assert.ok(html.includes('/feed.css?v=37'), 'feed.css は ?v=37(#53 で吹き出しアイコンを画像生成の PNG に差し替え。?v=36 より大きい)');
  assert.ok(html.includes('/feed.js?v=48'), 'feed.js は ?v=48(#53 で吹き出しアイコンを画像生成の PNG に差し替え。?v=45 より大きい)');
  assert.ok(html.includes('/feed-lib.js?v=14'), 'feed-lib.js は ?v=14(#307 で bubblesOf を追加。main 側の ?v=13 より大きい)');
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
  // オフ(atEnd: 0件・動きを減らす設定)では進まず 0。進む合図も出さない(終了カードは atEnd に含めない。#318)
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

// ---- #353: サーフィン猫の水面は表示範囲全体の直角三角形(左端=左下隅・右端=SVG 全体の高さの半分) ----
// #351 の「波単体のフェイスが約20°」は kako の訂正で前提ごと無効になった(#315 の波タイル前提の
// テスト群は廃止)。「高さ」は波帯ではなくサーフィン SVG 全体(28)の半分が正: 基本斜面は
// atan(14/40) ≒ 19.3°。正は feed-lib の生成関数(surfBaseDepth/surfUnd/surfDepth/surfWave)で、
// テストは lib を直接呼び、全位相(0〜59)ループで性質を固定する。
const surfTpl = appJs.match(/const surfSvg = `([\s\S]*?)`;\n/)?.[1];
assert.ok(surfTpl, 'feed.js に surfSvg(テンプレートリテラル)がある');
// surfSvg はテンプレートリテラル: テンプレート文字列を取り出し、lib を L として評価して実際の SVG を得る
const surfSvg = new Function('L', 'return `' + surfTpl + '`')(lib);

// 波 path のセル展開は従来と同じ方式(M…h…v… を 1px セルへ)
const surfCells = d => {
  const cells = new Set();
  for (const m of d.matchAll(/M(-?\d+) (-?\d+)h(\d+)v(\d+)/g)) {
    const [x, y, w, h] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    for (let dx = 0; dx < w; dx++) for (let dy = 0; dy < h; dy++) cells.add(`${x + dx},${y + dy}`);
  }
  return cells;
};
// 位相 phase の波 path(本体・泡)を lib の生成結果から組み立てる
const surfWavePaths = phase => {
  const w = lib.surfWave(phase);
  return [
    { cls: 'f-surf-body', fill: '#7fd6e6', cells: surfCells(w.body) },
    { cls: 'f-surf-foam', fill: '#dff7ff', cells: surfCells(w.foam) },
  ];
};
// bob のキーフレーム。「0%, 100% { … }」の併記も展開してパーセント順に並べる。
// 切り出しは @keyframes f-surf-bob から次の @keyframes まで(f-surf-flow は廃止されたので終端には使えない)
const surfBobFrames = () => {
  const start = css.indexOf('@keyframes f-surf-bob');
  assert.ok(start >= 0, '@keyframes f-surf-bob がある');
  const rest = css.slice(start);
  const block = rest.slice(0, rest.indexOf('@keyframes', 1));
  const frames = [];
  for (const m of block.matchAll(/((?:[\d.]+%\s*,\s*)*[\d.]+%)\s*\{ transform: translateY\((-?[\d.]+)(?:px)?\) rotate\((-?[\d.]+)(?:deg)?\); \}/g)) {
    for (const p of m[1].split(',').map(s => Number(s.trim().replace('%', '')))) frames.push({ at: p, ty: Number(m[2]), rot: Number(m[3]) });
  }
  return frames.sort((a, b) => a.at - b.at);
};
// セル集合を上下左右の連結成分に分ける(しぶきの雫形=連結 5 セルと、泡の孤立 1×1 セルを見分けるため)
const surfComponents = cells => {
  const seen = new Set(), comps = [];
  for (const c of cells) {
    if (seen.has(c)) continue;
    const stack = [c], comp = [];
    seen.add(c);
    while (stack.length) {
      const cur = stack.pop(); comp.push(cur);
      const [x, y] = cur.split(',').map(Number);
      for (const nb of [`${x + 1},${y}`, `${x - 1},${y}`, `${x},${y + 1}`, `${x},${y - 1}`]) if (cells.has(nb) && !seen.has(nb)) { seen.add(nb); stack.push(nb); }
    }
    comps.push(comp);
  }
  return comps;
};

test('surfSvg(#353): テンプレートリテラルで、波 path は lib.surfWave(0) の生成結果が class 付きで差し込まれる', () => {
  assert.ok(surfTpl.includes('${L.surfWave(0).body}'), '本体は ${L.surfWave(0).body} で差し込む');
  assert.ok(surfTpl.includes('${L.surfWave(0).foam}'), '泡は ${L.surfWave(0).foam} で差し込む');
  const wave = surfSvg.match(/<g class="f-surf-wave">([\s\S]*?)<\/g>/)?.[1];
  assert.ok(wave, '.f-surf-wave がある');
  const body = wave.match(/<path class="f-surf-body" fill="([^"]+)" d="([^"]*)"\/>/);
  const foam = wave.match(/<path class="f-surf-foam" fill="([^"]+)" d="([^"]*)"\/>/);
  assert.ok(body, 'class="f-surf-body" の path がある');
  assert.ok(foam, 'class="f-surf-foam" の path がある');
  assert.equal(body[1], '#7fd6e6', '本体の fill は #7fd6e6');
  assert.equal(foam[1], '#dff7ff', '泡の fill は #dff7ff');
  assert.equal(body[2], lib.surfWave(0).body, '評価後の本体 d は lib.surfWave(0).body と一致');
  assert.equal(foam[2], lib.surfWave(0).foam, '評価後の泡 d は lib.surfWave(0).foam と一致');
  // 波のクリップはストリップちょうど(x0〜39・y14〜28)
  assert.ok(surfSvg.includes('<rect x="0" y="14" width="40" height="14"/>'), 'clip はストリップちょうど');
});

test('surfLib(#353): ストリップ定数は SURF_W=40・SURF_TOP=14・SURF_BOT=28・SURF_H=14・SURF_PERIOD=60', () => {
  assert.equal(lib.SURF_W, 40);
  assert.equal(lib.SURF_TOP, 14);
  assert.equal(lib.SURF_BOT, 28);
  assert.equal(lib.SURF_H, 14);
  assert.equal(lib.SURF_PERIOD, 60);
  assert.equal(lib.SURF_H, lib.SURF_BOT - lib.SURF_TOP, '高さは BOT-TOP');
  assert.equal(lib.SURF_H, 28 / 2, '水面の高さ 14 は SVG 全体(28)の半分');
});

test('surfBaseDepth(#353): 基本水深は指定の値の列で、左端 0・右端 14(=SVG 全体 28 の半分)・全幅で単調非減少', () => {
  const base = Array.from({ length: lib.SURF_W }, (_, x) => lib.surfBaseDepth(x));
  assert.equal(base[0], 0, '左端 x=0 は水深 0(左下隅に接する)');
  assert.equal(base[lib.SURF_W - 1], 14, '右端 x=39 は水深 14(SVG 全体の高さ 28 の半分)');
  assert.deepEqual(base, [0, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6, 7, 7, 8, 8, 8, 9, 9, 9, 10, 10, 10, 11, 11, 11, 12, 12, 12, 13, 13, 13, 14], '基本水深の値の列(round(14*(x+0.5)/40))');
  const runs = [];
  for (const v of base) { const last = runs[runs.length - 1]; if (last && last[0] === v) last[1]++; else runs.push([v, 1]); }
  assert.deepEqual(runs, [[0, 1], [1, 3], [2, 3], [3, 3], [4, 3], [5, 3], [6, 3], [7, 2], [8, 3], [9, 3], [10, 3], [11, 3], [12, 3], [13, 3], [14, 1]], '基本水深のラン列');
  for (let x = 1; x < lib.SURF_W; x++) assert.ok(base[x] >= base[x - 1], `基本水深は単調非減少(x=${x})`);
  // 基本斜面の勾配は 14/40 で角度は atan(14/40) ≒ 19.3°(kako の言う「常に20度くらい」)
  const angle = Math.atan(lib.SURF_H / lib.SURF_W) * 180 / Math.PI;
  assert.ok(angle >= 19 && angle <= 20, `基本斜面の角度 ${angle}° は約 19.3°`);
  assert.ok(Math.abs(angle - 19.3) < 0.1, `基本斜面の角度 ${angle}° ≒ 19.3°`);
});

test('surfUnd(#353): うねりは ±1 に量子化され、山(+1)の中心は s=50、谷底の中心は s=35 で 0', () => {
  for (let s = -120; s < 180; s++) assert.ok([-1, 0, 1].includes(lib.surfUnd(s)), `surfUnd(${s}) は -1/0/1 のいずれか`);
  assert.equal(lib.surfUnd(50), 1, '山の中心 s=50 で +1');
  assert.equal(lib.surfUnd(35), 0, 's=35 は 0(正弦のゼロ交点)');
  const peak = Array.from({ length: 60 }, (_, s) => s).filter(s => lib.surfUnd(s) === 1);
  assert.deepEqual(peak, Array.from({ length: 19 }, (_, i) => 41 + i), '+1 の区間は s=41〜59');
  assert.equal((peak[0] + peak[peak.length - 1]) / 2, 50, '+1 区間の中心は s=50');
  // 周期性: 60 ずらしても同じ
  for (let s = 0; s < 60; s++) assert.equal(lib.surfUnd(s + 60), lib.surfUnd(s), `surfUnd は周期 60(s=${s})`);
});

test('surfDepth(#353): 全位相で三角形は崩れない(両端固定・|depth-base|<=1・濡れた列は乾かない・穴なし)', () => {
  for (let p = 0; p < lib.SURF_PERIOD; p++) {
    assert.equal(lib.surfDepth(0, p), 0, `位相 ${p}: 左端の水深は 0`);
    assert.equal(lib.surfDepth(lib.SURF_W - 1, p), 14, `位相 ${p}: 右端の水深は 14`);
    for (let x = 0; x < lib.SURF_W; x++) {
      const d = lib.surfDepth(x, p), b = lib.surfBaseDepth(x);
      assert.ok(Math.abs(d - b) <= 1, `位相 ${p} x=${x}: |depth ${d} - base ${b}| <= 1`);
      assert.ok(d >= 0 && d <= lib.SURF_H, `位相 ${p} x=${x}: 水深は 0〜14 の範囲`);
      if (b >= 1) assert.ok(d >= 1, `位相 ${p} x=${x}: 基本水深 >= 1 の列は乾かない(穴防止)`);
      // 穴なし: 濡れた列より右に乾いた列は来ない
      if (d > 0) for (let y = x + 1; y < lib.SURF_W; y++) assert.ok(lib.surfDepth(y, p) > 0, `位相 ${p}: x=${x} が濡れているので右の x=${y} も濡れている`);
    }
  }
});

test('surfWave(#353): 本体 path は全位相で surfDepth の列どおり(水面から底まで・ストリップ内)に描かれる', () => {
  for (let p = 0; p < lib.SURF_PERIOD; p++) {
    const [body] = surfWavePaths(p);
    for (const c of body.cells) {
      const [x, y] = c.split(',').map(Number);
      assert.ok(x >= 0 && x < lib.SURF_W && y >= lib.SURF_TOP && y < lib.SURF_BOT, `位相 ${p}: セル ${c} はストリップ内`);
    }
    for (let x = 0; x < lib.SURF_W; x++) {
      const d = lib.surfDepth(x, p);
      const col = [...body.cells].filter(c => Number(c.split(',')[0]) === x).map(c => Number(c.split(',')[1])).sort((a, b) => a - b);
      const expect = d === 0 ? [] : Array.from({ length: d }, (_, i) => lib.SURF_BOT - d + i);
      assert.deepEqual(col, expect, `位相 ${p} x=${x}: 本体は水深 ${d} の列(水面 y=${lib.SURF_BOT - d} から底まで)`);
    }
  }
});

test('surfWave(#353): 泡は全位相で孤立 1×1(斜め隣接もなし)・本体セルの上にある', () => {
  for (let p = 0; p < lib.SURF_PERIOD; p++) {
    const [body, foam] = surfWavePaths(p);
    // セル数の範囲は訂正後の形状(高さ 14)での実測 5〜6。旧形状(高さ 9)では 2〜5 だったが、
    // 水深が深くなり面下ドット(水深 4 以上)の候補が増えたため増えている(仕様側の上限再確認は報告済み)
    assert.ok(foam.cells.size >= 5 && foam.cells.size <= 6, `位相 ${p}: 泡は ${foam.cells.size} セル(5〜6)`);
    for (const comp of surfComponents(foam.cells)) assert.equal(comp.length, 1, `位相 ${p}: 泡セルは全て孤立 1×1`);
    for (const c of foam.cells) {
      const [x, y] = c.split(',').map(Number);
      for (const o of foam.cells) {
        if (o === c) continue;
        const [a, b] = o.split(',').map(Number);
        assert.ok(Math.max(Math.abs(a - x), Math.abs(b - y)) >= 2, `位相 ${p}: 泡 ${c} と ${o} のチェビシェフ距離は 2 以上`);
      }
      assert.ok(body.cells.has(c), `位相 ${p}: 泡 ${c} は本体セルの上にある(水面ドット・面下ドットとも水の中)`);
    }
  }
});

test('surfBig(#397): 高い波は最大 +6 行、両端固定のまま通常の ±1 行を超えて盛り上がる', () => {
  assert.equal(lib.SURF_BIG_MAX, 6, '盛り上がりの最大は 6 行');
  assert.ok(lib.surfBigEnv(0) < 0.01, '左端では足し分ほぼ 0(丸めで水深には出ない)');
  assert.ok(lib.surfBigEnv(lib.SURF_W - 1) < 0.01, '右端では足し分ほぼ 0');
  const peakX = Array.from({ length: lib.SURF_W }, (_, x) => x).reduce((a, b) => (lib.surfBigEnv(b) > lib.surfBigEnv(a) ? b : a), 0);
  assert.ok(peakX >= 14 && peakX <= 18, `包絡の山は猫の下 x≒16(実測 ${peakX})`);
  for (let p = 0; p < lib.SURF_PERIOD; p++) {
    let maxLift = 0;
    for (const sw of [0.25, 0.5, 0.75, 1]) {
      assert.equal(lib.surfDepth(0, p, sw), 0, `位相 ${p} swell ${sw}: 左端の水深は 0(下隅)`);
      assert.equal(lib.surfDepth(lib.SURF_W - 1, p, sw), 14, `位相 ${p} swell ${sw}: 右端の水深は 14(約半分)`);
      for (let x = 0; x < lib.SURF_W; x++) {
        const d = lib.surfDepth(x, p, sw), normal = lib.surfDepth(x, p);
        assert.ok(d >= normal, `位相 ${p} x=${x} swell ${sw}: 高い波は通常波を掘らない`);
        assert.ok(d >= 0 && d <= lib.SURF_H, `位相 ${p} x=${x} swell ${sw}: 水深は 0〜14 の範囲`);
        if (lib.surfBaseDepth(x) >= 1) assert.ok(d >= 1, `位相 ${p} x=${x} swell ${sw}: 濡れた列は乾かない`);
        if (sw === 1) maxLift = Math.max(maxLift, d - normal);
      }
    }
    assert.ok(maxLift >= 4, `位相 ${p}: swell 1 では通常波より最大 ${maxLift} 行盛り上がる(±1 行の範囲を超える)`);
  }
  // swell 省略時は #353 の従来動作と完全一致
  for (let p = 0; p < lib.SURF_PERIOD; p++) assert.equal(lib.surfWave(p).body, lib.surfWave(p, 0).body, `位相 ${p}: swell 省略 = swell 0`);
});

test('surfWave(#397): swell 付きの本体 path も全位相で surfDepth の列どおり・ストリップ内に描かれ、泡も孤立を保つ', () => {
  for (let p = 0; p < lib.SURF_PERIOD; p++) {
    for (const sw of [0.5, 1]) {
      const w = lib.surfWave(p, sw);
      const cells = surfCells(w.body);
      for (const c of cells) {
        const [x, y] = c.split(',').map(Number);
        assert.ok(x >= 0 && x < lib.SURF_W && y >= lib.SURF_TOP && y < lib.SURF_BOT, `位相 ${p} swell ${sw}: セル ${c} はストリップ内`);
      }
      for (let x = 0; x < lib.SURF_W; x++) {
        const d = lib.surfDepth(x, p, sw);
        const col = [...cells].filter(c => Number(c.split(',')[0]) === x).map(c => Number(c.split(',')[1])).sort((a, b) => a - b);
        const expect = d === 0 ? [] : Array.from({ length: d }, (_, i) => lib.SURF_BOT - d + i);
        assert.deepEqual(col, expect, `位相 ${p} x=${x} swell ${sw}: 本体は水深 ${d} の列`);
      }
      // 泡は swell 中も孤立 1×1 で本体の上にある
      const foamCells = surfCells(w.foam);
      for (const comp of surfComponents(foamCells)) assert.equal(comp.length, 1, `位相 ${p} swell ${sw}: 泡は孤立 1×1`);
      for (const c of foamCells) assert.ok(cells.has(c), `位相 ${p} swell ${sw}: 泡 ${c} は本体セルの上`);
    }
    // swell 省略 = swell 0 は本体・泡とも一致
    assert.equal(lib.surfWave(p).foam, lib.surfWave(p, 0).foam, `位相 ${p}: swell 省略 = swell 0(泡)`);
  }
});

test('surfSwell(#397): 時間包絡は立ち上がり 25%・維持 30%・引き 45% で、範囲外は 0', () => {
  assert.equal(lib.SURF_BIG_MS, 1900, '高い波の持続は 1900ms');
  assert.equal(lib.surfSwell(0), 0, '開始時は 0');
  assert.equal(lib.surfSwell(-0.5), 0, '開始前は 0');
  assert.equal(lib.surfSwell(1), 0, '終了時は 0');
  assert.equal(lib.surfSwell(1.5), 0, '終了後は 0');
  for (const t of [0.25, 0.3, 0.4, 0.5, 0.55 - 1e-9]) assert.equal(lib.surfSwell(t), 1, `t=${t}: 山の維持区間は 1`);
  let prev = 0;
  for (let i = 0; i <= 25; i++) { const v = lib.surfSwell(i / 100); assert.ok(v >= prev && v <= 1, `立ち上がり t=${i / 100}: 単調非減少で 1 以下`); prev = v; }
  prev = 1;
  for (let i = 55; i <= 100; i++) { const v = lib.surfSwell(i / 100); assert.ok(v <= prev && v >= 0, `引き t=${i / 100}: 単調非増加で 0 以上`); prev = v; }
  for (let i = 0; i <= 100; i++) { const v = lib.surfSwell(i / 100); assert.ok(v >= 0 && v <= 1, `t=${i / 100}: 強さは 0〜1`); }
});

test('feed.js(#397): 高い波はカード切り替わり(surfHopRig)のたびに発動し、ticker が swell を重ねる', () => {
  const hop = appJs.slice(appJs.indexOf('function surfHopRig()'), appJs.indexOf('function surfNumPop()'));
  assert.match(hop, /surfBigStart = performance\.now\(\)/, '切り替わりのたびに高い波の開始時刻を記録する');
  const counter = appJs.slice(appJs.indexOf('function surfCounter()'), appJs.indexOf('function hopEl'));
  assert.match(counter, /const w = L\.surfWave\(p, sw\);/, 'ticker は位相か swell が変わったら 1 回だけ生成し直す');
  assert.match(appJs, /return L\.surfSwell\(t\);/, '時間包絡は feed-lib の surfSwell が正本');
});

test('feed.js(#353): 波は ticker が 55ms 刻み(3.3s/60)で位相を進めて生成し直し、f-surf-flow は廃止済み', () => {
  const counter = appJs.slice(appJs.indexOf('function surfCounter()'), appJs.indexOf('function hopEl'));
  assert.ok(counter.includes('surfCounter'), '切り出し対象が surfCounter 本体である');
  assert.match(counter, /const p = Math\.floor\(\(\(performance\.now\(\) - t0\) % 3300\) \/ 55\);/, '位相は時計から 55ms 刻みで決める');
  assert.match(counter, /\}, 55\);/, 'setInterval は 55ms');
  assert.match(counter, /const w = L\.surfWave\(p, sw\); bodyEl\.setAttribute\('d', w\.body\); foamEl\.setAttribute\('d', w\.foam\);/, '位相か swell が変わったら surfWave で path を差し替える(swell 中は盛り上がりを保つ #397)');
  // nit 3: 開始条件のガードは廃止され、ticker は常時張る(reduced-motion でも起動する)
  assert.ok(!counter.includes('if (!reduced.matches)'), 'ticker に開始条件のガード(if (!reduced.matches))は無い');
  assert.match(counter, /const timer = setInterval\(\(\) => \{/, 'setInterval は無条件に張る');
  // nit 2: タイマーを止めるのは、要素が外れた(!b.isConnected)ときだけ
  assert.match(counter, /if \(!b\.isConnected\) \{ clearInterval\(timer\); return; \}/, '要素が外れたら clearInterval で止める');
  assert.equal((counter.match(/clearInterval/g) || []).length, 1, 'clearInterval は isConnected の分岐だけ(他では止めない)');
  // nit 3: reduced-motion の間は位相 0 の静止画に留まり、タイマーは止めない。解除されれば位相 0 から再開する(次テストで固定)
  assert.match(counter, /if \(reduced\.matches\) \{ wasReduced = true; surfBigStart = -1; if \(phase !== 0 \|\| swellShown !== 0\) \{ phase = 0; swellShown = 0; const w = L\.surfWave\(0\); bodyEl\.setAttribute\('d', w\.body\); foamEl\.setAttribute\('d', w\.foam\); \} return; \}/, 'reduced の間は wasReduced を立てて発動状態を消し、位相 0・swell 0 に戻して留まる(止めない)');
  assert.ok(counter.indexOf('if (reduced.matches)') < counter.indexOf('const p = Math.floor'), 'reduced 判定は位相の計算より前');
  assert.ok(!/f-surf-flow/.test(css), 'feed.css に f-surf-flow は残らない');
  assert.ok(!/f-surf-flow/.test(appJs), 'feed.js に f-surf-flow は残らない');
  assert.ok(!/#feed \.f-surf-wave \{[^}]*animation/.test(css), '.f-surf-wave に CSS アニメーションは無い(生成差し替えが駆動)');
});

test('feed.js(#353): reduced-motion 解除の瞬間は起点 t0 をリセットし、波も位相 0 から CSS の 0% 再開始にそろえて再開する', () => {
  const counter = appJs.slice(appJs.indexOf('function surfCounter()'), appJs.indexOf('function hopEl'));
  assert.ok(counter.includes('surfCounter'), '切り出し対象が surfCounter 本体である');
  // 起点 t0 は解除エッジで再代入するので let で宣言し、wasReduced は生成時点の reduced 状態で初期化する
  assert.match(counter, /let t0 = performance\.now\(\), phase = 0, wasReduced = reduced\.matches;/, 't0・phase・wasReduced は let で一括宣言し、wasReduced の初期値は reduced.matches');
  assert.ok(!/const [^;\n]*\bt0 = performance\.now\(\)/.test(counter), 't0 は const ではない(再代入できる)');
  // reduced の間は毎 tick wasReduced を true にセットする(解除エッジの検出に使う)
  const reducedAt = counter.indexOf('if (reduced.matches)');
  assert.ok(reducedAt >= 0, 'reduced 分岐がある');
  assert.match(counter.slice(reducedAt, counter.indexOf('return; }', reducedAt)), /wasReduced = true;/, 'reduced 分岐で wasReduced = true をセットする');
  // 解除エッジ: wasReduced が立っていたら落として起点をその時刻にリセットする(この tick の位相は 0 になる)
  assert.match(counter, /if \(wasReduced\) \{ wasReduced = false; t0 = performance\.now\(\); \}/, '解除エッジで wasReduced を落とし t0 = performance.now() にリセットする');
  assert.equal((counter.match(/t0 = performance\.now\(\)/g) || []).length, 2, 't0 への代入は初期宣言と解除エッジのリセットの 2 箇所だけ');
  // 順序: reduced 分岐 → 解除エッジのリセット → 位相計算。リセットが位相計算より後だと解除直後の tick が旧起点の位相でずれる
  const edgeAt = counter.indexOf('if (wasReduced)');
  const phaseAt = counter.indexOf('const p = Math.floor');
  assert.ok(reducedAt < edgeAt, '解除エッジの判定は reduced 分岐の後にある');
  assert.ok(edgeAt < phaseAt, '起点リセットは位相計算(const p = Math.floor)より前にある');
});

test('feed.css(#353): bob のフレーム表は全値固定(位相・translateY・rotate)', () => {
  assert.deepEqual(surfBobFrames(), [
    { at: 0, ty: -1, rot: -18.5 }, { at: 12, ty: -1, rot: -20.5 }, { at: 25, ty: -2, rot: -22.5 },
    { at: 37, ty: -3, rot: -20.5 }, { at: 50, ty: -3, rot: -18.5 }, { at: 62, ty: -3, rot: -16.5 },
    { at: 75, ty: -2, rot: -14 }, { at: 88, ty: -1, rot: -16.5 }, { at: 100, ty: -1, rot: -18.5 },
  ], 'bob フレーム表の全値');
});

test('feed.css(#353): bob の rotate は全フレーム -22.5〜-14 の負の範囲(水平 0° にも逆向きにもならない)', () => {
  // 現行の ease-in-out では補間は区間内で端点の範囲を超えないため、全キーフレームが負なら補間中も 0° に達しない。
  // その前提として bob の animation shorthand の ease-in-out もここで固定する
  const rigRule = css.match(/#feed \.f-surf-rig \{([^}]*)\}/)?.[1];
  assert.ok(rigRule, '.f-surf-rig ルールがある');
  assert.match(rigRule, /animation: f-surf-bob 3\.3s ease-in-out infinite/, 'bob は f-surf-bob 3.3s ease-in-out infinite');
  const frames = surfBobFrames();
  assert.ok(frames.length > 0, 'bob のキーフレームがある');
  for (const f of frames) assert.ok(f.rot >= -22.5 && f.rot <= -14, `${f.at}% の rotate ${f.rot} は -22.5〜-14 の範囲で負`);
});

test('feed.css(#353): bob の持ち上げ(translateY 最小 -3px)は 37%・50%・62% で、うねりの山が通過する 50% を含む。継ぎ目 0%/100% は一致', () => {
  const frames = surfBobFrames();
  const minTy = Math.min(...frames.map(f => f.ty));
  assert.equal(minTy, -3, 'translateY の最小は -3px');
  assert.deepEqual(frames.filter(f => f.ty === minTy).map(f => f.at), [37, 50, 62], '最小の位相は 37・50・62%');
  assert.ok(frames.some(f => f.at === 50 && f.ty === minTy), '位相 50%(山がボード中心の下を通過)を含む');
  const first = frames.find(f => f.at === 0), last = frames.find(f => f.at === 100);
  assert.ok(first && last, '0% と 100% のフレームがある');
  assert.deepEqual({ ty: last.ty, rot: last.rot }, { ty: first.ty, rot: first.rot }, '継ぎ目の translateY・rotate が一致');
  assert.deepEqual({ ty: first.ty, rot: first.rot }, { ty: -1, rot: -18.5 }, '継ぎ目姿勢は translateY(-1px) rotate(-18.5deg)');
});

test('surfSvg(#353): 波しぶき .f-surf-splash が存在し、bob と同じ 3.3s でアニメーションする', () => {
  assert.ok(surfSvg.includes('class="f-surf-splash"'), 'surfSvg に .f-surf-splash がある');
  assert.match(css, /#feed \.f-surf-splash \{[^}]*animation: f-surf-splash 3\.3s/, 'splash も 3.3s 周期');
});

test('feed.css(#353): しぶき f-surf-splash は 0%・52% で opacity 0、63% で 1、80%・100% で 0(出るのは 52〜80% 区間の内側だけ)', () => {
  const line = css.split('\n').find(l => l.includes('@keyframes f-surf-splash'));
  assert.ok(line, '@keyframes f-surf-splash がある');
  // 「0%, 51% { opacity: 0; … }」形式も展開して パーセント→opacity の対応を作る
  const frames = new Map();
  for (const m of line.matchAll(/((?:\d+(?:\.\d+)?%\s*,\s*)*\d+(?:\.\d+)?%)\s*\{[^}]*opacity:\s*([\d.]+)/g)) {
    for (const p of m[1].split(',').map(s => Number(s.trim().replace('%', '')))) frames.set(p, Number(m[2]));
  }
  assert.equal(frames.get(0), 0, '0% は opacity 0');
  assert.equal(frames.get(52), 0, '52% は opacity 0');
  assert.equal(frames.get(63), 1, '63% は opacity 1');
  assert.equal(frames.get(80), 0, '80% は opacity 0');
  assert.equal(frames.get(100), 0, '100% は opacity 0');
  for (const [at, op] of frames) assert.ok(op === 0 || (at > 52 && at < 80), `${at}% の opacity ${op} は 52〜80% 区間の内側でのみ非 0`);
});

test('feed.css(#353): f-surf-hop は継ぎ目が bob と一致(-1px, -18.5°)、30% は (-8px, -25.5°)、60% は (1px, -20.5°)', () => {
  const line = css.split('\n').find(l => l.includes('@keyframes f-surf-hop'));
  assert.ok(line, '@keyframes f-surf-hop がある');
  const frameAt = p => {
    const m = line.match(new RegExp(p + '% \\{ transform: translateY\\((-?[\\d.]+)px\\) rotate\\((-?[\\d.]+)deg\\); \\}'));
    assert.ok(m, `${p}% の transform がある`);
    return { ty: Number(m[1]), rot: Number(m[2]) };
  };
  const seam = surfBobFrames().find(f => f.at === 0);
  // 両端(0%/100%)は bob の継ぎ目姿勢に合わせ、hop の開始・終了で bob へ段差なくつなぐ
  for (const p of [0, 100]) assert.deepEqual(frameAt(p), { ty: seam.ty, rot: seam.rot }, `${p}% は bob 継ぎ目(${seam.ty}px, ${seam.rot}°)と一致`);
  assert.deepEqual(frameAt(0), { ty: -1, rot: -18.5 }, '0% は translateY(-1px) rotate(-18.5deg)');
  assert.deepEqual(frameAt(30), { ty: -8, rot: -25.5 }, '30% は translateY(-8px) rotate(-25.5deg)');
  assert.deepEqual(frameAt(60), { ty: 1, rot: -20.5 }, '60% は translateY(1px) rotate(-20.5deg)');
  const bobMinRot = Math.min(...surfBobFrames().map(f => f.rot));
  assert.equal(frameAt(30).rot, bobMinRot - 3, '30% の傾きは bob の最深(-22.5°)より 3° 深い');
  assert.ok(frameAt(30).rot < 0, '符号は負(右上がり)');
});

test('surfSvg(#353): しぶきはボード後方(テール側)に多く、最大 x は 38 以上', () => {
  const rig = surfSvg.slice(surfSvg.indexOf('<g class="f-surf-rig">'));
  const splash = rig.match(/<g class="f-surf-splash">([\s\S]*?)<\/g>/)?.[1];
  assert.ok(splash, 'rig 内に .f-surf-splash がある');
  const cells = new Set();
  for (const m of splash.matchAll(/<path fill="[^"]+" d="([^"]+)"\/>/g)) for (const c of surfCells(m[1])) cells.add(c);
  const xs = [...cells].map(c => Number(c.split(',')[0]));
  const tail = xs.filter(x => x >= 36).length, nose = xs.filter(x => x < 20).length;
  assert.ok(tail > nose, `テール側(x>=36) ${tail} セル > ノーズ側(x<20) ${nose} セル`);
  assert.ok(Math.max(...xs) >= 38, `しぶきの最大 x ${Math.max(...xs)} は 38 以上`);
});

test('surfSvg(#353): しぶきは静止ドット(泡)と見分けられる(別色・雫形の連結 5 セル、泡は全位相で孤立 1×1)', () => {
  const rig = surfSvg.slice(surfSvg.indexOf('<g class="f-surf-rig">'));
  const splash = rig.match(/<g class="f-surf-splash">([\s\S]*?)<\/g>/)?.[1];
  assert.ok(splash, 'rig 内に .f-surf-splash がある');
  // (a) しぶきの fill は泡色 #dff7ff で、本体色 #7fd6e6 とは別色
  const splashPaths = [...splash.matchAll(/<path fill="([^"]+)" d="([^"]+)"\/>/g)].map(m => ({ fill: m[1], cells: surfCells(m[2]) }));
  assert.ok(splashPaths.length > 0, 'しぶきの path がある');
  for (const p of splashPaths) {
    assert.equal(p.fill, '#dff7ff', 'しぶきの fill は泡色 #dff7ff');
    assert.notEqual(p.fill, '#7fd6e6', 'しぶきの fill は本体色と異なる');
  }
  // (b) しぶきのマークは雫形 3 組(2×2 の胴+上に 1×1 の尾)で、各組が連結 5 セル。1×1 単独マークは無い
  const splashCells = new Set(splashPaths.flatMap(p => [...p.cells]));
  const marks = surfComponents(splashCells).map(comp => [...comp].sort());
  const expectedMarks = [
    ['37,14', '37,15', '38,13', '38,14', '38,15'],
    ['40,11', '40,12', '41,10', '41,11', '41,12'],
    ['1,16', '1,17', '2,15', '2,16', '2,17'],
  ].map(g => [...g].sort());
  assert.deepEqual(marks.map(m => m.join(' ')).sort(), expectedMarks.map(m => m.join(' ')).sort(), 'しぶきは雫形 3 組の点列どおり');
  for (const m of marks) assert.ok(m.length >= 3, `しぶきの各マークは連結 ${m.length} セル(3 セル以上)`);
  assert.ok(!marks.some(m => m.length === 1), 'しぶきに 1×1 単独マークは無い');
  // (c) 泡は全位相で孤立 1×1(斜め隣接もなし)。詳細な全位相固定は surfWave の泡テスト側で行い、ここでは見分けの対比だけを見る
  for (let p = 0; p < lib.SURF_PERIOD; p++) {
    const [, foam] = surfWavePaths(p);
    for (const comp of surfComponents(foam.cells)) assert.equal(comp.length, 1, `位相 ${p}: 泡セルは孤立 1×1`);
  }
});

test('surfSvg(#353): 波の色は本体 #7fd6e6 と泡 #dff7ff の2色だけ(猫・ボードは対象外)。しぶきもこの範囲内', () => {
  const wave = surfSvg.match(/<g class="f-surf-wave">([\s\S]*?)<\/g>/)?.[1];
  assert.ok(wave, '.f-surf-wave がある');
  const fills = [...new Set([...wave.matchAll(/<path[^>]* fill="([^"]+)"/g)].map(m => m[1]))].sort();
  assert.deepEqual(fills, ['#7fd6e6', '#dff7ff'], 'wave グループ内 path の fill 集合はちょうど2色');
  const rig = surfSvg.slice(surfSvg.indexOf('<g class="f-surf-rig">'));
  const splash = rig.match(/<g class="f-surf-splash">([\s\S]*?)<\/g>/)?.[1];
  for (const m of splash.matchAll(/<path fill="([^"]+)"/g)) assert.ok(fills.includes(m[1]), `しぶきの fill ${m[1]} は波の2色の範囲内`);
});

test('feed.js(#315): 猫の跳ねと数字のふくらみは契機が別で、それぞれ定義1回+呼び出し1回だけ', () => {
  assert.equal((appJs.match(/surfHopRig\(\)/g) || []).length, 2, 'surfHopRig は定義1回+呼び出し1回');
  assert.equal((appJs.match(/surfNumPop\(\)/g) || []).length, 2, 'surfNumPop は定義1回+呼び出し1回');
  const markSeen = sliceMarkSeen();
  assert.ok(markSeen.includes('surfNumPop()'), 'markSeen 本体は surfNumPop() を呼ぶ');
  assert.ok(!markSeen.includes('surfHopRig'), 'markSeen 本体は surfHopRig を含まない');
  const observer = appJs.slice(appJs.indexOf('new IntersectionObserver'), appJs.indexOf('threshold: IN_VIEW_THRESHOLD'));
  assert.ok(observer.includes('surfHopRig()'), 'observer コールバックは surfHopRig() を呼ぶ');
});

test('feed.js(#315): surfHopRig() は current が変わった分岐の中だけで呼ばれ、「見た」系の本体には現れない', () => {
  assert.match(appJs, /current !== prevCur\) \{[^}]*surfHopRig\(\)/, 'surfHopRig() は current !== prevCur の分岐内にある');
  const seenIfSettled = appJs.slice(appJs.indexOf('function seenIfSettled()'), appJs.indexOf('function scheduleSeen()'));
  const scheduleSeen = appJs.slice(appJs.indexOf('function scheduleSeen()'), appJs.indexOf('function markSeen(site)'));
  const countSeen = appJs.match(/const countSeen = [^\n]*/)?.[0] || '';
  const markSeen = sliceMarkSeen();
  for (const [name, body] of [['seenIfSettled', seenIfSettled], ['scheduleSeen', scheduleSeen], ['countSeen', countSeen], ['markSeen', markSeen]]) {
    assert.ok(!body.includes('surfHopRig'), `${name} の本体に surfHopRig は現れない`);
  }
});

test('feed.js(#315): 初回の observer コールバックでは跳ねさせない(surfPrimed は start 内で observer より前に宣言し、wasPrimed の内側でのみ跳ねる)', () => {
  // surfPrimed はページ初回表示の初期確定のみを抑止する(renderList のやり直しではリセットしない現行挙動が正)。ここでは start() 内の宣言・構造の固定に留める
  // 注意: このテストは正規表現・出現順による構造テストであり、IntersectionObserver コールバックを実際に実行する振る舞いテストではない。
  // このファイル全体がソース文字列への静的解析方式であり、DOM ハーネスは導入しない(流儀を変えない)。
  // 振る舞いの正しさはコード読解で担保する: surfPrimed は observer 生成前に宣言され、コールバック冒頭で wasPrimed へ退避してから true になり、hop は wasPrimed の内側でのみ呼ばれる
  const start = appJs.slice(appJs.indexOf('function start()'));
  assert.ok(start.indexOf('let surfPrimed = false') >= 0, 'start() 内に let surfPrimed = false がある');
  assert.ok(start.indexOf('let surfPrimed = false') < start.indexOf('new IntersectionObserver'), '宣言は observer 生成より前');
  assert.ok(start.indexOf('let surfPrimed = false') < start.indexOf('const wasPrimed = surfPrimed;'), '宣言は wasPrimed への退避より前');
  const callback = start.slice(start.indexOf('new IntersectionObserver'));
  assert.match(callback, /const wasPrimed = surfPrimed; surfPrimed = true;/, 'コールバック冒頭で wasPrimed へ退避してから true にする');
  assert.ok(callback.indexOf('const wasPrimed = surfPrimed;') < callback.indexOf('surfHopRig()'), '退避は hop 呼び出しより前');
  assert.match(callback, /if \(wasPrimed\) surfHopRig\(\)/, 'hop 呼び出しは if (wasPrimed) の内側');
});

test('feed.js(#315): surfHopRig / surfNumPop は reduced-motion で何もしない(hopEl 側には持たない)', () => {
  for (const name of ['surfHopRig', 'surfNumPop']) {
    const at = appJs.indexOf(`function ${name}()`);
    const body = at >= 0 ? appJs.slice(at, appJs.indexOf('}', at) + 1) : '';
    assert.ok(body, `${name} がある`);
    assert.ok(body.includes('if (reduced.matches) return;'), `${name} 本体に reduced ガードがある`);
  }
  const hopEl = appJs.match(/function hopEl\(el\) \{[^}]*\}/)?.[0];
  assert.ok(hopEl, 'hopEl がある');
  assert.ok(!hopEl.includes('reduced'), 'hopEl 側には reduced ガードを持たない前提');
});

test('feed.css(#353): surf 系の CSS animation はすべて prefers-reduced-motion: no-preference のブロック内にある(波は生成差し替えなので対象外)', () => {
  const rigAt = css.indexOf('#feed .f-surf-rig {');
  assert.ok(rigAt >= 0, '.f-surf-rig ルールがある');
  const media = css.lastIndexOf('@media', rigAt), open = css.indexOf('{', media);
  const close = (() => { let d = 0; for (let i = open; i < css.length; i++) { if (css[i] === '{') d++; else if (css[i] === '}' && --d === 0) return i; } return -1; })();
  assert.ok(media >= 0 && rigAt > open && rigAt < close, '.f-surf-rig は @media の中');
  assert.match(css.slice(media, open), /prefers-reduced-motion:\s*no-preference/);
  for (const sel of ['#feed .f-surf-rig {', '#feed .f-surf-splash {', '#feed .f-surf-rig.is-hop {', '#feed .f-surf-num.is-hop {', '#feed .f-surf-tail {']) {
    const at = css.indexOf(sel);
    assert.ok(at > open && at < close, `${sel} は no-preference ブロック内にある`);
    assert.match(css.slice(at, css.indexOf('}', at)), /animation\s*:/, `${sel} に animation 指定がある`);
  }
});

test('surf(#353): 猫・波は左右反転していない(surfSvg 全体と feed.css の surf 系ルールに反転指定なし)', () => {
  assert.ok(!/scaleX\(-1\)|scale\(-1|rotateY|flip/.test(surfSvg), 'surfSvg に反転指定なし');
  const surfCss = css.split('\n').filter(l => /f-surf/.test(l)).join('\n');
  assert.ok(!/scaleX\(-1\)|scale\(-1|rotateY|flip/.test(surfCss), 'feed.css の surf 系ルールに反転指定なし');
});

// ---- #319: .f-scrim の2層化(上の影は px フェードで分離し、ストップのクランプによる段差を防ぐ) ----
// 根本原因: CSS グラデーションでは前のストップより小さい位置のストップは前の位置までクランプされる。
// 守るべき不変条件は「層ごとにストップ位置が単調増加」であり、核心は --scrim-top-fade > 第3ストップ(96px)(厳密に大きい)。
const scrimRule = css.match(/#feed \.f-scrim \{([\s\S]*?)\}/)?.[1];
// 括弧の深さを数えてトップレベルのカンマで割る(rgba() 内のカンマでは割らない)
const splitTop = s => {
  const out = []; let d = 0, cur = '';
  for (const ch of s) { if (ch === '(') d++; else if (ch === ')') d--; if (ch === ',' && d === 0) { out.push(cur.trim()); cur = ''; } else cur += ch; }
  if (cur.trim()) out.push(cur.trim());
  return out;
};
const scrimBg = scrimRule?.match(/background:\s*([\s\S]*?);/)?.[1];
const scrimLayers = scrimBg ? splitTop(scrimBg) : [];
// 前提の検証はモジュールスコープに置かない(置くと .f-scrim が消えたときに名前付きテストの
// 失敗ではなくファイル全体のロードエラーになる)。scrim 系を使う各テストの冒頭でこれを呼ぶ。
const assertScrimPreconditions = () => {
  assert.ok(scrimRule, '.f-scrim ルールがある');
  assert.ok(scrimBg, '.f-scrim に background がある');
};
// --scrim-top-fade の定義値(px の数値文字列)。定義が消えたら undefined を返し、
// 呼び出し側で assert 化する(無防備に [1] を参照すると TypeError になり、
// 名前付きテストの失敗として出ないため)
const scrimTopFadePx = () => css.match(/--scrim-top-fade\s*:\s*([\d.]+)px\s*;/)?.[1];
// 1層を「方向 + ストップ列」に分解し、各ストップを { alpha, pos } で返す
const scrimStops = layer => {
  const inner = layer.match(/^linear-gradient\(([\s\S]*)\)$/)?.[1];
  assert.ok(inner, 'linear-gradient である');
  const parts = splitTop(inner);
  assert.equal(parts[0], 'to bottom', '縦方向(to bottom)');
  return parts.slice(1).map(stop => {
    const m = stop.match(/^rgba\(0,0,0,([^)]*)\)\s+(.+)$/);
    assert.ok(m, `ストップは rgba(0,0,0,…) + 位置: ${stop}`);
    return { alpha: Number(m[1]), pos: m[2].trim() };
  });
};

test('feed.css(#319): .f-scrim の background はちょうど2つの linear-gradient からなる', () => {
  assertScrimPreconditions();
  assert.equal((scrimBg.match(/linear-gradient\(/g) || []).length, 2, 'グラデーションは2層');
  assert.equal(scrimLayers.length, 2, 'トップレベルの層も2つ');
  for (const layer of scrimLayers) assert.match(layer, /^linear-gradient\(to bottom, /, 'どちらの層も linear-gradient(to bottom, …)');
});

test('feed.css(#319): 層の順序は px ストップの上層が第1層、--scrim-height の下層が第2層', () => {
  assertScrimPreconditions();
  assert.ok(scrimLayers[0].includes('60px'), '第1層(上層)が px ストップを含む');
  assert.ok(!scrimLayers[0].includes('--scrim-height'), '第1層は下層の変数を含まない');
  assert.ok(scrimLayers[1].includes('var(--scrim-height)'), '第2層(下層)が --scrim-height を含む');
});

test('feed.css(#319): 上層に % ストップはなく、位置指定は 0 / 60px / 96px / var(--scrim-top-fade) のみ', () => {
  assertScrimPreconditions();
  assert.ok(!/%/.test(scrimLayers[0]), '上層に % 指定がない(% で下層の開始位置と重ねるとクランプされ段差になる)');
  // 先頭の単位なし 0 は正常な書き方として許容する
  assert.deepEqual(scrimStops(scrimLayers[0]).map(s => s.pos), ['0', '60px', '96px', 'var(--scrim-top-fade)'], '上層の位置指定はこの4つだけ');
});

test('feed.css(#319): 上層ストップの alpha 列は .72, .64, .3, 0 で単調減少する', () => {
  assertScrimPreconditions();
  const alphas = scrimStops(scrimLayers[0]).map(s => s.alpha);
  // 完全な列との deepEqual で足りる: 期待列 [.72, .64, .3, 0] 自体が単調減少なので、
  // 一致すれば単調減少も同時に保証される(ループでの再確認はしない)
  assert.deepEqual(alphas, [.72, .64, .3, 0], '上層の alpha 列');
});

test('feed.css(#319): 上層ストップの位置は 0 < 60px < 96px で単調増加する(逆転するとクランプされ段差になる)', () => {
  assertScrimPreconditions();
  const px = scrimStops(scrimLayers[0]).slice(0, 3).map(s => parseFloat(s.pos));
  // alpha 列と同じく、期待列 [0, 60, 96] 自体が単調増加なので deepEqual の一致で単調増加も保証される
  assert.deepEqual(px, [0, 60, 96], '上層の px 位置列');
});

test('feed.css(#319): --scrim-top-fade の定義はちょうど1か所で、値は 128px(px 単位)', () => {
  const defs = [...css.matchAll(/--scrim-top-fade\s*:\s*([^;]+);/g)];
  assert.equal(defs.length, 1, '定義はちょうど1か所');
  const defValue = defs[0]?.[1]?.trim();
  assert.equal(defValue, '128px', '値は 128px');
  assert.ok(/^\d+px$/.test(defValue ?? ''), '単位は px(% 値への変更を検出する)');
});

test('feed.css(#319): --scrim-top-fade は第3ストップ(96px)より厳密に大きい(96ちょうどでは .3 と 0 が同位置に並び急落する)', () => {
  assertScrimPreconditions();
  const fadeDef = scrimTopFadePx();
  assert.ok(fadeDef, '--scrim-top-fade の定義(px 値)がある');
  const fadePx = Number(fadeDef);
  const thirdPx = parseFloat(scrimStops(scrimLayers[0])[2].pos);
  assert.equal(thirdPx, 96, '第3ストップは 96px');
  assert.ok(fadePx > thirdPx, `--scrim-top-fade ${fadePx}px > 第3ストップ ${thirdPx}px(>= ではなく >)`);
});

test('feed.css(#319): 下層の宣言は旧来の下半分と完全一致する(--scrim-height 82% 相当・中間点 * .55 と * .8・末端 var(--scrim-alpha))', () => {
  assertScrimPreconditions();
  assert.equal(scrimLayers[1],
    'linear-gradient(to bottom, rgba(0,0,0,0) calc(100% - var(--scrim-height)), rgba(0,0,0,calc(var(--scrim-alpha) * .8)) calc(100% - var(--scrim-height) * .55), rgba(0,0,0,var(--scrim-alpha)) 100%)',
    '下層は1文字も変えない');
});

test('feed.css(#319): .f-scrim 内に旧単一層のシグネチャ(26%・rgba(0,0,0,.08))は残っていない', () => {
  assertScrimPreconditions();
  // 旧単一層のシグネチャは位置 26% と alpha .08 の2点で足りる(どちらか一方でも残れば旧層の残骸)。
  // 以前は .08 を正規表現でも、26% の並び順でも重ねて見ていたが、26% の不在自体が並び順の混入も
  // 含めて検出できるため、重複する確認は外した。
  assert.ok(!scrimRule.includes('26%'), '旧 .08 の位置 26% がない');
  assert.ok(!scrimRule.includes('rgba(0,0,0,.08)'), '旧 alpha .08 のストップがない');
});

test('feed.css(#319): var(--scrim-top-fade) の使用は .f-scrim 上層の最終ストップちょうど1か所だけ', () => {
  assertScrimPreconditions();
  assert.equal((css.match(/var\(--scrim-top-fade\)/g) || []).length, 1, '使用は CSS 全体でちょうど1か所');
  const stops = scrimStops(scrimLayers[0]);
  assert.equal(stops[stops.length - 1].pos, 'var(--scrim-top-fade)', '上層の最終ストップで使う');
  assert.ok(!scrimLayers[1].includes('--scrim-top-fade'), '下層では使わない');
});

test('feed.css(#319): .f-scrim の background 以外の宣言(position: absolute; inset: 0; pointer-events: none)は不変', () => {
  assertScrimPreconditions();
  assert.match(scrimRule, /position: absolute; inset: 0; pointer-events: none;/, '配置とポインタ透過は従来どおり');
});

test('feed.css(#319): .f-scrim は rgba(0,0,0,…) のみで構成され、灰色・backdrop-filter を使わない', () => {
  assertScrimPreconditions();
  const colors = [...scrimRule.matchAll(/rgba?\([^)]*\)/g)].map(m => m[0]);
  assert.ok(colors.length > 0, '色指定がある');
  for (const c of colors) assert.match(c, /^rgba\(0,0,0,/, `色は黒の rgba のみ: ${c}`);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(scrimRule), '16進カラー(灰色など)を使わない');
  assert.ok(!/backdrop-filter/.test(scrimRule), 'ぼかしで誤魔化さない');
});

test('index.html(#330+#334 マージ+サーフィン再設計+#332+タグ行間修正+#353+#260+#160合体+#307+#53): feed.css の参照は ?v=37 ちょうどで、?v=36・?v=35・?v=34・?v=33・?v=32・?v=31・?v=30・?v=29・?v=28・?v=27・?v=26・?v=25・?v=24・?v=23・?v=22 は残っていない', () => {
  assert.ok(html.includes('/feed.css?v=37'), 'feed.css?v=37 を参照する(#53 で吹き出しアイコンを画像生成の PNG に差し替え)');
  assert.ok(!html.includes('feed.css?v=36'), '#307 時点の ?v=36 が残っていない');
  assert.ok(!html.includes('feed.css?v=35'), '#160 合体時点の ?v=35 が残っていない');
  assert.ok(!html.includes('feed.css?v=34'), '#260 時点の ?v=34 が残っていない');
  assert.ok(!html.includes('feed.css?v=33'), '#260 初版時点の ?v=33 が残っていない');
  assert.ok(!html.includes('feed.css?v=32'), '#353 時点の ?v=32 が残っていない');
  assert.ok(!html.includes('feed.css?v=31'), '合体再解決時点の ?v=31 が残っていない');
  assert.ok(!html.includes('feed.css?v=30'), 'main 側のタグ行間修正時点の ?v=30 が残っていない');
  assert.ok(!html.includes('feed.css?v=29'), 'サーフィン再設計側のレビュー対応時点の ?v=29 が残っていない');
  assert.ok(!html.includes('feed.css?v=28'), 'サーフィン再設計時点の ?v=28 が残っていない');
  assert.ok(!html.includes('feed.css?v=27'), '#330+#334 マージ時点の ?v=27 が残っていない');
  assert.ok(!html.includes('feed.css?v=26'), '#330・#334 がそれぞれ付けた ?v=26 が残っていない');
  assert.ok(!html.includes('feed.css?v=25'), 'main 合体版(#318+#323)の ?v=25 が残っていない');
  assert.ok(!html.includes('feed.css?v=24'), '#318・#323・#319 側がそれぞれ付けた ?v=24 が残っていない');
  assert.ok(!html.includes('feed.css?v=23'), '#319 時点の ?v=23 が残っていない');
  assert.equal((html.match(/feed\.css\?v=\d+/g) || []).length, 1, 'feed.css の版付き参照は1か所');
  assert.equal(html.match(/feed\.css\?v=(\d+)/)[1], '37', '版数は 37(#53 で吹き出しアイコンを画像生成の PNG に差し替え)');
});

test('index.html(#318+#323 マージ+本変更+#332+#267+#327+#328+サーフィン再設計合体+#353+#260+#160合体+#307+#9レビュー対応+#53): feed-lib.js は ?v=14(#307 で bubblesOf を追加)、feed.js は ?v=48(#53 で吹き出しアイコンを画像生成の PNG に差し替え)', () => {
  assert.ok(html.includes('/feed-lib.js?v=14'), 'feed-lib.js?v=14 は #307 の版上げ(bubblesOf を追加)');
  assert.ok(!html.includes('/feed-lib.js?v=13'), '#353 時点の feed-lib.js?v=13 が残っていない');
  assert.ok(!html.includes('/feed-lib.js?v=12'), '#318 時点の feed-lib.js?v=12 が残っていない');
  assert.ok(html.includes('/feed.js?v=48'), 'feed.js?v=48 は #53 の版上げ(吹き出しアイコンの差し替え)');
  assert.ok(!html.includes('/feed.js?v=45'), '#307 と #9 の合体再解決時点の ?v=45 が残っていない');
  assert.ok(!html.includes('/feed.js?v=44'), '#307 と #9 がそれぞれ名乗った ?v=44 が残っていない');
  assert.ok(!html.includes('/feed.js?v=43'), '#160 と #260 の合体再解決時点の ?v=43 が残っていない');
  assert.ok(!html.includes('/feed.js?v=42'), '#160 と #260 がそれぞれ名乗った ?v=42 が残っていない');
  assert.ok(!html.includes('/feed.js?v=41'), '#160 と #353 がそれぞれ名乗った ?v=41 が残っていない');
  assert.ok(!html.includes('/feed.js?v=40'), '合体再解決時点の ?v=40 が残っていない');
  assert.ok(!html.includes('/feed.js?v=39'), 'main 側の #267+#327+#328 合体時点の ?v=39 が残っていない');
  assert.ok(!html.includes('/feed.js?v=38'), '#327+#328 合体時点の ?v=38 が残っていない');
  assert.ok(!html.includes('/feed.js?v=37'), '#267/#327/#328 がそれぞれ名乗った ?v=37 が残っていない');
  assert.ok(!html.includes('/feed.js?v=36'), '#332 のレビュー対応時点の ?v=36 が残っていない');
  assert.ok(!html.includes('/feed.js?v=35'), '#332 初版の ?v=35 が残っていない');
  assert.ok(!html.includes('/feed.js?v=34'), 'サーフィン再設計側が名乗った ?v=34 が残っていない');
  assert.ok(!html.includes('/feed.js?v=33'), 'サーフィン再設計時点の ?v=33 が残っていない');
  assert.ok(!html.includes('/feed.js?v=32'), '#334 時点の ?v=32 が残っていない');
  assert.ok(!html.includes('/feed.js?v=31'), 'main 合体版の ?v=31 が残っていない');
  assert.ok(!html.includes('/feed.js?v=30'), '#323 時点の ?v=30 が残っていない');
});

test('docs/design/ui.md(#319): 設計ドキュメントの数値が CSS と一致する(--scrim-top-fade 128px・60px で .64・96px で .3・下 82%)', () => {
  const ui = readFileSync(new URL('../docs/design/ui.md', import.meta.url), 'utf8');
  const fadePx = scrimTopFadePx();
  assert.ok(fadePx, '--scrim-top-fade の定義(px 値)がある');
  assert.ok(ui.includes(`--scrim-top-fade\`（${fadePx}px）`), `ドキュメントに --scrim-top-fade（${fadePx}px）とある`);
  assert.ok(ui.includes('60px で .64'), 'ドキュメントに 60px で .64 とある');
  assert.ok(ui.includes('96px で .3'), 'ドキュメントに 96px で .3 とある');
  assert.ok(ui.includes('下 82%'), 'ドキュメントに下 82% とある');
  assert.ok(ui.includes('#319'), 'ドキュメントに #319 への言及がある');
});

// ---- #320/#353: 板の緑2色・ピークで反応するしっぽ(契機は #353 で「うねりの山の通過」に読み替え) ----
// tail 専用パーサ: @keyframes f-surf-tail から次の @keyframes までを切り出す
const surfTailFrames = () => {
  const start = css.indexOf('@keyframes f-surf-tail');
  assert.ok(start >= 0, '@keyframes f-surf-tail がある');
  const rest = css.slice(start);
  const block = rest.slice(0, rest.indexOf('@keyframes', 1));
  const frames = [];
  for (const m of block.matchAll(/((?:[\d.]+%\s*,\s*)*[\d.]+%)\s*\{ transform: rotate\((-?[\d.]+)(?:deg)?\); \}/g)) {
    for (const p of m[1].split(',').map(s => Number(s.trim().replace('%', '')))) frames.push({ at: p, rot: Number(m[2]) });
  }
  return frames.sort((a, b) => a.at - b.at);
};

test('surfSvg(#320): ボードは緑2色(デッキ #2bb673 が y=21・レール #0d7a4a が y=22)で、旧色 #e8b44a は残らない', () => {
  const rig = surfSvg.slice(surfSvg.indexOf('<g class="f-surf-rig">'));
  const deckDs = [...rig.matchAll(/<path fill="#2bb673" d="([^"]+)"\/>/g)];
  const railDs = [...rig.matchAll(/<path fill="#0d7a4a" d="([^"]+)"\/>/g)];
  assert.equal(deckDs.length, 1, 'rig 内にデッキ path(#2bb673)がちょうど1つ');
  assert.equal(railDs.length, 1, 'rig 内にレール path(#0d7a4a)がちょうど1つ');
  assert.ok(!surfSvg.includes('#e8b44a'), '旧ボード色 #e8b44a は surfSvg 内に現れない');
  assert.ok(!appJs.includes('#e8b44a'), '旧ボード色 #e8b44a は feed.js 全文に現れない');
  assert.ok(!css.includes('#e8b44a'), '旧ボード色 #e8b44a は feed.css 全文に現れない');
  const deck = surfCells(deckDs[0][1]), rail = surfCells(railDs[0][1]);
  const xsOf = cells => [...cells].map(c => Number(c.split(',')[0]));
  const ysOf = cells => [...new Set([...cells].map(c => Number(c.split(',')[1])))];
  assert.deepEqual(ysOf(deck), [21], 'デッキは y=21 のみ');
  assert.equal(Math.min(...xsOf(deck)), 4, 'デッキ左端は x=4');
  assert.equal(Math.max(...xsOf(deck)), 36, 'デッキ右端は x=36');
  assert.equal(deck.size, 33, 'デッキは 33 セル');
  assert.deepEqual(ysOf(rail), [22], 'レールは y=22 のみ');
  assert.equal(Math.min(...xsOf(rail)), 3, 'レール左端は x=3');
  assert.equal(Math.max(...xsOf(rail)), 37, 'レール右端は x=37');
  assert.equal(rail.size, 35, 'レールは 35 セル');
  const board = new Set([...deck, ...rail]);
  assert.equal(board.size, 68, '合算は 68 セル');
  assert.equal(Math.min(...xsOf(board)), 3, '合算の左端は x=3');
  assert.equal(Math.max(...xsOf(board)), 37, '合算の右端は x=37');
  assert.equal((Math.min(...xsOf(board)) + Math.max(...xsOf(board))) / 2, 20, '合算の中心は x=20');
});

test('surfSvg(#320): しっぽは .f-surf-tail に分離された 8 セルで、本体 #333a42(23 セル)と重ならない', () => {
  assert.equal((surfSvg.match(/class="f-surf-tail"/g) || []).length, 1, 'class="f-surf-tail" の出現は1回だけ');
  const rig = surfSvg.slice(surfSvg.indexOf('<g class="f-surf-rig">'));
  const tail = rig.match(/<g class="f-surf-tail">([\s\S]*?)<\/g>/)?.[1];
  assert.ok(tail, '.f-surf-tail は rig の内側にある');
  const tailCells = new Set();
  for (const m of tail.matchAll(/<path fill="[^"]+" d="([^"]+)"\/>/g)) for (const c of surfCells(m[1])) tailCells.add(c);
  const expected = ['25,10', '26,9', '26,10', '27,8', '27,9', '28,5', '28,6', '28,7'];
  assert.deepEqual([...tailCells].sort(), [...expected].sort(), 'しっぽはちょうどこの 8 セル');
  // 本体側 #333a42 は tail グループを取り除いた残りから集める
  const withoutTail = surfSvg.replace(/<g class="f-surf-tail">[\s\S]*?<\/g>/, '');
  const bodyCells = new Set(), allCells = new Set();
  for (const m of withoutTail.matchAll(/<path fill="#333a42" d="([^"]+)"\/>/g)) for (const c of surfCells(m[1])) bodyCells.add(c);
  for (const m of surfSvg.matchAll(/<path fill="#333a42" d="([^"]+)"\/>/g)) for (const c of surfCells(m[1])) allCells.add(c);
  assert.equal(allCells.size, 31, 'surfSvg 内の #333a42 は合算 31 セル');
  assert.equal(bodyCells.size, 23, '本体側 #333a42 は 23 セル');
  assert.deepEqual([...tailCells].filter(c => bodyCells.has(c)), [], 'tail と本体の交わりは空');
});

test('feed.css(#320): f-surf-tail は 40% まで静止し、50% で -8deg まで跳ねて減衰しながら戻る', () => {
  const frames = surfTailFrames();
  const at = p => frames.find(f => f.at === p);
  for (const p of [0, 40, 50, 60, 72, 84, 100]) assert.ok(at(p), `${p}% フレームがある`);
  assert.equal(at(0).rot, 0, '0% は rotate(0)');
  assert.equal(at(40).rot, 0, '40% は rotate(0)');
  assert.equal(at(50).rot, -8, '50% は rotate(-8deg)');
  assert.equal(at(60).rot, 6, '60% は rotate(+6deg)');
  assert.equal(at(72).rot, -3, '72% は rotate(-3deg)');
  assert.equal(at(84).rot, 0, '84% は rotate(0)');
  assert.equal(at(100).rot, 0, '100% は rotate(0)');
  // 構造: 最小値は 50% の一回だけ、直後の非ゼロは正、振幅は |-8|>|+6|>|-3| の減衰、40% 以前は全て 0
  const min = frames.reduce((a, b) => (b.rot < a.rot ? b : a));
  assert.equal(min.at, 50, '最小 rot の位相は 50%');
  assert.equal(min.rot, -8, '最小 rot は -8');
  const after = frames.filter(f => f.at > min.at && f.rot !== 0);
  assert.ok(after.length > 0 && after[0].rot > 0, 'ピーク直後の非ゼロフレームは正');
  const amps = frames.filter(f => f.rot !== 0).map(f => Math.abs(f.rot));
  assert.deepEqual(amps, [8, 6, 3], '非ゼロ振幅は 8→6→3');
  for (let i = 1; i < amps.length; i++) assert.ok(amps[i] < amps[i - 1], '振幅は単調に減衰する');
  for (const f of frames.filter(f => f.at <= 40)) assert.equal(f.rot, 0, `${f.at}% は 40% 以前なので 0`);
});

test('feed.css(#353): しっぽの契機は「うねりの山がボード中心 x=20 の下を通過する位相 50%」で、bob の持ち上げ最大と同期する', () => {
  // 契機の読み替え(#353): 旧「クレスト通過」は波単体の消滅に伴い廃止。山の中心 s=50 が
  // ボード中心 x=20 の下に来るのは位相 p=30 のときで、30/60 = 50% が CSS 側の契機位相になる
  assert.equal((20 + 30) % 60, 50, '位相 30 でボード中心 x=20 の下に来るのは s=50');
  assert.equal(lib.surfUnd(50), 1, 's=50 はうねりの山の中心');
  assert.equal(lib.surfDepth(20, 30) - lib.surfBaseDepth(20), 1, '位相 30 ではボード中心の水深が基本形より 1 深い(山が下にある)');
  const tailMin = surfTailFrames().reduce((a, b) => (b.rot < a.rot ? b : a));
  assert.equal(tailMin.at, 50, 'tail の最小 rot 位相は 50%(= 位相 30/60)');
  assert.equal(tailMin.rot, -8, 'tail の最小 rot は -8');
  // bob 側も同じ 50% で持ち上げ最大(translateY 最小)に達する
  const bobAt50 = surfBobFrames().find(f => f.at === 50);
  assert.ok(bobAt50, 'bob に 50% フレームがある');
  assert.equal(bobAt50.ty, Math.min(...surfBobFrames().map(f => f.ty)), 'bob の 50% は translateY 最小(持ち上げ最大)');
  const rule = css.match(/#feed \.f-surf-tail \{([^}]*)\}/)?.[1];
  assert.ok(rule, '.f-surf-tail ルールがある');
  assert.match(rule, /animation: f-surf-tail 3\.3s ease-in-out infinite/, 'tail の animation は 3.3s ease-in-out infinite(bob と同じ周期・イージング)');
  assert.match(css, /#feed \.f-surf-rig \{[^}]*animation: f-surf-bob 3\.3s ease-in-out infinite/, 'bob 側も 3.3s ease-in-out infinite');
  assert.match(rule, /transform-box: fill-box/, 'transform-box: fill-box で自要素を軸の基準にする');
  assert.match(rule, /transform-origin: left bottom/, 'transform-origin は付け根の left bottom');
});

test('feed.js(#320): f-surf-tail は surfSvg の1箇所だけに現れる(JS ロジック側に tail 操作はない)', () => {
  assert.equal((appJs.match(/f-surf-tail/g) || []).length, 1, 'feed.js 内の f-surf-tail は1回だけ');
  assert.ok(surfTpl.includes('f-surf-tail'), 'その1回は surfSvg の中');
});

// ---- docs/design/ui.md との整合(#353 の直角三角形の定義がドキュメントにも残ること) ----
test('docs/design/ui.md: 「右上の猫サーフィン」節の数値は実装と一致する', () => {
  const uiMd = readFileSync(new URL('../docs/design/ui.md', import.meta.url), 'utf8');
  const secStart = uiMd.indexOf('**右上の猫サーフィン');
  assert.ok(secStart >= 0, '「右上の猫サーフィン」節がある');
  const sec = uiMd.slice(secStart, uiMd.indexOf('**日付の表示は', secStart));
  assert.ok(sec.length > 0, '節を切り出せる');
  // (a) 含むべき新値(#353 の定義と生成モデルの数値)
  for (const s of ['#353', '表示範囲全体（サーフィン SVG 40×28）の水面がなす直角三角形',
    '水深 14/28', '勾配 14/40、角度約 19.3°', 'round(14*(x+0.5)/40)', '55ms 刻み',
    '単調な右上がりは基本形の性質で、うねりを重ねた水面自体は谷の箇所で局所的に 1 行下がりうる',
    'キーフレームは 0%/100%（-1px, -18.5°）、12%（-1px, -20.5°）、25%（-2px, -22.5°）、37%（-3px, -20.5°）、50%（-3px, -18.5°）、62%（-3px, -16.5°）、75%（-2px, -14°）、88%（-1px, -16.5°）',
    'うねりの山がボード中心（x=20）の下を通過する位相', 'translateY(-8px) rotate(-25.5deg)', 'translateY(1px) rotate(-20.5deg)']) {
    assert.ok(sec.includes(s), `節に「${s}」がある`);
  }
  // (b) 旧設計の数値は残らない(「誤読だった」という経緯の言及自体は正当なので、数値の形でだけ見る)
  assert.ok(!sec.includes('最大 16°'), '旧 bob の最大 16° は残らない');
  assert.ok(!sec.includes('-16°'), '旧 bob の -16° は残らない');
  assert.ok(!sec.includes('0.368'), '旧フェイス勾配 0.368 は残らない');
  assert.ok(!sec.includes('7px/4列'), '旧ドロップ勾配は残らない');
  assert.ok(!sec.includes('最大 3 列'), '旧タイルの平坦ラン上限は残らない');
  assert.ok(!sec.includes('約 6.4°'), '旧基本斜面の角度 約 6.4°(高さ 9 前提)は残らない');
  assert.ok(!sec.includes('水深 4/9'), '旧右端の水深 4/9 は残らない');
});

test('feed.css: f-surf-bob 直前のコメントは #353 の定義(表示範囲全体の直角三角形・約 19.3°・-22.5°〜-14°)と一致する', () => {
  const kfAt = css.indexOf('@keyframes f-surf-bob');
  assert.ok(kfAt >= 0, '@keyframes f-surf-bob がある');
  const comment = css.slice(css.lastIndexOf('/*', kfAt), kfAt);
  assert.ok(comment.includes('直角三角形の定義(#353 で訂正'), 'コメントに #353 の訂正がある');
  assert.ok(comment.includes('表示範囲全体(サーフィン SVG 40×28)'), 'コメントに表示範囲全体の定義がある');
  assert.ok(comment.includes('角度約 19.3°'), 'コメントに基本斜面の角度約 19.3° がある');
  assert.ok(comment.includes('-22.5°〜-14°'), 'コメントに bob の rotate 範囲がある');
  assert.ok(comment.includes('水平(0°)にも'), 'コメントに水平(0°)にもならない旨がある');
  assert.ok(!comment.includes('最大 -16°'), 'コメントに旧 bob の最大 -16° は残らない');
  assert.ok(!comment.includes('20.2°'), 'コメントに旧フェイス角 20.2° は残らない');
  assert.ok(!comment.includes('6.4°'), 'コメントに旧斜面角 6.4°(高さ 9 前提)は残らない');
});

// ---- #318: 終了カードの「見たサイト」ボタン削除と、終端でも自動送りを回して満了で先頭へ戻る配線 ----
// endCard 本体だけを切り出す(「終了カードは作らない」ことを他の生成部と切り分けて固定するため、対象は endCard の生成部に限る。.f-seen は現在どこからも生成されない)
const endCardBody = appJs.slice(appJs.indexOf('function endCard(n)'), appJs.indexOf('function emptyCard()'));
// frame(自動送りの配線)だけを切り出す
const frameBody = appJs.slice(appJs.indexOf('const frame = now => {'), appJs.indexOf('autoFrame = now =>'));

test('feed.js(#318): endCard の生成部に「見たサイト」ボタン(f-seen / seenButton)は含まれない(再混入防止)', () => {
  assert.ok(endCardBody.includes('f-end-actions'), '切り出し対象が endCard 本体である');
  assert.ok(!/f-seen|seenButton/.test(endCardBody), 'endCard は f-seen / seenButton を作らない');
});

test('feed.js(#318): seenButton 関数は feed.js から消えている(未使用関数の残存防止)', () => {
  assert.ok(!/seenButton/.test(appJs), 'seenButton は feed.js のどこにも残らない');
});

test('feed.js(#318): atEnd は 0件と reduced-motion だけを指し、終了カード(current >= list.length)を含まない', () => {
  assert.ok(frameBody.includes('auto.tick'), '切り出し対象が frame 本体である');
  assert.match(frameBody, /const atEnd = !list\.length \|\| reduced\.matches;/, 'atEnd の定義は !list.length || reduced.matches の形');
  const atEndLine = frameBody.split('\n').find(l => l.includes('const atEnd'));
  assert.ok(atEndLine, 'atEnd の定義行がある');
  assert.ok(!/current\s*>=\s*list\.length/.test(atEndLine), 'atEnd に終了カードの条件を含めない(終端を atEnd に戻すと自動送りが止まる)');
});

test('feed.js(#318): 終端の判定は isEnd として atEnd から分離されている', () => {
  assert.match(frameBody, /const isEnd = list\.length > 0 && current >= list\.length;/, 'isEnd は list.length > 0 && current >= list.length で別に定義する');
});

test('feed.js(#318): 満了時は isEnd の分岐で navTarget=0 を立てて go(0) で先頭へ戻り、フォーカスは移さない(通常時は step(1))', () => {
  const adv = frameBody.slice(frameBody.indexOf('if (r.advance)'));
  assert.ok(adv.startsWith('if (r.advance)'), '満了の分岐が frame 内にある');
  const endBranch = adv.slice(adv.indexOf('if (isEnd)'), adv.indexOf('else step(1)'));
  assert.ok(endBranch.includes('if (isEnd)'), '満了時は isEnd で分岐する');
  assert.ok(endBranch.includes('navTarget = 0'), '復帰前に navTarget = 0 を立てる');
  assert.match(endBranch, /go\(0\)/, 'go(0) で先頭へ戻る');
  assert.ok(endBranch.indexOf('navTarget = 0') < endBranch.indexOf('go(0)'), 'navTarget = 0 は go(0) より前');
  assert.ok(!/\.focus\(/.test(endBranch), '終端からの自動復帰ではフォーカスを移さない(「最初に戻る」ボタンの手動操作と違う点)');
  assert.match(adv, /else step\(1\);/, '終端でない満了は従来どおり step(1)');
});

// autoHeld 本体だけを切り出す(次のコメント見出しまで)。判定は行コメントを除いたコード部分で行う(コメント中のクラス名に反応させない)
const autoHeldBody = appJs.slice(appJs.indexOf('function autoHeld()'), appJs.indexOf('// 指が触れている'));
const autoHeldCode = autoHeldBody.split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n');

test('feed.js(#318 レビュー): autoHeld は終了カード(.f-end)で早期 return せず、通常カードと同じ保持判定に進む', () => {
  assert.ok(autoHeldBody.includes('function autoHeld()'), '切り出し対象が autoHeld 本体である');
  assert.ok(!/f-end/.test(autoHeldCode), 'autoHeld のコードに .f-end による分岐・早期 return が無い(終端でも展開・内包フォーカス・hover で保持が効く)');
  assert.match(autoHeldCode, /const c = cards\[current\]; if \(!c\) return false;/, 'カードが無いときだけ false で、終端は通常の保持判定へ進む形');
});

test('feed.js(#318 レビュー): autoHeld の保持の優先順位は タブ非表示・パネル・検索フォーカス がカード判定より先', () => {
  const order = ['document.hidden', "$('.f-panel')", 'search.contains(ae)', "'.f-cap.is-open'", 'c.contains(ae)', "'a:hover, button:hover'"];
  let prev = -1;
  for (const s of order) { const i = autoHeldCode.indexOf(s); assert.ok(i > prev, `保持判定の順序: ${s} が前の判定より後にある`); prev = i; }
});

// ---- #323: 縦フィードのカードの所属カテゴリ(.f-cats) ----
// DOM ハーネスは無いので、表示の組み立ては (a) feed.js から抜いた純粋な式・関数を node:vm で実行する、
// (b) 組み立ての文(区切り・接頭辞・挿入位置・宛先)は静的に固定する、の2段で守る。
// DOM 実挙動そのもの(実際のリンク個数・折り返しの見え方など)は未カバーのまま残す。
const listJs323 = read('app.js');
const catsBlock323 = (() => {
  const at = appJs.indexOf("cats.className = 'f-cats'");
  assert.ok(at >= 0, '.f-cats の組み立てがある');
  const start = appJs.lastIndexOf("const cats = document.createElement('p');", at);
  const endMark = 'body.append(cats);';
  return appJs.slice(start, appJs.indexOf(endMark, at) + endMark.length);
})();
// feed.js の categoryPath(一覧 app.js の同名関数と同じ実装)を、categories を差し替えて実行する
const catPathOf323 = categories => {
  const src = appJs.match(/function categoryPath\(id\) \{[^\n]*\}/)[0];
  const ctx = { categories };
  ctx.globalThis = ctx;
  vm.runInNewContext(src + '\nglobalThis.__f = categoryPath;', ctx);
  return id => Array.from(ctx.__f(id)); // vm 側で作った配列をこちらの realm に移す(deepEqual のプロトタイプ差を避ける)
};
// feed.js の catIds の式(所属の絞り込み)そのものを、s.category_ids と categories を差し替えて実行する
const catIdsOf323 = (categories, value) => {
  const expr = appJs.match(/const catIds = (.+);/)[1];
  const ctx = { categories, s: { category_ids: value }, Array, MiseFeedEntry: { RECENT_CATEGORY: 'recent' } };
  ctx.globalThis = ctx;
  return Array.from(vm.runInNewContext(expr, ctx)); // vm 側の配列リテラル([])もこちらの realm に移す
};
const catNameOf323 = (language, c) => {
  const src = appJs.match(/const catName = [^\n;]+;/)[0];
  const ctx = { language };
  ctx.globalThis = ctx;
  vm.runInNewContext(src + '\nglobalThis.__f = catName;', ctx);
  return ctx.__f(c);
};
const CATS323 = [
  { id: 'root', parent_id: null, name_ja: '根', name_en: 'Root' },
  { id: 'child', parent_id: 'root', name_ja: '子', name_en: 'Child' },
  { id: 'leaf', parent_id: 'child', name_ja: '葉', name_en: 'Leaf' },
  { id: 'other', parent_id: null, name_ja: '他', name_en: 'Other' },
];

test('feed(#323): 所属が空配列のとき catIds は空で、空なら「未分類」を出す分岐がある(R1/R2, TC-06)', () => {
  assert.deepEqual(catIdsOf323(CATS323, []), []);
  assert.match(catsBlock323, /if \(!catIds\.length\) cats\.append\(t\('uncategorized'\)\);/, '有効な所属が無ければ uncategorized を追加する');
  assert.match(catsBlock323, /cats\.append\(`\$\{t\('belongs'\)\}: `\);/, '先頭に「カテゴリ: / Categories: 」の接頭辞を置く');
});

test('feed(#323): category_ids が undefined / null のときも例外なく空扱いになる(TC-07)', () => {
  assert.deepEqual(catIdsOf323(CATS323, undefined), []);
  assert.deepEqual(catIdsOf323(CATS323, null), []);
});

test('feed(#323): category_ids が非配列(文字列・数値)のときは Array.isArray で空扱いになる(TC-14)', () => {
  assert.deepEqual(catIdsOf323(CATS323, 'leaf'), []);
  assert.deepEqual(catIdsOf323(CATS323, 3), []);
  assert.match(catsBlock323, /Array\.isArray\(s\.category_ids\) \? s\.category_ids : \[\]/, '非配列を空配列に落とすガードがある');
});

test('feed(#323): 実在しない id だけの所属はすべて落ちて空になる(TC-08)', () => {
  assert.deepEqual(catIdsOf323(CATS323, ['nope', 'missing']), []);
});

test('feed(#323): 有効・無効が混在したら無効だけが落ち、有効分は元の順で残る(先頭・末尾の無効を含む)(TC-09, TC-13)', () => {
  assert.deepEqual(catIdsOf323(CATS323, ['nope', 'leaf', 'missing', 'other', 'gone']), ['leaf', 'other']);
  assert.match(catsBlock323, /\.filter\(id => id !== globalThis\.MiseFeedEntry\.RECENT_CATEGORY && categories\.some\(c => c\.id === id\)\)/, '仮想フォルダを除き、実在するカテゴリだけに絞る');
});

test('feed(#323): 仮想フォルダ(新着 recent)は categories に含まれていても所属として数えない(一覧 app.js と同規則)', () => {
  const withRecent = [{ id: 'recent', parent_id: null, name_ja: '新着', name_en: 'New arrivals' }, ...CATS323];
  assert.deepEqual(catIdsOf323(withRecent, ['recent', 'leaf']), ['leaf'], 'recent は落ちて実在カテゴリだけが残る');
  assert.deepEqual(catIdsOf323(withRecent, ['recent']), [], 'recent だけなら空(未分類になる)');
});

test('feed(#323): 重複した所属 id は重複したまま残る現挙動を固定する(一覧 app.js と同じ)(TC-10)', () => {
  assert.deepEqual(catIdsOf323(CATS323, ['leaf', 'leaf']), ['leaf', 'leaf']);
});

test('feed(#323): categoryPath は深さ1で自身だけ、深さ≥2で根→自身の順に全階層を返す(R3, R5)', () => {
  const path = catPathOf323(CATS323);
  assert.deepEqual(path('root'), ['root']);
  assert.deepEqual(path('leaf'), ['root', 'child', 'leaf']);
});

test('feed(#323): 親参照が壊れているときは、辿れた所までのパスを返す現挙動を固定する(TC-11)', () => {
  const broken = [
    { id: 'mid', parent_id: 'gone', name_ja: '中', name_en: 'Mid' },
    { id: 'leaf', parent_id: 'mid', name_ja: '葉', name_en: 'Leaf' },
  ];
  assert.deepEqual(catPathOf323(broken)('leaf'), ['mid', 'leaf'], '見つからない親の手前で止まる');
  assert.deepEqual(catPathOf323(broken)('missing'), [], '自身が無ければ空');
});

test('feed(#323): カテゴリ名は表示言語の側(name_ja / name_en)を選ぶ(R3/R4)', () => {
  const c = CATS323[2];
  assert.equal(catNameOf323('ja', c), '葉');
  assert.equal(catNameOf323('en', c), 'Leaf');
});

test('feed(#323): 区切りは階層間が「 › 」・所属間が「 / 」で、どちらもリンクの外にテキストで足す(R5, R6/R7)', () => {
  assert.match(catsBlock323, /catIds\.forEach\(\(id, index\) => \{\s*if \(index\) cats\.append\(' \/ '\);/, '所属の2件目以降の前に「 / 」');
  assert.match(catsBlock323, /pth\.forEach\(\(part, i\) => \{\s*if \(i\) cats\.append\(' › '\);/, '階層の2段目以降の前に「 › 」');
});

test('feed(#323): 各階層のリンク先はその階層までの累積パスの縦フィードで、名前は textContent で入れる(R5, TC-16)', () => {
  assert.match(catsBlock323, /a\.href = globalThis\.MiseFeedEntry\.feedEntryHref\(scope, pth\.slice\(0, i \+ 1\)\)/, 'href は pth.slice(0, i + 1) の累積パス');
  assert.match(catsBlock323, /a\.className = 'f-cat'; a\.textContent = label/, '名前は textContent 経由');
  assert.ok(!/innerHTML/.test(catsBlock323), '新規ブロックに innerHTML は無い');
});

test('feed(#323): i18n の belongs / uncategorized は feed.js と一覧 app.js で ja/en とも同値(TC-15)', () => {
  const pick = src => [...src.matchAll(/(belongs|uncategorized):\s*'([^']*)'/g)].map(m => `${m[1]}=${m[2]}`);
  assert.deepEqual(pick(appJs), pick(listJs323), 'feed.js と app.js の辞書値が一致する');
  assert.deepEqual(pick(appJs), ['belongs=カテゴリ', 'uncategorized=未分類', 'belongs=Categories', 'uncategorized=Uncategorized'], 'ja/en の値そのもの');
});

test('feed.css(#323): .f-cats は 12px・行間 1.55・余白なし(TC-05)', () => {
  const rule = css.match(/#feed \.f-cats \{[^}]*\}/)[0];
  assert.match(rule, /margin: 0;/);
  assert.match(rule, /font-size: 12px;/);
  assert.match(rule, /line-height: 1\.55;/);
});

test('feed.css(#323): .f-cat の色・下線・hover は .f-tag と同じ値(TC-05)', () => {
  const decl = prefix => { const at = css.indexOf(prefix); assert.ok(at >= 0, prefix); return Object.fromEntries([...css.slice(at, css.indexOf('}', at)).matchAll(/([\w-]+): ([^;]+);/g)].map(m => [m[1], m[2]])); };
  const cat = decl('#feed .f-cat, #feed .f-cat:visited {');
  const tag = decl('#feed .f-tag, #feed .f-tag:visited {');
  for (const k of ['color', 'text-decoration', 'text-underline-offset']) assert.equal(cat[k], tag[k], k);
  assert.equal(cat.color, '#ffcfa5');
  assert.match(css, /#feed \.f-cat:hover \{ color: #fff3df; \}/);
  assert.match(css, /#feed \.f-tag:hover \{ color: #fff3df; \}/);
});

test('feed.css(#323): .f-cats は折り返しを妨げず、.f-cat にタップ範囲の拡張を持たない現値を固定する(TC-27/28)', () => {
  const cats = css.match(/#feed \.f-cats \{[^}]*\}/)[0];
  assert.ok(!/white-space:\s*nowrap|overflow:/.test(cats) && !/[{;]\s*height:/.test(cats), 'nowrap や固定高さで折り返しを妨げない');
  const cat = css.match(/#feed \.f-cat, #feed \.f-cat:visited \{[^}]*\}/)[0];
  assert.ok(!/padding|margin/.test(cat), '.f-tag のような 36px 拡張は付けない(現値)');
});

test('feed(#323): .f-cats は場所(.f-place)の直後・長文キャプションの前に、無条件で1個だけ作る', () => {
  const atCats = appJs.indexOf("cats.className = 'f-cats'");
  assert.ok(appJs.indexOf('const pl = place(s); if (pl) body.append(pl);') < atCats, '場所の後');
  assert.ok(appJs.indexOf('body.append(cats);') < appJs.indexOf('const lt = longText(s);'), '長文の前');
  assert.equal((appJs.match(/className = 'f-cats'/g) || []).length, 1, '.f-cats の生成は1か所だけ');
  assert.ok(!/if \([^\n]*\) \{\s*const cats =/.test(appJs.slice(appJs.lastIndexOf('\n', appJs.lastIndexOf("const cats = document.createElement('p');", atCats) - 1), atCats)), '絞り込み中でも常時出す(条件で囲まない)');
});

test('feed(#323): dropCard→再 fillCard で .f-cats が二重に残らない前提を固定する(TC-22〜24)', () => {
  assert.match(appJs, /function dropCard\(art\) \{ if \(!art\.dataset\.filled\) return; art\.replaceChildren\(\); delete art\.dataset\.filled;/, 'dropCard が中身を全て捨てて filled を消す');
  assert.match(appJs, /art\.append\(pic, scrim, body\); art\.dataset\.filled = '1';/, 'fillCard は最後に filled を立てる');
  assert.match(appJs, /!cards\[i\]\.dataset\.filled\) fillCard\(cards\[i\]\)/, '窓の再計算は filled でないカードだけ fillCard する');
});

test('feed(#323): /api/categories が失敗したらエラー表示になり、成功したら新着フォルダを先頭に足して categories にする(TC-25)', () => {
  assert.match(appJs, /fetch\('\/api\/categories'\)\.then\(async response => \{\s*if \(!response\.ok\) throw Error\('API'\);\s*categories = \[globalThis\.MiseFeedEntry\.recentFolder, \.\.\.await response\.json\(\)\];/);
  assert.match(appJs, /\)\.catch\(\(\) => \{ scroller\.className = 'f-scroll f-error'; scroller\.textContent = t\('error'\); \}\);/, '失敗時はカードを作らずエラー表示');
});

test('feed(#323): /api/categories が空配列なら実在カテゴリは無く、所属はすべて落ちて未分類になる(TC-26)', () => {
  const onlyRecent = [{ id: 'recent', parent_id: null, name_ja: '新着', name_en: 'New arrivals' }];
  assert.deepEqual(catIdsOf323(onlyRecent, ['leaf', 'other']), []);
});

test('index.html(#323+#330+#334 マージ+サーフィン再設計+#331+#332+タグ行間修正+#267+#327+#328合体+#353+#260+#160合体+#307+#9レビュー対応+#53): フックのキャッシュ版数は feed.js?v=48 / feed.css?v=37 / feed-lib.js?v=14 に上がっている(TC-29。feed.js と feed.css は #53 の吹き出しアイコン差し替えで版上げ、feed-lib.js は #307 の ?v=14)', () => {
  const hook = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes('feed.js'));
  assert.ok(hook.includes('/feed.js?v=48'), 'feed.js は v=48');
  assert.ok(hook.includes('/feed.css?v=37'), 'feed.css は v=37');
  assert.ok(hook.includes('/feed-lib.js?v=14'), 'feed-lib.js は v=14');
});

// ---- #328: カテゴリ名の他言語フォールバックと、両方空なら id のテキスト表示 ----
// #323 と同じ2段構え: (a) ヘルパー(name / catName)と組み立てブロックそのものをソースから切り出して
// 最小の偽 DOM で node:vm 実行する、(b) 分岐の形は静的 regex で固定する。
// 偽 DOM は append の蓄積と a 要素の href / textContent だけを再現する。実際の見え方(折り返し・タップ範囲など)は未カバーのまま残す。
// 対象は app.js の .site-categories と feed.js の .f-cats・カテゴリ別内訳だけ。パンくず等の他の name 呼び出し元は本 Issue の対象外なので固定しない。
const verticalLinkJs328 = read('vertical-link.js');
const nameSrc328 = listJs323.match(/const name = [^\n;]+;/)[0];
const catNameSrc328 = appJs.match(/const catName = [^\n;]+;/)[0];
// 一覧 app.js の name ヘルパーを、language を差し替えて実行する(feed.js 側は #323 の catNameOf323 を再利用)
const nameOf328 = (language, c) => {
  const ctx = { language };
  ctx.globalThis = ctx;
  vm.runInNewContext(nameSrc328 + '\nglobalThis.__f = name;', ctx);
  return ctx.__f(c);
};
// 両ファイルのヘルパーが同じ入力に同じ結果を返すことをまとめて確かめる
const assertNames328 = (c, ja, en) => {
  assert.equal(nameOf328('ja', c), ja, `app.js name(ja): ${JSON.stringify(c)}`);
  assert.equal(nameOf328('en', c), en, `app.js name(en): ${JSON.stringify(c)}`);
  assert.equal(catNameOf323('ja', c), ja, `feed.js catName(ja): ${JSON.stringify(c)}`);
  assert.equal(catNameOf323('en', c), en, `feed.js catName(en): ${JSON.stringify(c)}`);
};
// 偽 DOM 要素: append された文字列と要素を children にそのまま貯める
const fakeEl328 = tag => ({ tag, className: '', textContent: '', href: '', children: [], addEventListener() {}, append(...xs) { this.children.push(...xs); } });
// 子要素列を「文字列はそのまま・リンクは {link, href}」の並びに直して、段数・区切り・宛先をまとめて比べる
const tokens328 = el => el.children.map(x => typeof x === 'string' ? x : { link: x.textContent, href: x.href });
// CATS323 の1件だけ名前を差し替えたカテゴリ表
const withNames328 = (id, name_ja, name_en) => CATS323.map(c => c.id === id ? { ...c, name_ja, name_en } : c);
// app.js の .site-categories の組み立てブロック(抽出は前提として名前付きテスト内で assert する)
const siteCatsBlock328 = (() => {
  const at = listJs323.indexOf("row.className='site-categories'");
  const start = listJs323.lastIndexOf('const row=', at);
  const endMark = 'content.append(row);';
  return listJs323.slice(start, listJs323.indexOf(endMark, at) + endMark.length);
})();
// .site-categories のブロックを実物部品(categoryPath / name / categoryUrl / link / MiseFeedEntry)ごと偽 DOM で実行する
const renderSiteCats328 = (language, categories, categoryIds) => {
  const ctx = {
    language, categories, currentScope: 'jp', URLSearchParams,
    document: { createElement: fakeEl328 },
    site: { category_ids: categoryIds },
    content: { append() {} },
    t: key => ({ belongs: 'カテゴリ', uncategorized: '未分類' })[key],
    logActivity() {}, openCategory() {},
  };
  ctx.globalThis = ctx;
  vm.runInNewContext([
    verticalLinkJs328,
    listJs323.match(/function categoryPath\(id\) \{[\s\S]*?\n\}/)[0],
    nameSrc328,
    listJs323.match(/function categoryUrl\(path[^\n]*/)[0],
    listJs323.match(/function link\(label, path, callback\) \{[\s\S]*?\n\}/)[0],
    siteCatsBlock328,
    'globalThis.__row = row;',
  ].join('\n'), ctx);
  return tokens328(ctx.__row);
};
// feed.js の .f-cats のブロック(#323 の catsBlock323)を実物部品(categoryPath / catName / MiseFeedEntry)ごと偽 DOM で実行する
const renderFeedCats328 = (language, categories, categoryIds) => {
  const ctx = {
    language, categories, scope: 'jp', URLSearchParams,
    document: { createElement: fakeEl328 },
    s: { category_ids: categoryIds },
    body: { append() {} },
    t: key => ({ belongs: 'カテゴリ', uncategorized: '未分類' })[key],
  };
  ctx.globalThis = ctx;
  vm.runInNewContext([
    verticalLinkJs328,
    appJs.match(/function categoryPath\(id\) \{[^\n]*\}/)[0],
    catNameSrc328,
    catsBlock323,
    'globalThis.__cats = cats;',
  ].join('\n'), ctx);
  return tokens328(ctx.__cats);
};
// feed.js「見たサイト」パネルのカテゴリ別内訳のラベル関数(renderPanel 内のインライン式)を切り出して実行する
const byCatLabelOf328 = (language, categories) => {
  const src = appJs.match(/k => \{ const c = categories\.find\(x => x\.id === k\); return c \? catName\(c\) \|\| k : k; \}/)[0];
  const ctx = { language, categories };
  ctx.globalThis = ctx;
  vm.runInNewContext(catNameSrc328 + '\nglobalThis.__label = (' + src + ');', ctx);
  return ctx.__label;
};

test('name/catName(#328): 表示言語の名前があればそれを選ぶ(ja/en、両ファイルで結果が一致する)', () => {
  assertNames328({ id: 'leaf', name_ja: '葉', name_en: 'Leaf' }, '葉', 'Leaf');
});

test('name/catName(#328): 表示言語側が空文字なら他言語の名前で代替する(ja/en、両ファイル共通)', () => {
  assertNames328({ id: 'x', name_ja: '', name_en: 'Leaf' }, 'Leaf', 'Leaf');
  assertNames328({ id: 'x', name_ja: '葉', name_en: '' }, '葉', '葉');
});

test('name/catName(#328): 表示言語側が空白のみ(半角スペース・タブ・全角スペース)なら他言語の名前で代替する', () => {
  assertNames328({ id: 'x', name_ja: ' ', name_en: 'Leaf' }, 'Leaf', 'Leaf');
  assertNames328({ id: 'x', name_ja: '\t', name_en: 'Leaf' }, 'Leaf', 'Leaf');
  assertNames328({ id: 'x', name_ja: '　', name_en: 'Leaf' }, 'Leaf', 'Leaf');
  assertNames328({ id: 'x', name_ja: '葉', name_en: '  ' }, '葉', '葉');
});

test('name/catName(#328): 表示言語側が null・キー欠落なら他言語の名前で代替する', () => {
  assertNames328({ id: 'x', name_ja: null, name_en: 'Leaf' }, 'Leaf', 'Leaf');
  assertNames328({ id: 'x', name_ja: '葉', name_en: null }, '葉', '葉');
  assertNames328({ id: 'x', name_en: 'Leaf' }, 'Leaf', 'Leaf');
  assertNames328({ id: 'x', name_ja: '葉' }, '葉', '葉');
});

test('name/catName(#328): 両方とも空(空文字・空白のみ・null・両キー欠落の組合せ)なら例外なく空文字を返す', () => {
  assertNames328({ id: 'x', name_ja: '', name_en: '' }, '', '');
  assertNames328({ id: 'x', name_ja: ' ', name_en: '　' }, '', '');
  assertNames328({ id: 'x', name_ja: null, name_en: null }, '', '');
  assertNames328({ id: 'x', name_ja: '', name_en: null }, '', '');
  assertNames328({ id: 'x' }, '', '');
});

test('name/catName(#328): 前後空白つきの有効な名前は trim せずそのまま返す(表示言語側・フォールバック先とも)', () => {
  assertNames328({ id: 'x', name_ja: ' 葉 ', name_en: ' Leaf ' }, ' 葉 ', ' Leaf ');
  assertNames328({ id: 'x', name_ja: '', name_en: ' Leaf ' }, ' Leaf ', ' Leaf ');
});

test('name/catName(#328): ヘルパーの形は「表示言語→他言語の順に、空白でない最初の値を取り、無ければ空文字」で固定する(静的)', () => {
  for (const src of [nameSrc328, catNameSrc328]) assert.match(src, /\.find\(v => v && v\.trim\(\)\) \|\| ''/, '空白のみを空とみなす find と、両方空なら空文字');
  assert.match(nameSrc328, /category\[language === 'ja' \? 'name_ja' : 'name_en'\], category\[language === 'ja' \? 'name_en' : 'name_ja'\]/, 'app.js は表示言語→他言語の順');
  assert.match(catNameSrc328, /c\[language === 'ja' \? 'name_ja' : 'name_en'\], c\[language === 'ja' \? 'name_en' : 'name_ja'\]/, 'feed.js は表示言語→他言語の順');
});

test('app.js .site-categories(#328): 通常データは従来どおり3段ともリンクで、href は累積パス・区切りは「 › 」(回帰)', () => {
  assert.deepEqual(renderSiteCats328('ja', CATS323, ['leaf']), [
    'カテゴリ: ',
    { link: '根', href: '/jp/?category=root' },
    ' › ',
    { link: '子', href: '/jp/?category=root&category=child' },
    ' › ',
    { link: '葉', href: '/jp/?category=root&category=child&category=leaf' },
  ]);
});

test('app.js .site-categories(#328): 末端の名前が両方空ならリンクを作らず id をテキストで出し、段数と区切りは保たれる', () => {
  assert.deepEqual(renderSiteCats328('ja', withNames328('leaf', '', ''), ['leaf']), [
    'カテゴリ: ',
    { link: '根', href: '/jp/?category=root' },
    ' › ',
    { link: '子', href: '/jp/?category=root&category=child' },
    ' › ',
    'leaf',
  ]);
});

test('app.js .site-categories(#328): 中間の名前が両方空なら id をテキストで出し、末端リンクの累積パスにもその id が含まれる', () => {
  assert.deepEqual(renderSiteCats328('ja', withNames328('child', ' ', ''), ['leaf']), [
    'カテゴリ: ',
    { link: '根', href: '/jp/?category=root' },
    ' › ',
    'child',
    ' › ',
    { link: '葉', href: '/jp/?category=root&category=child&category=leaf' },
  ]);
});

test('app.js .site-categories(#328): 根の名前が両方空なら id をテキストで出し、後段リンクの累積パスにも根の id が含まれる', () => {
  assert.deepEqual(renderSiteCats328('ja', withNames328('root', null, ''), ['leaf']), [
    'カテゴリ: ',
    'root',
    ' › ',
    { link: '子', href: '/jp/?category=root&category=child' },
    ' › ',
    { link: '葉', href: '/jp/?category=root&category=child&category=leaf' },
  ]);
});

test('app.js .site-categories(#328): 複数所属の先頭が両方空でも「 / 」が残って未分類にならず、id テキスト+残りの所属が並ぶ', () => {
  const cats = [...CATS323, { id: 'solo', parent_id: null, name_ja: '', name_en: '' }];
  assert.deepEqual(renderSiteCats328('ja', cats, ['solo', 'other']), [
    'カテゴリ: ',
    'solo',
    ' / ',
    { link: '他', href: '/jp/?category=other' },
  ]);
});

test('app.js .site-categories(#328): 複数所属の末尾が両方空でも「 / 」が残り、末尾は id テキストになる', () => {
  const cats = [...CATS323, { id: 'solo', parent_id: null, name_ja: ' ', name_en: null }];
  assert.deepEqual(renderSiteCats328('ja', cats, ['other', 'solo']), [
    'カテゴリ: ',
    { link: '他', href: '/jp/?category=other' },
    ' / ',
    'solo',
  ]);
});

test('app.js .site-categories(#328): 片側だけ空の段は他言語の名前でリンクになる', () => {
  assert.deepEqual(renderSiteCats328('ja', withNames328('leaf', '', 'Leaf'), ['leaf']), [
    'カテゴリ: ',
    { link: '根', href: '/jp/?category=root' },
    ' › ',
    { link: '子', href: '/jp/?category=root&category=child' },
    ' › ',
    { link: 'Leaf', href: '/jp/?category=root&category=child&category=leaf' },
  ]);
});

test('app.js .site-categories(#328): 名前が空ならリンクにしない分岐の形を固定する(静的)', () => {
  assert.ok(siteCatsBlock328.includes("row.className='site-categories'"), '抽出対象が .site-categories のブロックである');
  assert.match(siteCatsBlock328, /const label=name\(categories\.find\(c=>c\.id===part\)\);/, '段ごとに label を先に取る');
  assert.match(siteCatsBlock328, /if\(label\) row\.append\(link\(label,sub,\(\)=>\{logActivity\(`cd \/\$\{sub\.join\('\/'\)\}`\);openCategory\(sub\);}\)\);/, '名前があれば従来どおり link(label, 累積パス sub)');
  assert.match(siteCatsBlock328, /else row\.append\(part\);/, '名前が無ければ id をテキストで足す');
});

test('feed .f-cats(#328): 末端の名前が両方空なら a.f-cat を作らず id をテキストで出し、段数と区切りは保たれる(href は feedEntryHref 形)', () => {
  assert.deepEqual(renderFeedCats328('ja', withNames328('leaf', '', ''), ['leaf']), [
    'カテゴリ: ',
    { link: '根', href: '/jp/?category=root&view=feed' },
    ' › ',
    { link: '子', href: '/jp/?category=root&category=child&view=feed' },
    ' › ',
    'leaf',
  ]);
});

test('feed .f-cats(#328): 根と中間の名前が両方空ならどちらも id テキストになり、末端リンクの累積パスには両方の id が含まれる', () => {
  const cats = withNames328('root', '', null).map(c => c.id === 'child' ? { ...c, name_ja: '　', name_en: '' } : c);
  assert.deepEqual(renderFeedCats328('ja', cats, ['leaf']), [
    'カテゴリ: ',
    'root',
    ' › ',
    'child',
    ' › ',
    { link: '葉', href: '/jp/?category=root&category=child&category=leaf&view=feed' },
  ]);
});

test('feed .f-cats(#328): 複数所属の一部が両方空でも「 / 」が残って未分類にならず、空の所属は id テキストになる', () => {
  const cats = [...CATS323, { id: 'solo', parent_id: null, name_ja: '', name_en: ' ' }];
  assert.deepEqual(renderFeedCats328('ja', cats, ['solo', 'other']), [
    'カテゴリ: ',
    'solo',
    ' / ',
    { link: '他', href: '/jp/?category=other&view=feed' },
  ]);
});

test('feed .f-cats(#328): 片側だけ空の段は他言語の名前でリンクになる(en 表示で name_en が空白のみなら name_ja)', () => {
  assert.deepEqual(renderFeedCats328('en', withNames328('leaf', '葉', ' '), ['leaf']), [
    'カテゴリ: ',
    { link: 'Root', href: '/jp/?category=root&view=feed' },
    ' › ',
    { link: 'Child', href: '/jp/?category=root&category=child&view=feed' },
    ' › ',
    { link: '葉', href: '/jp/?category=root&category=child&category=leaf&view=feed' },
  ]);
});

test('feed .f-cats(#328): 空判定は catName の真偽で行い、リンクを作らない分岐の形を固定する(静的)', () => {
  assert.match(catsBlock323, /const label = catName\(categories\.find\(c => c\.id === part\)\);/, '段ごとに label を先に取る(catName は1回だけ呼ぶ)');
  assert.match(catsBlock323, /if \(!label\) \{ cats\.append\(part\); return; \}/, '名前が引けなければ id を足してその段を終える');
});

test('feed カテゴリ別内訳(#328): 両方空ならラベルは id、片側空なら他言語名、通常は表示言語名、不在 id は id のまま', () => {
  assert.equal(byCatLabelOf328('ja', CATS323)('leaf'), '葉', '通常は表示言語の名前');
  assert.equal(byCatLabelOf328('en', CATS323)('leaf'), 'Leaf', 'en でも表示言語の名前');
  assert.equal(byCatLabelOf328('ja', withNames328('leaf', '', ''))('leaf'), 'leaf', '両方空なら id');
  assert.equal(byCatLabelOf328('ja', withNames328('leaf', ' ', 'Leaf'))('leaf'), 'Leaf', '片側空なら他言語名');
  assert.equal(byCatLabelOf328('ja', CATS323)('gone'), 'gone', 'カテゴリ表に無い id は従来どおり id のまま');
  assert.match(appJs, /return c \? catName\(c\) \|\| k : k;/, '内訳のラベルは catName(c) || k に統一されている(静的)');
});

// ---- #346: パンくず(showDirectoryNow の crumbs)の中間段も、両言語とも名前が無いカテゴリは空リンクにせず id をテキスト表示する ----
// #328 と同じ2段構え: パンくず生成ブロックを app.js から切り出して実物部品(name / categoryUrl / link)ごと
// 偽 DOM で実行し、分岐の形と app.js の版数は静的に固定する。対象は app.js のパンくずだけ(feed 側にパンくずは無い)。
// 偽 DOM は append の蓄積・a 要素の href / textContent・createTextNode のテキストだけを再現する。
const fakeEl346 = tag => ({ tag, className: '', textContent: '', href: '', children: [], addEventListener() {}, append(...xs) { this.children.push(...xs); } });
// 子要素列を「文字列とテキストノードはそのまま・リンクは {link, href}」の並びに直す(#328 の tokens328 のパンくず版)
const tokens346 = el => el.children.map(x => typeof x === 'string' ? x : x.textNode !== undefined ? x.textNode : { link: x.textContent, href: x.href });
// showDirectoryNow のパンくず生成ブロック(if(path.length) { … })(抽出は前提として名前付きテスト内で assert する)
const crumbsBlock346 = (() => {
  const at = listJs323.indexOf("crumbs.append(link(t('top')");
  const start = listJs323.lastIndexOf('if(path.length) {', at);
  const endMark = '\n  }\n';
  return listJs323.slice(start, listJs323.indexOf(endMark, at) + endMark.length);
})();
// パンくずブロックを実物部品(vertical-link / name / categoryUrl / link)ごと偽 DOM で実行する
const renderCrumbs346 = (language, categories, path) => {
  const crumbs = fakeEl346('nav');
  const ctx = {
    language, categories, path, currentScope: 'jp', URLSearchParams,
    document: { createElement: fakeEl346, createTextNode: text => ({ textNode: text }) },
    crumbs,
    t: key => key === 'top' ? (language === 'ja' ? 'トップ' : 'Home') : key,
    logActivity() {}, openCategory() {}, resetGlobe() {},
  };
  ctx.globalThis = ctx;
  vm.runInNewContext([
    verticalLinkJs328,
    nameSrc328,
    listJs323.match(/function categoryUrl\(path[^\n]*/)[0],
    listJs323.match(/function link\(label, path, callback\) \{[\s\S]*?\n\}/)[0],
    crumbsBlock346,
    'globalThis.__crumbs = crumbs;',
  ].join('\n'), ctx);
  return tokens346(ctx.__crumbs);
};

test('app.js パンくず(#346): 通常データは従来どおり(先頭は「トップ」リンク、中間はリンク、末端はテキスト)(回帰)', () => {
  assert.deepEqual(renderCrumbs346('ja', CATS323, ['root', 'child', 'leaf']), [
    { link: 'トップ', href: '/jp/' },
    ' › ',
    { link: '根', href: '/jp/?category=root' },
    ' › ',
    { link: '子', href: '/jp/?category=root&category=child' },
    ' › ',
    '葉',
  ]);
});

test('app.js パンくず(#346): 中間段の名前が両方空(空白のみ含む)ならリンクを作らず id テキストになり、段数と「 › 」区切りが保たれる', () => {
  assert.deepEqual(renderCrumbs346('ja', withNames328('child', ' ', '　'), ['root', 'child', 'leaf']), [
    { link: 'トップ', href: '/jp/' },
    ' › ',
    { link: '根', href: '/jp/?category=root' },
    ' › ',
    'child',
    ' › ',
    '葉',
  ]);
});

test('app.js パンくず(#346): 中間段が片言語だけ空なら他言語名のリンクになり、href(累積パス)にその id が含まれる', () => {
  assert.deepEqual(renderCrumbs346('ja', withNames328('child', '', 'Child'), ['root', 'child', 'leaf']), [
    { link: 'トップ', href: '/jp/' },
    ' › ',
    { link: '根', href: '/jp/?category=root' },
    ' › ',
    { link: 'Child', href: '/jp/?category=root&category=child' },
    ' › ',
    '葉',
  ]);
  assert.deepEqual(renderCrumbs346('en', withNames328('child', '子', null), ['root', 'child', 'leaf']), [
    { link: 'Home', href: '/jp/' },
    ' › ',
    { link: 'Root', href: '/jp/?category=root' },
    ' › ',
    { link: '子', href: '/jp/?category=root&category=child' },
    ' › ',
    'Leaf',
  ]);
});

test('app.js パンくず(#346): 根の段が両方空でも id テキストになり、後段リンクの累積パスに根の id が含まれる', () => {
  assert.deepEqual(renderCrumbs346('ja', withNames328('root', null, ''), ['root', 'child', 'leaf']), [
    { link: 'トップ', href: '/jp/' },
    ' › ',
    'root',
    ' › ',
    { link: '子', href: '/jp/?category=root&category=child' },
    ' › ',
    '葉',
  ]);
});

test('app.js パンくず(#346): 末端段が両方空なら id テキストになる', () => {
  assert.deepEqual(renderCrumbs346('ja', withNames328('leaf', '', ' '), ['root', 'child', 'leaf']), [
    { link: 'トップ', href: '/jp/' },
    ' › ',
    { link: '根', href: '/jp/?category=root' },
    ' › ',
    { link: '子', href: '/jp/?category=root&category=child' },
    ' › ',
    'leaf',
  ]);
});

test('app.js パンくず(#346): 名前が取れるかで分岐する形と app.js の版数 ?v=77 を固定する(静的)', () => {
  assert.ok(crumbsBlock346.includes("crumbs.append(link(t('top')"), '抽出対象がパンくず生成ブロックである');
  assert.match(crumbsBlock346, /const label=name\(c\);/, '段ごとに name(c) の結果を label に先に取る');
  assert.match(crumbsBlock346, /if\(i===path\.length-1\) crumbs\.append\(document\.createTextNode\(label\|\|id\)\);/, '末端は label が無ければ id をテキストで出す');
  assert.match(crumbsBlock346, /else if\(label\) crumbs\.append\(link\(label,path\.slice\(0,i\+1\)/, '中間は label がある場合のみリンクにする');
  assert.match(crumbsBlock346, /else crumbs\.append\(id\);/, '中間で label が無ければリンクを作らず id をテキストで足す');
  assert.ok(html.includes('/app.js?v=77'), 'index.html の app.js は ?v=77');
});

// ---- タグ行間修正: タグの行間(グループ内) < 直前の要素との間隔(グループ間)(近接の原則の逆転防止) ----
// 守るべき不変条件は値そのものではなく「関係」: .f-tags の row-gap < .f-body の gap + .f-tags の margin-top。
// 前提の検証はモジュールスコープに置かない(scrim 系と同じく、ルールが消えたときに名前付きテストの失敗として出すため)。
// パースは feed.css 内で最初に現れる `#feed .f-tags {...}` ルールを掴むことに依存する。本体ルールより前に同セレクタの上書きが追加されると誤ったルールを掴みうる。多くの場合は前提アサート/関係ガードが fail する側に倒れるが、そのルールがたまたま gap / margin のパターンを持ち関係を満たす値だった場合は、誤ったルールを掴んだまま pass しうる。
const tagsRule = css.match(/#feed \.f-tags \{([^}]*)\}/)?.[1];
const bodyRuleForTags = css.match(/#feed \.f-body \{([^}]*)\}/)?.[1];
const tagsRowGapPx = () => tagsRule?.match(/gap:\s*([\d.]+)px\s+[\d.]+px/)?.[1];
const tagsMarginTopPx = () => tagsRule?.match(/margin:\s*([\d.]+)px\s+0\s+0;/)?.[1];
const bodyGapPx = () => bodyRuleForTags?.match(/gap:\s*([\d.]+)px/)?.[1];
const landscapeTagsRowGapPx = () => css.match(/@media \(orientation: landscape\) and \(max-height: 500px\) \{ #feed \.f-tags \{ row-gap: ([\d.]+)px; \} \}/)?.[1];
const assertTagsSpacingPreconditions = () => {
  assert.ok(tagsRule, '.f-tags ルールがある');
  assert.ok(bodyRuleForTags, '.f-body ルールがある');
  assert.ok(tagsRowGapPx(), '.f-tags に gap(行・列)の px 指定がある');
  assert.ok(tagsMarginTopPx(), '.f-tags に margin(上 0 0)の px 指定がある');
  assert.ok(bodyGapPx(), '.f-body に gap の px 指定がある');
};

test('feed.css(タグ行間修正): タグの行間(.f-tags の row-gap)は直前の要素との間隔(.f-body の gap + .f-tags の margin-top)より狭い(グループ内 < グループ間)', () => {
  assertTagsSpacingPreconditions();
  const rowGap = Number(tagsRowGapPx()), between = Number(bodyGapPx()) + Number(tagsMarginTopPx());
  assert.ok(rowGap < between, `タグの行間 ${rowGap}px < 直前の要素との間隔 ${between}px(.f-body の gap ${bodyGapPx()}px + margin-top ${tagsMarginTopPx()}px)`);
});

test('feed.css(タグ行間修正): .f-tags の row-gap は 10px 以上(9px では次行のタップ範囲・縦 36px(#238)の上端が前行の行ボックス下端に接して余裕が 0 になり、8px 以下では食い込むため、1px の余裕を残す下限)', () => {
  assertTagsSpacingPreconditions();
  assert.ok(Number(tagsRowGapPx()) >= 10, `row-gap ${tagsRowGapPx()}px は下限 10px 以上`);
});

test('feed.css(タグ行間修正): 横向き上書き(.f-tags の row-gap)も直前の要素との間隔より狭い', () => {
  assertTagsSpacingPreconditions();
  assert.ok(landscapeTagsRowGapPx(), '横向きの .f-tags 上書き(row-gap)がある');
  const between = Number(bodyGapPx()) + Number(tagsMarginTopPx());
  assert.ok(Number(landscapeTagsRowGapPx()) < between, `横向きの行間 ${landscapeTagsRowGapPx()}px < 直前の要素との間隔 ${between}px`);
});

// ---- #331: 節目の子猫コードの削除(再混入防止と、節目まわりの残置フローの無傷の固定) ----

test('feed.js(#331): 節目の子猫コード(kittenSvg / kittensHtml / f-kittens / f-kitten)は feed.js 全体に残っていない', () => {
  for (const s of ['kittenSvg', 'kittensHtml', 'f-kittens', 'f-kitten']) assert.ok(!appJs.includes(s), `${s} が feed.js に残っていない`);
});

test('feed.css(#331): 子猫の CSS(f-kitten / f-kittens)は feed.css に残っていない', () => {
  for (const s of ['f-kitten', 'f-kittens']) assert.ok(!css.includes(s), `${s} が feed.css に残っていない`);
});

test('feed.js(#331): markSeen 本体は節目条件(MILESTONES)も子猫(kitten)も参照しない', () => {
  const markSeen = sliceMarkSeen();
  assert.ok(!markSeen.includes('MILESTONES'), 'markSeen 本体は MILESTONES を参照しない');
  assert.ok(!/kitten/i.test(markSeen), 'markSeen 本体は kitten を含まない(大小を問わない)');
});

test('feed.js(#331): markSeen 本体には残置フロー(保存・バッジ・数字のふくらみ・パネル再描画)がすべて残っている', () => {
  const markSeen = sliceMarkSeen();
  assert.ok(markSeen.includes('storage.set(SEEN_KEY'), 'markSeen 本体は storage.set(SEEN_KEY で保存する');
  assert.ok(markSeen.includes('updateSeenBadge()'), 'markSeen 本体は updateSeenBadge() を呼ぶ');
  assert.ok(markSeen.includes('surfNumPop()'), 'markSeen 本体は surfNumPop() を呼ぶ');
  assert.ok(markSeen.includes("if ($('.f-panel') && !$('.f-panel').hidden) renderPanel();"), 'markSeen 本体はパネル表示中だけ renderPanel() を呼ぶ');
});

test('feed.js(#331): 節目の定義 MILESTONES と nextMilestone の形は誤って消されていない', () => {
  assert.ok(appJs.includes('const MILESTONES = [10, 50, 100, 300, 1000];'), 'MILESTONES = [10, 50, 100, 300, 1000] の定義が残っている');
  assert.ok(appJs.includes('const nextMilestone = n => MILESTONES.find(m => m > n) || null;'), 'nextMilestone は MILESTONES.find(m => m > n) || null の形のまま');
});

test('feed.js(#331): renderPanel は nextMilestone(n) を使い、untilNext / topMilestone の2分岐で節目文言を出す', () => {
  const renderPanelStart = appJs.indexOf('function renderPanel()');
  const renderPanelEnd = appJs.indexOf('function openPanel');
  assert.ok(renderPanelStart >= 0 && renderPanelEnd > renderPanelStart, 'renderPanel の抽出境界(function renderPanel() 〜 function openPanel)が有効');
  const renderPanel = appJs.slice(renderPanelStart, renderPanelEnd);
  assert.ok(renderPanel.includes('const n = seenCount(), m = nextMilestone(n);'), 'renderPanel は nextMilestone(n) で次の節目を求める');
  assert.match(renderPanel, /note\.textContent = m \?/, '節目文言は m の有無で分岐する');
  assert.ok(renderPanel.includes("t('untilNext')"), '次の節目がある分岐は untilNext を出す');
  assert.ok(renderPanel.includes("t('topMilestone')"), 'すべての節目に到達した分岐は topMilestone を出す');
});

// ---- #332: ヘッダーのスコア数字によるずれ防止(loadSeen の前倒し・updateSeenBadge の bar 起点・数字の固定幅予約) ----

test('feed.js(#332): start は loadSeen(); を root.append(bar…) と renderBar(); より前に呼び、呼び出しは全体で1回だけ', () => {
  const start = appJs.slice(appJs.indexOf('function start()'));
  const loadSeenAt = start.indexOf('loadSeen();');
  assert.ok(loadSeenAt >= 0, 'start 本体に loadSeen(); の呼び出しがある');
  assert.ok(loadSeenAt < start.indexOf('root.append(bar'), 'loadSeen(); は root.append(bar…) より前にある(バー構築前に累計を読む)');
  assert.ok(loadSeenAt < start.indexOf('renderBar();'), 'loadSeen(); は renderBar(); より前にある(renderBar 内の updateSeenBadge が初回から実値を出す)');
  // 呼び出し回数は「行頭のインデント付きの実呼び出し」だけを数える。素の /loadSeen\(\);/ だと、将来コメント内に
  // 同じ文字列が書かれたときに誤って fail するため、行頭(インデントの直後)に限定する。これで行コメント
  // (行頭が // の行と、コード同行の末尾コメント)内の文字列は数えない。ただし /* */ ブロックコメント内側の
  // インデント付き行までは防げず数えうるが、その場合は実呼び出しが増えた側に倒れる誤 fail(安全側)になるだけである
  const countCalls = src => (src.match(/^\s+loadSeen\(\);/gm) || []).length;
  assert.equal(countCalls(appJs), 1, 'loadSeen(); の実呼び出しは feed.js 全体でちょうど1回だけ');
  assert.equal(countCalls(appJs + '\n  // 例: loadSeen(); とコメントに書いても数えない\n'), 1, '行コメント内の loadSeen(); は実呼び出しとして数えない');
});

test('feed.js(#332): updateSeenBadge は bar を起点に .f-surf を引き、単一引数の document 起点では引かない', () => {
  const badgeStart = appJs.indexOf('function updateSeenBadge');
  const badgeEnd = appJs.indexOf('function monthKey');
  assert.ok(badgeStart >= 0 && badgeEnd > badgeStart, 'updateSeenBadge の抽出境界(function updateSeenBadge 〜 function monthKey)が有効');
  const badge = appJs.slice(badgeStart, badgeEnd);
  assert.match(badge, /const surf = bar && \$\('\.f-surf', bar\);/, 'updateSeenBadge は bar && のガード付きで bar を起点に .f-surf を引く(未挿入のバーでも見つかる)');
  assert.ok(!/\$\('\.f-surf'\)/.test(badge), '単一引数の $(\'.f-surf\') (document 起点)を含まない');
  assert.ok(badge.includes("$('.f-surf-num', surf)"), '数字は surf を起点に $(\'.f-surf-num\', surf) で引く');
});

test('feed.css(#332): .f-surf-num の基本ルールはドット書体で幅 6em を固定予約し、中央寄せにする', () => {
  const ruleMatch = css.match(/#feed \.f-surf-num \{[^}]*\}/);
  assert.ok(ruleMatch, '#feed .f-surf-num の基本ルールがある');
  const rule = ruleMatch[0];
  assert.ok(rule.includes('font: 12px/1 "MISE Dot Digits"'), '基本ルール内に font: 12px/1 "MISE Dot Digits" がある(基本ルールである担保)');
  assert.ok(rule.includes('width: 6em;'), 'width: 6em; で6桁分の幅を固定予約する(72px 化などの退行も検出する)');
  assert.ok(rule.includes('text-align: center;'), 'text-align: center; で予約幅の中で数字を中央寄せにする');
});

test('feed.js(#332): renderBar は surfCounter() をバーへ足してから updateSeenBadge(); を呼び、start では renderBar(); が document.body.append(root) より前にある', () => {
  const renderBarStart = appJs.indexOf('function renderBar()');
  const renderBarEnd = appJs.indexOf('function surfCounter()');
  assert.ok(renderBarStart >= 0 && renderBarEnd > renderBarStart, 'renderBar の抽出境界(function renderBar() 〜 function surfCounter())が有効');
  const renderBar = appJs.slice(renderBarStart, renderBarEnd);
  const appendAt = renderBar.indexOf('bar.append(back, search, surfCounter())');
  const badgeAt = renderBar.indexOf('updateSeenBadge();');
  assert.ok(appendAt >= 0 && badgeAt > appendAt, 'bar.append(back, search, surfCounter()) の後に updateSeenBadge(); を呼ぶ(組み立てた直後に実値を入れる)');
  const start = appJs.slice(appJs.indexOf('function start()'));
  const renderBarAt = start.indexOf('renderBar();');
  const bodyAppendAt = start.indexOf('document.body.append(root)');
  assert.ok(renderBarAt >= 0 && bodyAppendAt > renderBarAt, 'start では renderBar(); が document.body.append(root) より前にある(挿入前に組み立てと実値投入を済ませる)');
});

test('docs/design/ui.md(#332): 設計ドキュメントの #332 の段落内に初回描画から実値・計 6em・7 桁以上の記述がある', () => {
  const ui = readFileSync(new URL('../docs/design/ui.md', import.meta.url), 'utf8');
  // 全文への部分文字列チェックだと、別の場所に同じ語があれば #332 の記述が消えても通ってしまう。
  // ui.md の箇条書きは 1 行 = 1 段落なので、#332 を含む行だけを切り出して、その範囲内で担保する
  const paras = ui.split('\n').filter(l => l.includes('#332'));
  assert.equal(paras.length, 1, '#332 に言及する段落(行)はちょうど 1 つだけ');
  const para = paras[0];
  assert.ok(para.includes('初回描画から実値'), '#332 の段落内に「初回描画から実値」とある');
  assert.ok(para.includes('計 6em'), '#332 の段落内に「計 6em」とある(6桁分の固定幅予約)');
  assert.ok(para.includes('7 桁以上'), '#332 の段落内に 7 桁以上の字形のはみ出しの注記がある');
});

// サイト名の表示短縮（#267）: 可視テキスト（.f-name 見出し）だけを短縮し、aria-label・title は正式名フルのままにする
test('表示名(#267): .f-name 見出しは siteDisplayName 経由で短縮し、カード・開くリンク・別タブリンクの aria-label/title は正式名フルのまま（共有 JS が無い場合は正式名を出す）', () => {
  assert.match(appJs, /const siteDisplayName = s => globalThis\.MiseSiteDisplayName \? globalThis\.MiseSiteDisplayName\(s, language\) : siteName\(s\);/);
  assert.match(appJs, /h\.className = 'f-name'; h\.textContent = siteDisplayName\(s\);/); // 見出しの可視テキストだけ短縮
  assert.match(appJs, /art\.setAttribute\('aria-label', siteName\(s\)\)/); // カードの aria-label は正式名フル
  assert.match(appJs, /a\.setAttribute\('aria-label', `\$\{t\('open'\)\}: \$\{siteName\(s\)\}`\)/); // 開くリンクの aria-label は正式名フル
  assert.match(appJs, /const label = `\$\{t\('openNew'\)\}: \$\{siteName\(s\)\}`; external\.setAttribute\('aria-label', label\); external\.title = label;/); // 別タブリンクの aria-label・title は正式名フル
});

// ---- #160: おまかせのサーバー側抽選・読み込み失敗時の復帰・件数の桁区切り・版数ピン ----
test('feed(#160): feed-lib.js が読めていないとき feed.js は冒頭で feed-mode を外して通常表示に戻す', () => {
  const guard = appJs.indexOf("if (!L) { document.documentElement.classList.remove('feed-mode'); return; }");
  assert.ok(guard > appJs.indexOf('const L = window.MiseFeedLib;'), 'MiseFeedLib の取得直後にガードがある');
  assert.ok(guard < appJs.indexOf('function start()'), 'ガードは起動処理より前にある（空画面のままにしない）');
  assert.match(appJs, /if \(!globalThis\.MiseFeedEntry\) \{ document\.documentElement\.classList\.remove\('feed-mode'\); return; \}/, 'start() でも共有(vertical-link.js)が無ければ通常表示に戻す');
});

test('index.html(#160): フックは feed.css の読み込み失敗（onerror）でも feed-mode を外す', () => {
  const hook = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes('feed.js'));
  assert.match(hook, /l\.onerror = off;/, 'スタイルシートの onerror でも通常表示に戻す');
});

test('feed(#160): おまかせは /api/feed-mix で読み、使えないときは従来の読み方に落とす。「並びを変えてもう一度」は seed を変えて読み直す', () => {
  assert.match(appJs, /const response = await fetch\('\/api\/feed-mix\?' \+ query\);/, 'サーバー側抽選の API を使う');
  assert.match(appJs, /catch \(e\) \{ serverMixed = false; all = build\(await loadFilteredSites\(\)\); \}/, '抽選 API が失敗したら従来の「新しい方 + クライアント抽選」にフォールバック');
  assert.match(appJs, /reloadMix = async \(\) => \{ all = build\(await loadMix\(\)\); serverMixed = true; \};/, '再抽選は seed を変えてサーバーから読み直し、成功した並びはサーバー抽選として扱う（初回フォールバック時もクライアントで混ぜ直さない）');
  assert.match(appJs, /if \(serverMixed\) return all\.filter\(s => !path\.length \|\| \(path\.length === 1 && path\[0\] === globalThis\.MiseFeedEntry\.RECENT_CATEGORY\) \|\| s\.roots\.has\(path\[0\]\)\);/, 'サーバー側抽選のときは並びをクライアントで混ぜ直さない。新着(recent)は仮想フォルダで roots に現れないため根での再絞り込みから除く（サーバーが新着条件を適用済み。免除は新着単独のパスちょうどのときだけ）');
});

test('feed(#398): visible() の分岐順は serverMixed → 絞り込み → 通常の順で、新着の免除は serverMixed の行にだけ 1 回ある', () => {
  const start = appJs.indexOf('function visible()');
  assert.ok(start >= 0, 'visible() がある');
  const vis = appJs.slice(start, appJs.indexOf('\n  }\n', start));
  const iMixed = vis.indexOf('if (serverMixed) return all.filter(');
  const iFiltered = vis.indexOf('if (categoryRequested || filtered) return all;');
  const iOrder = vis.indexOf('return L.order(');
  assert.ok(iMixed >= 0 && iFiltered > iMixed && iOrder > iFiltered, '分岐は serverMixed → 絞り込み時はそのまま → 通常は L.order の順（絞り込み行そのものの存在は「フォルダのフィード」テストが固定）');
  // 通常経路の最終行は従来どおり roots で絞り、新着の免除を持たない
  const orderLine = vis.slice(iOrder).split('\n')[0]; // 最終行（vis の切り出し終端で末尾の改行は無い）
  assert.match(orderLine, /^return L\.order\(all, \{ sort, seed, now: Date\.now\(\), boost: FRESH_BOOST, halfLifeDays: FRESH_HALF_LIFE_DAYS \}\)\.filter\(s => !path\.length \|\| s\.roots\.has\(path\[0\]\)\);$/, '通常経路の最終行は L.order(...).filter(roots) の従来形');
  assert.ok(!orderLine.includes('RECENT_CATEGORY'), '通常経路に新着の免除は無い');
  // 新着の免除は visible() の中で serverMixed の行にだけ現れる（feed.js 全体のもう 1 回は fillCard の所属カテゴリ表示の除外で、visible() の免除ではない）
  assert.equal((vis.match(/path\[0\] === globalThis\.MiseFeedEntry\.RECENT_CATEGORY/g) || []).length, 1, 'visible() 内の免除は 1 回だけ');
  assert.ok(vis.slice(iMixed, vis.indexOf('\n', iMixed)).includes('path[0] === globalThis.MiseFeedEntry.RECENT_CATEGORY'), '免除は serverMixed の行にある');
});

test('feed(#398 #399): loadMix は末端フォルダを category に載せ、おまかせの入口は sort=mix かつ未絞り込み・カテゴリ指定無しのときだけ', () => {
  const start = appJs.indexOf('async function loadMix()');
  assert.ok(start >= 0, 'loadMix がある');
  const loadMixBody = appJs.slice(start, appJs.indexOf('\n    }', start));
  assert.match(loadMixBody, /if \(categoryRequested && path\.length\) query\.set\('category', path\.at\(-1\)\);/, 'loadMix は path の末端を category として送る（新着では recent が載り、サーバーが新着条件を適用する）');
  assert.match(loadMixBody, /fetch\('\/api\/feed-mix\?' \+ query\)/, 'loadMix は /api/feed-mix を読む');
  assert.match(appJs, /if \(sort === 'mix' && !filtered && !categoryRequested\) \{ try \{ all = build\(await loadMix\(\)\); serverMixed = true; \}/, 'おまかせの入口は sort=mix かつ絞り込み無し・カテゴリ指定無しのときだけ（失敗時の serverMixed=false フォールバックは #160 のテストが固定）');
});

test('feed(#398 レビュー): カテゴリ送信の条件は旧 ?cat= リンクも含む categoryRequested で、loadMix と loadSites の両方が使う', () => {
  assert.match(appJs, /const categoryRequested = requestedPath\.length > 0 \|\| !!params\.get\('cat'\);/, 'categoryRequested は category= 形式と旧 ?cat= 形式の両方を数える（resolveCategoryPath が ?cat= を拾うのと揃える）');
  assert.equal((appJs.match(/if \(categoryRequested && path\.length\) query\.set\('category', path\.at\(-1\)\);/g) || []).length, 1, '無条件に category を送る行は loadMix の 1 か所だけ（loadSites は #399 のガード付き）');
  assert.equal((appJs.match(/if \(categoryRequested && path\.length && !\(filterQuery\.trim\(\) && !filterTags\.length\)\) query\.set\('category', path\.at\(-1\)\);/g) || []).length, 1, 'ガード付きで category を送る行は loadSites の 1 か所だけ');
  const lsStart = appJs.indexOf('async function loadSites(q)');
  assert.ok(lsStart >= 0, 'loadSites がある');
  const loadSitesBody = appJs.slice(lsStart, appJs.indexOf('\n    }', lsStart));
  assert.match(loadSitesBody, /if \(categoryRequested && path\.length && !\(filterQuery\.trim\(\) && !filterTags\.length\)\) query\.set\('category', path\.at\(-1\)\);/, 'loadSites も旧 ?cat= のとき category を送る（sort=new 経路でもサーバーが新着条件を適用する）。ただしタグの無い検索では送らない（#399）');
  assert.doesNotMatch(appJs, /if \(requestedPath\.length && path\.length\) query\.set\('category'/, 'requestedPath だけを見る旧条件は残っていない');
});

test('feed(#399): おまかせの入口はカテゴリ指定時にはサーバー抽選を使わず、絞り込みと同じ読み方で一覧の並びを使う', () => {
  assert.match(appJs, /if \(sort === 'mix' && !filtered && !categoryRequested\) \{ try \{ all = build\(await loadMix\(\)\); serverMixed = true; \} catch \(e\) \{ serverMixed = false; all = build\(await loadFilteredSites\(\)\); \} \}/, 'mix の入口は絞り込み無し・カテゴリ指定無しのときだけ loadMix を使い、失敗時は loadFilteredSites に落とす');
  assert.doesNotMatch(appJs, /if \(sort === 'mix' && !filtered\) \{ try \{ all = build\(await loadMix\(\)\)/, 'カテゴリ指定を数えない旧 2 条件の入口は残っていない');
  assert.match(appJs, /else all = build\(await loadFilteredSites\(\)\);/, '入口に入らないときは else で loadFilteredSites を読む');
  const lsStart = appJs.indexOf('async function loadSites(q)');
  assert.ok(lsStart >= 0, 'loadSites がある');
  const loadSitesBody = appJs.slice(lsStart, appJs.indexOf('\n    }', lsStart));
  assert.ok(!loadSitesBody.includes('.sort('), 'loadSites は /api/sites が返した並びを並べ替えない');
  assert.ok(!loadSitesBody.includes('L.order('), 'loadSites は L.order で並べ替えない');
  const lfStart = appJs.indexOf('async function loadFilteredSites()');
  assert.ok(lfStart >= 0, 'loadFilteredSites がある');
  const loadFilteredBody = appJs.slice(lfStart, appJs.indexOf('\n    }', lfStart));
  assert.ok(!loadFilteredBody.includes('.sort('), 'loadFilteredSites は /api/sites が返した並びを並べ替えない');
  assert.ok(!loadFilteredBody.includes('L.order('), 'loadFilteredSites は L.order で並べ替えない');
});

test('feed(#399): 終了カードの「並びを変えてもう一度」は絞り込みもカテゴリ指定も無いおまかせのときだけ出る', () => {
  // !categoryRequested: category= 指定だけでなく旧 ?cat= リンクも含む（categoryRequested の定義が両形式を数える）。カテゴリ指定時に再抽選すると箇条書きと並びが食い違う
  // !filtered: q/タグの絞り込み時に再抽選（loadMix）すると絞り込みが捨てられてしまう
  // sort === 'mix': sort=new（新着順）では再抽選の入口ではない
  assert.match(appJs, /if \(!categoryRequested && !filtered && sort === 'mix'\) \{ const re = document\.createElement\('button'\);/, '再抽選ボタンはカテゴリ指定無し・絞り込み無し・sort=mix のときだけ作る');
  assert.doesNotMatch(appJs, /!requestedPath\.length && sort === 'mix'/, 'requestedPath だけを見る旧条件（旧 ?cat= を数えず、絞り込みも見ない）は残っていない');
});

test('feed(#399): loadSites のカテゴリ送信は箇条書きと揃え、タグの無い検索ではカテゴリを送らない', () => {
  const lsStart = appJs.indexOf('async function loadSites(q)');
  assert.ok(lsStart >= 0, 'loadSites がある');
  const loadSitesBody = appJs.slice(lsStart, appJs.indexOf('\n    }', lsStart));
  // categoryRequested && path.length が前提（カテゴリ指定が無ければ送らない）。ガードは生の filterQuery.trim() と !filterTags.length で見る: タグがあればカテゴリと AND で効かせ、タグの無い検索では箇条書きが範囲全体を探すので送らない
  assert.match(loadSitesBody, /if \(categoryRequested && path\.length && !\(filterQuery\.trim\(\) && !filterTags\.length\)\) query\.set\('category', path\.at\(-1\)\);/, 'loadSites のカテゴリ送信は #399 のガード付き');
  // 箇条書き（app.js）側の正本: タグがあるときだけ末端フォルダを cat にする
  assert.match(read('app.js'), /const tagKeys=currentTags\.map\(tg=>tg\.key\), cat=tagKeys\.length \? tagPath\.at\(-1\) : undefined;/, '箇条書き側もタグがあるときだけカテゴリを効かせる（feed と揃える相手）');
  assert.match(loadSitesBody, /if \(q\) query\.set\('q', q\);/, '検索語の送信は変わらない');
  assert.match(loadSitesBody, /filterTags\.forEach\(tag => query\.append\('tag', tag\)\);/, 'タグの送信は変わらない');
  // pagedEntry は #399 のガードを参照しないので、q+category で page>1 のときも page は送られる（ページングは不変）
  assert.match(loadSitesBody, /const pagedEntry = \(path\.length \|\| filtered\) && startPage > 1;/, 'ページング入口の条件は変わらない');
});

test('app.js(#160): 件数の桁区切り fmtNum があり、HUD 総件数・履歴・カテゴリ件数・範囲件数がそれを通る', () => {
  const src = read('app.js');
  assert.match(src, /const fmtNum = n => Number\(n\)\.toLocaleString\(language === 'ja' \? 'ja-JP' : 'en-US'\);/, '表示言語のロケールで桁区切りする');
  assert.match(src, /fmtNum\(activityStats\.total\)/, 'HUD の総件数');
  assert.match(src, /fmtNum\(c\.site_count\)/, 'カテゴリの件数');
  assert.match(src, /fmtNum\(count\)/, '範囲・履歴の件数');
  assert.match(src, /fmtNum\(cur\.count\)/, '範囲ドロップダウンの現在値の件数');
});

test('index.html(#160): 版数ピンは countries.js?v=9（桁区切りの版上げ）', () => {
  assert.ok(html.includes('/countries.js?v=9'), 'countries.js は ?v=9');
  assert.ok(!html.includes('/countries.js?v=8'), '旧版 ?v=8 が残っていない');
});

// ---- #260: 横向き・低丈の本文ブロック(長文欄だけを伸縮させ、ボタンはスクロール領域の外に残す) ----
// CSS の @media ブロックを波括弧の対応で全て切り出す(f-pan テストと同じ数え方)。
// 前提の検証はモジュールスコープに置かない(scrim テストと同じ理由: 失敗を名前付きテストの失敗として出すため、
// 切り出しは緩く行い、各テストの冒頭で assertLand260Preconditions() を呼ぶ)
const mediaBlocks260 = (() => {
  // コメント内の波括弧で数えが狂わないよう、切り出しはコメントを除いた写しに対して行う
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks = [];
  let at = src.indexOf('@media');
  while (at >= 0) {
    const open = src.indexOf('{', at);
    let d = 0, close = -1;
    for (let i = open; i < src.length; i++) { if (src[i] === '{') d++; else if (src[i] === '}' && --d === 0) { close = i; break; } }
    if (close < 0) break;
    blocks.push({ header: src.slice(at, open).trim(), body: src.slice(open + 1, close) });
    at = src.indexOf('@media', close);
  }
  return blocks;
})();
const LANDSCAPE_500 = '@media (orientation: landscape) and (max-height: 500px)';
const LANDSCAPE_360 = '@media (orientation: landscape) and (max-height: 360px)';
// 本文ブロックの配分を変える本体ブロック(同じ条件のブロックが text-shadow・タグ行間にもあり、text-shadow 側も
// .f-body を含むため、.f-body の上限 calc で見分ける)
const land500Block260 = () => mediaBlocks260.find(b => b.header === LANDSCAPE_500 && b.body.includes('max-height: calc(100% - 60px);'));
const land360Block260 = () => mediaBlocks260.find(b => b.header === LANDSCAPE_360);
const assertLand260Preconditions = () => {
  assert.ok(land500Block260(), '横向き 500px 段の本文ブロック(@media (orientation: landscape) and (max-height: 500px) 内の .f-body)がある');
  assert.ok(land360Block260(), '横向き 360px 段のブロックがある');
};
// ブロック内から単一セレクタのルール本文を取り出す
const ruleIn260 = (body, selector) => {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return body.match(new RegExp(esc + ' \\{([^}]*)\\}'))?.[1];
};

test('feed.css(#260): 横向きの規則は全て「landscape かつ max-height」の @media の中だけにあり、向き無し・高さ無しの形では書かれていない', () => {
  assertLand260Preconditions();
  const land = mediaBlocks260.filter(b => b.header.includes('landscape'));
  assert.ok(land.length > 0, 'landscape を含む @media がある');
  for (const b of land) assert.ok(b.header === LANDSCAPE_500 || b.header === LANDSCAPE_360, `横向きの条件は 500px 段か 360px 段の形だけ: ${b.header}`);
  // max-height だけ(向き無し)で本文ブロックに効くブロックがあれば、縦向きの低丈端末にも漏れる
  assert.ok(!mediaBlocks260.some(b => b.header === '@media (max-height: 500px)' || b.header === '@media (max-height: 360px)'), '向き条件の無い max-height ブロックはない');
  // 横向き用の上限 calc(100% - 60px) は CSS 全体でちょうど1か所で、それは 500px 段ブロックの中
  assert.equal((css.match(/max-height: calc\(100% - 60px\)/g) || []).length, 1, 'calc(100% - 60px) の上限は1か所だけ');
  assert.ok(land500Block260().body.includes('max-height: calc(100% - 60px);'), 'その1か所は横向き 500px 段の中にある');
});

test('feed.css(#260): 500px 段で .f-body の上限はヘッダーを除いた高さまで広がり、gap と下 padding も詰める', () => {
  assertLand260Preconditions();
  const rule = ruleIn260(land500Block260().body, '#feed .f-body');
  assert.ok(rule, '500px 段に .f-body ルールがある');
  assert.ok(rule.includes('max-height: calc(100% - 60px);'), '上限は calc(100% - 60px)(基本ルールの 78% ではない)');
  assert.ok(rule.includes('gap: 5px;'), 'gap は 5px に詰める');
  assert.ok(rule.includes('padding-bottom: 12px;'), '下 padding は 12px に詰める');
});

test('feed.css(#260): 500px 段では長文欄以外の要素は flex: none で潰れず、不足分は .f-cap だけが受ける', () => {
  assertLand260Preconditions();
  const body = land500Block260().body;
  const all = ruleIn260(body, '#feed .f-body > *');
  assert.ok(all && all.includes('flex: none;'), '.f-body の子は全て flex: none');
  const cap = ruleIn260(body, '#feed .f-body > .f-cap');
  assert.ok(cap, '.f-cap の例外ルールがある');
  assert.ok(cap.includes('flex: 1 1 auto;'), '.f-cap だけが flex: 1 1 auto で伸縮する');
  assert.ok(cap.includes('min-height: 0;'), '.f-cap は min-height: 0 で上限内に縮める');
  // #feed .f-body > .f-cap(ID1+クラス2)は > *(ID1+クラス1。* は詳細度0)より詳細度が高いため宣言順によらず勝つが、順序も例外を後に置く形で固定する
  assert.ok(body.indexOf('#feed .f-body > .f-cap') > body.indexOf('#feed .f-body > *'), '.f-cap の例外は > * の後にある');
});

test('feed.css(#260): 500px 段で .f-long は折りたたみ状態でも枠内スクロールで全文読める(line-clamp 解除・overflow-y auto)', () => {
  assertLand260Preconditions();
  const rule = ruleIn260(land500Block260().body, '#feed .f-long');
  assert.ok(rule, '500px 段に .f-long ルールがある');
  assert.ok(rule.includes('display: block;'), 'display: block で -webkit-box をやめる');
  assert.ok(rule.includes('-webkit-line-clamp: none;'), '-webkit-line-clamp を解除する');
  assert.ok(rule.includes('line-clamp: none;'), 'line-clamp を解除する');
  assert.ok(rule.includes('flex: 1 1 auto;'), '.f-cap の中で残りの高さを受ける');
  assert.ok(rule.includes('min-height: 0;'), 'min-height: 0 で枠内に収まる');
  assert.ok(rule.includes('overflow-y: auto;'), 'はみ出した分は枠内スクロールで読める');
  assert.ok(rule.includes('overscroll-behavior: contain;'), 'スクロールの連鎖でカード送りに化けない');
  assert.ok(rule.includes('scrollbar-width: thin;'), 'スクロールバーは細くする');
});

test('feed.css(#260): 500px 段では展開時の .f-long の上限を外し、「開くと長文欄が縮む」逆転を防ぐ', () => {
  assertLand260Preconditions();
  const rule = ruleIn260(land500Block260().body, '#feed .f-cap.is-open .f-long');
  assert.ok(rule, '500px 段に展開時(.is-open)の .f-long ルールがある');
  assert.ok(rule.includes('max-height: none;'), '展開時の基本ルール(max-height: 34dvh)を横向きでは外す(同セレクタ後置で勝つ)');
});

test('feed.js(#260): 横向き・低丈では折りたたみ状態の長文欄もキーボードでフォーカスできる(longTabIndex)', () => {
  assert.match(appJs, /const landLow = matchMedia\('\(orientation: landscape\) and \(max-height: 500px\)'\)/, 'feed.css と同じ条件で向きを見る');
  assert.match(appJs, /const longTabIndex = on => \(on \|\| landLow\.matches\) \? 0 : -1;/, 'フォーカス可否は展開時か横向き・低丈のときだけ 0');
  assert.match(appJs, /lp\.tabIndex = longTabIndex\(false\);/, '生成時の折りたたみ状態にも longTabIndex を適用する');
  assert.match(appJs, /lp\.tabIndex = longTabIndex\(on\);/, 'トグルは longTabIndex で切り替える');
  assert.match(appJs, /landLow\.addEventListener\('change'/, '向きの変化でも既存カードのフォーカス可否を追随させる');
});

test('feed.css(#260): 500px 段でタグは1行の横スクロール、カテゴリは1行に切り詰める', () => {
  assertLand260Preconditions();
  const body = land500Block260().body;
  const tags = ruleIn260(body, '#feed .f-tags');
  assert.ok(tags, '500px 段に .f-tags ルールがある');
  assert.ok(tags.includes('flex-wrap: nowrap;'), 'タグは折り返さない');
  assert.ok(tags.includes('overflow-x: auto;'), 'タグは横スクロールで全件に届く');
  assert.ok(tags.includes('scrollbar-width: none;'), 'タグのスクロールバーは出さない');
  assert.ok(tags.includes('padding: 9px 0;'), '容器の上下 padding 9px で .f-tag の縦36pxタップ範囲(#238)を容器の padding box の内側に実体化する(消すと実効約18pxに落ちる)');
  assert.ok(tags.includes('margin-top: 9px;'), 'タグ直前の間隔は gap 5px + margin-top 9px = 14px(近接の原則。両向き共通)を維持する');
  const tagsBar = ruleIn260(body, '#feed .f-tags::-webkit-scrollbar');
  assert.ok(tagsBar && tagsBar.includes('display: none;'), 'webkit 系でもタグのスクロールバーを出さない');
  const li = ruleIn260(body, '#feed .f-tags li');
  assert.ok(li && li.includes('flex: none;'), 'タグの各項目は縮まない');
  const cats = ruleIn260(body, '#feed .f-cats');
  assert.ok(cats, '500px 段に .f-cats ルールがある');
  assert.ok(cats.includes('white-space: nowrap;'), 'カテゴリは1行に収める');
  assert.ok(cats.includes('overflow: hidden;'), 'カテゴリのはみ出しは隠す');
  assert.ok(cats.includes('text-overflow: ellipsis;'), 'カテゴリの切り詰めは省略記号で示す');
});

test('feed.css(#260): 360px 段では host と場所を畳み、名前は 20px、説明は1行クランプ(500px 段の配分は再定義しない)', () => {
  assertLand260Preconditions();
  const body = land360Block260().body;
  const host = ruleIn260(body, '#feed .f-host, #feed .f-place');
  assert.ok(host && host.includes('display: none;'), 'host と場所は display: none で畳む');
  const name = ruleIn260(body, '#feed .f-name');
  assert.ok(name && name.includes('font-size: 20px;'), '名前は 20px に詰める');
  const desc = ruleIn260(body, '#feed .f-desc');
  assert.ok(desc, '360px 段に .f-desc ルールがある');
  assert.ok(desc.includes('display: -webkit-box;'), '説明は box でクランプする');
  assert.ok(desc.includes('-webkit-box-orient: vertical;'), '説明のクランプは縦方向');
  assert.ok(desc.includes('-webkit-line-clamp: 1;'), '説明は -webkit-line-clamp: 1');
  assert.ok(desc.includes('line-clamp: 1;'), '説明は line-clamp: 1');
  assert.ok(desc.includes('overflow: hidden;'), '説明のはみ出しは隠す');
  // 360px 段は 500px 段の内側の画面にも重なるため、配分(.f-body / .f-long)は 500px 段の定義に任せる
  assert.ok(!body.includes('#feed .f-body') && !body.includes('#feed .f-long'), '360px 段は .f-body / .f-long を再定義しない');
});

test('feed.css(#260): 縦向き・PC 幅の基本ルールは不変(.f-body の上限 78%・.f-long の3行クランプ・タグの折り返し・展開時の .f-long)', () => {
  const bodyRule = css.match(/#feed \.f-body \{[^}]*\}/)?.[0];
  assert.ok(bodyRule, '基本の .f-body ルールがある');
  assert.ok(bodyRule.includes('max-height: 78%;'), '基本の上限は 78% のまま');
  assert.ok(!bodyRule.includes('calc(100% - 60px)'), '基本ルールに横向き用の上限は混ざらない');
  const longRule = css.match(/#feed \.f-long \{[^}]*\}/)?.[0];
  assert.ok(longRule, '基本の .f-long ルールがある');
  assert.ok(longRule.includes('-webkit-line-clamp: 3;') && longRule.includes('line-clamp: 3;'), '基本の長文は3行クランプのまま');
  assert.ok(longRule.includes('overflow: hidden;') && !longRule.includes('overflow-y: auto'), '基本の長文はスクロール化しない');
  const openRule = css.match(/#feed \.f-cap\.is-open \.f-long \{[^}]*\}/)?.[0];
  assert.ok(openRule && openRule.includes('max-height: 34dvh;') && openRule.includes('overflow-y: auto;'), '展開時(.is-open)の .f-long は従来どおり');
  const tagsRule = css.match(/#feed \.f-tags \{[^}]*\}/)?.[0];
  assert.ok(tagsRule && tagsRule.includes('flex-wrap: wrap;'), '基本のタグは折り返しのまま');
});

test('feed.css(#260): 「もっと見る」「サイトを開く」はスクロール領域の外に残る(ボタン側に overflow・縮みを付けず、overflow-y: auto は .f-long だけ)', () => {
  assertLand260Preconditions();
  for (const [name, block] of [['500px 段', land500Block260()], ['360px 段', land360Block260()]]) {
    assert.ok(!block.body.includes('.f-more'), `${name}に .f-more(もっと見る)の規則はない`);
    assert.ok(!block.body.includes('.f-foot') && !block.body.includes('.f-open'), `${name}に足元(.f-foot / サイトを開く .f-open)の規則はない`);
  }
  // 縦スクロールになるのは .f-long だけ(タグの overflow-x は横方向なので対象外)
  assert.equal((land500Block260().body.match(/overflow-y: auto/g) || []).length, 1, '500px 段の overflow-y: auto は1か所だけ');
  const longRule = ruleIn260(land500Block260().body, '#feed .f-long');
  assert.ok(longRule.includes('overflow-y: auto;'), 'その1か所は .f-long の中');
  // ボタンの基本ルールにも overflow や flex の縮み指定は無い(押せる位置・大きさを保つ)
  const moreRule = css.match(/#feed \.f-more \{[^}]*\}/)?.[0];
  assert.ok(moreRule && !/overflow|flex/.test(moreRule), '基本の .f-more に overflow・flex 指定はない');
  const footRule = css.match(/#feed \.f-foot \{[^}]*\}/)?.[0];
  assert.ok(footRule && !/overflow/.test(footRule), '基本の .f-foot に overflow 指定はない');
  const openRule = css.match(/#feed \.f-open, #feed \.f-open:visited \{[^}]*\}/)?.[0];
  assert.ok(openRule && !/overflow|flex-shrink/.test(openRule), '基本の .f-open に overflow・flex-shrink 指定はない');
});

// lib は vm コンテキストのオブジェクトを返すので、deepEqual の前に JSON 往復でこちらの realm の素のオブジェクトに直す
const bub = (site, lang) => JSON.parse(JSON.stringify(lib.bubblesOf(site, lang)));

test('bubblesOf(#307): 猫の固定順(白猫・黒猫・よもぎ猫)・左右交互・本文の無い猫は出さない', () => {
  const site = { comments: [
    { cat: 'yomogi', ja: 'よもぎの文', en: 'Yomogi text' },
    { cat: 'shiro', ja: '白猫の文', en: null },
    { cat: 'kuro', ja: '黒猫の文', en: 'Kuro text' },
  ] };
  assert.deepEqual(bub(site, 'ja'), [
    { cat: 'shiro', text: '白猫の文', lang: null, side: 'left' },
    { cat: 'kuro', text: '黒猫の文', lang: null, side: 'right' },
    { cat: 'yomogi', text: 'よもぎの文', lang: null, side: 'left' },
  ]);
  // 材料が無い猫(本文が空・空白だけ)は落とし、残りの左右は出す順で振り直す
  const partial = { comments: [{ cat: 'shiro', ja: '  ', en: null }, { cat: 'yomogi', ja: 'よもぎだけ', en: null }] };
  assert.deepEqual(bub(partial, 'ja'), [{ cat: 'yomogi', text: 'よもぎだけ', lang: null, side: 'left' }]);
});

test('bubblesOf(#307): comments が無い・形が違う・知らない猫・重複は空か除外', () => {
  assert.deepEqual(bub({}, 'ja'), []);
  assert.deepEqual(bub({ comments: null }, 'ja'), []);
  assert.deepEqual(bub({ comments: 'x' }, 'ja'), []);
  assert.deepEqual(bub(null, 'ja'), []);
  assert.deepEqual(bub({ comments: [{ cat: 'mike', ja: '三毛の文', en: null }] }, 'ja'), [], '知らない猫は出さない');
  const dup = { comments: [{ cat: 'kuro', ja: '先の文', en: null }, { cat: 'kuro', ja: '後の文', en: null }] };
  assert.deepEqual(bub(dup, 'ja'), [{ cat: 'kuro', text: '先の文', lang: null, side: 'left' }], '重複は先勝ち');
});

test('bubblesOf(#307): 英語表示は en があれば en、無ければ日本語に倒して lang=ja', () => {
  const site = { comments: [{ cat: 'shiro', ja: '白猫の文', en: 'Shiro text' }, { cat: 'kuro', ja: '黒猫の文', en: null }] };
  assert.deepEqual(bub(site, 'en'), [
    { cat: 'shiro', text: 'Shiro text', lang: null, side: 'left' },
    { cat: 'kuro', text: '黒猫の文', lang: 'ja', side: 'right' },
  ]);
});

test('bubbleDelayMs(#307): 0・170・340 の速い等間隔(ぽんぽんぽん)。BUBBLE_STEP_MS と一致', () => {
  assert.equal(lib.BUBBLE_STEP_MS, 170);
  assert.deepEqual([0, 1, 2].map(i => lib.bubbleDelayMs(i)), [0, 170, 340]);
  assert.equal(lib.bubbleDelayMs(-1), 0);
  assert.equal(lib.bubbleDelayMs('x'), 0);
});

test('feed.js(#307): 吹き出しは bubblesOf が空でないカードだけに作り、遅れは --bubble-delay で渡す。自動送りの計時は触らない', () => {
  assert.match(appJs, /const bubbles = L\.bubblesOf\(s, language\);/);
  assert.match(appJs, /if \(bubbles\.length\) \{/);
  assert.match(appJs, /row\.style\.setProperty\('--bubble-delay', L\.bubbleDelayMs\(idx\) \+ 'ms'\)/);
  assert.match(appJs, /bb\.textContent = b\.text/, 'セリフは textContent(HTML として解釈しない)');
  assert.match(appJs, /const AUTO_ADVANCE_MS = 12000;/, '自動送り 12 秒は不変');
  // 吹き出しの顔アイコンは、進捗ページの審議詳細(#53)と共通の画像生成アイコン(public/cat-icon-*.png)
  assert.match(appJs, /catIconImg/);
  assert.match(appJs, /cat-icon-shiro\.png/);
  assert.match(appJs, /cat-icon-kuro\.png/);
  assert.match(appJs, /cat-icon-yomogi\.png/);
  assert.doesNotMatch(appJs, /CAT_FACE|catFaceSvg/);
  assert.match(css, /#feed \.f-bubble-icon img \{/);
});

test('feed.css(#307): 吹き出しの出現アニメーションは no-preference の内側だけ。隠す opacity: 0 も同じ', () => {
  const nm = css.match(/@media \(prefers-reduced-motion: no-preference\) \{([\s\S]*?)\n\}/g) || [];
  const bubbleBlocks = nm.filter(b => b.includes('f-bubble'));
  assert.ok(bubbleBlocks.some(b => /#feed \.f-bubble-row \{ opacity: 0; \}/.test(b)), '隠す指定は no-preference の内側');
  assert.ok(bubbleBlocks.some(b => /f-bubble-pop/.test(b) && /animation-delay: var\(--bubble-delay/.test(b)), '出現は .is-active で --bubble-delay ずつ');
  const outside = css.replace(/@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n\}/g, '');
  assert.ok(!/f-bubble-row \{ opacity: 0/.test(outside), '外側に隠す指定はない(reduce では最初から見える)');
  assert.match(css, /@keyframes f-bubble-pop/, 'ポップの keyframes がある');
});

// ---- #403: レガシー ?cat= リンクを通常の ?category= リンクと揃える ----
// 解決済みのパス(path)が判定の正本で、未解決の requestedPath を直接見ないことを固定する。
// endCardBody は #318 の切り出し（module スコープ）を再利用する。

test('feed.js(#403 #399): endCard の「並びを変えてもう一度」はカテゴリ指定が無く絞り込みも無いおまかせのときだけ出す', () => {
  assert.ok(endCardBody.includes('f-end-actions'), '切り出し対象が endCard 本体である');
  assert.match(endCardBody, /if \(!categoryRequested && !filtered && sort === 'mix'\)/, '再シャッフルの条件はカテゴリ指定無し・絞り込み無しで判定する（categoryRequested は旧 ?cat= も含むので、旧 ?cat= が解決できれば通常形式と同じく出さない。#399/#403）');
  assert.doesNotMatch(endCardBody, /!requestedPath\.length && sort === 'mix'/, '未解決の requestedPath を見る旧条件は残っていない');
});

test('feed.js(#403): endCard の「続きは箇条書きで見る」は解決済み path と絞り込み無しで continueListHref を選ぶ', () => {
  assert.match(endCardBody, /const href = path\.length && !filtered\s*\n\s*\? globalThis\.MiseFeedEntry\.continueListHref\(scope, path, startPage, loadedCount\)/, 'カテゴリ有り・絞り込み無しでは continueListHref(scope, path, startPage, loadedCount)');
  assert.match(endCardBody, /: filtered \? filteredContinueHref\(\) : directoryHref\(\);/, '絞り込み中は filteredContinueHref()、それ以外は directoryHref() に倒す');
  assert.doesNotMatch(endCardBody, /requestedPath\.length && !filtered/, '未解決の requestedPath を見る旧条件は残っていない');
});

test('feed.js(#403): start() の startPage は旧 ?cat= でも ?page= を効かせる（categoryRequested で判定）', () => {
  assert.match(appJs, /startPage = categoryRequested \|\| filtered \? parsePage\(params\.get\('page'\)\) \?\? 1 : 1;/, 'startPage は categoryRequested || filtered のときだけ ?page= を読む');
  assert.doesNotMatch(appJs, /startPage = requestedPath\.length \|\| filtered/, 'requestedPath だけを見る旧条件は残っていない');
});

test('feed.js(#403): loadSites のページ入口（pagedEntry と最初の塊の PAGE_SIZE 制限）は不変', () => {
  const lsStart = appJs.indexOf('async function loadSites(q)');
  assert.ok(lsStart >= 0, 'loadSites がある');
  const loadSitesBody403 = appJs.slice(lsStart, appJs.indexOf('\n    }', lsStart));
  assert.match(loadSitesBody403, /const pagedEntry = \(path\.length \|\| filtered\) && startPage > 1;/, 'pagedEntry は解決済み path か絞り込みがあり、開始ページが 2 以降のときだけ');
  assert.match(loadSitesBody403, /query\.set\('limit', String\(pagedEntry && i === 0 \? PAGE_SIZE : Math\.min\(100, MAX_SITES - rows\.length\)\)\);/, '最初の塊だけ PAGE_SIZE（40 件）に絞り、以降はカーソルで最大 100 件ずつ読む');
});

test('feed.js(#403): loadMix のクエリに page は混ざらない（?page= は mix API に渡さない）', () => {
  const lmStart = appJs.indexOf('async function loadMix()');
  assert.ok(lmStart >= 0, 'loadMix がある');
  const loadMixBody403 = appJs.slice(lmStart, appJs.indexOf('\n    }', lmStart));
  assert.ok(loadMixBody403.includes("fetch('/api/feed-mix?' + query)"), '切り出し対象が loadMix 本体である');
  assert.doesNotMatch(loadMixBody403, /page/, 'loadMix 本体に page の扱いは無い');
});

// resolveCategoryPath 本体を feed.js から抜き、requestedPath・params・categories を差し替えて node:vm で実行する（#323 の抽出と同じ方式）
const resolvePathOf403 = (requestedPath, search, categories) => {
  const start = appJs.indexOf('function resolveCategoryPath()');
  assert.ok(start >= 0, 'resolveCategoryPath がある');
  const src = appJs.slice(start, appJs.indexOf('\n  }', start) + '\n  }'.length);
  const ctx = { requestedPath, params: new URLSearchParams(search), categories };
  ctx.globalThis = ctx;
  vm.runInNewContext(src + '\nglobalThis.__f = resolveCategoryPath;', ctx);
  return Array.from(ctx.__f()); // vm 側で作った配列をこちらの realm に移す
};
const CATS403 = [
  { id: 'computing', parent_id: null, name_ja: 'コンピューティング', name_en: 'Computing' },
  { id: 'programming', parent_id: 'computing', name_ja: 'プログラミング', name_en: 'Programming' },
  { id: 'books', parent_id: null, name_ja: '本', name_en: 'Books' },
];

test('feed(#403): resolveCategoryPath は旧 ?cat= を id でも日本語名でも解決し、不明なら空にする', () => {
  assert.deepEqual(resolvePathOf403([], '?cat=computing', CATS403), ['computing'], '?cat=<id> はその id に解決する');
  assert.deepEqual(resolvePathOf403([], '?cat=コンピューティング', CATS403), ['computing'], '?cat=<name_ja> は id に解決する');
  assert.deepEqual(resolvePathOf403([], '?cat=unknown', CATS403), [], '?cat=<不明> は解決できず空');
  assert.deepEqual(resolvePathOf403([], '', CATS403), [], '指定が無ければ空');
});

test('feed(#403): resolveCategoryPath は通常形式で 1 段でも引けなければ解決全体を捨てる', () => {
  assert.deepEqual(resolvePathOf403(['computing', 'programming'], '', CATS403), ['computing', 'programming'], '階層が全て引ければそのまま解決する');
  assert.deepEqual(resolvePathOf403(['computing', 'bad'], '', CATS403), [], '?category=a&category=<bad> は途中まで引けても全体を空にする');
  assert.deepEqual(resolvePathOf403(['computing'], '?cat=books', CATS403), ['computing'], '通常形式があるときは ?cat= を見ない');
});

// ---- #408: legacyScope ゲートは生の requestedPath で判定するのが正しい（#405 の意図を固定） ----
// ?scope= は旧形式専用（通常形式はパスから決める）ため、#403 のように解決済みの path や
// categoryRequested へ揃えてはいけない。揃えると旧 ?cat=&scope= の scope が無視される（#405）。

test('feed.js(#408): start() の legacyScope ゲートは生の requestedPath で判定する（解決済み path / categoryRequested へ揃えない）', () => {
  assert.match(appJs, /const legacyScope = params\.get\('scope'\)\?\.toLowerCase\(\);/, 'legacyScope は ?scope= を小文字化して取る');
  assert.match(appJs, /scope = !requestedPath\.length && validScope\(legacyScope\) \? legacyScope : scopeFromPath\(location\.pathname\);/, 'scope は通常形式（?category=）が無いときだけ旧 ?scope= を採用し、それ以外はパスから決める');
  assert.doesNotMatch(appJs, /scope = !path\.length && validScope\(legacyScope\)/, '解決済み path で判定する #403 式の揃え方は残っていない（旧 ?cat=&scope= の scope が無視される）');
  assert.doesNotMatch(appJs, /scope = !categoryRequested/, 'categoryRequested で判定する #403 式の揃え方は残っていない（旧 ?cat= があるだけで ?scope= が無視される）');
  assert.doesNotMatch(appJs, /scope = categoryRequested/, 'categoryRequested を直接 scope の条件にする形は残っていない');
});
