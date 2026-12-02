import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
// PWA 更新の自動再起動(#310)。純関数と、SW・DOM・sessionStorage を偽物にした実フローを検査する。
const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const win = {};
vm.runInNewContext(read('public/pwa-update.js'), { window: win, navigator: {} });
const U = win.MisePwaUpdate;

test('文言: ja は日本語・それ以外は英語', () => {
  assert.equal(U.messageFor('ja'), '新しいバージョンがあります。再起動します...');
  assert.equal(U.messageFor('en'), 'New version available. Restarting...');
  assert.equal(U.messageFor('fr'), 'New version available. Restarting...');
});
test('cooldown: 未更新は無効・10 秒以内は有効・ちょうど 10 秒で解除・未来時刻(時計巻き戻し)は無効', () => {
  const N = 1e12;
  assert.equal(U.isCooldownActive(null, N), false);
  assert.equal(U.isCooldownActive(N - 1, N), true);
  assert.equal(U.isCooldownActive(N - U.UPDATE_COOLDOWN_MS + 1, N), true);
  assert.equal(U.isCooldownActive(N - U.UPDATE_COOLDOWN_MS, N), false);
  assert.equal(U.isCooldownActive(N + 5000, N), false);
});
test('保存値の解釈: 数字以外・空・巨大値は null', () => {
  assert.equal(U.parseLast('123'), 123);
  for (const v of [null, '', 'abc', '-1', '1.5', '9'.repeat(20)]) assert.equal(U.parseLast(v), null);
});
test('編集中判定と defer の上限', () => {
  assert.equal(U.isEditing(null), false);
  assert.equal(U.isEditing({ tagName: 'INPUT' }), true);
  assert.equal(U.isEditing({ tagName: 'TEXTAREA' }), true);
  assert.equal(U.isEditing({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(U.isEditing({ tagName: 'BUTTON' }), false);
  const input = { tagName: 'INPUT' };
  assert.equal(U.shouldDefer(input, 0), true);
  assert.equal(U.shouldDefer(input, U.MAX_DEFER_MS - 1), true);
  assert.equal(U.shouldDefer(input, U.MAX_DEFER_MS), false);
  assert.equal(U.shouldDefer({ tagName: 'BUTTON' }, 0), false);
  assert.equal(U.canStart(false), true);
  assert.equal(U.canStart(true), false);
});

// --- 実フロー: 偽の SW / DOM / timer ---
function rig({ controller = {}, last = null, active = { tagName: 'BODY' }, lang = 'ja', waiting = null } = {}) {
  let t = 1e12; const timers = [];
  const store = last === null ? {} : { [U.STORAGE_KEY]: String(last) };
  const appended = []; const swL = {}; const regL = {};
  let reloads = 0, updates = 0;
  const doc = { activeElement: active, visibilityState: 'visible', body: { appendChild: e => appended.push(e) }, createElement: () => ({ setAttribute() {}, className: '', textContent: '', remove() { this.removed = true; } }), addEventListener() {} };
  const sw = { controller, addEventListener: (n, f) => { swL[n] = f; } };
  const env = { sw, doc, storage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } }, reload: () => { reloads++; }, now: () => t, setTimeout: (f, ms) => timers.push({ f, at: t + ms }), lang: () => lang };
  const reg = { waiting, installing: null, addEventListener: (n, f) => { regL[n] = f; }, update: () => { updates++; return Promise.resolve(); } };
  U.createUpdater(env).start(reg);
  const advance = ms => { const end = t + ms; for (;;) { timers.sort((a, b) => a.at - b.at); const n = timers.find(x => x.at <= end); if (!n) break; timers.splice(timers.indexOf(n), 1); t = n.at; n.f(); } t = end; };
  return { doc, appended, swL, regL, advance, store, reg, get reloads() { return reloads; }, get updates() { return updates; } };
}
const newWorker = () => { const L = {}; return { state: 'installing', postMessage() {}, addEventListener: (n, f) => { L[n] = f; }, fire(s) { this.state = s; L.statechange(); } }; };

test('起動時に SW の更新を確認する', () => { assert.equal(rig().updates, 1); });
test('controllerchange → overlay(ja 文言) → 遅延後に 1 回だけ reload し cooldown を記録', () => {
  const r = rig();
  r.swL.controllerchange();
  assert.equal(r.appended.length, 1); assert.equal(r.appended[0].textContent, '新しいバージョンがあります。再起動します...');
  assert.equal(r.reloads, 0);
  r.advance(U.OVERLAY_DELAY_MS); assert.equal(r.reloads, 1);
  r.swL.controllerchange(); r.advance(60000); assert.equal(r.reloads, 1, '二重 reload しない');
  assert.ok(r.store[U.STORAGE_KEY]);
});
test('初回インストール(controller なし)の claim では再起動しない', () => {
  const r = rig({ controller: null });
  r.swL.controllerchange(); r.advance(10000);
  assert.equal(r.reloads, 0); assert.equal(r.appended.length, 0);
});
test('cooldown 中は reload しない(ループ防止)', () => {
  const r = rig({ last: 1e12 - 1000 });
  r.swL.controllerchange(); r.advance(10000);
  assert.equal(r.reloads, 0); assert.equal(r.appended.length, 0);
});
test('fallback: 新 SW が installed になり controllerchange が来なくても reload する', () => {
  const r = rig(); const w = newWorker(); r.reg.installing = w;
  r.regL.updatefound(); w.fire('installed');
  r.advance(U.FALLBACK_RELOAD_MS + U.OVERLAY_DELAY_MS); assert.equal(r.reloads, 1);
});
test('fallback と controllerchange が両方来ても overlay・reload は 1 回', () => {
  const r = rig(); const w = newWorker(); r.reg.installing = w;
  r.regL.updatefound(); w.fire('installed'); r.swL.controllerchange();
  r.advance(20000); assert.equal(r.reloads, 1); assert.equal(r.appended.length, 1);
});
test('初回インストールの installed では fallback を始めない', () => {
  const r = rig({ controller: null }); const w = newWorker(); r.reg.installing = w;
  r.regL.updatefound(); w.fire('installed'); r.advance(20000);
  assert.equal(r.reloads, 0);
});
test('defer: 入力中は overlay も reload も出さず、フォーカスが外れたら進める', () => {
  const r = rig({ active: { tagName: 'INPUT' } });
  r.swL.controllerchange(); r.advance(30000);
  assert.equal(r.reloads, 0); assert.equal(r.appended.length, 0);
  r.doc.activeElement = { tagName: 'BODY' }; r.advance(U.DEFER_CHECK_INTERVAL_MS + U.OVERLAY_DELAY_MS);
  assert.equal(r.reloads, 1);
});
test('defer: 入力が続いても MAX_DEFER_MS で強制的に進める', () => {
  const r = rig({ active: { tagName: 'TEXTAREA' } });
  r.swL.controllerchange(); r.advance(U.MAX_DEFER_MS + U.DEFER_CHECK_INTERVAL_MS + U.OVERLAY_DELAY_MS);
  assert.equal(r.reloads, 1);
});
test('overlay 表示後に入力された場合は reload せず overlay を消して defer に戻り、外れたら進む', () => {
  const r = rig();
  r.swL.controllerchange(); assert.equal(r.appended.length, 1);
  r.doc.activeElement = { tagName: 'INPUT' }; r.advance(U.OVERLAY_DELAY_MS);
  assert.equal(r.reloads, 0); assert.equal(r.appended[0].removed, true);
  r.advance(10000); assert.equal(r.reloads, 0);
  r.doc.activeElement = { tagName: 'BODY' }; r.advance(U.DEFER_CHECK_INTERVAL_MS + U.OVERLAY_DELAY_MS);
  assert.equal(r.reloads, 1); assert.equal(r.appended.length, 2);
});
test('overlay 表示後に入力され続けても MAX_DEFER_MS で進む', () => {
  const r = rig();
  r.swL.controllerchange(); r.doc.activeElement = { tagName: 'INPUT' };
  r.advance(U.MAX_DEFER_MS + U.DEFER_CHECK_INTERVAL_MS + U.OVERLAY_DELAY_MS * 2);
  assert.equal(r.reloads, 1);
});
test('controller が null のページは新 SW を検知しても再起動しない(意図的な制約)', () => {
  const r = rig({ controller: null }); const w = newWorker(); r.reg.installing = w;
  r.regL.updatefound(); w.fire('installed'); r.swL.controllerchange(); r.advance(30000);
  assert.equal(r.reloads, 0); assert.equal(r.appended.length, 0);
});
test('cooldown の保存値が未来時刻でも cooldown 扱いせず reload でき、mark で上書きされる', () => {
  const r = rig({ last: 1e12 + 5000 });
  r.swL.controllerchange(); r.advance(U.OVERLAY_DELAY_MS);
  assert.equal(r.reloads, 1); assert.equal(r.store[U.STORAGE_KEY], String(1e12 + U.OVERLAY_DELAY_MS));
});
test('defer 中に cooldown より長く経ってから再度 controllerchange が来ても二重フローにならない', () => {
  const r = rig({ active: { tagName: 'INPUT' } });
  r.swL.controllerchange(); r.advance(U.UPDATE_COOLDOWN_MS + 1000); r.swL.controllerchange();
  r.doc.activeElement = { tagName: 'BODY' }; r.advance(10000);
  assert.equal(r.reloads, 1); assert.equal(r.appended.length, 1);
});
test('待機中の SW が起動時にあれば検知して reload へ進む', () => {
  const w = newWorker(); w.state = 'installed';
  const r = rig({ waiting: w }); r.advance(U.FALLBACK_RELOAD_MS + U.OVERLAY_DELAY_MS); assert.equal(r.reloads, 1);
});
test('配線: index.html が pwa-update.js を読み、旧インライン登録を持たない・sw.js が SKIP_WAITING を受ける・overlay の CSS がある', () => {
  assert.ok(read('public/index.html').includes('/pwa-update.js'));
  assert.ok(!read('public/index.html').includes('serviceWorker.register'));
  assert.ok(read('public/sw.js').includes("'SKIP_WAITING'"));
  assert.ok(read('public/style.css').includes('.pwa-update-overlay'));
});
