// サイト名の選択と表示名の短縮（表示専用。データ・検索・照合には使わない）。app.js（一覧）・feed.js（縦フィード）・src/seo.js（SSR）が共有する 1 本（site-host.js と同じ流儀で globalThis に置く）。
// 正式名の選択は #167 の規則のまま: 画面の言語の名前（name_ja / name_en）があればそれ、無ければ言語共通の name。
// 短縮は #267: <title> 由来の長文（キャッチコピー・説明文を含む）がそのまま出るのを、可視テキストだけ先頭節＋40 文字に収める。
// 区切りの定義と上限 40 はデータ側の既存基準 scripts/enrich/quality.py の SEP / NAME_MAX に寄せる（表示側でだけ切る。データは変えない）。
(g => {
  const NAME_MAX = 40; // quality.py の NAME_MAX
  const REST_MIN = 20; // 第 2 節以降の合計がこれ以上なら「説明文が付いている」とみなして先頭節だけにする
  // 空白の文字集合は quality.py の re \s（Python の Unicode \s）と一致させる: JS の \s は U+FEFF を含み、Python が含む \x1c-\x1f と \x85（NEL）を含まないため、\s と書かず集合を明示する。
  const WS = ' \\t\\n\\v\\f\\r\\x1c-\\x1f\\x85\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
  const WS_RUN = new RegExp(`[${WS}]+`, 'g');
  const trimWs = s => s.replace(new RegExp(`^[${WS}]+|[${WS}]+$`, 'g'), '');
  // quality.py の SEP と同じ: 全角バー等は前後の空白なしでも区切り、ダッシュ・コロン・中点・スラッシュは空白に挟まれたとき（単語中の AC/DC・e-mail は切らない。閉じ括弧直後のスラッシュは除く）、ダッシュ類（–—―）は単独でも区切り。
  const SEP = new RegExp(`[${WS}]*[｜|│┃／][${WS}]*|[${WS}]+[–—―\\-−:：・][${WS}]+|[${WS}]+\\/[${WS}]+|(?<=[）)」』】])\\/[${WS}]*|[${WS}]*[–—―][${WS}]*`);
  const collapse = s => trimWs(String(s ?? '').replace(WS_RUN, ' ')); // quality.py の collapse と同じ（空白の連続を 1 つに畳み、端を落とす。\s の集合も上記のとおり一致）
  const len = s => [...s].length; // quality.py の len() と同じくコードポイント数（サロゲートペアを 1 文字と数える）
  // 注意: コードポイント単位なので、結合文字の並びや ZWJ 絵文字列のようなグラフェムクラスタの途中で切れる場合がある。
  // quality.py（Python の len() とスライス）への移植の一致を優先した意図的な仕様で、短縮は表示専用なので影響は見た目だけに留まる。

  // 先頭節が汎用語だけの名前は節切りしない（#267 レビュー）: 「公式サイト｜株式会社あいうえお…」を「公式サイト」だけにすると、どのサイトか分からなくなる。
  // 汎用語の集合は quality.py の _BOILER_EXACT（節まるごとがこの語だけならボイラープレートとみなす集合。SITE_TYPE と _SITE_TYPE_ONLY の語をすべて含む）を持ち、
  // 判定は quality.py の generic_clause と同じく NFKC + 小文字化 + 端の句読類除去で正規化してからの完全一致。部分一致はしない（「公式サイトウエダ」のような固有名の一部を汎用語扱いしないため）。
  // 既知の限界: 「AB｜…」のような短い略称が先頭節の名前は汎用語と区別できないため、このガードには当たらず従来どおり節切りされる。
  // 「通助｜…」のような短い正式名（固有名）を切るのが #267 の本命なので、「先頭節が短い」こと自体はガードの条件にしない。
  const GENERIC_FIRST = new Set([
    'トップページ', 'トップ', 'ホーム', 'ホームページ', 'top', 'home', 'top page', 'home page', 'homepage', 'welcome', 'ようこそ', 'index', 'メニュー',
    '公式サイト', '公式ホームページ', '公式ウェブサイト', '公式webサイト', '公式hp', '公式', 'オフィシャルサイト', 'オフィシャルホームページ', 'オフィシャル',
    'ウェブサイト', 'webサイト', 'website', 'web site', 'official', 'official site', 'official website', 'official web site', 'official homepage',
    'official home page', 'dealer site', 'official dealer site',
  ]);
  const genericFirst = c => GENERIC_FIRST.has(trimWs(c.normalize('NFKC').toLowerCase().replace(/^[ .!_\-|:/]+|[ .!_\-|:/]+$/g, '').replace(WS_RUN, ' ')));

  // 正式名（フル）: siteName(site, language)。aria-label・title など正式名を保つ場所はこちらを使う。
  const siteName = (site, language) => (site ? (language === 'ja' ? site.name_ja : site.name_en) || site.name : site) ?? '';

  // 短縮表示名: displayName(名前の文字列) / displayName(site, language) のどちらでも受けられるよう、文字列ならその文字列を、オブジェクトなら正式名を選んでから短縮する。
  const displayName = (nameOrSite, language) => {
    const full = collapse(typeof nameOrSite === 'string' ? nameOrSite : siteName(nameOrSite, language));
    if (!full) return full;
    const clauses = full.split(SEP).map(c => trimWs(c)).filter(Boolean);
    let result = full;
    if (clauses.length >= 2) {
      // 仕様（非対称は意図的）: 全体長 len(full) は区切り・空白込み＝実際に表示される文字列の長さで測る。
      // 一方 rest は後続節の「内容量」を測るものなので、区切りとその前後の空白を除いた、節文字数だけの合算にする。
      const rest = clauses.slice(1).reduce((sum, c) => sum + len(c), 0);
      // 2 節以上でも、全体が短く第 2 節以降も短い名前（短い 2 節名）は切らない。先頭節が汎用語だけの名前も切らない（上の GENERIC_FIRST）。
      if ((len(full) > NAME_MAX || rest >= REST_MIN) && !genericFirst(clauses[0])) result = clauses[0];
    }
    if (len(result) > NAME_MAX) result = [...result].slice(0, NAME_MAX).join('') + '…';
    return result;
  };

  siteName.display = displayName; // MiseSiteName.display(…) でも引けるように
  g.MiseSiteName = siteName;
  g.MiseSiteDisplayName = displayName;
})(globalThis);
