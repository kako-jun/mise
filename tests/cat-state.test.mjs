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
  let nowValue = 0; // performance.now() の返す時刻。既定 0 で既存テストの前提を保ち、必要なテストだけ setNow で進める
  const winListeners = new Map(); // window の scroll/resize リスナ(reset)を発火できるよう保持する
  const math = Object.create(Math);
  math.random = () => (queue.length ? queue.shift() : 0.5);
  vm.runInNewContext(code, {
    document: doc,
    window: { addEventListener(type, fn) { if (!winListeners.has(type)) winListeners.set(type, []); winListeners.get(type).push(fn); } },
    matchMedia: () => motion,
    getComputedStyle: () => ({ font: '10px sans-serif' }),
    performance: { now: () => nowValue },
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
  const fireWindow = type => { for (const fn of winListeners.get(type) || []) fn(); };
  const setNow = v => { nowValue = v; };
  return { cat, frame, doc, hasRaf: () => rafCb !== null, fireWindow, setNow };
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

test('walk の step 反転: 140ms ごとに dataset.step が切り替わり、反転したフレーム自体で 1px 浮く(bob)', () => {
  const h = toFirstDecision([0.9, 0.5, 0.5, 0.5]);
  h.frame(1000); // walk 開始、stepAt=1000
  assert.equal(h.cat.dataset.step, '0');
  const ty = () => Number(h.cat.style.transform.match(/translate\(-?\d+px, (-?\d+)px\)/)[1]);
  h.frame(1139); // 139ms: まだ反転しない
  assert.equal(h.cat.dataset.step, '0');
  const ty0 = ty();
  h.frame(1140); // 140ms: 反転し、その同じフレームの draw で bob=-1px が付く(step 反転は draw の前)
  assert.equal(h.cat.dataset.step, '1');
  assert.equal(ty(), ty0 - 1, '反転したフレーム自体の transform で 1px 浮く');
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

test('reset 割り込み(groom 中): scroll リスナ経由の reset で retire になり、その後 dormant へ進み pose が \'\' に戻る', () => {
  const h = toGroom({ roll: 0.5 }); // wash、groom は frame(1000) 開始・長さ 3200ms
  h.frame(1500);
  assert.equal(h.cat.dataset.phase, 'groom');
  assert.equal(h.cat.dataset.pose, 'groom-wash', '割り込み前は groom のポーズが出ている');
  h.setNow(1500); // scroll 発火時点のフレーム時刻(1500)に performance.now() を合わせる
  h.fireWindow('scroll'); // window scroll → reset()
  assert.equal(h.cat.dataset.phase, 'retire', 'groom 中の reset で retire になる');
  h.frame(1799); // retire 開始(1500)から 299ms: まだ retire のまま(duration 300ms を時刻どおりに検証)
  assert.equal(h.cat.dataset.phase, 'retire', 'retire 開始から 299ms ではまだ retire のまま');
  h.frame(1800); // retire 開始から 300ms ちょうど: t>=1 で dormant へ
  assert.equal(h.cat.dataset.phase, 'dormant', 'retire の時間切れで dormant へ進む');
  assert.equal(h.cat.dataset.pose, '', 'pose が \'\' に戻る');
});

test('reset 割り込み(jump 中): scroll リスナ経由の reset で retire になり、その後 dormant へ進み pose が \'\' に戻る', () => {
  const h = toFirstDecision([0.9, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  h.frame(1000); // walk 開始
  h.frame(1700); // jump 開始(長さ 1200ms)
  h.frame(1800);
  assert.equal(h.cat.dataset.phase, 'jump');
  assert.equal(h.cat.dataset.pose, 'crouch', '割り込み前は jump のポーズが出ている');
  h.setNow(1800); // scroll 発火時点のフレーム時刻(1800)に performance.now() を合わせる
  h.fireWindow('scroll'); // window scroll → reset()
  assert.equal(h.cat.dataset.phase, 'retire', 'jump 中の reset で retire になる');
  h.frame(2099); // retire 開始(1800)から 299ms: まだ retire のまま(duration 300ms を時刻どおりに検証)
  assert.equal(h.cat.dataset.phase, 'retire', 'retire 開始から 299ms ではまだ retire のまま');
  h.frame(2100); // retire 開始から 300ms ちょうど: t>=1 で dormant へ
  assert.equal(h.cat.dataset.phase, 'dormant', 'retire の時間切れで dormant へ進む');
  assert.equal(h.cat.dataset.pose, '', 'pose が \'\' に戻る');
});

test('jump の弧: 中盤(u=0.5)の transform の Y から求めた弧の高さが期待値 35px(26〜44px の範囲内)', () => {
  // 足場 A(x=140,y=100)→B(x=200,y=160)。読み込み時の randomArc 抽選は PREFIX 先頭の 0.5 → 26+0.5*(44-26)=35px。
  const h = toFirstDecision([0.9, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  h.frame(1000); // walk 開始(長さ 700ms)
  h.frame(1700); // jump 開始(長さ 1200ms)
  h.frame(2384); // 経過 684ms → t=0.57 → u=(0.57-0.14)/0.86=0.5(中盤)
  assert.equal(h.cat.dataset.phase, 'jump');
  assert.equal(h.cat.dataset.pose, 'air');
  const ty = Number(h.cat.style.transform.match(/translate\(-?\d+px, (-?\d+)px\)/)[1]);
  // 直線補間なら中盤の足場 Y は 100+(160-100)*0.5=130 → transform の Y は 130-21=109。実測との差が弧の高さ。
  const arc = 109 - ty;
  assert.equal(arc, 35, '弧の高さは乱数スタブから決まる期待値どおり(26+0.5*18)');
  assert.ok(arc >= 26 && arc <= 44, '弧の高さが random(26,44) の範囲内');
});

test('jump ポーズの境界(t=0.14 ちょうど): その時刻で crouch でなくなる(air 側に入る)', () => {
  const h = toFirstDecision([0.9, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  h.frame(1000); // walk 開始
  h.frame(1700); // jump 開始(長さ 1200ms)
  h.frame(1867); // 経過 167ms → t=0.1391… < 0.14: まだ crouch
  assert.equal(h.cat.dataset.pose, 'crouch');
  h.frame(1868); // 経過 168ms → t=168/1200=0.14 ちょうど: t<0.14 でなくなる
  assert.equal(h.cat.dataset.pose, 'air', 't=0.14 ちょうどで crouch でなく air 側に入る');
});

test('jump ポーズの境界(u=0.55): 境界時刻を跨ぐ 1ms で air から fall になる', () => {
  // u=0.55 になる時刻は jump 開始+0.613*1200=2435.6ms。整数 ms のフレームでは 2435(air)→2436(fall)で跨ぐ。
  // 注: (0.613-0.14)/0.86 は二進浮動小数点で 0.5499999999999999 になり、u=0.55 ちょうどの値は
  // 実装の演算では到達不能(次の表現可能値は 0.5500000000000002)。そのため境界は前後 1ms で挟んで固定する。
  const h = toFirstDecision([0.9, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  h.frame(1000); // walk 開始
  h.frame(1700); // jump 開始(長さ 1200ms)
  h.frame(2435); // 経過 735ms → u=(735/1200-0.14)/0.86=0.5494… < 0.55
  assert.equal(h.cat.dataset.pose, 'air', 'u=0.55 の手前は air');
  h.frame(2436); // 経過 736ms → u=0.5503… >= 0.55
  assert.equal(h.cat.dataset.pose, 'fall', 'u=0.55 を越えたら fall');
});
