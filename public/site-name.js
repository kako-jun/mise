// サイト名の選択と表示名の短縮（表示専用。データ・検索・照合には使わない）。app.js（一覧）・feed.js（縦フィード）・src/seo.js（SSR）が共有する 1 本（site-host.js と同じ流儀で globalThis に置く）。
// 正式名の選択は #167 の規則のまま: 画面の言語の名前（name_ja / name_en）があればそれ、無ければ言語共通の name。
// 短縮は #267: <title> 由来の長文（キャッチコピー・説明文を含む）がそのまま出るのを、可視テキストだけ先頭節＋40 文字に収める。
// 区切りの定義と上限 40 はデータ側の既存基準 scripts/enrich/quality.py の SEP / NAME_MAX に寄せる（表示側でだけ切る。データは変えない）。
(g => {
  const NAME_MAX = 40; // quality.py の NAME_MAX
  const REST_MIN = 20; // 第 2 節以降の合計がこれ以上なら「説明文が付いている」とみなして先頭節だけにする
  // quality.py の SEP と同じ: 全角バー等は前後の空白なしでも区切り、ダッシュ・コロン・中点・スラッシュは空白に挟まれたとき（単語中の AC/DC・e-mail は切らない。閉じ括弧直後のスラッシュは除く）、ダッシュ類（–—―）は単独でも区切り。
  const SEP = /\s*[｜|│┃／]\s*|\s+[–—―\-−:：・]\s+|\s+\/\s+|(?<=[）)」』】])\/\s*|\s*[–—―]\s*/;
  const collapse = s => String(s ?? '').replace(/\s+/g, ' ').trim(); // quality.py の collapse と同じ（空白の連続を 1 つに）
  const len = s => [...s].length; // quality.py の len() と同じくコードポイント数（サロゲートペアを 1 文字と数える）

  // 正式名（フル）: siteName(site, language)。aria-label・title など正式名を保つ場所はこちらを使う。
  const siteName = (site, language) => (site ? (language === 'ja' ? site.name_ja : site.name_en) || site.name : site) ?? '';

  // 短縮表示名: displayName(名前の文字列) / displayName(site, language) のどちらでも受けられるよう、文字列ならその文字列を、オブジェクトなら正式名を選んでから短縮する。
  const displayName = (nameOrSite, language) => {
    const full = collapse(typeof nameOrSite === 'string' ? nameOrSite : siteName(nameOrSite, language));
    if (!full) return full;
    const clauses = full.split(SEP).map(c => c.trim()).filter(Boolean);
    let result = full;
    if (clauses.length >= 2) {
      const rest = clauses.slice(1).reduce((sum, c) => sum + len(c), 0);
      // 2 節以上でも、全体が短く第 2 節以降も短い名前（短い 2 節名）は切らない。
      if (len(full) > NAME_MAX || rest >= REST_MIN) result = clauses[0];
    }
    if (len(result) > NAME_MAX) result = [...result].slice(0, NAME_MAX).join('') + '…';
    return result;
  };

  siteName.display = displayName; // MiseSiteName.display(…) でも引けるように
  g.MiseSiteName = siteName;
  g.MiseSiteDisplayName = displayName;
})(globalThis);
