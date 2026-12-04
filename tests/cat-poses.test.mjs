import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// 歩く猫(#312)のスプライト定義・パレット・ポーズ表示ルールの静的検証。
// 実描画はブラウザでしか確認できないので、ここでは SVG 定義と CSS ルールと
// cat.js が代入しうる値の対応が崩れていないことを守る。
const read = f => readFileSync(new URL('../public/' + f, import.meta.url), 'utf8');
const html = read('index.html');
const css = read('style.css');
const catJs = read('cat.js');

const svg = html.match(/<svg id="walking-cat"[\s\S]*?<\/svg>/)?.[0];
assert.ok(svg, 'index.html に #walking-cat の SVG がある');

// ポーズ名 → SVG 内のフレーム/グループの class
const POSE_CLASS = {
  'walk-a': 'cat-frame-a',
  'walk-b': 'cat-frame-b',
  crouch: 'cat-frame-c',
  air: 'cat-frame-j',
  fall: 'cat-frame-f',
  'groom-sit': 'cat-groom-sit',
  'groom-wash': 'cat-groom-wash',
  'groom-wash2': 'cat-groom-wash2',
  'groom-sniff': 'cat-groom-sniff',
  'groom-back': 'cat-groom-back',
  'groom-back2': 'cat-groom-back2',
};

test('猫 SVG: 全ポーズ(walk×2 / crouch / air / fall / groom 6種)が定義されている', () => {
  for (const [pose, cls] of Object.entries(POSE_CLASS)) {
    assert.ok(svg.includes(`class="${cls}"`), `${pose} 用の .${cls} が SVG にある`);
  }
  const defined = [...svg.matchAll(/class="(cat-(?:frame|groom)-[a-z0-9]+)"/g)].map(m => m[1]);
  assert.deepEqual([...new Set(defined)].sort(), Object.values(POSE_CLASS).sort(), '余分なフレーム/グループは定義されていない');
});

test('ポーズ表示ルール: style.css の data-pose 値と cat.js が代入しうる pose 値が過不足なく一致する', () => {
  // cat.js の pose 変数への代入 RHS から、代入されうる文字列リテラルを集める
  const jsPoses = new Set();
  for (const m of catJs.matchAll(/\bpose\s*=\s*([^;]+)/g)) {
    for (const s of m[1].matchAll(/'([a-z0-9-]*)'/g)) jsPoses.add(s[1]);
  }
  assert.deepEqual(
    [...jsPoses].sort(),
    ['', 'air', 'crouch', 'fall', 'groom-back', 'groom-back2', 'groom-sit', 'groom-sniff', 'groom-wash', 'groom-wash2'],
    'cat.js が代入しうる pose 値の集合',
  );
  const cssPoses = new Set([...css.matchAll(/\[data-pose="([^"]+)"\]/g)].map(m => m[1]));
  assert.deepEqual([...cssPoses].sort(), [...jsPoses].filter(p => p !== '').sort(), 'style.css の data-pose 値と一致する');
  // 各ポーズで対応フレームが display:inline になるルールがある
  for (const [pose, cls] of Object.entries(POSE_CLASS)) {
    if (pose.startsWith('walk')) continue;
    assert.match(
      css,
      new RegExp(`\\[data-pose="${pose}"\\] \\.${cls} \\{ display: inline; \\}`),
      `${pose} で .${cls} を表示するルールがある`,
    );
  }
  // 横向きポーズ中は正面/後ろ向きグループが隠れ、groom 中は横向きの path が隠れる
  assert.match(css, /#walking-cat \.cat-groom-sit, #walking-cat \.cat-groom-wash, #walking-cat \.cat-groom-wash2, #walking-cat \.cat-groom-sniff, #walking-cat \.cat-groom-back, #walking-cat \.cat-groom-back2 \{ display: none; \}/);
  assert.match(css, /#walking-cat\[data-pose="groom-sit"\] > path, #walking-cat\[data-pose="groom-wash"\] > path/);
  // 歩行 2 フレームは data-step で切り替わる。cat.js は '0' / '1' のみを書く
  const jsSteps = new Set([...catJs.matchAll(/cat\.dataset\.step\s*=\s*(?:String\(step\)|'(\d+)')/g)].map(m => m[1] ?? 'step'));
  assert.ok(jsSteps.has('0') && jsSteps.has('step'), 'cat.js は dataset.step に 0 と step 変数(0/1)を書く');
  assert.match(css, /#walking-cat\[data-step="1"\] \.cat-frame-a \{ display: none; \}/);
  assert.match(css, /#walking-cat\[data-step="1"\] \.cat-frame-b \{ display: inline; \}/);
});

test('猫 SVG: fill は 5 色パレットのみ', () => {
  const fills = new Set([...svg.matchAll(/fill="([^"]+)"/g)].map(m => m[1]));
  assert.deepEqual(
    [...fills].sort(),
    ['#111b20', '#333a42', '#e48641', '#f2a0a8', '#fff8e9'],
    '猫 SVG ブロック内の fill は 5 色のみ',
  );
});

// #111b20 の面積: path の d は "Mx yhWvH" の矩形セグメント列なので w×h の合計で数える
function darkArea(block) {
  const path = block.match(/<path fill="#111b20" d="([^"]+)"\/>/)?.[1];
  assert.ok(path, '#111b20 の path がある');
  let area = 0;
  for (const m of path.matchAll(/M-?\d+ -?\d+h(\d+)v(\d+)/g)) area += Number(m[1]) * Number(m[2]);
  return area;
}

test('猫 SVG: #111b20 の面積は横向き 3px / 正面系 6px / back 系 2px', () => {
  const base = svg.split('<g class=')[0]; // 横向き(歩行・跳躍で共用する地の path 群)
  assert.equal(darkArea(base), 3, '横向き系は 3px');
  for (const cls of ['cat-groom-sit', 'cat-groom-wash', 'cat-groom-wash2', 'cat-groom-sniff']) {
    const block = svg.match(new RegExp(`<g class="${cls}">[\\s\\S]*?</g>`))?.[0];
    assert.ok(block, `${cls} のグループがある`);
    assert.equal(darkArea(block), 6, `${cls} は 6px`);
  }
  for (const cls of ['cat-groom-back', 'cat-groom-back2']) {
    const block = svg.match(new RegExp(`<g class="${cls}">[\\s\\S]*?</g>`))?.[0];
    assert.ok(block, `${cls} のグループがある`);
    assert.equal(darkArea(block), 2, `${cls} は 2px(耳の内側のみ)`);
  }
});

test('style.css: 猫には CSS アニメーションが無く、reduced-motion で動く要素がない', () => {
  // 猫の動きは cat.js の transform 駆動のみで、style.css 側に animation / transition は無い。
  // そのため prefers-reduced-motion: reduce では CSS 経由で猫が動くことはなく、
  // 停止そのものは cat.js が motion.matches を見て hidden 化する(cat-state.test.mjs で検証)。
  const catRules = css.split('}').filter(rule => rule.includes('#walking-cat'));
  assert.ok(catRules.length > 0, '#walking-cat のルールがある');
  for (const rule of catRules) {
    assert.ok(!/animation|transition/.test(rule), `#walking-cat のルールに animation/transition は無い: ${rule.trim().slice(0, 60)}`);
  }
  assert.match(css, /#walking-cat\[hidden\] \{ display: none; \}/, 'hidden 時は表示されない');
});
