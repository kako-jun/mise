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

// ---- #314: 猫が進行方向を向くことの回帰テスト ----
// 横向きスプライトは素で左向きなので、右移動では scaleX(-1)、左移動では scaleX(1) が要る。
// 反転は「出発点 from.x → target.x の移動方向」で決まる(その瞬間の x との比較ではない)。
// 特に着地フレーム(t=1)では x=target.x になるため、現在 x 比較だと左移動の着地だけ
// 向きが崩れる。以下は from.x 基準であることをフレーム単位で固定する。
const scaleXOf = h => h.cat.style.transform.match(/scaleX\((-?\d+)\)/)[1];

// 右移動 A(140,100)→B(200,160): frame(1000) walk 開始(700ms)、frame(1700) jump 開始(1200ms)
function toRightWalk() {
  const h = toFirstDecision([0.9, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  h.frame(1000);
  assert.equal(h.cat.dataset.phase, 'walk');
  return h;
}
function toRightJump() {
  const h = toRightWalk();
  h.frame(1700);
  assert.equal(h.cat.dataset.phase, 'jump');
  return h;
}
// 左移動 B→A: A→B 着地(frame 2900)後の wait が終わる frame(3600) の第2回行動抽選で始まる。
// 乱数列は右移動分(7個)に続けて [行動, 移動先, 歩幅, 歩行長, 跳躍長] を足す。
function toLeftWalk() {
  const h = toFirstDecision([0.9, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.9, 0.5, 0.5, 0.5, 0.5]);
  h.frame(1000); // walk(A→B) 開始
  h.frame(1700); // jump(A→B) 開始
  h.frame(2900); // 着地して wait
  h.frame(3600); // 第2回行動抽選 → walk(B→A) 開始
  assert.equal(h.cat.dataset.phase, 'walk');
  return h;
}
function toLeftJump() {
  const h = toLeftWalk();
  h.frame(4300); // walk(700ms)終了 → jump(B→A) 開始(1200ms)
  assert.equal(h.cat.dataset.phase, 'jump');
  return h;
}

test('向き(#314): 右移動の walk 開始フレームで scaleX(-1)', () => {
  // 行動抽選フレーム(frame 1000)の draw は target 設定より前に走るため、
  // walk として描かれる最初のフレームは次の frame(1001)。
  const h = toRightWalk();
  h.frame(1001);
  assert.equal(h.cat.dataset.phase, 'walk');
  assert.equal(scaleXOf(h), '-1', '右へ歩き出す最初の描画フレームから右向き');
});

test('向き(#314): 右移動の walk 中盤フレームでも scaleX(-1) が維持される', () => {
  const h = toRightWalk();
  h.frame(1350); // walk 経過 350ms(t=0.5)
  assert.equal(h.cat.dataset.phase, 'walk');
  assert.equal(scaleXOf(h), '-1');
});

test('向き(#314): 右移動 jump の crouch 局面(助走)で scaleX(-1)', () => {
  const h = toRightJump();
  h.frame(1800); // t=0.083 < 0.14: 助走の屈み
  assert.equal(h.cat.dataset.pose, 'crouch');
  assert.equal(scaleXOf(h), '-1');
});

test('向き(#314): 右移動 jump の空中局面(air, u=0.5)で scaleX(-1)', () => {
  const h = toRightJump();
  h.frame(2384); // u=0.5(既存の弧テストと同じ中盤フレーム)
  assert.equal(h.cat.dataset.pose, 'air');
  assert.equal(scaleXOf(h), '-1');
});

test('向き(#314): 右移動 jump の下降局面(fall)で scaleX(-1)', () => {
  const h = toRightJump();
  h.frame(2694); // u=0.8: 下降
  assert.equal(h.cat.dataset.pose, 'fall');
  assert.equal(scaleXOf(h), '-1');
});

test('向き(#314): 左移動の walk 開始フレームで scaleX(1)', () => {
  // 右移動ケースと同様、walk として描かれる最初のフレームは抽選の次の frame(3601)。
  const h = toLeftWalk();
  h.frame(3601);
  assert.equal(h.cat.dataset.phase, 'walk');
  assert.equal(scaleXOf(h), '1', '左へ歩き出す最初の描画フレームから左向き(素の向き)');
});

test('向き(#314): 左移動の walk 中盤フレームでも scaleX(1) が維持される', () => {
  const h = toLeftWalk();
  h.frame(3950); // walk 経過 350ms(t=0.5)
  assert.equal(h.cat.dataset.phase, 'walk');
  assert.equal(scaleXOf(h), '1');
});

test('向き(#314): 左移動 jump の crouch 局面(助走)で scaleX(1)', () => {
  const h = toLeftJump();
  h.frame(4400); // t=0.083 < 0.14: 助走の屈み
  assert.equal(h.cat.dataset.pose, 'crouch');
  assert.equal(scaleXOf(h), '1');
});

test('向き(#314): 左移動 jump の空中局面(air, u=0.5)で scaleX(1)', () => {
  const h = toLeftJump();
  h.frame(4984); // 経過 684ms → u=0.5
  assert.equal(h.cat.dataset.pose, 'air');
  assert.equal(scaleXOf(h), '1');
});

test('向き(#314): 左移動 jump の下降局面(fall)で scaleX(1)', () => {
  const h = toLeftJump();
  h.frame(5294); // 経過 994ms → u=0.8: 下降
  assert.equal(h.cat.dataset.pose, 'fall');
  assert.equal(scaleXOf(h), '1');
});

test('向き(#314): 右移動 jump で x が target.x 直前(約199.5)のフレームでも scaleX(-1)', () => {
  const h = toRightJump();
  h.frame(2890); // 経過 1190ms → u≈0.99、x≈199.48(target.x=200 の直前)
  assert.equal(h.cat.dataset.phase, 'jump');
  const tx = Number(h.cat.style.transform.match(/translate\((-?\d+)px,/)[1]);
  assert.equal(tx, 189, 'translate X から x≈199.5(target.x 直前)であることを確認');
  assert.equal(scaleXOf(h), '-1', 'target.x の直前でも右向きのまま');
});

test('向き(#314): 右移動 jump の着地フレーム(t=1)で scaleX(-1)', () => {
  const h = toRightJump();
  h.frame(2900); // t=1: このフレームの draw は着地処理(from/target 入替)より前に走る
  assert.equal(scaleXOf(h), '-1', '着地フレームでも右向き');
});

test('向き(#314): 左移動 jump の着地フレーム(t=1)で scaleX(1)(from.x 基準の固定)', () => {
  // 着地フレームでは x=target.x ちょうどになるため、「その瞬間の x との比較」では
  // 左移動の着地だけ scaleX(-1) に化ける。出発点 from.x 基準であることをここで固定する。
  const h = toLeftJump();
  h.frame(5500); // t=1: 着地フレーム
  assert.equal(scaleXOf(h), '1', '着地フレームでも左向きのまま');
});

test('向き(#314): appear 中(target なし)は scaleX(1) で従来どおり', () => {
  const h = loadCat({ randoms: [...PREFIX] });
  h.frame(0);
  assert.equal(h.cat.dataset.phase, 'appear');
  assert.equal(scaleXOf(h), '1');
});

test('向き(#314): 右移動の着地後の wait で、着地 crouch の窓内(150ms未満)は scaleX(-1)(着地時の向き保持)', () => {
  const h = toRightJump();
  h.frame(2900); // 着地 → wait(target は null に戻り、landedFlip=-1 が記録される)
  h.frame(2950); // 着地後 50ms: crouch の窓内
  assert.equal(h.cat.dataset.phase, 'wait');
  assert.equal(h.cat.dataset.pose, 'crouch', '着地 crouch の窓内であることを確認');
  assert.equal(scaleXOf(h), '-1', '窓内は着地時の向き(右向き)が保持される');
});

test('向き(#314): 右移動の着地後の wait で、着地 crouch の窓を過ぎたら scaleX(1) に戻る', () => {
  const h = toRightJump();
  h.frame(2900); // 着地 → wait
  h.frame(3050); // 着地後 150ms ちょうど: 窓を過ぎる(< 150 で判定)
  assert.equal(h.cat.dataset.phase, 'wait');
  assert.equal(h.cat.dataset.pose, '', '着地 crouch が解除されていることを確認');
  assert.equal(scaleXOf(h), '1', '窓を過ぎたら静止時の従来どおり scaleX(1)');
});

test('向き(#314): 左移動の着地後の wait では、着地 crouch の窓内でも scaleX(1)', () => {
  const h = toLeftJump();
  h.frame(5500); // 着地 → wait(target は null に戻り、landedFlip=1 が記録される)
  h.frame(5550); // 着地後 50ms: crouch の窓内
  assert.equal(h.cat.dataset.phase, 'wait');
  assert.equal(h.cat.dataset.pose, 'crouch', '着地 crouch の窓内であることを確認');
  assert.equal(scaleXOf(h), '1', '左移動の landedFlip=1 のため窓内でも左向きのまま');
});

test('向き(#314): 右移動の着地 crouch 窓内(着地後50ms)に reset 割り込みが入っても、retire 中は scaleX(-1) が保持される', () => {
  const h = toRightJump();
  h.frame(2900); // 着地 → wait(landedFlip=-1 が記録される)
  h.frame(2950); // 着地後 50ms: crouch の窓内
  assert.equal(h.cat.dataset.phase, 'wait');
  assert.equal(h.cat.dataset.pose, 'crouch', '割り込みが着地 crouch の窓内であることを確認');
  assert.equal(scaleXOf(h), '-1');
  h.setNow(2950); // scroll 発火時点のフレーム時刻に performance.now() を合わせる
  h.fireWindow('scroll'); // reset 割り込み → retire(started=2950、landedAt=2900 との差は 50ms < 150ms)
  assert.equal(h.cat.dataset.phase, 'retire');
  h.frame(3016); // retire 経過 66ms(着地後 116ms)
  assert.equal(h.cat.dataset.phase, 'retire');
  assert.equal(scaleXOf(h), '-1', '着地 crouch 窓の最中に割り込まれた retire でも着地時の向き(右向き)が保持される');
  // #321: 保持は retire 開始時刻(started=2950)基準の条件で決まるため、着地後 150ms を超えても
  // retire が続く間は landedFlip が保持される。着地後 150ms 超の区間を直接固定する。
  // 各フレームの前に setNow で performance.now() もフレーム時刻に同期させるので、保持条件が
  // rAF の now 基準に変わっても performance.now() 基準に変わっても、以下のフレームで
  // scaleX(1) に戻って落ちる(performance.now() はフレーム進行には使われないため同期しても無影響)。
  h.setNow(3050); // フレーム時刻に performance.now() を合わせる
  h.frame(3050); // 着地後 150ms ちょうど・retire 経過 100ms
  assert.equal(h.cat.dataset.phase, 'retire');
  assert.equal(scaleXOf(h), '-1', '着地後 150ms ちょうどでも retire 中は着地時の向き(右向き)が保持される');
  h.setNow(3100); // フレーム時刻に performance.now() を合わせる
  h.frame(3100); // 着地後 200ms・retire 経過 150ms
  assert.equal(h.cat.dataset.phase, 'retire');
  assert.equal(scaleXOf(h), '-1', '着地後 200ms(150ms 超)でも retire 中は着地時の向き(右向き)が保持される');
  h.setNow(3249); // フレーム時刻に performance.now() を合わせる
  h.frame(3249); // 着地後 349ms・retire 経過 299ms(retire duration 300ms の終了直前)
  assert.equal(h.cat.dataset.phase, 'retire', 'retire 終了直前まで retire のままであることを確認');
  assert.equal(scaleXOf(h), '-1', '着地後 349ms(retire 終了直前)でも着地時の向き(右向き)が保持される');
});

test('向き(#314): 右移動の着地後の wait で、着地後 149ms のフレーム自体の flip が scaleX(-1)(窓境界の直接固定)', () => {
  const h = toRightJump();
  h.frame(2900); // 着地 → wait
  h.frame(3049); // 着地後 149ms: 窓(< 150)の内側の最終フレーム
  assert.equal(h.cat.dataset.phase, 'wait');
  assert.equal(h.cat.dataset.pose, 'crouch', '着地後 149ms でもまだ crouch の窓内であることを確認');
  assert.equal(scaleXOf(h), '-1', '窓境界の内側では flip 自体が右向きのまま(150ms で scaleX(1) に戻る既存ケースと対)');
});

test('向き(#314): 連続移動では landedFlip が2回目の着地で上書きされる(右移動で -1 → 左移動の着地 crouch 窓内では scaleX(1))', () => {
  // 左移動単独では landedFlip の期待値 1 がデフォルトと同値で機構を区別できないため、
  // 先に右移動で landedFlip=-1 を記録させ、続く左移動の着地で上書きされたことを窓内の flip で固定する。
  const h = toFirstDecision([0.9, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.9, 0.5, 0.5, 0.5, 0.5]);
  h.frame(1000); // walk(A→B) 開始
  h.frame(1700); // jump(A→B) 開始
  h.frame(2900); // 1回目の着地 → wait(landedFlip=-1)
  h.frame(2950); // 着地後 50ms: crouch の窓内
  assert.equal(h.cat.dataset.pose, 'crouch');
  assert.equal(scaleXOf(h), '-1', '1回目の着地では landedFlip=-1 が記録されている');
  h.frame(3600); // 第2回行動抽選 → walk(B→A) 開始
  assert.equal(h.cat.dataset.phase, 'walk');
  h.frame(4300); // jump(B→A) 開始
  assert.equal(h.cat.dataset.phase, 'jump');
  h.frame(5500); // 2回目の着地 → wait(landedFlip が 1 に上書きされるはず)
  h.frame(5550); // 着地後 50ms: crouch の窓内
  assert.equal(h.cat.dataset.phase, 'wait');
  assert.equal(h.cat.dataset.pose, 'crouch', '2回目の着地 crouch の窓内であることを確認');
  assert.equal(scaleXOf(h), '1', 'landedFlip が2回目の着地で上書きされ、窓内でも左向きになる(上書きされなければ -1 のままになる)');
});

test('向き(#314): 右移動 jump 中盤の translate は従来計算どおり(反転変更の副作用なし)', () => {
  const h = toRightJump();
  h.frame(2384); // u=0.5: x=173.25、y=95(弧 35px) → translate(163px, 74px)
  const translate = h.cat.style.transform.match(/translate\(-?\d+px, -?\d+px\)/)[0];
  assert.equal(translate, 'translate(163px, 74px)', '反転は scaleX のみで位置計算は不変');
});

test('向き(#314): 右移動 jump 中に reset 割り込みが入っても retire 中は scaleX(-1) が保たれる', () => {
  const h = toRightJump();
  h.frame(2384); // air(u=0.5)、右向きに飛行中
  assert.equal(scaleXOf(h), '-1');
  h.setNow(2384);
  h.fireWindow('scroll'); // reset 割り込み → retire(from/target は retire 完了まで保持される)
  assert.equal(h.cat.dataset.phase, 'retire');
  h.frame(2450); // retire 経過 66ms
  assert.equal(h.cat.dataset.phase, 'retire');
  assert.equal(scaleXOf(h), '-1', '割り込み時点の移動方向(右向き)が retire 中も保たれる');
});

test('向き(#314): 左移動 jump 中に reset 割り込みが入っても retire 中は scaleX(1) が保たれる', () => {
  const h = toLeftJump();
  h.frame(4984); // air(u=0.5)、左向きに飛行中
  assert.equal(h.cat.dataset.pose, 'air');
  assert.equal(scaleXOf(h), '1');
  h.setNow(4984);
  h.fireWindow('scroll'); // reset 割り込み → retire(from/target は retire 完了まで保持される)
  assert.equal(h.cat.dataset.phase, 'retire');
  h.frame(5050); // retire 経過 66ms
  assert.equal(h.cat.dataset.phase, 'retire');
  assert.equal(scaleXOf(h), '1', '割り込み時点の移動方向(左向き)が retire 中も保たれる');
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
