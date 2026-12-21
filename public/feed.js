// 新着とカテゴリ別の縦フィード。 `?view=feed` のときだけ index.html が読み込む。
(() => {
  // ---- 調整できる定数（触って決める） -------------------------------------------------
  const WIN_BEHIND = 2, WIN_AHEAD = 3, WIN_MARGIN = 3; // 縦フィードの窓(#278): 現在の前 2 枚〜後 3 枚を描き、そこから 3 枚以上離れたら捨てる(描画済みはおよそ 12 枚まで)
  const FRESH_BOOST = 1.5;       // 更新が新しいサイトの出やすさの上乗せ。0=完全ランダム、大きいほど新しい順に近づく
  const FRESH_HALF_LIFE_DAYS = 60; // 更新から何日で優遇が半分になるか
  const GLOBE_DEBOUNCE_MS = 280;   // 速くスクロールしている間は地球を動かさない
  const IN_VIEW_THRESHOLD = 0.6;   // カードがどれだけ見えたら「いまのカード」とみなすか(「見た」の判定にも使う)
  const AUTO_ADVANCE_MS = 12000;   // 自動送り(#199): 1 枚を見せる時間
  const AUTO_TAP_PX = 24;          // 下端のこの高さのタップで自動送りを一時停止/再開する(バー自体はポインタを受けない)
  const AUTO_RESUME_MS = 4000;     // 展開・パネル・検索・フォーカス・hover が解けてから数え直しを始めるまでの待ち(閉じた直後に勝手に動かさない)。カードの切り替わり直後・タブ復帰・一時停止の解除では待たない(#292)
  const MAX_SITES = 500;         // 1 回の範囲選択で読み込むサイト数の上限(100 件ずつ取得 = 最大 5 リクエスト)
  const MILESTONES = [10, 50, 100, 300, 1000]; // 節目
  const SCROLL_IDLE_MS = 100;      // 位置がこれだけ動かなければ止まったとみなす(scrollend の保険)
  const SEEN_KEY = 'mise:seen-v1'; // 端末内保存(localStorage)。{v:1, sites:{サイトID: 初めて見た日時ISO}}
  // -------------------------------------------------------------------------------------

  const L = window.MiseFeedLib;
  // feed-lib.js の読み込みに失敗した（404・構文エラー等）ときは、feed-mode が本文を隠したまま空画面にしないよう、その場で通常表示に戻す（#160 nit 1。
  // index.html のフックの onerror はネットワーク失敗しか拾えず、10 秒タイマーまでは真っ白になるため、ここでも落とす）
  if (!L) { document.documentElement.classList.remove('feed-mode'); return; }
  const $ = (s, r = document) => r.querySelector(s);
  const storage = { get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch (_) {} },
    sget(k) { try { return sessionStorage.getItem(k); } catch (_) { return null; } }, sset(k, v) { try { sessionStorage.setItem(k, v); } catch (_) {} } };
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  // 高い波(#397)の発動状態: カードが切り替わるたび(surfHopRig)に開始時刻を記録し、
  // surfCounter の ticker が経過時間から強さ swell(0〜1)を読む。盛り上がりの形は
  // feed-lib の surfWave(phase, swell)が正本。持続は SURF_BIG_MS で、立ち上がり
  // 25%・山の維持 30%・引き 45% のなめらかな包絡にする
  const SURF_BIG_MS = 1900;
  let surfBigStart = -1;
  const surfSwellAt = now => {
    if (surfBigStart < 0) return 0;
    const t = (now - surfBigStart) / SURF_BIG_MS;
    if (t >= 1) { surfBigStart = -1; return 0; }
    const smooth = u => u * u * (3 - 2 * u);
    if (t < 0.25) return smooth(t / 0.25);
    if (t < 0.55) return 1;
    return 1 - smooth((t - 0.55) / 0.45);
  };
  const landLow = matchMedia('(orientation: landscape) and (max-height: 500px)'); // 横向き・低丈(#260。feed.css の同条件と揃える)
  // 長文欄(.f-long)のフォーカス可否: 展開時はいつも可。折りたたみ時は、横向き・低丈で枠内スクロールになる間だけ可にする
  // (縦向きの折りたたみ時は行クランプでスクロールできないため、従来どおり -1)
  const longTabIndex = on => (on || landLow.matches) ? 0 : -1;
  const words = {
    ja: { searchLabel: 'サイトを検索', clearSearch: '検索語を消去', moreInList: '続きは箇条書きで見る', seen: '見たサイト', seenTitle: n => `見たサイト: ${n}件(タップで詳細)`, seenClose: '閉じる', untilNext: n => `次の節目まであと ${n}件`, topMilestone: 'すべての節目に到達', byMonth: '月ごと', byCountry: '国別', byCat: 'カテゴリ別', exportJson: 'JSONを書き出す', importJson: 'JSONを読み込む', importOk: n => `${n}件を取り込みました`, importBad: '読み込めませんでした', seenNote: 'この端末だけに保存されています。', noCountry: '国不明',
      directoryTitle: '箇条書きに戻る', autoPause: '自動送りを一時停止', autoPauseTitle: p => p ? '自動送りは一時停止中(押すと再開)' : '押すと自動送りを一時停止', noteFail: '一部の読み込みに失敗しました。', open: 'サイトを開く', openNew: '新しいタブで開く', more: 'もっと見る', less: '閉じる', next: '次へ', prev: '前へ', position: (c, n) => `${n}件中 ${c}件目`, checked: '最終チェック', belongs: 'カテゴリ', uncategorized: '未分類', cat_shiro: '白猫', cat_kuro: '黒猫', cat_yomogi: 'よもぎ猫', end: n => `ここまでです（${n}件）。`, top: '最初に戻る', reshuffle: '並びを変えてもう一度', empty: '条件に合うサイトはありません。', error: 'データを取得できませんでした。再読み込みしてください。', loading: '読み込み中', feedLabel: 'サイトのフィード', hint: 'j / k または ↑ ↓ で移動', fallback: '' },
    en: { searchLabel: 'Search sites', clearSearch: 'Clear search', moreInList: 'See more in list view', seen: 'Sites seen', seenTitle: n => `Sites seen: ${n} (tap for details)`, seenClose: 'Close', untilNext: n => `${n} to the next milestone`, topMilestone: 'All milestones reached', byMonth: 'By month', byCountry: 'By country', byCat: 'By category', exportJson: 'Export JSON', importJson: 'Import JSON', importOk: n => `Imported ${n}`, importBad: 'Could not read that file', seenNote: 'Stored on this device only.', noCountry: 'Unknown',
      directoryTitle: 'Back to list view', autoPause: 'Pause auto-advance', autoPauseTitle: p => p ? 'Auto-advance paused (press to resume)' : 'Press to pause auto-advance', noteFail: 'Some sites could not be loaded.', open: 'Open site', openNew: 'Open in new tab', more: 'Read more', less: 'Close', next: 'Next', prev: 'Previous', position: (c, n) => `${c} of ${n}`, checked: 'Last checked', belongs: 'Categories', uncategorized: 'Uncategorized', cat_shiro: 'Shiro', cat_kuro: 'Kuro', cat_yomogi: 'Yomogi', end: n => `End of this feed (${n} sites).`, top: 'Back to the first', reshuffle: 'Reshuffle and go again', empty: 'No sites match.', error: 'Could not load data. Please reload.', loading: 'Loading', feedLabel: 'Site feed', hint: 'j / k or ↑ ↓ to move', fallback: ' (Japanese)' }
  };
  // 通常ページ(app.js)と同じ決め方: 保存値、無ければブラウザの言語
  const savedLang = storage.get('mise:language');
  const language = savedLang === 'ja' || savedLang === 'en' ? savedLang : (((navigator.languages && navigator.languages[0]) || navigator.language || '').toLowerCase().indexOf('ja') === 0 ? 'ja' : 'en');
  const newTab = storage.get('mise:external-new-tab') === 'true';
  const t = k => words[language][k];
  // サイト名: 画面の言語の名前があればそれ、無ければ言語共通の name(#167)。正本は共有の public/site-name.js で、読み込み失敗でも名前は出すため同じ規則を保険に残す
  const siteName = s => globalThis.MiseSiteName ? globalThis.MiseSiteName(s, language) : (language === 'ja' ? s.name_ja : s.name_en) || s.name;
  // 表示名(#267): 可視テキスト(.f-name 見出し)だけ site-name.js で短縮する(正式名 siteName は aria-label・title 用にフルで保つ)。共有が無ければ短縮せず正式名を出す
  const siteDisplayName = s => globalThis.MiseSiteDisplayName ? globalThis.MiseSiteDisplayName(s, language) : siteName(s);
  // 件数の桁区切り(表示言語に合わせる)。「SEEN 000128」のような固定桁の意匠には使わない
  const fmt = n => L.fmtCount(n, language);

  // ---- 決定論の乱数（シード = セッションごと。?seed= で再現） ----
  const { hash32 } = L;

  const params = new URLSearchParams(location.search);
  let seed = params.get('seed') || storage.sget('mise:feed-seed') || Math.random().toString(36).slice(2, 8);
  storage.sset('mise:feed-seed', seed);
  const requestedPath = params.getAll('category');
  const categoryRequested = requestedPath.length > 0 || !!params.get('cat'); // カテゴリ指定の有無は旧 ?cat= リンクも含める（resolveCategoryPath が ?cat= を拾うのと揃える。#398 レビュー）
  const filterQuery = params.get('q') || '';
  // ローマ字検索（#9）: フィードの ?q= も一覧（app.js）と同じ変換を通して結果を揃える。読み込みフック（index.html）が romaji.js を feed.js より先に読むので MiseRomaji は必ずある（保険に、無いときは入力のまま）。
  const convertedQuery = globalThis.MiseRomaji ? globalThis.MiseRomaji.expandQuery(filterQuery) : filterQuery;
  const filterTags = params.getAll('tag');
  const filtered = !!filterQuery.trim() || filterTags.length > 0;
  const sort = params.get('sort') === 'new' ? 'new' : 'mix'; // 旧 ?cat= リンクの並び
  let scope, startPage, path = [], categories = [], all = [], list = [], current = 0, cards = [], loadFailed = false, hasMore = false, loadedCount = 0;
  let serverMixed = false; // おまかせ(mix) をサーバー側抽選(/api/feed-mix)で読んだとき true。このとき並びはサーバーが決めた順のまま（クライアントで混ぜ直さない。#160 nit 2）
  let reloadMix = null; // start() が入れる「seed を変えてサーバーから読み直す」処理（終了カードの「並びを変えてもう一度」用）

  // 「見た」の滞在タイマー。一覧を作り直すとき clearAll() で古いタイマーを止める(止めないと見ていないサイトを数える)
  let root, scroller, bar, observer, globeTimer = 0, lastPlace = '', seenTrigger;

  // ---- データ整形 ----
  // 親参照が循環しているデータでも無限ループしないよう、訪問済みの id で打ち切る（#327。app.js の categoryPath と同じ方式）。
  // 1 回の反復で未訪問のカテゴリを 1 つ消費するので、深さ上限なしでもカテゴリ総数以下の反復で必ず終わる。
  // 循環時の rootCat は、再訪問されようとしているノードそのもの——すなわち循環の入口（外から入った場合）／開始ノード自身（循環内から始めた場合）を根として返す。
  function rootCat(id) { let n = categories.find(c => c.id === id); const seen = new Set(); while (n && n.parent_id && !seen.has(n.id)) { seen.add(n.id); n = categories.find(c => c.id === n.parent_id); } return n || null; }
  // 一覧(app.js)の categoryPath と同じ: 祖先を辿って階層の id 配列(根→自身)を返す。循環時は辿れたところまで（重複なし）を返す（#327）
  function categoryPath(id) { const path = []; const seen = new Set(); let n = categories.find(c => c.id === id); while (n && !seen.has(n.id)) { seen.add(n.id); path.unshift(n.id); n = categories.find(c => c.id === n.parent_id); } return path; }
  // カテゴリ名: 画面の言語の名前が空(空白のみ含む)なら他言語の名前で代替する(#328。サイト名 #167 と同型。カテゴリには言語共通名が無いので、両方空なら空文字になる=呼び出し側が空リンクにしないよう扱う)
  const catName = c => [c[language === 'ja' ? 'name_ja' : 'name_en'], c[language === 'ja' ? 'name_en' : 'name_ja']].find(v => v && v.trim()) || '';
  // /api/sites は 1 サイト 1 行（category_ids を持つ）。同じ id が複数ページに跨っても 1 件にまとめる
  function build(rows) {
    const map = new Map();
    for (const r of rows) {
      if (map.has(r.id)) continue;
      const roots = new Set();
      for (const id of Array.isArray(r.category_ids) ? r.category_ids : []) { const rc = rootCat(id); if (rc) roots.add(rc.id); }
      map.set(r.id, { ...r, roots });
    }
    return [...map.values()];
  }
  function resolveCategoryPath() {
    const parts = requestedPath.length ? requestedPath : (params.get('cat') ? [params.get('cat')] : []);
    let parent = null;
    const resolved = [];
    for (const part of parts) {
      const folder = categories.find(c => c.parent_id === parent && (c.id === part || c.name_ja === part));
      if (!folder) return [];
      parent = folder.id;
      resolved.push(parent);
    }
    return resolved;
  }
  function visible() {
    if (serverMixed) return all.filter(s => !path.length || (path.length === 1 && path[0] === globalThis.MiseFeedEntry.RECENT_CATEGORY) || s.roots.has(path[0])); // サーバー側抽選の順を保つ（カテゴリの根での絞りだけクライアントで行う。サーバーは末端フォルダで絞っているので結果は同じ）。ただし新着(recent)は仮想フォルダで実カテゴリの根(roots)には現れないため、ここで絞ると全件落ちる。新着の条件はサーバーが既に適用しているので、再絞り込みしない（免除は新着単独のパスちょうどのときだけ。新着の下位パスはあり得ない）
    if (categoryRequested || filtered) return all; // 絞り込み時は箇条書きと同じ順序（旧 ?cat= でも API 側で絞り済みなので、recent が roots で全件落ちる通常経路へ落とさない）
    return L.order(all, { sort, seed, now: Date.now(), boost: FRESH_BOOST, halfLifeDays: FRESH_HALF_LIFE_DAYS }).filter(s => !path.length || s.roots.has(path[0]));
  }

  // 第三者へアクセスしないよう、同一オリジンの絶対パスだけ許す(//host と /\host は不可。feed-lib.js)
  const thumbOf = s => L.thumbOf(s.thumb_url, location.origin);

  // ---- 場所（国旗 + 区画名） ----
  function regionInfo(s) {
    const c = s.region_code;
    return window.MISE_REGIONS && /^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(c || '') && c.slice(0, 2) === s.country_code ? window.MISE_REGIONS[c] || null : null;
  }
  // 一覧(app.js countryFlag)と同じ規則: 国名テキストは出さず「国旗 + 区画名(分かるときだけ)」。旗が無いコードは国コードのバッジ（MiseCountry）。
  function place(s) {
    const info = window.MISE_COUNTRIES && /^[A-Z]{2}$/.test(s.country_code || '') ? (window.MISE_COUNTRIES[s.country_code] ?? { ja: s.country_code, en: s.country_code }) : null; // 旗の無いコードは国コードのバッジ（MiseCountry）
    if (!info) return null;
    const region = regionInfo(s), wrap = document.createElement('p'); wrap.className = 'f-place';
    const label = region ? `${info.ja} ${region.ja} / ${info.en} ${region.en}` : `${info.ja} / ${info.en}`;
    wrap.setAttribute('role', 'img'); wrap.setAttribute('aria-label', label); wrap.title = label; wrap.dataset.country = s.country_code;
    if (region) wrap.dataset.region = s.region_code;
    wrap.append(MiseCountry.el(s.country_code, { className: '', width: 18, height: 14, lazy: true }));
    if (region) { const name = document.createElement('span'); name.className = 'f-region'; name.textContent = region[language]; wrap.append(name); }
    return wrap;
  }

  // 一覧の tagUrl と同じ宛先(範囲のパス + ?tag=)。通常一覧のタグ検索へ移る
  const tagHref = key => { const u = new URL(globalThis.MiseFeedEntry.directoryHref(scope, []), location.origin); u.searchParams.append('tag', key); return u.pathname + u.search; };

  // ---- カード ----
  function configureLink(a) { if (newTab) { a.target = '_blank'; a.rel = 'noopener noreferrer'; } else { a.removeAttribute('target'); a.removeAttribute('rel'); } }
  // ---- モック専用のダミー長文（200〜400字）。本番データには入れない。long_description_ja/en があればそちらを使う ----
  const MOCK_LONG = {
    ja: [
      'これはモック用のダミー文です。ここに入るのは、サイトの作者自身が書いた長めの紹介を想定した文章です。何のために作ったのか、どんな人に見てほしいのか、更新はどのくらいの頻度か、といった背景を、検索結果の一行説明では書ききれない分だけゆっくり書きます。読みやすさを確かめるため、あえて少し長くしてあります。行間、文字の大きさ、背景のぼかしと暗さが、写真の明るい部分に重なっても読めるかを見てください。タップすると全文が開き、もう一度タップすると閉じます。長いときはこの枠の中だけが縦にスクロールします。',
      'モック用のダミー文その二です。個人で十年以上続けている小さなサイトの紹介を想定しています。はじめは自分のためのメモ帳でしたが、読んでくれる人が少しずつ増え、いまは季節ごとの記録と、道具や手順の覚え書きが中心になりました。派手な仕掛けはありませんが、古い記事も直しながら残しています。本番のデータではありません。表示の確認のためだけに、同じ話題を言い換えながら字数を稼いでいます。折りたたみ時は数行だけ見え、続きは「もっと見る」から読めます。',
      'ダミーの長文、三つ目。これは短めのパターンで、二百字ほどです。作者の一言と、サイトの見どころを数行にまとめた、という体の文章を入れておきます。見どころは三つ。ひとつめは手書きの図、ふたつめは年表、みっつめは読者からの訂正をそのまま載せる欄です。モック用であり、実在のサイトの紹介ではありません。'
    ],
    en: [
      'This is placeholder text for the mockup. In the real data this slot would hold a longer introduction written by the site’s own author: why it was made, who it is for, and how often it changes — the things a one-line description has no room for. It is deliberately a little long so you can judge readability: line height, type size, and whether the blur and the dark scrim keep the words legible over the bright parts of a picture. Tap to open the full text, tap again to fold it. When it runs long, only this box scrolls vertically.',
      'Placeholder number two, imagined as the introduction to a small personal site kept up for more than ten years. It began as a private notebook; readers trickled in, and today it is mostly seasonal records and notes on tools and procedures. There are no flashy tricks, and old posts are fixed and kept rather than deleted. This is not real data. It exists only to check the layout, restating the same idea to reach a useful length. Collapsed, you see a few lines; the rest opens with “Read more”.',
      'Placeholder number three, the short pattern at around two hundred characters: a few lines pairing the author’s own words with the highlights of the site. Three highlights: hand-drawn diagrams, a timeline, and a column that prints reader corrections as they arrive. This is mockup text and does not describe any real site.'
    ]
  };
  // 長文が無いサイトは長文欄ごと出さない。ダミーは開発用の ?mock=1 のときだけ
  const useMock = params.get('mock') === '1';
  function longText(s) {
    const own = language === 'en' ? s.long_description_en : s.long_description_ja;
    if (own) return { text: own, mock: false };
    if (!useMock) return null;
    const pool = MOCK_LONG[language];
    return { text: pool[hash32('long:' + s.id) % pool.length], mock: true };
  }
  // 表示中のカードのサムネだけ、見切れ幅(L.panGeometry)を測って CSS 変数で渡す。複数枚でも、読みを先にまとめてから書く(強制レイアウトを繰り返さない)
  function panFit(heroes) {
    const reads = [];
    for (const hero of heroes) { const img = hero.querySelector('img.f-img'); reads.push([hero, img && L.panGeometry(hero.clientWidth, hero.clientHeight, img.naturalWidth, img.naturalHeight)]); }
    for (const [hero, g] of reads) {
      for (const el of hero.querySelectorAll('img')) { if (g) el.dataset.pan = '1'; else delete el.dataset.pan; }
      if (g) { hero.style.setProperty('--pan-w', g.w + 'px'); hero.style.setProperty('--pan-px', g.px + 'px'); } else { hero.style.removeProperty('--pan-w'); hero.style.removeProperty('--pan-px'); }
    }
  }
  // 寸法が変わったら、離れて paused になったカードの古い translate・--pan-w/--pan-px を捨てる(回転後に戻ると古い幅で横に帯が出る)。読まずに書くだけ。次に表示になったとき panFit が測り直し、負の delay で中央から始まる
  function clearIdlePan() { for (const hero of document.querySelectorAll('#feed .f-card:not(.is-active) .f-hero')) { for (const el of hero.querySelectorAll('img[data-pan]')) delete el.dataset.pan; hero.style.removeProperty('--pan-w'); hero.style.removeProperty('--pan-px'); } }
  const activeHeroes = () => [...document.querySelectorAll('#feed .f-card.is-active .f-hero')];
  function card(s, i, total) {
    const art = document.createElement('article'); art.className = 'f-card'; art.tabIndex = -1; art.dataset.index = i; art.dataset.id = s.id;
    art.setAttribute('aria-posinset', i + 1); art.setAttribute('aria-setsize', total); art.setAttribute('aria-label', siteName(s)); // 中身を捨てた(窓の外)ときも名前が残るよう、labelledby でなく aria-label
    art.inert = true; // 中身が無い間は支援技術に空の要素を読ませない(fillCard で外す)
    return art; // 中身は fillCard が窓の中でだけ作る(#278)
  }
  // 中身(サムネ・名前・説明・タグ・場所・足元)。窓の中のカードだけ作り、離れたら emptyCard 側ではなく dropCard で捨てる
  function fillCard(art) {
    const i = Number(art.dataset.index), s = list[i];
    // 横長の1枚(幅320px前後想定)を上部に幅いっぱいで置き、同じ絵を強く拡大・ぼかしてカード全体の背景に敷く。
    // thumb_lqip(極小base64)を先にぼかして出し、画像が届いたらなめらかに入れ替える
    const pic = document.createElement('div'); pic.className = 'f-art';
    const bg = document.createElement('div'); bg.className = 'f-bg'; const hero = document.createElement('div'); hero.className = 'f-hero'; pic.append(bg, hero);
    const thumb = thumbOf(s), lqip = typeof s.thumb_lqip === 'string' && /^data:image\/(webp|jpeg|png);base64,/.test(s.thumb_lqip) ? s.thumb_lqip : null;
    for (const layer of [bg, hero]) {
      if (thumb) {
        if (lqip) { const l = document.createElement('img'); l.className = 'f-lqip'; l.alt = ''; l.src = lqip; layer.append(l); }
        const img = document.createElement('img'); img.className = 'f-img'; img.alt = ''; img.decoding = 'async'; img.loading = 'eager'; // 窓の中(±数枚)だけ作るので先読みする。描く前に decode() して、見えた瞬間に空白・カクつきを出さない(#278)
        img.addEventListener('load', () => { if (layer === hero && art.classList.contains('is-active')) panFit([hero]); }); img.addEventListener('error', () => { layer.replaceChildren(); if (layer === hero) { hero.style.removeProperty('--pan-w'); hero.style.removeProperty('--pan-px'); } }); img.src = thumb; layer.append(img);
        img.decode().then(() => img.classList.add('is-in'), () => { if (img.complete && img.naturalWidth) img.classList.add('is-in'); });
      }
    }
    const body = document.createElement('div'); body.className = 'f-body';
    const h = document.createElement('h2'); h.id = `f-name-${i}`; h.className = 'f-name'; h.textContent = siteDisplayName(s);
    const useEn = language === 'en' && s.description_en, p = document.createElement('p'); p.className = 'f-desc'; p.textContent = useEn ? s.description_en : s.description_ja + t('fallback'); if (language === 'en' && !useEn) p.lang = 'ja';
    body.append(h);
    const host = globalThis.MiseSiteHost && globalThis.MiseSiteHost(s.url); if (host) { const hs = document.createElement('p'); hs.className = 'f-host'; hs.textContent = host; body.append(hs); }
    body.append(p);
    const pl = place(s); if (pl) body.append(pl);
    // 所属カテゴリ（#323）。一覧の .site-categories と同じ構造: 各階層を個別のリンクにし、区切り ' › ' はリンクの外のテキスト、複数所属は ' / '。
    // 宛先はその階層までのパスのフィード（縦ビューに留まる）。絞り込み中のフィードでも常時出す（サブカテゴリの判別になる）
    const cats = document.createElement('p'); cats.className = 'f-cats'; cats.append(`${t('belongs')}: `);
    const catIds = (Array.isArray(s.category_ids) ? s.category_ids : []).filter(id => id !== globalThis.MiseFeedEntry.RECENT_CATEGORY && categories.some(c => c.id === id));
    if (!catIds.length) cats.append(t('uncategorized'));
    catIds.forEach((id, index) => {
      if (index) cats.append(' / ');
      const pth = categoryPath(id);
      pth.forEach((part, i) => {
        if (i) cats.append(' › ');
        const label = catName(categories.find(c => c.id === part));
        // 両言語とも名前が無いカテゴリは空リンクにせず、id をテキストで出す(#328。下のカテゴリ別内訳で「引けないときは id」の流儀に合わせる。階層の段数と区切りも保つ)
        if (!label) { cats.append(part); return; }
        const a = document.createElement('a'); a.className = 'f-cat'; a.textContent = label; a.href = globalThis.MiseFeedEntry.feedEntryHref(scope, pth.slice(0, i + 1)); cats.append(a);
      });
    });
    body.append(cats);
    // 3 匹の猫のコメント（#307）。コメントが無いサイトには欄ごと出さない。材料が無い猫の分は L.bubblesOf が落とす。
    // 吹き出しに操作要素は無い（自動送りの held 判定に触れない）。出現の速いリズムは feed.css の f-bubble-pop と --bubble-delay
    const bubbles = L.bubblesOf(s, language);
    if (bubbles.length) {
      const box = document.createElement('div'); box.className = 'f-bubbles';
      bubbles.forEach((b, idx) => {
        const row = document.createElement('div'); row.className = `f-bubble-row is-${b.side}`; row.style.setProperty('--bubble-delay', L.bubbleDelayMs(idx) + 'ms');
        const icon = document.createElement('span'); icon.className = 'f-bubble-icon'; icon.innerHTML = catIconImg(b.cat);
        const col = document.createElement('div'); col.className = 'f-bubble-col';
        const nm = document.createElement('span'); nm.className = 'f-bubble-name'; nm.textContent = t('cat_' + b.cat);
        const bb = document.createElement('p'); bb.className = 'f-bubble'; bb.textContent = b.text; if (b.lang) bb.lang = b.lang;
        col.append(nm, bb); row.append(icon, col); box.append(row);
      });
      body.append(box);
    }
    // 長い紹介文（ショート動画のキャプション風）。折りたたみ時は数行、タップで全文。長ければ枠内だけ縦スクロール
    const lt = longText(s);
    if (lt) {
      const cap = document.createElement('div'); cap.className = 'f-cap'; cap.dataset.mock = lt.mock ? 'true' : 'false';
      const lp = document.createElement('p'); lp.className = 'f-long'; lp.id = `f-long-${i}`; lp.textContent = lt.text; lp.tabIndex = longTabIndex(false);
      if (language === 'en' && !s.long_description_en && !lt.mock) lp.lang = 'ja';
      const more = document.createElement('button'); more.type = 'button'; more.className = 'f-more'; more.setAttribute('aria-expanded', 'false'); more.setAttribute('aria-controls', lp.id); more.textContent = t('more');
      const toggle = () => { const on = cap.classList.toggle('is-open'); more.setAttribute('aria-expanded', String(on)); more.textContent = t(on ? 'less' : 'more'); lp.tabIndex = longTabIndex(on); if (!on) lp.scrollTop = 0; };
      more.addEventListener('click', toggle);
      lp.addEventListener('click', () => { if (String(getSelection()).length) return; toggle(); });
      cap.append(lp, more); body.append(cap);
    }
    let tags = []; try { tags = JSON.parse(s.tags_json || '[]'); } catch (_) {}
    if (tags.length) { const ul = document.createElement('ul'); ul.className = 'f-tags'; for (const tg of tags) { const li = document.createElement('li'), a = document.createElement('a'); a.className = 'f-tag'; a.textContent = (language === 'en' && tg.en) ? tg.en : tg.ja; a.href = tagHref(tg.ja); li.append(a); ul.append(li); } body.append(ul); }
    const foot = document.createElement('div'); foot.className = 'f-foot';
    const when = globalThis.MiseFeedEntry.checkedDate(s); // 最終チェック日だけ。無ければ出さない（登録日・更新日で代用しない。#201）
    if (when) { const time = document.createElement('time'); time.className = 'f-date'; time.dateTime = when; time.textContent = `${t('checked')} ${when}`; foot.append(time); }
    // http(s) 以外(javascript: / data: / 相対 / 不正)の URL は『開く』リンクを出さない
    const href = L.safeHttpUrl(s.url);
    if (href) {
      const actions = document.createElement('div'); actions.className = 'f-open-actions';
      const a = document.createElement('a'); a.className = 'f-open'; a.href = href;
      const SVG_NS = 'http://www.w3.org/2000/svg';
      const svgIcon = (cls, shapes) => { const svg = document.createElementNS(SVG_NS, 'svg'); svg.setAttribute('class', cls); svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false'); for (const [tag, attrs] of shapes) { const el = document.createElementNS(SVG_NS, tag); for (const k in attrs) el.setAttribute(k, attrs[k]); svg.append(el); } return svg; };
      // 地球アイコン(一覧の範囲切替 .scope-globe と同じ形)。「サイトを開く」の左
      const icon = svgIcon('f-open-icon', [['circle', { cx: 8, cy: 8, r: 6.2 }], ['ellipse', { cx: 8, cy: 8, rx: 2.8, ry: 6.2 }], ['path', { d: 'M1.8 8h12.4' }]]);
      const text = document.createElement('span'); text.textContent = t('open'); a.append(icon, text);
      a.setAttribute('aria-label', `${t('open')}: ${siteName(s)}`); configureLink(a);
      const external = document.createElement('a'); external.className = 'f-open-new'; external.href = href;
      external.target = '_blank'; external.rel = 'noopener noreferrer';
      const label = `${t('openNew')}: ${siteName(s)}`; external.setAttribute('aria-label', label); external.title = label;
      // 一覧の .site-newtab（app.js newTabButton）と同じ別タブアイコン。枠なし
      external.append(svgIcon('f-open-new-icon', [['path', { d: globalThis.MiseFeedEntry.NEWTAB_ICON_PATH }]]));
      actions.append(a, external); foot.append(actions);
    }
    body.append(foot);
    const scrim = document.createElement('div'); scrim.className = 'f-scrim'; scrim.setAttribute('aria-hidden', 'true');
    art.append(pic, scrim, body); art.dataset.filled = '1'; art.inert = false;
  }
  // 窓の外へ出たカードは中身を捨てて空の枠に戻す(高さは CSS で固定なのでスクロール位置も snap の位置も変わらない)
  function dropCard(art) { if (!art.dataset.filled) return; art.replaceChildren(); delete art.dataset.filled; art.classList.remove('is-active'); art.inert = true; }
  function endCard(n) {
    const sec = document.createElement('section'); sec.className = 'f-card f-end'; sec.tabIndex = -1; sec.dataset.index = 'end'; sec.setAttribute('aria-label', t('end')(fmt(n)));
    const body = document.createElement('div'); body.className = 'f-end-body';
    const h = document.createElement('h2'); h.textContent = t('end')(fmt(n));
    const row = document.createElement('div'); row.className = 'f-end-actions';
    const top = document.createElement('button'); top.type = 'button'; top.textContent = t('top'); top.addEventListener('click', () => { navTarget = 0; clearTimeout(navTimer); navTimer = setTimeout(() => { navTarget = null; }, 900); const c = go(0); if (c) c.focus({ preventScroll: true }); });
    row.append(top);
    // 再抽選はカテゴリ指定無し・絞り込み無し・sort=mix のときだけ（#399）。判定は categoryRequested で行う（旧 ?cat= リンクも通常形式と揃える。#403。categoryRequested は ?cat= も含む）
    if (!categoryRequested && !filtered && sort === 'mix') { const re = document.createElement('button'); re.type = 'button'; re.className = 'f-quiet'; re.textContent = t('reshuffle'); re.addEventListener('click', async () => { seed = Math.random().toString(36).slice(2, 8); storage.sset('mise:feed-seed', seed); const url = new URL(location.href); url.searchParams.set('seed', seed); history.replaceState(null, '', url); if (reloadMix) { try { await reloadMix(); } catch (_) { loadFailed = true; } } renderList(); const c = go(0, true); if (c) c.focus({ preventScroll: true }); }); row.append(re); }
    body.append(h);
    if (loadFailed) { const note = mk('p'); note.textContent = t('noteFail'); body.append(note); }
    if (hasMore || loadFailed) {
      // 続きリンクも解決済みの path を基準にする（旧 ?cat= リンクも通常形式と揃える。#403）
      const href = path.length && !filtered
        ? globalThis.MiseFeedEntry.continueListHref(scope, path, startPage, loadedCount)
        : filtered ? filteredContinueHref() : directoryHref();
      const more = mk('a', 'f-continue', { href }); more.textContent = t('moreInList'); row.append(more);
    }
    body.append(row); sec.append(body);
    return sec;
  }
  function emptyCard() {
    const sec = document.createElement('section'); sec.className = 'f-card f-end'; const b = document.createElement('div'); b.className = 'f-end-body'; const h = document.createElement('h2'); h.textContent = t('empty'); b.append(h); sec.append(b); return sec;
  }


  // ---- 見たサイトの累計(#58)。端末内のみ。重複なし・単調増加・ストリークなし ----
  let seen = { v: 1, sites: {} };
  function loadSeen() {
    try { const d = JSON.parse(storage.get(SEEN_KEY) || 'null'); if (d && d.v === 1 && d.sites && typeof d.sites === 'object') seen = { v: 1, sites: L.cleanSeen(d.sites) }; } catch (_) {}
  }
  const seenCount = () => Object.keys(seen.sites).length;
  const nextMilestone = n => MILESTONES.find(m => m > n) || null;
  // 「見た」を数える契機(#277)。キー・ボタン(navTarget の送り先に着いた)は即時。指・ホイール・スクロールバーは、現在のカードが
  // 境界に揃い、スクロールが止まった(scrollend、非対応なら100ms 位置が動かない)ときだけ。通過しただけのカードは揃わないので数えない。
  let seenTimer = 0;
  const countSeen = () => { if (!document.hidden) markSeen(list[current]); };
  function seenIfSettled() {
    clearTimeout(seenTimer); const c = scroller && scroller.querySelector('[data-index="' + current + '"]');
    if (!c || current >= list.length || Math.abs(c.offsetTop - scroller.scrollTop) > 2) return false;
    countSeen(); return true;
  }
  function scheduleSeen() { // 100ms ごとに位置を見て、動いていなければ止まったとみなす(scrollend 非対応・取りこぼしの保険)
    clearTimeout(seenTimer); const y = scroller.scrollTop;
    seenTimer = setTimeout(() => { if (scroller.scrollTop === y) seenIfSettled(); else scheduleSeen(); }, SCROLL_IDLE_MS);
  }
  function markSeen(site) {
    if (!site || seen.sites[site.id]) return;
    seen.sites[site.id] = new Date().toISOString(); storage.set(SEEN_KEY, JSON.stringify(seen));
    updateSeenBadge(); surfNumPop();
    if ($('.f-panel') && !$('.f-panel').hidden) renderPanel();
  }
  function updateSeenBadge() {
    // バーは document へ挿す前に renderBar() で組み立てるので、document から引くと未挿入の間は見つからず、数字が空のまま初回描画されてしまう(#332)。バー自身を起点に引く
    const surf = bar && $('.f-surf', bar); if (surf) { const sn = seenCount(); $('.f-surf-num', surf).textContent = String(sn).padStart(6, '0'); surf.title = surf.ariaLabel = t('seenTitle')(fmt(sn)); }
  }
  function monthKey(iso) { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }
  function breakdown(list, label) {
    const ul = mk('ul', 'f-bd'); const max = Math.max(1, ...list.map(x => x[1]));
    for (const [k, v] of list) { const li = mk('li'); const name = mk('span', 'f-bd-k'); name.textContent = label(k); const track = mk('span', 'f-bd-t', { 'aria-hidden': 'true' }); const i = mk('i'); i.style.width = `${v / max * 100}%`; track.append(i); const num = mk('span', 'f-bd-v'); num.textContent = fmt(v); li.append(name, track, num); ul.append(li); }
    return ul;
  }
  function renderPanel() {
    const panel = $('.f-panel'); const n = seenCount(), m = nextMilestone(n); panel.replaceChildren();
    const head = mk('div', 'f-panel-head'); const h = mk('h2'); h.textContent = `${t('seen')}: ${fmt(n)}`; const x = mk('button', 'f-panel-x', { type: 'button', 'aria-label': t('seenClose') }); x.innerHTML = '<svg aria-hidden="true" viewBox="0 0 8 8"><path d="M1 1l6 6M7 1l-6 6" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>'; x.addEventListener('click', closePanel); head.append(h, x);
    const note = mk('p', 'f-panel-note'); note.textContent = m ? `${t('untilNext')(fmt(m - n))} (${fmt(m)})` : t('topMilestone');
    panel.append(head, note);
    const byId = new Map(all.map(s => [s.id, s]));
    const months = new Map(), countries = new Map(), cats = new Map();
    for (const [id, iso] of Object.entries(seen.sites)) {
      months.set(monthKey(iso), (months.get(monthKey(iso)) || 0) + 1);
      const s = byId.get(id); if (!s) continue;
      countries.set(s.country_code || '', (countries.get(s.country_code || '') || 0) + 1);
      for (const r of s.roots) cats.set(r, (cats.get(r) || 0) + 1);
    }
    const sortDesc = mp => [...mp].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const sec = (title, node) => { const h3 = mk('h3'); h3.textContent = title; panel.append(h3, node); };
    sec(t('byMonth'), breakdown([...months].sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 6), k => k));
    if (countries.size) sec(t('byCountry'), breakdown(sortDesc(countries).slice(0, 6), k => (window.MISE_COUNTRIES && window.MISE_COUNTRIES[k] ? window.MISE_COUNTRIES[k][language] : t('noCountry'))));
    if (cats.size) sec(t('byCat'), breakdown(sortDesc(cats).slice(0, 6), k => { const c = categories.find(x => x.id === k); return c ? catName(c) || k : k; }));
    const acts = mk('div', 'f-panel-acts');
    const ex = mk('button', '', { type: 'button' }); ex.textContent = t('exportJson');
    ex.addEventListener('click', () => { const a = mk('a', '', { download: 'mise-seen.json', href: URL.createObjectURL(new Blob([JSON.stringify(seen, null, 1)], { type: 'application/json' })) }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); });
    const im = mk('button', '', { type: 'button' }); im.textContent = t('importJson');
    const file = mk('input', 'f-file', { type: 'file', accept: 'application/json,.json', hidden: '' });
    im.addEventListener('click', () => file.click());
    file.addEventListener('change', async () => {
      const msg = $('.f-panel-msg');
      try {
        const f = file.files[0]; if (!f || f.size > L.SEEN_MAX_BYTES) throw Error('bad');
        const incoming = L.parseSeenImport(await f.text()); if (!incoming) throw Error('bad');
        let add = 0; for (const [k, v] of Object.entries(incoming)) { if (!seen.sites[k] || v < seen.sites[k]) { if (!seen.sites[k]) add++; seen.sites[k] = v; } }
        storage.set(SEEN_KEY, JSON.stringify(seen)); updateSeenBadge(); renderPanel(); $('.f-panel-msg').textContent = t('importOk')(add);
      } catch (_) { msg.textContent = t('importBad'); }
    });
    acts.append(ex, im, file); const msg = mk('p', 'f-panel-msg', { role: 'status' }); const foot = mk('p', 'f-panel-note'); foot.textContent = t('seenNote');
    panel.append(acts, msg, foot);
  }
  function openPanel(button) { const p = $('.f-panel'); p.hidden = false; seenTrigger = button; button.setAttribute('aria-expanded', 'true'); renderPanel(); $('.f-panel-x').focus(); }
  function closePanel() { const p = $('.f-panel'); if (p.hidden) return; p.hidden = true; seenTrigger.setAttribute('aria-expanded', 'false'); seenTrigger.focus(); }

  // ---- 骨格 ----
  function mk(tag, cls, attrs = {}) { const e = document.createElement(tag); if (cls) e.className = cls; for (const k in attrs) e.setAttribute(k, attrs[k]); return e; }
  const directoryHref = () => {
    const url = new URL(globalThis.MiseFeedEntry.directoryHref(scope, path, startPage), location.origin);
    if (filterQuery) url.searchParams.set('q', filterQuery);
    filterTags.forEach(tag => url.searchParams.append('tag', tag));
    if (filtered && startPage > 1) url.searchParams.set('page', String(startPage));
    return url.pathname + url.search;
  };
  function filteredContinueHref() {
    const offset = (startPage - 1) * globalThis.MiseFeedEntry.PAGE_SIZE + loadedCount;
    const url = new URL(directoryHref(), location.origin);
    url.searchParams.set('page', String(Math.floor(offset / globalThis.MiseFeedEntry.PAGE_SIZE) + 1));
    return url.pathname + url.search + '#site-row-' + (offset + 1);
  }

  function renderBar() {
    const back = mk('a', 'f-directory', { href: directoryHref(), title: t('directoryTitle'), 'aria-label': t('directoryTitle') });
    back.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" width="22" height="22"><path d="m12 5-7 7 7 7M5 12h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    back.addEventListener('click', event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      // 同じ一覧から来たときは履歴を戻り、読み込み件数とスクロール位置を復元する。
      if (document.referrer === back.href && performance.getEntriesByType('navigation')[0]?.type === 'navigate' && history.length > 1) {
        event.preventDefault(); history.back();
      }
    });
    // 検索欄は通常画面(#search-form)と同じ作り: 虫眼鏡・空白の placeholder(見える文言なし)・隠しラベル・クリアボタン(#214)
    const search = mk('form', 'f-search', { role: 'search', method: 'get', action: globalThis.MiseFeedEntry.directoryHref(scope) });
    const label = mk('label', 'visually-hidden', { for: 'f-query' }); label.textContent = t('searchLabel');
    const icon = mk('span', 'f-search-icon', { 'aria-hidden': 'true' });
    icon.innerHTML = '<svg viewBox="0 -1.1 24 24"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/></svg>';
    const input = mk('input', '', { id: 'f-query', type: 'search', name: 'q', size: '25', autocomplete: 'off', placeholder: ' ', required: '' });
    const clear = mk('button', 'f-search-clear', { type: 'button', 'aria-label': t('clearSearch') });
    clear.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    clear.addEventListener('click', () => { input.value = ''; input.focus(); });
    search.append(label, icon, input, clear);
    bar.append(back, search, surfCounter());
    updateSeenBadge();
  }

  // ---- 猫コメントの吹き出しの顔アイコン(#307)。進捗ページの審議詳細(#53)と共通の画像生成アイコン ----
  // 白猫・黒猫・よもぎ猫(縞とよもぎ色の斑)が見分けられ、小さい表示でも読めるもの(public/cat-icon-*.png)
  const CAT_ICON = { shiro: '/cat-icon-shiro.png', kuro: '/cat-icon-kuro.png', yomogi: '/cat-icon-yomogi.png' };
  const catIconImg = cat => `<img src="${CAT_ICON[cat] || CAT_ICON.shiro}" alt="" width="26" height="26">`;

  // ---- 右上の猫サーフィンと「見たサイト」数(#198)。数字は #58 の累計(markSeen)と同じ値。押すと詳細パネル ----
  const surfSvg = `<svg class="f-surf-cat" viewBox="0 0 40 28" width="40" height="28" aria-hidden="true" shape-rendering="crispEdges"><defs><clipPath id="f-surf-wclip"><rect x="0" y="14" width="40" height="14"/></clipPath></defs><g clip-path="url(#f-surf-wclip)"><g class="f-surf-wave"><path class="f-surf-body" fill="#7fd6e6" d="${L.surfWave(0).body}"/><path class="f-surf-foam" fill="#dff7ff" d="${L.surfWave(0).foam}"/></g></g><g class="f-surf-rig"><path fill="#111b20" d="M8 3h1v1H8zM11 3h1v1H11zM11 7h1v1H11z"/><path fill="#e48641" d="M7 4h3v1H7zM7 5h2v1H7zM7 6h2v1H7zM15 10h5v1H15zM15 11h5v1H15z"/><path fill="#fff8e9" d="M10 4h1v1H10zM9 5h3v1H9zM9 6h3v1H9zM7 7h4v1H7zM12 7h2v1H12zM7 8h6v1H7zM7 9h6v1H7zM11 10h4v1H11zM20 10h5v1H20zM11 11h4v1H11zM20 11h2v1H20zM11 12h11v1H11zM11 13h11v1H11zM11 14h11v1H11zM11 15h15v1H11zM12 16h13v1H12zM12 17h3v1H12zM22 17h3v1H22zM12 18h3v1H12zM22 18h3v1H22zM12 19h3v1H12zM22 19h3v1H22zM12 20h3v1H12zM22 20h3v1H22z"/><path fill="#333a42" d="M11 4h3v1H11zM12 5h2v1H12zM12 6h2v1H12zM22 11h4v1H22zM22 12h4v1H22zM22 13h4v1H22zM22 14h4v1H22z"/><g class="f-surf-tail"><path fill="#333a42" d="M28 5h1v1H28zM28 6h1v1H28zM28 7h1v1H28zM27 8h1v1H27zM26 9h2v1H26zM25 10h2v1H25z"/></g><path fill="#f2a0a8" d="M13 8h2v1H13z"/><path fill="#2bb673" d="M4 21h33v1H4z"/><path fill="#0d7a4a" d="M3 22h35v1H3z"/><g class="f-surf-splash"><path fill="#dff7ff" d="M38 13h1v1H38zM37 14h1v1H37zM38 14h1v1H38zM37 15h1v1H37zM38 15h1v1H38zM41 10h1v1H41zM40 11h1v1H40zM41 11h1v1H41zM40 12h1v1H40zM41 12h1v1H41zM2 15h1v1H2zM1 16h1v1H1zM2 16h1v1H2zM1 17h1v1H1zM2 17h1v1H2z"/></g></g></svg>`;
  function surfCounter() {
    const b = mk('button', 'f-surf', { type: 'button', 'aria-expanded': 'false', 'aria-controls': 'f-panel' });
    b.innerHTML = surfSvg + '<span class="f-surf-text"><span class="f-surf-label"></span><span class="f-surf-num"></span></span>';
    $('.f-surf-label', b).textContent = t('seen');
    b.addEventListener('click', () => ($('.f-panel').hidden ? openPanel(b) : closePanel()));
    for (const el of [$('.f-surf-rig', b), $('.f-surf-num', b)]) el.addEventListener('animationend', () => el.classList.remove('is-hop'));
    // 波の基本形は表示幅全体で決まる直角三角形なので、タイルの平行移動では作れない(#353)。
    // 位相は時計から決め(3.3s 周期・55ms 刻み=従来の steps(60) と同じ進み)、feed-lib の
    // 生成関数で path を差し替える。bob・しっぽ・しぶきの CSS アニメーション(同じ 3.3s)とは
    // このカウンターを作った時刻を起点にそろえる。reduced-motion の間は位相 0 の静止画にし、
    // 解除されれば位相 0 から再開する(タイマー自体は止めず、要素が外れたときだけ止める)。
    // 解除の瞬間に CSS アニメーションは 0% から再開始するので、起点もその時刻に合わせ直す
    {
      const bodyEl = $('.f-surf-body', b), foamEl = $('.f-surf-foam', b);
      let t0 = performance.now(), phase = 0, wasReduced = reduced.matches;
      let swellShown = 0;
      const timer = setInterval(() => {
        if (!b.isConnected) { clearInterval(timer); return; }
        if (reduced.matches) { wasReduced = true; if (phase !== 0 || swellShown !== 0) { phase = 0; swellShown = 0; surfBigStart = -1; const w = L.surfWave(0); bodyEl.setAttribute('d', w.body); foamEl.setAttribute('d', w.foam); } return; }
        if (wasReduced) { wasReduced = false; t0 = performance.now(); }
        const p = Math.floor(((performance.now() - t0) % 3300) / 55);
        if (p !== phase) { phase = p; const w = L.surfWave(p, swellShown); bodyEl.setAttribute('d', w.body); foamEl.setAttribute('d', w.foam); }
        // 高い波(#397): swell が 1/20 刻みで変わったときだけ、現在の位相のまま盛り上がりを重ね直す
        const sw = Math.round(surfSwellAt(performance.now()) * 20) / 20;
        if (sw !== swellShown) { swellShown = sw; const w = L.surfWave(phase, sw); bodyEl.setAttribute('d', w.body); foamEl.setAttribute('d', w.foam); }
      }, 55);
    }
    return b;
  }
  // 猫の跳ねと数字のふくらみは契機が別(#315)。猫は「現在のカードが切り替わった瞬間」(start の IntersectionObserver)、
  // 数字は件数が変わる契機(markSeen)で出す。reduced-motion ではどちらも何もしない(数字の更新だけ)
  function hopEl(el) { if (!el) return; el.classList.remove('is-hop'); void el.getBoundingClientRect(); el.classList.add('is-hop'); }
  function surfHopRig() { if (reduced.matches) return; surfBigStart = performance.now(); hopEl($('.f-surf-rig')); }
  function surfNumPop() { if (reduced.matches) return; hopEl($('.f-surf-num')); }

  // 全カードの空の枠(高さ固定・snap の位置を持つ)を先に並べ、中身は窓(現在の前 WIN_BEHIND 枚〜後 WIN_AHEAD 枚)だけ描く(#278)。窓の外は捨てる
  let endEl = null, winTimer = 0, winIdx = -1;
  const totalCards = () => (list.length ? list.length + 1 : 1);
  const cardH = () => (cards[0] && cards[0].offsetHeight) || (scroller && scroller.clientHeight) || 1;
  const posIndex = () => Math.max(0, Math.min(totalCards() - 1, Math.round(scroller.scrollTop / cardH())));
  // 窓の中で未描画のカードを近い順に並べ、現在とその前後 1 枚は同期で、それより遠い先読みは 1 フレームに 1 枚ずつ描く(一度に何枚も作ってフレームを落とさない)
  let fillQueue = [], fillRaf = 0;
  function pumpFill() { fillRaf = 0; const i = fillQueue.shift(); if (i != null && cards[i] && !cards[i].dataset.filled) fillCard(cards[i]); if (fillQueue.length) fillRaf = requestAnimationFrame(pumpFill); }
  function ensureWindow(c) {
    if (!list.length) return;
    const w = L.windowRange(Math.min(c, list.length - 1), list.length, { behind: WIN_BEHIND, ahead: WIN_AHEAD, margin: WIN_MARGIN });
    fillQueue = [];
    for (let k = 0; k <= Math.max(w.hi - c, c - w.lo); k++) for (const i of k ? [c + k, c - k] : [c]) if (i >= w.lo && i <= w.hi && cards[i] && !cards[i].dataset.filled) { if (k === 0) fillCard(cards[i]); else fillQueue.push(i); }
    if (fillQueue.length && !fillRaf) fillRaf = requestAnimationFrame(pumpFill);
    for (let i = 0; i < list.length; i++) { if ((i < w.dropBelow || i > w.dropAbove) && cards[i] && cards[i].dataset.filled) dropCard(cards[i]); }
  }
  function scheduleWindow() { if (winTimer) return; winTimer = requestAnimationFrame(() => { winTimer = 0; const c = posIndex(); if (c !== winIdx) { winIdx = c; ensureWindow(c); } }); }
  function resetList() {
    observer && observer.disconnect(); cancelAnimationFrame(winTimer); winTimer = 0; cancelAnimationFrame(fillRaf); fillRaf = 0; fillQueue = []; winIdx = -1; cancelSettle();
    scroller.replaceChildren(); scroller.classList.remove('f-error'); cards = []; endEl = null; current = 0;
  }
  function showLoading() {
    resetList(); list = [];
    const p = mk('p', 'f-loading', { role: 'status' }); p.textContent = t('loading') + '…'; scroller.className = 'f-scroll f-error'; scroller.append(p); updateButtons();
  }
  function renderList() {
    list = visible(); resetList(); scroller.className = 'f-scroll';
    if (!list.length) { const e = emptyCard(); scroller.append(e); cards = [e]; }
    else {
      const frag = document.createDocumentFragment(); cards = list.map((site, i) => { const c = card(site, i, list.length); frag.append(c); return c; });
      endEl = endCard(list.length); frag.append(endEl); cards.push(endEl); scroller.append(frag); cards.forEach(c => observer.observe(c));
      ensureWindow(0);
    }
    scroller.scrollTop = 0;
    updateSeenBadge(); updateButtons();
  }
  // ---- 移動 ----
  function go(i, instant) {
    if (!cards.length) return;
    i = Math.max(0, Math.min(totalCards() - 1, i));
    cancelSettle(); ensureWindow(Math.min(i, Math.max(0, list.length - 1))); // 飛ぶ先とその前後を先に描く
    const c = i >= list.length && list.length ? cards[cards.length - 1] : cards[i];
    c.scrollIntoView({ behavior: instant || reduced.matches ? 'auto' : 'smooth', block: 'start' });
    return c;
  }
  // 連打でも取りこぼさないよう、スクロールが落ち着く前は「向かっている先」を基準にする
  let navTarget = null, navTimer = 0;
  function step(d, focus) { const base = navTarget ?? current; navTarget = Math.max(0, Math.min(totalCards() - 1, base + d)); clearTimeout(navTimer); navTimer = setTimeout(() => { navTarget = null; }, 900); const c = go(navTarget); if (c && focus) c.focus({ preventScroll: true }); }
  // ---- 指を離したあとの寄せ(#278) ----
  // CSS の scroll-snap だけだと、離してから止まるまで 0.7〜0.8 秒かかり「ぐいっと」寄らない(実測は docs/design/ui.md)。指を離した瞬間の位置と速度で行き先(触り始めから ±1 枚)を決め、
  // 150〜300ms の ease-out で寄せる。寄せている間だけ CSS の snap を外し(両方を同時にかけると奪い合う)、終わったら戻す。キー・ボタン・自動送り・ホイールは従来どおり(CSS snap と scrollIntoView)
  let settleRaf = 0, touch = null;
  function cancelSettle() { if (settleRaf) { cancelAnimationFrame(settleRaf); settleRaf = 0; } if (scroller) { scroller.style.scrollSnapType = ''; scroller.style.overflowY = ''; } }
  function settleTo(dest) {
    scroller.style.overflowY = 'hidden'; // 指を離したあとにブラウザが続けるはずの慣性(fling)を止める。止めないと、こちらの寄せと奪い合う
    const to = cards[dest] ? cards[dest].offsetTop : dest * cardH(), from = scroller.scrollTop, dist = to - from;
    if (Math.abs(dist) < 1) { cancelSettle(); return; }
    ensureWindow(Math.min(dest, Math.max(0, list.length - 1)));
    if (reduced.matches) { scroller.scrollTop = to; let n = 0; const hold = () => { if (++n < 6) settleRaf = requestAnimationFrame(hold); else { settleRaf = 0; cancelSettle(); seenIfSettled(); } }; settleRaf = requestAnimationFrame(hold); return; } // 動きを減らす設定: 即座に移るが、ブラウザ自身の慣性が続いて 2 枚目へ進まないよう、数フレームは overflow を止めたままにする
    const t0 = performance.now(), dur = L.settleMs(dist, cardH());
    const frame = now => {
      const x = (now - t0) / dur; scroller.scrollTop = x >= 1 ? to : from + dist * L.easeOutCubic(x);
      if (x < 1) settleRaf = requestAnimationFrame(frame); else { settleRaf = 0; scroller.style.scrollSnapType = ''; scroller.style.overflowY = ''; seenIfSettled(); }
    };
    settleRaf = requestAnimationFrame(frame);
  }
  function bindSettle() {
    const opt = { passive: true };
    // 触っている間は CSS の snap を外す(離した瞬間にブラウザの snap が走ると、こちらの寄せと奪い合う)。離したら必ず settleTo か cancelSettle で戻す
    scroller.addEventListener('touchstart', e => {
      cancelSettle(); touch = e.touches.length === 1 ? { idx: posIndex(), samples: [{ t: e.timeStamp, y: e.touches[0].clientY }] } : touch;
      if (touch) scroller.style.scrollSnapType = 'none';
    }, opt);
    scroller.addEventListener('touchmove', e => { if (touch && e.touches.length === 1) { touch.samples.push({ t: e.timeStamp, y: e.touches[0].clientY }); if (touch.samples.length > 12) touch.samples.shift(); } }, opt);
    const release = e => {
      if (e.touches.length) return; const tc = touch; touch = null; if (!tc) return;
      const h = cardH(), pos = scroller.scrollTop;
      if (!list.length || Math.abs(pos - tc.idx * h) < 1) { cancelSettle(); return; } // 動いていない(タップ・枠内スクロール): snap を戻すだけ
      settleTo(L.settleTarget({ startIdx: tc.idx, pos, h, v: e.type === 'touchcancel' ? 0 : L.releaseVelocity(tc.samples, e.timeStamp), count: totalCards() }));
    };
    scroller.addEventListener('touchend', release, opt); scroller.addEventListener('touchcancel', release, opt);
    scroller.addEventListener('wheel', cancelSettle, opt);
  }
  function updateButtons() { const p = $('#f-prev'), n = $('#f-next'); if (!p) return; updatePosition(); p.disabled = current <= 0; n.disabled = !cards.length || !list.length || current >= totalCards() - 1; }

  // 上下ボタンの間の「現在位置/読み込み済み件数」(#204)。続きがある・読み込み失敗のときは分母に + を付ける。aria-live=off(スクロールの度に読み上げない)
  function updatePosition() {
    const el = $('.f-pos'); if (!el) return;
    const v = L.navPosition(current, list.length, hasMore || loadFailed, language);
    el.hidden = !v; if (!v) return;
    el.textContent = v.text; el.title = t('position')(fmt(v.cur), v.denom);
  }

  // ---- 自動送り(#199)。時間の進みは L.makeAutoAdvance、ここは入力・状態の読み取りと表示だけ ----
  const auto = L.makeAutoAdvance({ interval: AUTO_ADVANCE_MS, resumeDelay: AUTO_RESUME_MS });
  const canHover = matchMedia('(hover: hover)');
  // いま自動送りを止めておくべきか。表示中のカードだけ調べる(全カードを毎フレーム調べない)
  function autoHeld() {
    if (document.hidden) return true;
    const panel = $('.f-panel'); if (panel && !panel.hidden) return true;
    const ae = document.activeElement, search = $('.f-search');
    if (search && ae && search.contains(ae)) return true;
    const c = cards[current]; if (!c) return false; // 終了カード(.f-end)も通常カードと同じ保持判定に進む(#318 レビュー)。「最初に戻る」「並び替え」ボタンや「続き」リンクにフォーカス/hover している間は止まる
    if (c.querySelector('.f-cap.is-open')) return true;
    if (ae && ae !== c && c.contains(ae)) return true; // カード内のどこにフォーカスがあっても進めない(j/k で送った直後のカード自身は除く)。:focus-visible の条件は付けない
    return canHover.matches && !!c.querySelector('a:hover, button:hover');
  }
  // 指が触れている・スクロールや寄せのアニメーション中か(#292)。この間はバーを 0 に戻して待ち、止まって揃った瞬間(scrollend。無い環境は最後の scroll から 150ms)に 0 から伸ばし始める。
  // 経路(指・ホイール・キー・ボタン・自動)を区別しない。キー・ボタンは scroll が出る前の 1 フレームを navTarget で覆う
  let autoPaused = false; // 読んでいる人がバーで止めた(WCAG 2.2.2)。別のカードに移ったら解ける(IntersectionObserver)
  let lastScrollAt = -1e9;
  const autoMoving = now => !!touch || !!settleRaf || now - lastScrollAt < 150 || (navTarget !== null && navTarget !== current);
  let autoRaf = 0, autoFrame = null;
  // rAF ループはオンのときだけ回す(オフ・0件では止めてバッテリーを使わない)。終了カードでも回し、満了で先頭へ戻る(#318)。再開は kick()
  function kick() { if (!autoRaf && autoFrame) autoRaf = requestAnimationFrame(autoFrame); }
  function setPaused(p) { autoPaused = p; const b = $('.f-progress'); if (b) { b.setAttribute('aria-pressed', String(p)); b.title = t('autoPauseTitle')(p); } kick(); }
  function startAuto() {
    addEventListener('visibilitychange', () => { if (!document.hidden) { auto.restart(); kick(); } }); // タブ復帰: 待たず 0 から数え直す(非表示中は rAF が止まるので、gap でも同じ扱い)
    const barEl = $('.f-progress'), fill = barEl.firstChild; let shown = '';
    // バーは固定レイヤーで .f-scroll の兄弟なので、ポインタを受けるとそこから始めたスワイプを飲み込む。ポインタは受けず(CSS)、
    // 下端 24px(バーの幅の範囲)のタップ(click。スワイプ・ドラッグでは出ない)をスクロール面で拾って一時停止/再開する。リンク・ボタンの上は除く
    const inStrip = (x, y) => { const r = barEl.getBoundingClientRect(); return !barEl.inert && y >= r.bottom - AUTO_TAP_PX && y <= r.bottom && x >= r.left && x <= r.right; };
    const onLink = (x, y) => { const el = document.elementFromPoint(x, y); return !!el && !!el.closest('a, button, input, textarea, select, summary'); };
    // マウス: click。タッチ: ブラウザは指の近くのリンクへ click を寄せる(touch adjustment)ので、下端の短いタップは touchend で拾い、click を止めて奪う(リンクの真上は除く)
    let tap = null;
    scroller.addEventListener('touchstart', e => { const c = e.touches[0]; tap = e.touches.length === 1 && inStrip(c.clientX, c.clientY) && !onLink(c.clientX, c.clientY) ? { x: c.clientX, y: c.clientY, t: e.timeStamp } : null; }, { passive: true });
    scroller.addEventListener('touchmove', e => { const c = e.touches[0]; if (tap && Math.hypot(c.clientX - tap.x, c.clientY - tap.y) > 10) tap = null; }, { passive: true });
    scroller.addEventListener('touchend', e => { const t0 = tap; tap = null; if (t0 && !e.touches.length && e.timeStamp - t0.t < 500 && e.cancelable) { e.preventDefault(); setPaused(!autoPaused); } });
    scroller.addEventListener('click', e => { if (e.detail !== 0 && inStrip(e.clientX, e.clientY) && !e.target.closest('a, button, input, textarea, select, summary')) setPaused(!autoPaused); });
    barEl.addEventListener('keydown', e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); setPaused(!autoPaused); } });
    reduced.addEventListener('change', kick); // 動きを減らす設定の切り替えを即時に反映する
    const frame = now => {
      const isEnd = list.length > 0 && current >= list.length; // 終了カード(#318): 止まらずバーを出し、満了したら先頭へ戻る
      const atEnd = !list.length || reduced.matches; // 0 件と、動きを減らす設定のあいだは自動送りしない(旧版も既定オフ)。終了カードは含めない
      const r = auto.tick(now, { paused: autoPaused, held: !atEnd && autoHeld(), moving: !atEnd && autoMoving(now), atEnd });
      const st = r.state;
      if (st !== shown) { shown = st; barEl.dataset.state = st; barEl.inert = st === 'off'; }
      fill.style.transform = `scaleX(${r.progress.toFixed(4)})`;
      if (r.advance) {
        if (isEnd) { navTarget = 0; clearTimeout(navTimer); navTimer = setTimeout(() => { navTarget = null; }, 900); go(0); } // 「最初に戻る」ボタンと同じ送り方(フォーカスは移さない)
        else step(1);
      }
      autoRaf = st === 'off' ? 0 : requestAnimationFrame(frame); // off になったら(バーを隠した後)止める
    };
    autoFrame = now => { autoRaf = 0; frame(now); };
    kick();
  }

  // ---- 地球連動 ----
  function fly(site) {
    clearTimeout(globeTimer);
    globeTimer = setTimeout(() => {
      const country = site && window.MISE_COUNTRIES && window.MISE_COUNTRIES[site.country_code];
      if (!country || !Number.isFinite((regionInfo(site) || country).lat)) { if (lastPlace) { lastPlace = ''; window.dispatchEvent(new CustomEvent('mise-fly-release')); } return; }
      const region = regionInfo(site), target = region || country, key = region ? site.region_code : site.country_code;
      lastPlace = key;
      window.dispatchEvent(new CustomEvent('mise-fly-country', { detail: { lat: target.lat, lon: target.lon, hold: true, level: region ? 'region' : 'country' } }));
    }, GLOBE_DEBOUNCE_MS);
  }

  function start() {
    if (!document.documentElement.classList.contains('feed-mode')) return; // フックが通常表示へ戻した後（読み込み失敗・遅延到着）は何も起動しない
    if (!globalThis.MiseFeedEntry) { document.documentElement.classList.remove('feed-mode'); return; } // 共有(vertical-link.js)が無いと入口リンクを作れない。空画面のままにせず通常表示に戻す（#160 nit 1）
    const { PAGE_SIZE, parsePage, scopeFromPath, validScope } = globalThis.MiseFeedEntry;
    const legacyScope = params.get('scope')?.toLowerCase();
    // ?scope= は旧形式専用（通常形式はパスから決める）ため、生の形式で判定するのが正しい。#403 のように揃えると旧 ?cat=&scope= の scope が無視される（#405）
    scope = !requestedPath.length && validScope(legacyScope) ? legacyScope : scopeFromPath(location.pathname);
    startPage = categoryRequested || filtered ? parsePage(params.get('page')) ?? 1 : 1; // 旧 ?cat= リンクでも ?page= を効かせる（#403。通常形式との揃え）
    document.documentElement.lang = language;
    root = mk('div', 'feed-root'); root.id = 'feed';
    bar = mk('header', 'f-bar'); bar.setAttribute('role', 'banner');
    scroller = mk('div', 'f-scroll', { role: 'feed', 'aria-label': t('feedLabel'), tabindex: '-1' });
    const nav = mk('div', 'f-nav');
    const prev = mk('button', '', { type: 'button', id: 'f-prev', 'aria-label': t('prev'), title: `${t('prev')} (k)` }), next = mk('button', '', { type: 'button', id: 'f-next', 'aria-label': t('next'), title: `${t('next')} (j)` });
    prev.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20"><path d="m6 15 6-6 6 6" fill="none" stroke="currentColor" stroke-width="2"/></svg>'; next.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" width="20" height="20"><path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" stroke-width="2"/></svg>';
    prev.addEventListener('click', () => step(-1)); next.addEventListener('click', () => step(1));
    const pos = mk('div', 'f-pos', { 'aria-live': 'off' }); pos.hidden = true;
    nav.append(prev, pos, next);
    // 進行バーは、読んでいる人が自動送りを止める手段(WCAG 2.2.2)。見た目は細いバーのまま。ポインタは受けず(スワイプを飲み込まない)、下端 24px のタップはスクロール面で拾う。キーボード/読み上げは Enter/Space
    const progress = mk('div', 'f-progress', { role: 'button', tabindex: '0', 'aria-label': t('autoPause'), 'aria-pressed': 'false', title: t('autoPauseTitle')(false) }); progress.inert = true; progress.append(mk('i')); // 最初のフレームまで・reduced-motion のときは Tab で入れない
    const hint = mk('p', 'f-hint'); hint.setAttribute('aria-hidden', 'true'); hint.textContent = t('hint');
    const panel = mk('div', 'f-panel', { id: 'f-panel', role: 'region', 'aria-label': t('seen'), hidden: '' });
    path = requestedPath;
    loadSeen(); // バーを組み立てる前に累計を読んでおき、renderBar() の updateSeenBadge() が初回描画から実値を出す。loadSeen 自体は端末内保存の同期読みで API は待たない。前倒しが要るのは、以前は loadSeen の後にバッジを再描画する経路が fetch 完了後の renderList() まで無く、数字がそれまで空のまま遅れて出て、隣の猫がずれていたため(#332)
    landLow.addEventListener('change', () => { for (const el of root.querySelectorAll('.f-long')) { const cap = el.closest('.f-cap'); el.tabIndex = longTabIndex(!!cap && cap.classList.contains('is-open')); } }); // 向きが変わったら長文欄のフォーカス可否を追随させる(#260)
    root.append(bar, scroller, nav, hint, panel, progress); renderBar(); new ResizeObserver(() => root.style.setProperty('--bar-h', bar.offsetHeight + 'px')).observe(bar); new ResizeObserver(() => { clearIdlePan(); panFit(activeHeroes()); }).observe(scroller); document.body.append(root);
    scroller.addEventListener('scroll', () => { lastScrollAt = performance.now(); kick(); window.dispatchEvent(new Event('mise-globe-busy')); scheduleWindow(); }, { passive: true }); bindSettle();
    scroller.addEventListener('scrollend', () => { lastScrollAt = -1e9; seenIfSettled(); }); // スクロール中は背面の地球の描画を休ませる(#196)
    let surfPrimed = false; // 初回のコールバック(current の初期確定)では跳ねさせない。以後の実際の切り替わりでだけ跳ねる(#315)
    observer = new IntersectionObserver(entries => {
      const wasPrimed = surfPrimed; surfPrimed = true;
      let settled = false; // 送り先に着いた(または指で止めた)とき true。連続送りの通過点は数えない(#277)
      for (const e of entries) if (e.isIntersecting) {
        const idx = e.target.dataset.index; const prevCur = current; current = idx === 'end' ? list.length : Number(idx); if (current !== prevCur) { if (autoPaused) setPaused(false); if (wasPrimed) surfHopRig(); } settled = navTarget === current; if (navTarget === current) navTarget = null; auto.reset(); kick();
        updateButtons(); fly(idx === 'end' ? null : list[current]);
      }
      for (const e of entries) {
        const idx = e.target.dataset.index; if (idx === 'end') continue;
        e.target.classList.toggle('is-active', e.isIntersecting);
        if (e.isIntersecting) { const h = e.target.querySelector('.f-hero'); if (h) panFit([h]); }
        if (e.isIntersecting && Number(idx) === current) { if (settled) countSeen(); else scheduleSeen(); } // キー・ボタンは着いた瞬間、指・ホイール等は止まって揃った瞬間(#277)
      }
    }, { root: scroller, threshold: IN_VIEW_THRESHOLD });
    showLoading();
    startAuto();
    addEventListener('keydown', e => {
      if (e.key === 'Escape' && $('.f-panel') && !$('.f-panel').hidden) { closePanel(); return; }
      if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest('input, textarea, select, [contenteditable]')) return;
      if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); step(1, true); }
      else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); step(-1, true); }
    });
    addEventListener('pagehide', () => window.dispatchEvent(new CustomEvent('mise-fly-release')));
    // 選んだフォルダを API 側で絞り、他フォルダが上限の 500 件に混ざらないようにする。
    // カテゴリを送る条件は箇条書き（app.js の showResultsNow）と揃える（#399）: カテゴリはフォルダの一覧と、タグ絞り込みとの AND のときだけ効き、タグの無い検索では箇条書きが範囲全体を探すので、こちらもカテゴリを送らない（送ると集合も順番も箇条書きと食い違う）。
    async function loadSites(q) {
      const rows = [], query = new URLSearchParams({ scope });
      if (categoryRequested && path.length && !(filterQuery.trim() && !filterTags.length)) query.set('category', path.at(-1));
      if (q) query.set('q', q);
      filterTags.forEach(tag => query.append('tag', tag));
      const pagedEntry = (path.length || filtered) && startPage > 1;
      if (pagedEntry) query.set('page', String(startPage));
      for (let i = 0; rows.length < MAX_SITES; i++) {
        // page は API の limit を単位にする。最初は箇条書きの 40 件、以降はカーソルで最大 100 件ずつ読む。
        query.set('limit', String(pagedEntry && i === 0 ? PAGE_SIZE : Math.min(100, MAX_SITES - rows.length)));
        try {
          const response = await fetch('/api/sites?' + query);
          if (!response.ok) throw Error('API');
          const data = await response.json();
          rows.push(...data.items);
          hasMore = !!data.next_cursor;
          if (!hasMore) break;
          query.delete('page');
          query.set('cursor', data.next_cursor);
        } catch (e) {
          if (i === 0) throw e;
          loadFailed = true;
          break;
        }
      }
      loadedCount = rows.length;
      return rows;
    }
    // 絞り込みの読み込み: 変換後の語で読み、0 件なら変換前の入力でもう一度だけ読む（一覧の受け皿と同じ。#9）
    async function loadFilteredSites() {
      const rows = await loadSites(convertedQuery);
      if (!rows.length && convertedQuery !== filterQuery) return loadSites(filterQuery);
      return rows;
    }
    // おまかせ(mix) はサーバー側抽選（/api/feed-mix。#160 nit 2）: 母集団全体（範囲・末端フォルダ）から seed で決まる並びで最大 MAX_SITES 件。
    // 同じ seed・近い時刻では再読み込みでも同じ並び（seed はセッション保存・?seed= で再現。重みは時刻で変わるため、時間が経てば並びは変わりうる）。「並びを変えてもう一度」は seed を変えて読み直す（reloadMix）。
    async function loadMix() {
      const query = new URLSearchParams({ scope, seed, limit: String(MAX_SITES) });
      if (categoryRequested && path.length) query.set('category', path.at(-1));
      const response = await fetch('/api/feed-mix?' + query);
      if (!response.ok) throw Error('API');
      const data = await response.json();
      hasMore = !!data.more;
      loadedCount = data.items.length;
      return data.items;
    }
    reloadMix = async () => { all = build(await loadMix()); serverMixed = true; }; // 読み直しが成功したらサーバー抽選の並びとして扱う（初回がフォールバックでも、ここで成功した並びをクライアントで混ぜ直さない）
    fetch('/api/categories').then(async response => {
      if (!response.ok) throw Error('API');
      categories = [globalThis.MiseFeedEntry.recentFolder, ...await response.json()];
      path = resolveCategoryPath();
      $('.f-directory', bar).href = directoryHref();
      // 絞り込み（検索語・タグ）時とカテゴリ指定時は箇条書きと同じ順序で読む（#399。正本は src/sites.js の SORT_KEYS で、/api/sites がその順で返す。新着 recent もカテゴリ指定として扱い、API の新着の並びで読む。旧 ?cat= も categoryRequested に含む）。
      // おまかせ(mix) のサーバー側抽選は、絞り込みもカテゴリ指定も無いときだけ（どちらかがあると抽選の並びが箇条書きと食い違う）。新着(new) は従来の読み方
      if (sort === 'mix' && !filtered && !categoryRequested) { try { all = build(await loadMix()); serverMixed = true; } catch (e) { serverMixed = false; all = build(await loadFilteredSites()); } } // 抽選 API が無い・失敗したときは従来の読み方に落とす（表示は変えない）
      else all = build(await loadFilteredSites());
      renderList();
      if (document.activeElement === document.body) scroller.focus({ preventScroll: true });
      // globe.js は load 後に遅延読込されるため、最初のカードの向き移動を一度だけ遅れて再送する
      setTimeout(() => { if (list[current]) { lastPlace = ''; fly(list[current]); } }, 2600);
    }).catch(() => { scroller.className = 'f-scroll f-error'; scroller.textContent = t('error'); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
