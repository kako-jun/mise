import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// 歩く猫(#312)の状態機械を node:vm で実駆動する検証。
// cat.js は dataset.phase / dataset.pose / dataset.step / style.transform / hidden 属性に
// 状態を書くので、最小の DOM スタブと乱数キューで時刻を進めながら観測する。
const code = readFileSync(new URL('../public/cat.js', import.meta.url), 'utf8');

// 足場は 2 つ: A(x=140,y=100) と B(x=200,y=160)。|Δy|=60(4<Δy<110)・|Δx|=60(<120) で互いに viable。
// 乱数はキュー方式: 呼び出し順に randoms を消費し、尽きたら 0.5 を返す。
function loadCat({ randoms = [], motionMatches = false } = {}) {
  const queue = [...randoms];
  const cat = {
    dataset: {},
    style: {},
    attrs: new Set(['hidden']), // index.html の初期状態どおり hidden 付きで始まる
    setAttribute(k) { this.attrs.add(k); },
    removeAttribute(k) { this.attrs.delete(k); },
  };
  const rects = new Map();
  const mkPlatform = (left, top, width) => {
    const el = { textContent: 'text', getClientRects: () => [{}], closest: () => null };
    rects.set(el, { width, height: 10, top, left, right: left + width });
    return el;
  };
  const platforms = [mkPlatform(100, 100, 80), mkPlatform(160, 160, 80)];
  const motion = { matches: motionMatches, addEventListener() {} };
  const doc = {
    hidden: false,
    querySelector: sel => (sel === '#walking-cat' ? cat : {}),
    querySelectorAll: () => platforms,
    createElement: () => ({
      getContext: () => ({
        font: '',
        measureText: () => ({ fontBoundingBoxAscent: 10, actualBoundingBoxAscent: 10 }),
      }),
    }),
    createRange: () => {
      const r = { el: null, selectNodeContents(el) { r.el = el; }, getClientRects: () => [rects.get(r.el)] };
      return r;
    },
    addEventListener() {},
  };
  let rafCb = null;
  const math = Object.create(Math);
  math.random = () => (queue.length ? queue.shift() : 0.5);
  vm.runInNewContext(code, {
    document: doc,
    window: { addEventListener() {} },
    matchMedia: () => motion,
    getComputedStyle: () => ({ font: '10px sans-serif' }),
    performance: { now: () => 0 },
    requestAnimationFrame: cb => { rafCb = cb; return 1; },
    MutationObserver: class { observe() {} },
    innerWidth: 800,
    innerHeight: 600,
    Math: math,
  });
  const frame = now => {
    const cb = rafCb;
    rafCb = null;
    assert.ok(cb, 'rAF コールバックが登録されている');
    cb(now);
  };
  return { cat, frame, doc, hasRaf: () => rafCb !== null };
}

// 共通の前半: 読み込み時 randomArc / 出現先の抽選 / 最初の wait 長(0.5→700ms)
// frame(0) で appear(300ms)、frame(300) で wait に入り、frame(1000) が最初の行動抽選。
const PREFIX = [0.5, 0, 0.5];
function toFirstDecision(extra) {
  const h = loadCat({ randoms: [...PREFIX, ...extra] });
  h.frame(0);
  h.frame(300);
  return h;
}
// groom に入る共通経路(抽選 0.1 < 0.25)。groom は frame(1000) から始まる。
function toGroom({ roll, flip = 0.9, dur = 0.5 }) {
  const h = toFirstDecision([0.1, roll, flip, dur, 0.5]);
  h.frame(1000);
  assert.equal(h.cat.dataset.phase, 'groom');
  return h;
}

test('主系列: hidden→appear→wait→walk→jump→wait を dataset.phase で追える', () => {
  // 抽選: 行動=歩行(0.9) / 移動先 / 歩幅 / 歩行長 / 跳躍長 / 着地後の wait 長 / 弧の高さ
  const h = toFirstDecision([0.9, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  const phases = [];
  // toFirstDecision 時点では frame(300) まで進んでいるので、appear は踏み直しでなく履歴として確認できない。
  // ここでは wait 以降を追い、appear は別ケース(下)で確認する。
  assert.equal(h.cat.dataset.phase, 'wait');
  h.frame(999);
  assert.equal(h.cat.dataset.phase, 'wait', 'wait の時間切れ前は遷移しない');
  h.frame(1000);
  phases.push(h.cat.dataset.phase);
  assert.equal(h.cat.dataset.step, '0', '歩行開始で step=0');
  h.frame(1700);
  phases.push(h.cat.dataset.phase);
  h.frame(2900);
  phases.push(h.cat.dataset.phase);
  assert.deepEqual(phases, ['walk', 'jump', 'wait']);
});

test('出現: 最初のフレームで hidden から appear になり、300ms で wait へ', () => {
  const h = loadCat({ randoms: [...PREFIX] });
  assert.equal(h.cat.dataset.phase, undefined, '駆動前は phase 未設定(hidden)');
  h.frame(0);
  assert.equal(h.cat.dataset.phase, 'appear');
  assert.ok(!h.cat.attrs.has('hidden'), 'appear で hidden が外れる');
  h.frame(299);
  assert.equal(h.cat.dataset.phase, 'appear');
  h.frame(300);
  assert.equal(h.cat.dataset.phase, 'wait');
});

test('groom 抽選の境界: 乱数 0.25 未満でのみ groom に入る', () => {
  for (const [decision, expected] of [[0.2499, 'groom'], [0.25, 'walk'], [0.2501, 'walk']]) {
    const h = toFirstDecision([decision, 0.5, 0.9, 0.5, 0.5, 0.5]);
    h.frame(1000);
    assert.equal(h.cat.dataset.phase, expected, `行動抽選=${decision}`);
  }
});

test('groom 種類の境界: roll 0.28 / 0.78 の前後で sniff / wash / back が切り替わる', () => {
  const cases = [
    [0.2799, 'groom-sniff'], [0.28, 'groom-wash'], [0.2801, 'groom-wash'],
    [0.7799, 'groom-wash'], [0.78, 'groom-back'], [0.7801, 'groom-back'],
  ];
  for (const [roll, pose] of cases) {
    const h = toGroom({ roll });
    h.frame(1500); // groom 開始 +500ms: 冒頭の sit(450ms)を過ぎた中間ポーズで種類が分かる
    assert.equal(h.cat.dataset.pose, pose, `roll=${roll}`);
  }
});

test('groomFlip: 乱数 0.5 未満で scaleX(-1)、以上で scaleX(1)', () => {
  for (const [flip, scale] of [[0.4999, '-1'], [0.5, '1']]) {
    const h = toGroom({ roll: 0.5, flip });
    h.frame(1010); // groom 中の draw で transform に groomFlip が反映される
    assert.match(h.cat.style.transform, new RegExp(`scaleX\\(${scale}\\)`), `flip 抽選=${flip}`);
  }
});

test('wash のポーズ時系列: 450ms sit → 380ms 交互 → 終端 300ms sit → 終了で pose \'\' かつ wait', () => {
  const h = toGroom({ roll: 0.5, dur: 0.5 }); // wash 長 = 2800+0.5*800 = 3200ms、開始は 1000
  const at = (now, pose) => { h.frame(now); assert.equal(h.cat.dataset.pose, pose, `now=${now}`); };
  at(1100, 'groom-sit');    // e=100 < 450
  at(1450, 'groom-wash');   // e=450: floor(0/380)=0
  at(1830, 'groom-wash2');  // e=830: floor(380/380)=1
  at(2210, 'groom-wash');   // e=1210: floor(760/380)=2
  at(3899, 'groom-wash');   // e=2899: 終端(>2900)手前、floor(2449/380)=6→偶数
  at(3901, 'groom-sit');    // e=2901 > duration-300
  h.frame(4200);            // e=3200 = duration: 終了して wait へ(pose の反映は次の draw)
  assert.equal(h.cat.dataset.phase, 'wait');
  at(4210, '');
  assert.equal(h.cat.dataset.phase, 'wait');
});

test('back のポーズ時系列: 550ms 交互で尻尾が揺れ、終端は sit', () => {
  const h = toGroom({ roll: 0.9, dur: 0.5 }); // back 長 = 3200ms、開始は 1000
  const at = (now, pose) => { h.frame(now); assert.equal(h.cat.dataset.pose, pose, `now=${now}`); };
  at(1100, 'groom-sit');    // e=100 < 450
  at(1450, 'groom-back');   // e=450: floor(0/550)=0
  at(2000, 'groom-back2');  // e=1000: floor(550/550)=1
  at(2550, 'groom-back');   // e=1550: floor(1100/550)=2
  at(3901, 'groom-sit');    // e=2901 > duration-300
});

test('sniff のポーズ時系列: 中間は groom-sniff 固定、終端 400ms は sit', () => {
  const h = toGroom({ roll: 0.1, dur: 0.5 }); // sniff 長 = 2400+0.5*800 = 2800ms、開始は 1000
  const at = (now, pose) => { h.frame(now); assert.equal(h.cat.dataset.pose, pose, `now=${now}`); };
  at(1100, 'groom-sit');    // e=100 < 450
  at(1450, 'groom-sniff');  // e=450
  at(2500, 'groom-sniff');  // e=1500: 交互にならず固定
  at(3400, 'groom-sniff');  // e=2400 = duration-400 ちょうどはまだ sniff(> で判定)
  at(3401, 'groom-sit');    // e=2401 > duration-400
});

test('jump のポーズ: crouch → air → fall → 着地 crouch が 150ms で解除される', () => {
  const h = toFirstDecision([0.9, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  h.frame(1000); // walk 開始(長さ 700ms)
  h.frame(1700); // jump 開始(長さ 1200ms)
  assert.equal(h.cat.dataset.phase, 'jump');
  const at = (now, pose) => { h.frame(now); assert.equal(h.cat.dataset.pose, pose, `now=${now}`); };
  at(1800, 'crouch'); // t=0.083 < 0.14: 助走の屈み
  at(2178, 'air');    // t=0.398 → u=0.300 < 0.55: 上昇
  at(2694, 'fall');   // t=0.828 → u=0.800 ≥ 0.55: 下降
  h.frame(2900);      // t=1: 着地して wait へ
  assert.equal(h.cat.dataset.phase, 'wait');
  at(2950, 'crouch'); // 着地後 50ms は crouch
  at(3049, 'crouch'); // 着地後 149ms も crouch
  at(3050, '');       // 着地後 150ms で解除(< 150 で判定)
});

test('walk の step 反転: 140ms ごとに dataset.step が切り替わり、step=1 では 1px 浮く', () => {
  const h = toFirstDecision([0.9, 0.5, 0.5, 0.5]);
  h.frame(1000); // walk 開始、stepAt=1000
  assert.equal(h.cat.dataset.step, '0');
  const ty = () => Number(h.cat.style.transform.match(/translate\(-?\d+px, (-?\d+)px\)/)[1]);
  h.frame(1139); // 139ms: まだ反転しない
  assert.equal(h.cat.dataset.step, '0');
  const ty0 = ty();
  h.frame(1140); // 140ms: 反転する
  assert.equal(h.cat.dataset.step, '1');
  h.frame(1141); // step=1 で draw されると bob=-1px
  assert.equal(h.cat.dataset.step, '1');
  assert.equal(ty(), ty0 - 1, 'step=1 のフレームは 1px 浮く');
  h.frame(1280); // 次の 140ms で 0 に戻る
  assert.equal(h.cat.dataset.step, '0');
});

test('document.hidden=true で猫が hidden になり、ループが止まる', () => {
  const h = loadCat({ randoms: [...PREFIX] });
  h.frame(0);
  assert.ok(!h.cat.attrs.has('hidden'));
  h.doc.hidden = true;
  h.frame(100);
  assert.ok(h.cat.attrs.has('hidden'), 'hidden 属性が付く');
  assert.equal(h.hasRaf(), false, 'rAF は再登録されない');
});

test('prefers-reduced-motion ではループが始まらず猫は hidden のまま', () => {
  const h = loadCat({ randoms: [0.5], motionMatches: true });
  assert.ok(h.cat.attrs.has('hidden'), 'hidden のまま');
  assert.equal(h.hasRaf(), false, 'rAF は登録されない');
  assert.equal(h.cat.dataset.phase, undefined, 'phase は進まない');
});
