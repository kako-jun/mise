// 縦フィード試作(#52)の純関数。DOM に触れない。feed.js が使い、tests/feed-view.test.mjs が単体で検証する。
(g => {
  // http(s) だけ許す。javascript: / data: / vbscript: / 相対 / 不正は null（app.js の safeHttpUrl と同じ判定）
  const safeHttpUrl = value => { try { const u = new URL(value); return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null; } catch (_) { return null; } };

  // サムネは同一オリジンの絶対パスだけ。`//host` と `/\host`（ブラウザは \ を / と扱う）は不可。origin を実際に解決して確かめる
  const thumbOf = (v, origin) => {
    if (typeof v !== 'string' || !/^\/(?![\/\\])/.test(v) || /[\u0000-\u001f]/.test(v)) return null;
    try { return new URL(v, origin).origin === origin ? v : null; } catch (_) { return null; }
  };

  function hash32(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function rngOf(seedStr) { let a = hash32(String(seedStr)); return () => { a = (a + 0x6D2B79F5) | 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }

  const updatedOf = s => Date.parse(s.source_updated_at || s.registered_at);
  // 並び。sort='new' は更新が新しい順。それ以外は重み付きランダム（Efraimidis-Spirakis。key = u^(1/w) の降順。
  // w = 1 + boost * 0.5^(経過日/半減期)）。同じ seed・同じ now なら同じ並び
  function order(sites, { sort, seed, now, boost, halfLifeDays }) {
    if (sort === 'new') return [...sites].sort((a, b) => (updatedOf(b) || 0) - (updatedOf(a) || 0) || (a.id < b.id ? -1 : 1));
    const rnd = rngOf(seed);
    return sites.map(s => {
      const days = Math.max(0, (now - (updatedOf(s) || 0)) / 86400000), fresh = Number.isFinite(updatedOf(s)) ? Math.pow(.5, days / halfLifeDays) : 0;
      return { s, key: Math.pow(rnd(), 1 / (1 + boost * fresh)) };
    }).sort((a, b) => b.key - a.key || (a.s.id < b.s.id ? -1 : 1)).map(x => x.s);
  }

  // 範囲: all / 国(jp) / 区画(jp-13)
  const inScope = (s, scope) => scope === 'all' || (scope.includes('-') ? (s.region_code || '').toLowerCase() === scope : (s.country_code || '').toLowerCase() === scope);
  // 読み込み済みの範囲 loaded（全件読めた＝complete のとき）が、要求した範囲 want を含むか（含めば取り直さず絞り込むだけ）
  const covers = (loaded, complete, want) => loaded === want || (complete && (loaded === 'all' || want.startsWith(loaded + '-')));

  // 「見た」の保存・読み込み
  const SEEN_MAX_BYTES = 1000000, SEEN_MAX_ENTRIES = 20000;
  const validSeenKey = k => typeof k === 'string' && /^[\w.-]{1,128}$/.test(k);
  const validSeenTime = v => typeof v === 'string' && !Number.isNaN(Date.parse(v));
  const cleanSeen = sites => Object.fromEntries(Object.entries(sites || {}).filter(([k, v]) => validSeenKey(k) && validSeenTime(v)).slice(0, SEEN_MAX_ENTRIES));
  // JSON 文字列を読み込み用に検証。大きすぎる・形が違う場合は null。返すのは検証済みの {id: 日時}
  function parseSeenImport(text) {
    if (typeof text !== 'string' || text.length > SEEN_MAX_BYTES) return null;
    try { const d = JSON.parse(text); if (!d || d.v !== 1 || !d.sites || typeof d.sites !== 'object' || Array.isArray(d.sites)) return null; return cleanSeen(d.sites); } catch (_) { return null; }
  }

  // 件数の桁区切り（表示言語に合わせる）。数でない値は NaN と出さず空文字
  const fmtCount = (n, lang) => Number.isFinite(Number(n)) && n !== null && n !== '' ? Number(n).toLocaleString(lang === 'ja' ? 'ja-JP' : 'en-US') : '';
  // 縦フィードの現在位置(#204)。current は 0 始まりのカード番号(終了カードは list 件数と同じ値)、loaded は読み込み済み件数、more は続きがある/読み込みに失敗した(=分母が確定しない)か。
  // 0 件は null(出さない)。分子は 1〜loaded に丸め、more のときは分母に + を付けて「3 / 500+」とする。
  const navPosition = (current, loaded, more, lang) => {
    const n = Math.floor(Number(loaded));
    if (!Number.isFinite(n) || n < 1) return null;
    const cur = Math.max(1, Math.min(n, Math.floor(Number(current) || 0) + 1));
    return { cur, total: n, more: !!more, denom: `${fmtCount(n, lang)}${more ? '+' : ''}`, text: `${fmtCount(cur, lang)} / ${fmtCount(n, lang)}${more ? '+' : ''}` };
  };
  // 要求した範囲 want のデータがまだ揃っていない（絞り込み・描画を保留する）か
  const isPending = (loaded, complete, want) => !covers(loaded, complete, want);

  // サムネのパン(#173)。枠(fw×fh)に object-fit: cover で置く縦横比 nw:nh の画像が、横に何 px 見切れるか。
  // 見切れ(画像の実幅 - 枠幅)が 8px 以上のときだけ { w: 画像の実幅, px: 片側の移動量 } を返し、それ未満・画像が枠より狭い・0 や NaN は null(動かさない)。
  // 画像は scale(1.04) で中央から広がるが、広がる分は余白になるだけなので、移動量 px の範囲では端が見えない(計算に含めない)。
  const PAN_MIN_OVER = 8;
  const panGeometry = (fw, fh, nw, nh) => {
    if (![fw, fh, nw, nh].every(v => typeof v === 'number' && Number.isFinite(v) && v > 0)) return null;
    const w = fh * nw / nh, over = w - fw;
    return over >= PAN_MIN_OVER ? { w, px: over / 2 } : null;
  };

  // 縦フィードの自動送り(#199, #292)。時間の進みだけの純粋な状態機械(DOM・タイマーに触れない)。自動送りの「ボタンによるオン/オフ」は無い。
  // tick(now, { paused, held, moving, atEnd }) を毎フレーム呼ぶ。now はミリ秒(performance.now / rAF の時刻)。atEnd に 0 件と reduced-motion を含めて渡す(呼び出し側)。
  // - atEnd(0件・動きを減らす設定)のあいだは進めず 0 に戻す。終了カードは atEnd に含めない(#318: 終端でも進み、満了時に先頭へ戻るのは呼び出し側)。
  // - paused(読んでいる人がバーで止めた。WCAG 2.2.2)のあいだは今の位置で凍らせる。解けたらその位置から続ける(待ち無し)。
  // - moving(指が触れている・スクロールや寄せのアニメーション中)のあいだは進行を 0 に捨てて待つ。止まって揃った瞬間に、待ち時間なしで 0 から数え直す(#292。どの経路で切り替わっても同じ)。
  // - held(展開・パネル・検索・フォーカス・hover・タブ非表示)のあいだは進めない(表示は保留時の進行のまま)。held が解けたら resumeDelay 待って 0 から数え直す
  //   (閉じた直後・離れた直後に画面が勝手に動かないための余裕。resumeDelay=AUTO_RESUME_MS の用途はここだけ)。
  // - restart() は進行を捨てて待ち無しで 0 から数え直す(タブ復帰)。
  // - 1 フレームで進める時間は 100ms まで。前のフレームから gap(既定 1000ms)を超えて空いたとき(タブ非表示・画面ロック・ループ停止の後)は、
  //   restart と同じく待ち無しで 0 から数え直す(ブラウザは非表示中 rAF を止めるので held=true の tick が来ない。止まった状態から戻ったら即再開)。
  // 戻り値 { progress: 0..1, advance: 次へ進む合図, state: 'off'|'paused'|'moving'|'held'|'quiet'|'running' }
  function makeAutoAdvance({ interval, resumeDelay, gap = 1000 }) {
    let elapsed = 0, last = null, quietUntil = 0, wasHeld = false;
    return {
      restart() { elapsed = 0; quietUntil = 0; wasHeld = false; },
      reset() { elapsed = 0; },
      tick(now, { paused = false, held, moving, atEnd }) {
        const raw = last === null ? 0 : now - last, dt = Math.min(100, Math.max(0, raw)); last = now;
        if (raw > gap) { quietUntil = 0; elapsed = 0; wasHeld = false; }
        if (atEnd) { elapsed = 0; wasHeld = false; return { progress: 0, advance: false, state: 'off' }; }
        if (paused) return { progress: elapsed / interval, advance: false, state: 'paused' };
        if (moving) { elapsed = 0; return { progress: 0, advance: false, state: 'moving' }; }
        if (held) { wasHeld = true; return { progress: elapsed / interval, advance: false, state: 'held' }; }
        if (wasHeld) { wasHeld = false; quietUntil = now + resumeDelay; elapsed = 0; }
        if (now < quietUntil) return { progress: 0, advance: false, state: 'quiet' };
        elapsed += dt;
        if (elapsed >= interval) { elapsed = 0; return { progress: 1, advance: true, state: 'running' }; }
        return { progress: elapsed / interval, advance: false, state: 'running' };
      },
    };
  }

  // 縦フィードの窓(#278)。現在のカード c の前後だけ中身を描き、離れたカードは空の枠(高さ固定)に戻してノード数を抑える。
  // 描く範囲は [c-behind, c+ahead]、捨てる範囲はそこから margin 離れたところ(境目で描く・捨てるを繰り返さない)。範囲は 0..total-1 に収める。
  function windowRange(c, total, { behind = 2, ahead = 3, margin = 3 } = {}) {
    const lo = Math.max(0, c - behind), hi = Math.min(total - 1, c + ahead);
    return { lo, hi, dropBelow: c - behind - margin, dropAbove: c + ahead + margin };
  }

  // 指を離したときの行き先(#278)。startIdx=触り始めのカード、pos=離した瞬間の scrollTop(px)、h=カードの高さ、v=離す直前の速度(px/ms、下へ進む向きが正)。
  // 速い flick(|v| >= flickV かつ動かした量が minMove 以上)は触り始めから 1 枚だけ。そうでなければ位置で近い方(半分を越えれば次)。どちらも触り始めから ±1 枚までで、2 枚以上は飛ばさない。
  function settleTarget({ startIdx, pos, h, v, count, flickV = 0.3, minMove = 12 }) {
    if (!(h > 0) || !(count > 0)) return 0;
    pos = Math.max(0, Math.min((count - 1) * h, pos)); // 端のゴムバンドで範囲外にいても、先頭〜末尾の中へ丸める
    const moved = pos - startIdx * h; let d;
    if (Math.abs(v) >= flickV && Math.abs(moved) >= minMove) d = v > 0 ? 1 : -1;
    else d = Math.max(-1, Math.min(1, Math.round(pos / h) - startIdx));
    return Math.max(0, Math.min(count - 1, startIdx + d));
  }

  // 触った点列 [{t(ms), y(px)}] から離す直前の速度(px/ms。指が上へ動く=下へ進む向きが正)。終点が離す時刻 end より span ms 以上古ければ止まっていたとして 0
  function releaseVelocity(samples, end, span = 100) {
    if (!samples || samples.length < 2) return 0;
    const last = samples[samples.length - 1]; if (end - last.t > span) return 0;
    let first = last; for (let i = samples.length - 2; i >= 0 && last.t - samples[i].t <= span; i--) first = samples[i];
    const dt = last.t - first.t; return dt > 0 ? (first.y - last.y) / dt : 0;
  }

  // 猫コメントの吹き出し(#307)。API の comments([{cat, ja, en}]。src/sites.js の shape が猫の固定順に並べたもの)を
  // 表示用の並びに直す。猫の順は固定(白猫 shiro → 黒猫 kuro → よもぎ猫 yomogi)。知らない猫・本文が無い猫・重複は落とす
  // (材料が無い猫は吹き出しを出さない。サイト全体で 1 件も無ければ空 = 吹き出し欄ごと出さない)。
  // 左右は出す順に交互(左・右・左。#307 の「左右に振る」)。本文は表示言語の文があればそれ、無ければ日本語で lang='ja' を返す
  // (説明文の倒し方と同じ。日本語表示では lang は null)。
  const BUBBLE_CATS = ['shiro', 'kuro', 'yomogi'];
  function bubblesOf(site, language) {
    const rows = site && Array.isArray(site.comments) ? site.comments : [];
    const byCat = new Map();
    for (const r of rows) {
      if (!r || !BUBBLE_CATS.includes(r.cat) || byCat.has(r.cat)) continue;
      const ja = typeof r.ja === 'string' ? r.ja.trim() : '', en = typeof r.en === 'string' ? r.en.trim() : '';
      const useEn = language === 'en' && !!en, text = useEn ? en : ja;
      if (!text) continue;
      byCat.set(r.cat, { cat: r.cat, text, lang: useEn || language !== 'en' ? null : 'ja' });
    }
    return BUBBLE_CATS.filter(c => byCat.has(c)).map((c, i) => ({ ...byCat.get(c), side: i % 2 ? 'right' : 'left' }));
  }
  // 吹き出しの出現リズム(#307: かなり早くパラパラと、ぽんぽんぽんの等間隔)。i 番目(0 始まり)の遅れ ms。自動送り(12 秒)の計時は変えない
  const BUBBLE_STEP_MS = 170;
  const bubbleDelayMs = i => Math.max(0, Math.floor(Number(i) || 0)) * BUBBLE_STEP_MS;

  // 寄せるアニメーションの時間(ms): 近いほど短く、1 枚分でも 150〜300ms に収める。ease-out(三次)
  const settleMs = (dist, h) => Math.round(150 + 150 * Math.min(1, Math.abs(dist) / (h || 1)));
  const easeOutCubic = x => 1 - Math.pow(1 - Math.max(0, Math.min(1, x)), 3);

  // ---- サーフィン猫の波(#353): 基本形は「波単体」ではなく表示範囲全体の直角三角形 ----
  // 表示範囲はサーフィン SVG 全体(幅 SURF_W・高さ 28)で、水面は常に左端でその左下隅に
  // 接し(水深 0)、右端で全体の高さの約半分(水深 14 = SURF_H)の Y 位置に来る。基本水面は
  // その 2 点を結ぶ 1 本の右上がり斜面(勾配 14/40 ≒ 19.3°、kako の言う「常に20度くらい」)
  // で、60px 周期タイルでは作らず列ごとに生成する(幅が変われば SURF_W を変えるだけで
  // 追従する)。上に小さなうねり(±1 行)が乗り、位相とともに左へ流れるが、包絡で両端へ
  // 行くほど弱めるので三角形はどの位相でも崩れない。
  const SURF_W = 40, SURF_TOP = 14, SURF_BOT = 28, SURF_H = SURF_BOT - SURF_TOP, SURF_PERIOD = 60;
  // 基本水深(行数): 列の中心で斜面を評価して丸める。左端 0 → 右端 SURF_H、全幅で単調
  const surfBaseDepth = x => Math.round(SURF_H * (x + 0.5) / SURF_W);
  // うねり: 周期 SURF_PERIOD の正弦を ±1 行に量子化。山の中心は s=50(ボード中心 x=20 の
  // 下を位相 30 = 周期の 50% で通過する。しっぽの反応と bob の持ち上げはこの位相に合わせる)
  const surfUnd = s => { s = ((s % SURF_PERIOD) + SURF_PERIOD) % SURF_PERIOD; return Math.max(-1, Math.min(1, Math.round(Math.sin(2 * Math.PI * (s - 35) / SURF_PERIOD)))); };
  // 包絡: 両端 8 列で 0→1 に漸増・漸減させ、端ではうねりを消す(左端の水深 0 と右端の
  // 約半分を全位相で保つため)
  const surfEnv = x => Math.min(1, x / 8, (SURF_W - x) / 8);
  // 高い波(#397): 通常のうねり(±1 行)を超える盛り上がり。強さ swell(0〜1)で最大
  // SURF_BIG_MAX 行(基本水深比。通常波比ではうねりの谷の列で最大 +7 行になる)を、
  // 猫の下(左寄り中央 x≒16)で最大・両端で 0 になる鐘形の包絡
  // (sin^2、右端 8 列は 0)で足す。中心を右へ寄せると基本斜面が高いぶん水面が天井
  // (水深 SURF_H)に張り付いて台形になるため、盛り上がりは猫の下に置く。両端で
  // 足し分が 0 になるので、左端=下隅(水深 0)・右端=約半分(水深 SURF_H)の三角形の
  // 基本形は swell 中も崩れない。足し分は非負なので濡れた列が乾くこともない。
  const SURF_BIG_MAX = 6;
  const surfBigEnv = x => { const t = (x + 0.5) / (SURF_W - 8); if (t >= 1) return 0; const s = Math.sin(Math.PI * t); return s * s; };
  // 高い波の時間包絡(#397): 持続 SURF_BIG_MS、経過割合 t(0〜1)に対する強さ swell。
  // 立ち上がり 25%・山の維持 30%・引き 45%、境界は smoothstep でなめらかにする。
  // t が [0,1] の外では 0(開始前・終了後は通常波)。発動の契機と開始時刻の保持は
  // feed.js 側の責務で、ここは純粋な割合→強さの対応だけを持つ(実測テストのため)
  const SURF_BIG_MS = 1900;
  const surfSwell = t => {
    if (!(t > 0) || t >= 1) return 0;
    const smooth = u => u * u * (3 - 2 * u);
    if (t < 0.25) return smooth(t / 0.25);
    if (t < 0.55) return 1;
    return 1 - smooth((t - 0.55) / 0.45);
  };
  // 位相 p での列 x の水深。うねりの谷が来ても、濡れている列(基本水深 >= 1)は乾かさない
  // (水深 0 の穴が斜面の途中に開いて三角形が崩れるのを防ぐ)。swell 省略時(0)は従来どおり
  const surfDepth = (x, p, swell = 0) => {
    const b = surfBaseDepth(x);
    const base = Math.max(b >= 1 ? 1 : 0, Math.min(SURF_H, b + Math.round(surfUnd(x + p) * surfEnv(x))));
    if (!(swell > 0)) return base;
    const big = Math.round(SURF_BIG_MAX * Math.min(1, swell) * surfBigEnv(x));
    return Math.max(base, Math.min(SURF_H, b + big));
  };
  // 行ごとに連続する列をまとめて path 化する(従来のタイルと同じ M…h…v… の 1px セル記法)
  const surfRunsD = cells => {
    const rows = new Map();
    for (const [x, y] of cells) { if (!rows.has(y)) rows.set(y, []); rows.get(y).push(x); }
    let d = '';
    for (const y of [...rows.keys()].sort((a, b) => a - b)) {
      const xs = rows.get(y).sort((a, b) => a - b);
      for (let i = 0; i < xs.length;) { let j = i; while (j + 1 < xs.length && xs[j + 1] === xs[j] + 1) j++; d += `M${xs[i]} ${y}h${xs[j] - xs[i] + 1}v1H${xs[i]}z`; i = j + 1; }
    }
    return d;
  };
  // 位相 p の波(本体 #7fd6e6 と泡 #dff7ff の path の d)。泡は流れに乗る孤立した 1×1:
  // 表面ドットは (x+p)%13==4 の列の水面セル、面下ドットは (x+p)%11==7 で水深 4 以上の
  // 列の水面+2 行。斜め隣接も含め、泡同士が接しないよう貪欲に間引く(しぶきの雫形と
  // 見分けるための約束 #351)
  function surfWave(phase, swell = 0) {
    const p = ((phase % SURF_PERIOD) + SURF_PERIOD) % SURF_PERIOD, body = [], surf = [], sub = [];
    for (let x = 0; x < SURF_W; x++) {
      const d = surfDepth(x, p, swell); if (!d) continue;
      for (let y = SURF_BOT - d; y < SURF_BOT; y++) body.push([x, y]);
      if ((x + p) % 13 === 4) surf.push([x, SURF_BOT - d]);
      if ((x + p) % 11 === 7 && d >= 4) sub.push([x, SURF_BOT - d + 2]);
    }
    const foam = [];
    for (const c of [...surf, ...sub]) if (!foam.some(a => Math.max(Math.abs(a[0] - c[0]), Math.abs(a[1] - c[1])) < 2)) foam.push(c);
    return { body: surfRunsD(body), foam: surfRunsD(foam) };
  }

  g.MiseFeedLib = { windowRange, settleTarget, releaseVelocity, settleMs, easeOutCubic, makeAutoAdvance, panGeometry, fmtCount, navPosition, isPending, safeHttpUrl, thumbOf, hash32, rngOf, updatedOf, order, inScope, covers, validSeenKey, cleanSeen, parseSeenImport, SEEN_MAX_BYTES, SURF_W, SURF_TOP, SURF_BOT, SURF_H, SURF_PERIOD, SURF_BIG_MAX, SURF_BIG_MS, surfBigEnv, surfSwell, surfBaseDepth, surfUnd, surfDepth, surfWave, bubblesOf, bubbleDelayMs, BUBBLE_STEP_MS };
})(globalThis);
