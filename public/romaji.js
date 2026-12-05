// ローマ字検索（#9）: 検索語のローマ字をブラウザ側でカタカナに変換し、既存のサーバー検索へ渡す（Migemo の変換辞書をブラウザに持つ方式）。
// Worker 側には何も足さない。変換はこのファイルの音節表だけで行う純関数（DOM・通信に触れない。site-name.js と同じ流儀で globalThis に置く）。
// 設計の正本は docs/design/ui.md の検索の項と docs/decisions.md（2026-12-05、#9）。
// - 辞書は「語 → 読み」の単語辞書ではなく音節表（約 120 項目・数 KB）だけなので、遅延読み込みはせず defer で通常読み込みにする。
// - 変換先はカタカナ: サーバー側の正規化（normalizeSearch）がひらがなをカタカナへ寄せるので、search_text の形とそのまま一致する。
// - 長音は伸ばさない（ou → オウ、ei → エイ）: search_text のかな表記（とうきょう → トウキョウ）に合わせ、音節どおりの並びにする。
(g => {
  // 音節表（ローマ字 → カタカナ）。ヘボン式を基本に、訓令式などの主な揺れ（si/ti/tu/hu/zi/di/du・sya/tya/zya/jya 系）も受ける。
  // ここに無い並び（th・l で始まる音節、x/l + 母音の小書きかな等）は変換の対象外（変換できない語として扱う）。
  const SYLLABLES = {
    a: 'ア', i: 'イ', u: 'ウ', e: 'エ', o: 'オ',
    ka: 'カ', ki: 'キ', ku: 'ク', ke: 'ケ', ko: 'コ',
    sa: 'サ', shi: 'シ', si: 'シ', su: 'ス', se: 'セ', so: 'ソ',
    ta: 'タ', chi: 'チ', ti: 'チ', tsu: 'ツ', tu: 'ツ', te: 'テ', to: 'ト',
    na: 'ナ', ni: 'ニ', nu: 'ヌ', ne: 'ネ', no: 'ノ',
    ha: 'ハ', hi: 'ヒ', fu: 'フ', hu: 'フ', he: 'ヘ', ho: 'ホ',
    ma: 'マ', mi: 'ミ', mu: 'ム', me: 'メ', mo: 'モ',
    ya: 'ヤ', yu: 'ユ', yo: 'ヨ',
    ra: 'ラ', ri: 'リ', ru: 'ル', re: 'レ', ro: 'ロ',
    wa: 'ワ', wi: 'ウィ', we: 'ウェ', wo: 'ヲ',
    ga: 'ガ', gi: 'ギ', gu: 'グ', ge: 'ゲ', go: 'ゴ',
    za: 'ザ', ji: 'ジ', zi: 'ジ', zu: 'ズ', ze: 'ゼ', zo: 'ゾ',
    da: 'ダ', di: 'ヂ', du: 'ヅ', de: 'デ', do: 'ド',
    ba: 'バ', bi: 'ビ', bu: 'ブ', be: 'ベ', bo: 'ボ',
    pa: 'パ', pi: 'ピ', pu: 'プ', pe: 'ペ', po: 'ポ',
    va: 'ヴァ', vi: 'ヴィ', vu: 'ヴ', ve: 'ヴェ', vo: 'ヴォ',
    fa: 'ファ', fi: 'フィ', fe: 'フェ', fo: 'フォ',
    kya: 'キャ', kyu: 'キュ', kyo: 'キョ',
    sha: 'シャ', shu: 'シュ', sho: 'ショ', sya: 'シャ', syu: 'シュ', syo: 'ショ',
    cha: 'チャ', chu: 'チュ', cho: 'チョ', tya: 'チャ', tyu: 'チュ', tyo: 'チョ', che: 'チェ',
    nya: 'ニャ', nyi: 'ニィ', nyu: 'ニュ', nye: 'ニェ', nyo: 'ニョ',
    hya: 'ヒャ', hyu: 'ヒュ', hyo: 'ヒョ',
    mya: 'ミャ', myu: 'ミュ', myo: 'ミョ',
    rya: 'リャ', ryu: 'リュ', ryo: 'リョ',
    gya: 'ギャ', gyu: 'ギュ', gyo: 'ギョ',
    ja: 'ジャ', ju: 'ジュ', jo: 'ジョ', jya: 'ジャ', jyu: 'ジュ', jyo: 'ジョ', zya: 'ジャ', zyu: 'ジュ', zyo: 'ジョ', je: 'ジェ',
    bya: 'ビャ', byu: 'ビュ', byo: 'ビョ',
    pya: 'ピャ', pyu: 'ピュ', pyo: 'ピョ',
    she: 'シェ',
  };
  // 位置 i から始まる最長の音節。[長さ, カタカナ] か null。
  const matchAt = (s, i) => {
    for (const len of [3, 2, 1]) {
      const kana = SYLLABLES[s.slice(i, i + len)];
      if (kana) return [len, kana];
    }
    return null;
  };
  // 1 語をカタカナにする。変換できない（英字と ' 以外を含む・音節表で最後まで割れない）ときは null。
  // 大文字は小文字にしてから変換する（サーバー側も小文字化するので、渡す語の形は同じになる）。
  const toKatakana = raw => {
    const s = String(raw ?? '').toLowerCase();
    if (!/^[a-z']+$/.test(s)) return null;
    let out = '', i = 0;
    while (i < s.length) {
      const c = s[i];
      // 促音: tch（matcha のような並び）と、音節の頭になる子音の重なり（gakkou・zasshi 等）は ッ。
      // 重なりの後ろで音節が始まらない並び（hello の ll 等）は促音にせず、変換できないものとして落とす。
      if (c === 't' && s.startsWith('tch', i) && matchAt(s, i + 1)) { out += 'ッ'; i += 1; continue; }
      if (!'aiueonm'.includes(c) && s[i + 1] === c && matchAt(s, i + 1)) { out += 'ッ'; i += 1; continue; }
      const m = matchAt(s, i);
      if (m) { out += m[1]; i += m[0]; continue; }
      // 撥音: n は後ろが母音・y のときは音節の一部（上の表で引ける）で、それ以外（語末・子音の前・n' の形）は ン。
      if (c === 'n') { out += 'ン'; i += s[i + 1] === "'" ? 2 : 1; continue; }
      // 撥音: m は後ろが b/p/m のときだけ ン（shimbun・gamma のような表記）。ma/mi… の音節は上の表が優先。
      if (c === 'm' && 'bpm'.includes(s[i + 1] ?? '')) { out += 'ン'; i += 1; continue; }
      return null;
    }
    return out;
  };
  // 検索語全体の変換: 空白区切りの語ごとに、変換できる語だけカタカナに置き換える（できない語はそのまま残す）。
  // 除外検索（#349）の先頭の `-`（全角 `－` はサーバー側の NFKC で `-` になるので同じ記号）は記号として保持し、残りだけ変換する。
  // 1 語も変換できなければ入力をそのまま返す（ローマ字でない検索は従来と 1 バイトも変えない）。
  const expandQuery = raw => {
    const s = String(raw ?? '');
    const tokens = s.trim().split(/\s+/u).filter(Boolean);
    if (!tokens.length) return s;
    let changed = false;
    const out = tokens.map(t => {
      const minus = t.startsWith('-') || t.startsWith('－');
      const body = minus ? t.slice(1) : t;
      if (!body) return t;
      const kana = toKatakana(body);
      if (kana === null) return t;
      changed = true;
      return (minus ? '-' : '') + kana;
    });
    return changed ? out.join(' ') : s;
  };
  g.MiseRomaji = { toKatakana, expandQuery };
})(globalThis);
