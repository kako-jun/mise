const $ = selector => document.querySelector(selector);
let categories = [], pickedSites = [], currentPath = [], currentSearch = null, currentTags = [], tagPath = [], pickIndex = 0, picksVisible = false, activityStats = null;
// 範囲（scope）: 国コード（小文字 2 文字。jp）、区画（国コード-区画。jp-13。URL は /jp/13/）、または all。ルート `/` は既定範囲の日本として扱う。scopes は選べる国・区画（サイトが 1 件以上あるもの）と件数。
const { DEFAULT_SCOPE, PAGE_SIZE }=globalThis.MiseFeedEntry;
let currentScope = DEFAULT_SCOPE, scopes = { total: 0, countries: [], regions: [] }, scopeToken = 0;
const scopeCache = new Map();
const storage = { get(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }, set(key, value) { try { localStorage.setItem(key, value); } catch (_) { /* Preferences remain active for this page. */ } } };
// 初期言語: 保存値（ja / en）を最優先。無ければ index.html の先頭インラインスクリプトがブラウザ言語から決めた <html data-initial-lang> を使う（判定は二重に持たない）。
let keepRequestOpen = false;
const initialLanguage = () => {
  const saved = storage.get('mise:language');
  if (saved === 'ja' || saved === 'en') return saved;
  return document.documentElement.dataset.initialLang === 'ja' ? 'ja' : 'en';
  // index.html の先頭スクリプトが決めた値（保険タイマーが lang を en に戻しても、遅れて動いた app.js は ja にできる）
};
let language = initialLanguage();
const endI18nPending = () => document.documentElement.classList.remove('i18n-pending');
let openExternalInNewTab = storage.get('mise:external-new-tab') === 'true';
const words = {
  ja: { tagline:'今だからこそ、ディレクトリ型検索エンジン。', recommendIntro:'サイトが見つからない場合は？', recommend:'推薦', searchLabel:'サイトを検索', top:'トップ', sample:'掲載サイト', noSites:'このカテゴリにサイトはありません。', noResults:'該当するサイトはありません。', back:'カテゴリ一覧に戻る', all:'すべてのサイト', results:q=>`「${q}」の検索結果`, concept:'広告や大手サイト多めの検索に疲れた人へ。\nまだ知らない独立サイトを見つける場所を提供しています。', author:'作者のサイト', about:'MISE について', underReview:'審査中', github:'作者のGitHub', linksLabel:'リンク', categoriesLabel:'カテゴリ一覧', locationLabel:'現在の階層', heading:'MISE — 今だからこそ、ディレクトリ型検索エンジン。', idle:'No activity yet', theme:'ダーク/ライト', lang:'English', error:'データを取得できませんでした。再読み込みしてください。', fallback:'', belongs:'カテゴリ', uncategorized:'未分類', picks:'ピックアップ', checked:'最終チェック', tags:'属性', newTab:'新しいタブで開く', externalOn:'外部リンクを別タブで開く: オン', externalOff:'外部リンクを別タブで開く: オフ', summaryTitle:'SITE INDEX', historyTitle:'RECENT REGISTRATIONS', totalLabel:'SITES', unavailable:'UNAVAILABLE', scopeLabel:'範囲', allWorld:'全世界', loadingMore:'読み込み中…', loadMore:'もっと見る', retry:'再試行', listError:'読み込めませんでした。', listEnd:n=>`ここまで（全 ${n} 件）`, remaining:n=>`あと ${n} 件`, totalCapped:n=>`該当 ${formatCap(n)} 件`, prevPage:'‹ 前のページ', tagsLabel:'絞り込みのタグ', tagRemove:n=>`タグ「${n}」を外す`, tagFilter:n=>`タグ「${n}」で絞り込む`, taggedSites:n=>`${n} のサイト`, tagsMax:'タグは5個までです。', feedEntry:'縦フィード', feedEntryTitle:'縦フィードで見る', listView:'箇条書き' },
  en: { tagline:'A directory search engine for today.', recommendIntro:'Can’t find a site?', recommend:'Recommend it', searchLabel:'Search sites', top:'Home', sample:'Listed sites', noSites:'No sites in this category.', noResults:'No sites found.', back:'Back to categories', all:'All sites', results:q=>`Results for “${q}”`, concept:'For those tired of search results dominated by ads and major sites.\nDiscover independent websites you have yet to find.', author:'Creator’s website', about:'About MISE', underReview:'Under review', github:'Creator on GitHub', linksLabel:'Links', categoriesLabel:'Categories', locationLabel:'Current location', heading:'MISE — A directory search engine for today.', idle:'No activity yet', theme:'Dark / light', lang:'日本語', error:'Could not load data. Please reload.', fallback:' (Japanese)', belongs:'Categories', uncategorized:'Uncategorized', picks:'Featured sites', checked:'Last checked', tags:'Tags', newTab:'Open in new tab', externalOn:'Open external links in new tabs: on', externalOff:'Open external links in new tabs: off', summaryTitle:'SITE INDEX', historyTitle:'RECENT REGISTRATIONS', totalLabel:'SITES', unavailable:'UNAVAILABLE', scopeLabel:'Scope', allWorld:'All world', loadingMore:'Loading…', loadMore:'Load more', retry:'Retry', listError:'Could not load more sites.', listEnd:n=>`End of list (${n} total)`, remaining:n=>`${n} more`, totalCapped:n=>`${formatCap(n)} matches`, prevPage:'‹ Previous page', tagsLabel:'Tag filters', tagRemove:n=>`Remove tag “${n}”`, tagFilter:n=>`Filter by tag “${n}”`, taggedSites:n=>`Sites tagged ${n}`, tagsMax:'Up to 5 tags.', feedEntry:'Vertical feed', feedEntryTitle:'Browse as a vertical feed', listView:'List view' }
};
Object.assign(words.ja, { reqTitle:'申請', reqNote:'申請は依頼です。叶うとは限りません。管理者が確認するまで、掲載の状態は何も変わりません。', reqType:'種類', reqAdd:'サイトを載せてほしい(推薦)', reqRemove:'自分のサイトを外してほしい(取り下げ)', reqCorrect:'掲載内容を直してほしい(訂正)', reqUrl:'サイトの URL', reqReason:'理由・詳細(必須)', reqSubmit:'送信', reqSending:'送信中…', reqOk:'受け付けました。', reqErr_invalid_url:'URL を確認してください(https://example.com/ の形。IP アドレスや内部ホストは不可)。', reqErr_invalid_type:'種類を選んでください。', reqErr_reason_required:'内容を入力してください。', reqErr_reason_too_long:'理由が長すぎます(1000 字まで)。', reqErr_invalid_reason:'HTML は使えません。', reqErr_rate_limited:'送信が多すぎます。しばらくしてからもう一度お試しください。', reqErr_too_large:'入力が大きすぎます。短くしてください。', reqErr_other:'送信できませんでした。時間をおいてもう一度お試しください。' });
Object.assign(words.en, { reqTitle:'Requests', reqNote:'A request is only a request. It may not be granted. Nothing changes until an administrator has reviewed it.', reqType:'Kind', reqAdd:'Add a site (recommend)', reqRemove:'Remove my site (opt out)', reqCorrect:'Correct a listing', reqUrl:'Site URL', reqReason:'Reason / details (required)', reqSubmit:'Send', reqSending:'Sending…', reqOk:'Received.', reqErr_invalid_url:'Check the URL (like https://example.com/; IP addresses and internal hosts are not accepted).', reqErr_invalid_type:'Choose a kind.', reqErr_reason_required:'Please enter the details.', reqErr_reason_too_long:'The reason is too long (max 1000 characters).', reqErr_invalid_reason:'HTML is not allowed.', reqErr_rate_limited:'Too many requests. Please try again later.', reqErr_too_large:'The input is too large. Please shorten it.', reqErr_other:'Could not send. Please try again later.' });
Object.assign(words.ja, { installText:'MISE をホーム画面に追加できます。', installAdd:'インストール', installLater:'あとで' });
Object.assign(words.en, { installText:'Add MISE to your home screen.', installAdd:'Install', installLater:'Not now' });
Object.assign(words.ja, { clearSearch: '検索語を消去' });
Object.assign(words.en, { clearSearch: 'Clear search' });
Object.assign(words.ja, { backToTop: '先頭へ戻って検索' });
Object.assign(words.en, { backToTop: 'Back to top and search' });
const t = key => words[language][key];
// サイト名: 画面の言語の名前（name_ja / name_en）があればそれ、無ければ言語共通の name（#167。どの言語でも名前は消えない）。正本は共有の public/site-name.js で、読み込み失敗でも名前は出すため同じ規則を保険に残す
const siteName = site => globalThis.MiseSiteName ? globalThis.MiseSiteName(site, language) : (language === 'ja' ? site.name_ja : site.name_en) || site.name;
// 表示名（#267）: 可視テキストだけ site-name.js で短縮する（正式名 siteName は aria-label・title 用にフルで保つ）。共有が無ければ短縮せず正式名を出す
const siteDisplayName = site => globalThis.MiseSiteDisplayName ? globalThis.MiseSiteDisplayName(site, language) : siteName(site);
const siteDescription = site => language === 'en' && site.description_en ? site.description_en : site.description_ja + t('fallback');
// カテゴリ名: 画面の言語の名前が空（空白のみ含む）なら他言語の名前で代替する（#328。サイト名 #167 と同型。カテゴリには言語共通名が無いので、両方空なら空文字になる＝呼び出し側が空リンクにしないよう扱う）
const name = category => [category[language === 'ja' ? 'name_ja' : 'name_en'], category[language === 'ja' ? 'name_en' : 'name_ja']].find(v => v && v.trim()) || '';
const activity = [];
const ACTIVITY_MAX_LINES = 5;
function activityLine(entry) { const line=document.createElement('div'); line.textContent=`> ${entry}`; return line; }
function logActivity(message) { const first=!activity.length; activity.push(message); while (activity.length > ACTIVITY_MAX_LINES) activity.shift(); if (first) { renderLog(); return; } const box=$('#activity-entries'); box.append(activityLine(message)); while (box.children.length > activity.length) box.firstElementChild.remove(); }
function renderLog() { $('#activity-entries').replaceChildren(...(activity.length ? activity.map(activityLine) : [Object.assign(document.createElement('div'), { textContent: t('idle') })])); }
// 範囲の表示名。all は「全世界」、国は国名（日英）。
// 範囲名 <-> URL のパス（jp-13 <-> /jp/13/）、範囲の国部分（jp-13 -> jp）。
const scopePath = scope => `/${scope.replace('-','/')}/`;
const scopeCountry = scope => scope.slice(0,2);
const scopeName = code => {
  if(code==='all') return t('allWorld');
  const country=window.MISE_COUNTRIES?.[code.slice(0,2).toUpperCase()]?.[language] ?? code.slice(0,2).toUpperCase();
  if(!code.includes('-')) return country;
  const region=window.MISE_REGIONS?.[code.toUpperCase()]?.[language] ?? code.toUpperCase();
  return `${region}${language==='ja'?'、':', '}${country}`;
};
function updateTitle() {
  const cur = currentPath.map(id => categories.find(x => x.id === id)).filter(Boolean);
  const place = currentScope === 'all' ? null : scopeName(currentScope);
  document.title = cur.length ? `${cur.map(name).join(' › ')}${place ? ` (${place})` : ''} — MISE` : place ? `MISE — ${place}: ${t('tagline')}` : `MISE — ${t('tagline')}`;
}
// データ取得前でも描ける静的部分。初回の英語→日本語のちらつきを、API 応答を待たずに抑える。
function applyStaticLanguage() {
  document.documentElement.lang = language;
  window.__miseReady = true;
  document.querySelectorAll('[data-i18n]').forEach(el => { const value=t(el.dataset.i18n); if (value) el.textContent=value; });
  document.querySelectorAll('[data-i18n-label]').forEach(el => { const value=t(el.dataset.i18nLabel); el.setAttribute('aria-label',value); if(el.hasAttribute('title')) el.title=value; });
  $('#query').setAttribute('aria-label',t('searchLabel'));
  { const fe=$('#feed-entry'); if(fe) fe.title=t('feedEntryTitle'); }
  renderReqStatus();
  updateExternalToggle();
  $('#language-toggle').title=t('lang'); $('#language-toggle').setAttribute('aria-label',t('lang'));
  renderLog();
  renderInstallBanner();
}
function applyLanguage(animate=false) {
  applyStaticLanguage();
  updateTitle();
  renderStats();
  renderScopeNav();
  keepRequestOpen = true; animateRedraw = animate; // 言語切替の再描画では申請フォームの開閉を変えない。範囲切替だけは一覧をフェードさせる
  try { if (currentSearch !== null) showResults(currentSearch); else showDirectory(currentPath, false); } finally { keepRequestOpen = false; animateRedraw = false; }
}
// サイトURLは http/https だけをリンクにする（javascript: 等は表に出さない）。
const safeHttpUrl = value => { try { const u=new URL(value); return u.protocol==='http:'||u.protocol==='https:' ? u.href : null; } catch (_) { return null; } };
function configureExternalLink(a) {
  if(a.classList.contains('site-newtab')) return; // 専用ボタンは常に別タブ（表示の出し入れは updateExternalToggle）
  const url=new URL(a.href,location.href);
  if(!['http:','https:'].includes(url.protocol) || url.origin===location.origin) return;
  if(openExternalInNewTab) { a.target='_blank'; a.rel='noopener noreferrer'; }
  else { a.removeAttribute('target'); a.removeAttribute('rel'); }
}
function updateExternalToggle() {
  const button=$('#external-toggle');
  button.setAttribute('aria-pressed',String(openExternalInNewTab));
  button.setAttribute('aria-label',t(openExternalInNewTab?'externalOn':'externalOff'));
  button.title=button.getAttribute('aria-label');
  document.querySelectorAll('a[href]').forEach(configureExternalLink);
  document.querySelectorAll('a.site-newtab').forEach(a=>{ a.hidden=openExternalInNewTab; });
}
// サイトのリンク右の「別タブで開く」ボタン（枠なしアイコン）。トグルがオンの間は hidden（全リンクが別タブで開くため）。
function newTabButton(href, name) {
  const a=document.createElement('a'); a.className='site-newtab'; a.href=href; a.target='_blank'; a.rel='noopener noreferrer';
  const label=language==='ja' ? `${name} を${t('newTab')}` : `Open ${name} in new tab`; // サイト名入りで他のボタンと区別可能にする
  a.setAttribute('aria-label',label); a.title=label; a.hidden=openExternalInNewTab;
  const ns='http://www.w3.org/2000/svg', svg=document.createElementNS(ns,'svg'), path=document.createElementNS(ns,'path');
  svg.setAttribute('viewBox','0 0 16 16'); svg.setAttribute('aria-hidden','true'); svg.setAttribute('focusable','false');
  path.setAttribute('d',globalThis.MiseFeedEntry.NEWTAB_ICON_PATH);
  svg.append(path); a.append(svg); return a;
}
$('#external-toggle').addEventListener('click',()=>{
  openExternalInNewTab=!openExternalInNewTab;
  storage.set('mise:external-new-tab',String(openExternalInNewTab));
  updateExternalToggle();
});
$('#language-toggle').addEventListener('click', () => { language=language==='ja'?'en':'ja'; storage.set('mise:language',language); applyLanguage(); });
$('#theme-toggle').addEventListener('click', () => { const theme=document.documentElement.dataset.theme==='dark'?'light':'dark'; document.documentElement.dataset.theme=theme; storage.set('mise:theme',theme); });


function renderStats() {
  $('#site-total').textContent = `${t('totalLabel')}${currentScope === 'all' ? '' : ` · ${currentScope.toUpperCase()}`}: ${activityStats ? fmtNum(activityStats.total) : t('unavailable')}`;
  const bars=$('#history-bars'); bars.replaceChildren();
  if(!activityStats) { bars.textContent='UNAVAILABLE'; return; }
  const days=new Map(activityStats.known_daily.map(d=>[d.day,d.count]));
  const maxCount=Math.max(0,...days.values());
  bars.style.setProperty('--count-digits', String(Math.max(1,...Array.from(days.values(),n=>String(n).length))));
  for(let i=6;i>=0;i--) {
    const date=new Date(); date.setUTCHours(0,0,0,0); date.setUTCDate(date.getUTCDate()-i);
    const day=date.toISOString().slice(0,10), count=days.get(day)||0;
    const item=document.createElement('div'); item.className='history-day'; const sr=document.createElement('span'); sr.className='visually-hidden'; sr.textContent=`${day}: ${count}`;
    const label=document.createElement('span'); label.className='history-date'; label.textContent=date.toLocaleDateString('en-US',{weekday:'short',timeZone:'UTC'});
    const bar=document.createElement('span'); bar.className='history-bar'; bar.setAttribute('aria-hidden','true'); bar.style.width=count>0&&maxCount>0?`max(3px, ${count/maxCount*100}%)`:'0';
    const track=document.createElement('span'); track.className='history-track'; track.setAttribute('aria-hidden','true'); track.append(bar);
    const number=document.createElement('span'); number.className='history-count'; number.textContent=fmtNum(count);
    label.setAttribute('aria-hidden','true'); number.setAttribute('aria-hidden','true'); item.append(sr,label,number,track); bars.append(item);
  }
}
// 範囲つきの URL（/jp/?category=…）。カテゴリの階層は従来どおりクエリ。
function categoryUrl(path, scope=currentScope) { return globalThis.MiseFeedEntry.directoryHref(scope,path); }
// 区画は /jp/13/ -> jp-13。サイトのある区画かはサーバーが確かめる（サイトの無い区画の URL はサーバーが 404 にする。ここでは確かめない）。
const scopeFromLocation = () => globalThis.MiseFeedEntry.scopeFromPath(location.pathname);
function link(label, path, callback) {
  const a=document.createElement('a'); a.href=categoryUrl(path); a.textContent=label;
  a.addEventListener('click', e=>{ if(e.button!==0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); callback(); });
  return a;
}
function categoryPath(id) {
  // 親参照が循環しているデータでも無限ループしないよう、訪問済みの id で打ち切る（#327。feed.js の categoryPath / rootCat と同じ方式）。
  // 1 回の反復で未訪問のカテゴリを 1 つ消費するので、深さ上限なしでもカテゴリ総数以下の反復で必ず終わる。
  // 循環時は辿れたところまで（重複なし・根→自身の順）を返す。
  const path=[]; const seen=new Set(); let node=categories.find(c=>c.id===id);
  while(node && !seen.has(node.id)) { seen.add(node.id); path.unshift(node.id); node=categories.find(c=>c.id===node.parent_id); }
  return path;
}
// 国旗（SVG。絵文字は Windows で国コード文字になるため使わない）。国コードが無い/表に無いサイトは出さない。
// 旗の画像は必要になった国のものだけ /flags/ から読み、無ければ旗ごと隠す。
function regionInfo(site) {
  const code=site.region_code;
  return window.MISE_REGIONS && /^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(code||'') && code.slice(0,2)===site.country_code ? window.MISE_REGIONS[code]||null : null;
}
// 区画（県・州）が分かるサイトだけ、旗の右に区画名を小さく出す。区画表に無ければ従来どおり旗のみ。
function countryFlag(site) {
  const code=site.country_code, info=window.MISE_COUNTRIES && /^[A-Z]{2}$/.test(code||'') ? (window.MISE_COUNTRIES[code] ?? { ja:code, en:code }) : null; // 旗の無いコードは国コードのバッジ（MiseCountry）で出す
  if(!info) return null;
  const region=regionInfo(site);
  const label=region ? `${info.ja} ${region.ja} / ${info.en} ${region.en}` : `${info.ja} / ${info.en}`;
  const wrap=document.createElement('span'); wrap.className='site-place'; wrap.setAttribute('role','img'); wrap.setAttribute('aria-label',label); wrap.title=label; wrap.dataset.country=code;
  if(region) wrap.dataset.region=site.region_code;
  const flag=document.createElement('span'); flag.className='site-flag'; flag.setAttribute('aria-hidden','true');
  flag.append(MiseCountry.el(code,{className:'',width:18,height:14,lazy:true})); wrap.append(flag);
  if(region) { const name=document.createElement('span'); name.className='site-region'; name.textContent=language==='ja'?region.ja:region.en; wrap.append(name); }
  return wrap;
}
// 地球を国へ向ける。PC: 行/旗のホバー・フォーカスで約300ms静止してから。スマホ: 旗または行（リンク以外）のタップ。リンクのクリックは従来どおり遷移のみ。
// 世界全体の見え方へ戻す（ロゴ・トップ・範囲 all）。一覧を描き直すときはホールドも解く（消えた行から pointerleave/focusout が来ないため）。
const resetGlobe=()=>window.dispatchEvent(new CustomEvent('mise-fly-reset'));
const releaseGlobe=()=>window.dispatchEvent(new CustomEvent('mise-fly-release'));
// サイト行を作り直す共通の入口。消える行からは pointerleave/focusout が来ないので、置換の前にホールドを解く（地球儀側は保持中でなければ何もしない）。
// 範囲を変えたときの地球儀: 国別範囲はその国へ、all は世界全体へ。範囲ナビ・地球儀の選択・戻る/進むで共通。
// 区画の範囲は区画の代表点（regions.js）へ、国は国の代表点へ。
function globeForScope(scope) {
  const region=scope.includes('-') ? window.MISE_REGIONS?.[scope.toUpperCase()] : null;
  const info=region || (scope==='all' ? null : window.MISE_COUNTRIES?.[scopeCountry(scope).toUpperCase()]);
  if(info && Number.isFinite(info.lat)) window.dispatchEvent(new CustomEvent('mise-fly-country',{detail:{lat:info.lat,lon:info.lon,hold:false,level:region?'region':'country'}})); else resetGlobe();
}
const HOVER_DELAY_MS=300;
// 区画（県・州）が分かるサイトは区画の代表点（国より近い距離）、無ければ国の代表点。
function flyToPlace(site,hold) {
  const country=window.MISE_COUNTRIES && window.MISE_COUNTRIES[site.country_code];
  const region=regionInfo(site), target=region||country; if(!target || !Number.isFinite(target.lat)) return; // 座標の無い国は地球を動かさない
  window.dispatchEvent(new CustomEvent('mise-fly-country',{detail:{lat:target.lat,lon:target.lon,hold,level:region?'region':'country'}}));
  logActivity(`look ${region?site.region_code:site.country_code}`);
}
function bindGlobeHover(row,flag,site) {
  let timer=0, flown=false;
  const start=()=>{ clearTimeout(timer); timer=setTimeout(()=>{ if(!row.isConnected) return; flown=true; flyToPlace(site,true); },HOVER_DELAY_MS); };
  // 地球を動かしていない（300ms未満で離れた）ときは release を出さない。
  const stop=()=>{ clearTimeout(timer); timer=0; if(flown) { flown=false; window.dispatchEvent(new CustomEvent('mise-fly-release')); } };
  row.addEventListener('pointerenter',e=>{ if(e.pointerType!=='touch') start(); });
  row.addEventListener('pointerleave',e=>{ if(e.pointerType!=='touch') stop(); });
  // キーボード操作のフォーカスだけ（リンクのタップ/クリックによるフォーカスでは動かさない）。
  row.addEventListener('focusin',e=>{ if(e.target.matches?.(':focus-visible')) start(); });
  row.addEventListener('focusout',e=>{ if(!row.contains(e.relatedTarget)) stop(); });
  // タップ（マウスのクリックも可）。ホールドなし＝離れて数秒で自動回転へ戻る。
  flag.addEventListener('click',()=>{ clearTimeout(timer); flown=false; flyToPlace(site,false); });
  // スマホ: 行のリンク・旗以外（説明文・メタ情報・余白）のタップでも所在地へ。click はスクロール/スワイプでは出ない。タイトルのリンクは遷移を妨げない。
  // 古い iOS Safari などは click が pointerType なしの MouseEvent になるため、直前の pointerdown/touchstart で入力種別を記録して判定する（pen も touch と同じ扱い）。
  let input={type:'',at:0};
  const note=type=>{ input={type,at:performance.now()}; };
  row.addEventListener('pointerdown',e=>note(e.pointerType));
  row.addEventListener('touchstart',()=>note('touch'),{passive:true});
  row.addEventListener('click',e=>{
    const type=performance.now()-input.at<500 ? input.type : (e.pointerType||'');
    if(type!=='touch' && type!=='pen') return;
    if(e.target.closest('a, button, .site-place')) return;
    clearTimeout(timer); flown=false; flyToPlace(site,false);
  });
}
// ---- タグ（#31）: 押すと検索バー横の取り消せるチップになり、検索語・範囲・カテゴリと AND で絞る。URL は ?tag=（複数は繰り返し）。 ----
const MAX_TAGS=5, TAG_SWAP_GUARD_MS=500;
// チップの ×: 文字ではなく SVG（フォントの字形に依存せず、ボタンの上下左右の中央に置く。#183）
const TAG_X_ICON='<svg aria-hidden="true" viewBox="0 0 8 8"><path d="M1 1l6 6M7 1l-6 6" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>';
let tagDown=null; // 直近の pointerdown で押されたタグリンク（click と同じ要素のときだけ受け付ける）
const tagLabel=tag=>(language==='en' && tag.en) ? tag.en : tag.ja;
const tagUrl=(key,scope=currentScope)=>{ const u=new URL(scopePath(scope),location.origin); u.searchParams.append('tag',key); return u.pathname+u.search; };
// 結果ページ/タグ付きの URL。タグが無ければ従来どおり（検索は ?q=、ディレクトリは ?category=）。
function stateUrl(scope=currentScope) {
  if(currentSearch===null) return categoryUrl(currentPath,scope);
  if(!currentTags.length) return `${scopePath(scope)}?q=${encodeURIComponent(currentSearch)}`;
  const u=new URL(scopePath(scope),location.origin);
  if(currentSearch) u.searchParams.set('q',currentSearch);
  tagPath.forEach(id=>u.searchParams.append('category',id));
  currentTags.forEach(tg=>u.searchParams.append('tag',tg.key));
  return u.pathname+u.search;
}
const tagActive=key=>currentTags.some(tg=>tg.key===key);
function tagLink(tag) {
  const a=document.createElement('a'); a.className='site-tag'; a.href=tagUrl(tag.ja); const text=document.createElement('span'); text.className='tag-label'; text.textContent=tagLabel(tag); a.append(text); a.dataset.tagKey=tag.ja;
  a.title=t('tagFilter')(tagLabel(tag));
  if(tagActive(tag.ja)) { a.classList.add('is-active'); a.setAttribute('aria-current','true'); }
  const born=performance.now();
  // ピックアップは 8 秒ごとに入れ替わる。押した瞬間に描画中だった要素のタグだけを使い、入れ替え直後（500ms 以内（pick-enter アニメと同じ長さ））の押下と、押下〜離す間の入れ替えは無視する。
  a.addEventListener('pointerdown', ()=>{ tagDown = (a.closest('#pick-list') && performance.now()-born<TAG_SWAP_GUARD_MS) ? null : a; });
  a.addEventListener('click', e=>{ if(e.button!==0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); const ok=e.detail===0 || tagDown===a || !a.closest('#pick-list'); tagDown=null; if(!ok) return; toggleTag(tag, !!a.closest('#directory-sites')); });
  return a;
}
function refreshTagLinks() {
  document.querySelectorAll('a.site-tag').forEach(a=>{ const on=tagActive(a.dataset.tagKey); a.classList.toggle('is-active',on); if(on) a.setAttribute('aria-current','true'); else a.removeAttribute('aria-current'); });
}
function renderChips() {
  const box=$('#tag-chips'); box.replaceChildren(); box.hidden=!currentTags.length;
  for(const tg of currentTags) {
    const chip=document.createElement('span'), label=document.createElement('span'), x=document.createElement('button'), n=tagLabel(tg);
    chip.className='tag-chip'; label.className='tag-label'; label.textContent=`#${n}`; x.type='button'; x.innerHTML=TAG_X_ICON; x.setAttribute('aria-label',t('tagRemove')(n)); x.title=t('tagRemove')(n);
    x.addEventListener('click',()=>{ toggleTag(tg, false); });
    chip.append(label,x); box.append(chip);
  }
  box.setAttribute('aria-label',t('tagsLabel'));
  refreshTagLinks();
}
// URL から来たタグは日本語名/英語名のキーだけなので、最初の結果が届いたら表示名（日英）を埋める。
function resolveTagLabels(items) {
  let changed=false;
  for(const tg of currentTags) {
    if(tg.resolved) continue;
    for(const it of items) { let ts=[]; try { ts=JSON.parse(it.tags_json||'[]'); } catch (_) { ts=[]; } const hit=ts.find(x=>x.ja===tg.key || x.en===tg.key); if(hit) { tg.key=hit.ja; tg.ja=hit.ja; tg.en=hit.en; tg.resolved=true; changed=true; break; } }
  }
  if(!changed) return;
  // 英語名で来たタグは日本語名へ正規化する（行の太字・チップ・URL を日本語名に揃え、同じタグの二重チップも防ぐ）。
  currentTags=currentTags.filter((tg,i)=>currentTags.findIndex(x=>x.key===tg.key)===i);
  renderChips(); if(currentSearch!==null) setResultTitle(currentSearch);
  if(currentSearch!==null && activeList && activeList.locKey===location.pathname+location.search) { const url=stateUrl(); if(location.pathname+location.search!==url) { history.replaceState(history.state,'',url); activeList.locKey=url; } }
}
// タグを付ける/外す。検索語（入力欄の文字）はそのまま残り、AND で絞る。履歴は 1 手ずつ積む（戻る/進むで復元）。
function showTagNotice() {
  const n=$('#tag-notice'); n.textContent=t('tagsMax'); n.hidden=false; clearTimeout(showTagNotice.timer); showTagNotice.timer=setTimeout(()=>{ n.hidden=true; },4000);
}
function toggleTag(tag, fromDirectory=false) {
  const i=currentTags.findIndex(tg=>tg.key===tag.ja);
  if(i>=0) { currentTags.splice(i,1); logActivity(`untag ${tag.ja}`); }
  else { if(currentTags.length>=MAX_TAGS) { logActivity(t('tagsMax')); showTagNotice(); return; }
    // カテゴリとの AND は、カテゴリ一覧の行から最初のタグを押したときだけ（検索結果・ピックアップからは範囲全体）。付いたあとは維持する。
    if(!currentTags.length) tagPath=fromDirectory ? [...currentPath] : [];
    currentTags.push({key:tag.ja,ja:tag.ja,en:tag.en??null,resolved:true}); logActivity(`tag ${tag.ja}`); }
  const q=$('#query').value.trim();
  if(q || currentTags.length) { currentSearch=q; const url=stateUrl(); if(location.pathname+location.search!==url) pushUrl(url); showResults(q); }
  else showDirectory(currentPath);
  // 画面（スマホは先頭が見えていないことが多い）を、検索バー（チップ）と結果の先頭が見える位置へ。ホバーは使わずタップで完結する。
  requestAnimationFrame(()=>requestAnimationFrame(()=>{ const row=document.querySelector('.search-row'); if(row.getBoundingClientRect().top<0) row.scrollIntoView({block:'start'}); }));
}
// リンク先のホスト名の表示（public/site-host.js。SSR の src/seo.js と縦フィードと共有する 1 本）
const siteHost = value => globalThis.MiseSiteHost ? globalThis.MiseSiteHost(value) : null; // site-host.js の読み込み失敗でも一覧は出す（ホスト名だけ出ない）
function renderSite(target, site, showCategories=false, position=null) {
  const li=document.createElement('li'), a=document.createElement('a'), p=document.createElement('p');
  if(position!==null) li.id=globalThis.MiseFeedEntry.sitePositionId(position);
  const href=safeHttpUrl(site.url); if(href) { a.href=href; configureExternalLink(a); }
  const displayName=siteDisplayName(site); a.textContent=displayName; p.textContent=siteDescription(site);
  if(language==='en' && !site.description_en) p.lang='ja';
  const icon=document.createElement('span'); icon.className='site-icon'; icon.setAttribute('aria-hidden','true'); icon.hidden=true;
  // 自サイト（R2 の /icon/<hash>.webp）に置いた画像だけを出す。第三者のサイトには表示時にアクセスしない。取れていないサイトは何も出さない（名前は左端から始まる）。
  // サイト名の左だけに出す。寸法は固定（18px）で、画像の読み込み前から出しておく（読み込み後に枠が現れて行がずれるのを避ける）。失敗したら枠ごと消す。
  const iconSrc = typeof site.favicon_url==='string' && /^\/icon\/[0-9a-f]{32}\.webp(\?v=[0-9a-z]{1,12})?$/.test(site.favicon_url) ? site.favicon_url
    : (site.favicon_path && /^\/icons\/[a-zA-Z0-9._-]+$/.test(site.favicon_path) ? site.favicon_path : null);
  if(iconSrc) {
    const img=document.createElement('img'); img.alt=''; img.width=16; img.height=16; img.decoding='async'; img.src=iconSrc;
    img.addEventListener('error',()=>{icon.hidden=true;icon.replaceChildren();}); icon.replaceChildren(img); icon.hidden=false;
  }
  const content=document.createElement('div'); content.className='site-content'; const head=document.createElement('div'); head.className='site-head'; const title=document.createElement('span'); title.className='site-title'; title.append(a); if(href) title.append(newTabButton(href,siteName(site))); // 新規タブボタンの aria-label・title は正式名フル（#267。短縮するのは可視テキストだけ）
  const host=siteHost(site.url);
  const bullet=document.createElement('span'); bullet.className='site-bullet'; bullet.setAttribute('aria-hidden','true'); head.append(bullet,icon,title); content.append(head);
  const registered=Date.parse(site.registered_at), age=Date.now()-registered;
  if(!site.bulk_import && Number.isFinite(registered) && age>=0 && age<globalThis.MiseFeedEntry.RECENT_DAYS*24*60*60*1000) { const tag=document.createElement('span'); tag.className='new-tag'; tag.textContent=' NEW'; title.append(tag); }
  content.append(p);
  const flag=countryFlag(site); if(flag) { title.append(flag); bindGlobeHover(li,flag,site); }
  if(host) { const hs=document.createElement('span'); hs.className='site-host'; hs.textContent=host; title.append(hs); } // 1 行目の最後（名前・新規タブ・NEW・国旗・ホスト名の順。スマホで長い名前だと折り返して次の行に落ちることがある＝既知・受け入れ済み）
  const meta=document.createElement('p'); meta.className='site-meta';
  const checkedDate=globalThis.MiseFeedEntry.checkedDate(site);
  meta.textContent=checkedDate ? `${t('checked')} ${checkedDate}` : '';
  let tags=[]; try { tags=JSON.parse(site.tags_json || '[]'); } catch (_) { tags=[]; }
  for(const tag of tags) { meta.append(' ',tagLink(tag)); }
  if(meta.textContent.trim()) content.append(meta); li.append(content);
  if(showCategories) {
    const row=document.createElement('p'); row.className='site-categories'; row.append(`${t('belongs')}: `);
    const ids=(site.category_ids||[]).filter(id=>categories.some(c=>c.id===id));
    if(!ids.length) row.append(t('uncategorized'));
    // 上部のパンくずと同じ構造: 各階層を個別のリンクにし、区切り ' › ' はリンクの外のテキスト（区切りに下線を付けない）
    ids.forEach((id,index)=>{
      if(index) row.append(' / ');
      const path=categoryPath(id);
      path.forEach((part,i)=>{
        if(i) row.append(' › ');
        const sub=path.slice(0,i+1);
        const label=name(categories.find(c=>c.id===part));
        // 両言語とも名前が無いカテゴリは空リンクにせず、id をテキストで出す（#328。名前が引けないときは id を出す、feed.js のカテゴリ別内訳と同じ流儀。階層の段数と区切りも保つ）
        if(label) row.append(link(label,sub,()=>{logActivity(`cd /${sub.join('/')}`);openCategory(sub);}));
        else row.append(part);
      });
    });
    content.append(row);
  }
  target.append(li);
}

// ---- 一覧のページング（カーソル方式 API + スクロールで追加読み込み。docs/design/ui.md） ----
// 1 つの一覧（カテゴリ直下 or 検索結果）= 1 つの list。key が同じなら描き直すだけで再取得しない（言語切替など）。
// 総件数が上限付き（API の total_capped）のときの表示。n は上限値（src/sites.js の TOTAL_CAP）で「1,000+」の形にする。
function formatCap(n) { return n.toLocaleString('en-US')+'+'; }
// 件数の桁区切り（#160 nit 3。表示言語に合わせる。101868 のような素の数字を出さない）
const fmtNum = n => Number(n).toLocaleString(language === 'ja' ? 'ja-JP' : 'en-US');
let activeList=null; const listIo=(typeof IntersectionObserver!=='undefined') ? new IntersectionObserver(entries=>{ if(activeList && entries.some(e=>e.isIntersecting)) activeList.loadMore(); },{rootMargin:'0px 0px 600px 0px'}) : null;
// 行を消す処理はここ 1 か所。消える行からは pointerleave/focusout が来ないので、置換の前に地球儀のホールドを解く（保持中でなければ地球側は何もしない）。追記読み込みは行を消さないので解除しない。
function clearListRows(ul) { releaseGlobe(); ul.replaceChildren(); }
const pageFromLocation=()=>globalThis.MiseFeedEntry.parsePage(new URLSearchParams(location.search).get('page'))??1;
function startList(opts) {
  if(activeList && activeList.key===opts.key) { activeList.opts={...opts,preserve:activeList.opts.preserve}; activeList.rerender(); return; }
  if(activeList) activeList.stop();
  // 一覧があるときだけ自前で位置を復元する（manual）。一覧の無い画面（トップ・子カテゴリだけの階層）はブラウザ標準の復元（auto）に任せる。履歴の項目ごとの設定なので遷移のたびに切り替える。
  history.scrollRestoration=opts.params ? 'manual' : 'auto';
  if(!opts.params) { activeList=null; clearListRows(opts.ul); opts.foot.replaceChildren(); return; }
  activeList=createList(opts); activeList.start();
}
// 復元を打ち切る操作は「実際にスクロールしようとした」ものだけ（wheel / touchmove / スクロール系のキー）。タップ・touchstart・pointerdown では捨てない（API が遅い間にタップしても y=0 で確定させない）。
const USER_MOVE=['wheel','touchmove','keydown'], SCROLL_KEYS=new Set(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' ','Spacebar']);
// 入力欄の中での Space・矢印・Home・End は文字入力・カーソル移動でありスクロールではない（復元を打ち切らない）。
const isEditable=el=>!!el && el.nodeType===1 && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable);
function createList(opts) {
  const L={ key:opts.key, opts, items:[], next:null, total:null, totalCapped:false, ended:false, loading:false, error:false, stopped:false, ctl:null, offset:(opts.startPage-1)*PAGE_SIZE, locKey:location.pathname+location.search, restore:null };
  // 状態表示の文言。上限付きの総件数は「あと N 件」を計算できないので「該当 1,000+ 件」と出す。末尾に着いたら読み込んだ件数が正確な総数。
  L.remainingText=()=>L.totalCapped ? t('totalCapped')(L.total) : t('remaining')(Math.max(0,L.total-L.offset-L.items.length));
  L.endText=()=>t('listEnd')(L.totalCapped ? L.offset+L.items.length : L.total);
  L.firstLoad=new Promise(r=>{ L.resolveFirst=r; });
  const foot=opts.foot, ul=opts.ul;
  const isDirectory=ul.id==='directory-sites';
  const renderRow=(site,index)=>renderSite(ul,site,!!opts.showCategories,L.offset+index+1);
  const saved=history.state && history.state.mise; const onMove=e=>{ if(e.type==='keydown' && (!SCROLL_KEYS.has(e.key) || isEditable(e.target))) return; L.userMoved=true; };
  // 復元中にユーザーが操作したら引き戻さない。監視は復元が終わる/失敗する/一覧を離れるときに外す。
  L.endRestore=()=>{ L.restore=null; for(const ev of USER_MOVE) removeEventListener(ev,onMove); };
  if(saved && saved.key===opts.key) { L.restore=saved; for(const ev of USER_MOVE) addEventListener(ev,onMove,{passive:true}); }
  const status=document.createElement('p'), live=document.createElement('p'), btn=document.createElement('button');
  status.className='list-status'; live.className='visually-hidden'; live.setAttribute('role','status'); live.setAttribute('aria-live','polite');
  btn.type='button'; btn.className='list-more'; btn.addEventListener('click',()=>L.loadMore(true));
  const prev=document.createElement('p'); prev.className='list-prev';
  L.render=()=>{
    const o=L.opts, ps=ul.parentNode.querySelector('#site-pager');
    // 最初の応答が来るまで（または最初の応答が失敗したら）、一覧と SSR のページ番号リンクには触らない（SSR の 1 ページ目を残す）。
    const hold=o.preserve && !L.items.length && (L.loading || L.error);
    if(!hold) { clearListRows(ul); L.items.forEach(renderRow); }
    const empty=!L.items.length && L.ended;
    status.textContent=L.loading ? t('loadingMore') : L.error ? t('listError') : L.ended ? (L.items.length ? L.endText() : '') : L.total!=null ? L.remainingText() : '';
    btn.textContent=t(L.error?'retry':'loadMore'); btn.hidden=!(L.error || (!listIo && !L.ended && !L.loading));
    if(empty) foot.replaceChildren(); else foot.replaceChildren(status,btn,live);
    if(hold) return;
    if(ps) { ps.hidden=true; ps.replaceChildren(); }
    prev.replaceChildren(); if(opts.startPage>1) { const a=document.createElement('a'); const u=new URL(location.href); u.searchParams.delete('page'); if(opts.startPage>2) u.searchParams.set('page',String(opts.startPage-1)); u.hash=''; a.href=u.pathname+u.search; a.textContent=t('prevPage'); a.rel='prev'; prev.append(a); ul.before(prev); } else prev.remove();
  };
  L.rerender=()=>{ L.render(); };
  L.stop=()=>{ L.stopped=true; L.resolveFirst(); L.endRestore(); L.ctl&&L.ctl.abort(); listIo&&listIo.unobserve(foot); };
  // 復元は 100 件ずつ要求する（?page=N の最初の要求だけは既定の件数のまま。offset の単位が変わるため）
  L.url=()=>{ const limit=L.restore && L.next ? 100 : 0; const u=new URLSearchParams({scope:currentScope}); for(const [k,v] of Object.entries(opts.params)) for(const x of [].concat(v)) u.append(k,x); if(L.next) u.set('cursor',L.next); else if(opts.startPage>1 && !L.items.length) u.set('page',String(opts.startPage)); if(limit) u.set('limit',String(limit)); return '/api/sites?'+u; };
  L.loadMore=async (force)=>{
    if(L.loading || L.stopped || (L.ended && !force)) return;
    L.loading=true; L.error=false; status.textContent=t('loadingMore'); btn.hidden=true; L.ctl=new AbortController();
    try {
      const r=await fetch(L.url(),{signal:L.ctl.signal}); if(!r.ok) throw Error('API');
      const d=await r.json(); if(L.stopped) return;
      const first=!L.items.length && L.total==null;
      const prevLength=L.items.length;
      L.items.push(...d.items); L.next=d.next_cursor; L.ended=!d.next_cursor; if(d.total!=null) { L.total=d.total; L.totalCapped=!!d.total_capped; }
      if(first) {
        L.render(); if(!opts.preserve) fadeIn(ul); opts.onTotal&&opts.onTotal(L.total,L.totalCapped);
        // SSR の行から API の行に描き直すと高さが変わるので、縦ビューの続きの行へ合わせ直す。
        const hash=location.hash;
        if(!L.restore && /^#site-row-\d+$/.test(hash)) requestAnimationFrame(()=>{
          if(!L.stopped && location.hash===hash) document.getElementById(hash.slice(1))?.scrollIntoView({block:'start'});
        });
      } else { d.items.forEach((s,i)=>renderRow(s,prevLength+i)); }
    } catch (e) { if(L.stopped) return; L.error=true; /* 復元は捨てない: 保存値を守り（復元中は保存しない）、再試行で続ける */ }
    L.loading=false; L.resolveFirst(); if(L.stopped) return;
    status.textContent=L.error ? t('listError') : L.ended ? (L.items.length ? L.endText() : '') : L.remainingText();
    btn.textContent=t(L.error?'retry':'loadMore'); btn.hidden=!(L.error || (!listIo && !L.ended));
    live.textContent=L.error ? t('listError') : L.ended && L.items.length ? L.endText() : '';
    if(L.restore && !L.error) { const w=L.restore; if(L.userMoved) L.endRestore(); else if(!L.ended && L.items.length<w.loaded) return L.loadMore(); else { L.endRestore(); scrollTo(0,w.y); } }
    if(!L.ended && !L.error && listIo) { listIo.unobserve(foot); listIo.observe(foot); }
  };
  L.start=()=>{
    if(!opts.preserve) clearListRows(ul);
    foot.replaceChildren(status,btn,live); status.textContent=t('loadingMore'); btn.hidden=true;
    // preserve のとき SSR の 1 ページ目とページ番号リンクは最初の応答まで残す。
    const ps=document.getElementById('site-pager'); if(ps && !opts.preserve) { ps.hidden=true; ps.replaceChildren(); }
    L.loadMore();
  };
  return L;
}
let saveTimer=0, listDirty=false; // listDirty: 最後の保存より後にスクロールした（未保存の位置がある）。件数だけ増えた場合は保存済みの位置が旧件数の範囲内なので対象外
addEventListener('scroll',()=>{ listDirty=true; clearTimeout(saveTimer); saveTimer=setTimeout(saveListState,150); },{passive:true});
// 結果を長く読んだあと、検索欄まで戻る。ページの状態・履歴は変えない。
const backToTop = $('#back-to-top');
const updateBackToTop = () => { backToTop.hidden = scrollY < innerHeight; };
addEventListener('scroll', updateBackToTop, {passive:true});
addEventListener('resize', updateBackToTop);
backToTop.addEventListener('click', () => {
  window.scrollTo({top:0, behavior:'instant'});
  $('#query').focus({preventScroll:true});
});
updateBackToTop();
// 離れる瞬間の再保存は、未保存の変化があるときだけ。離脱時にレイアウトが変わる環境（Playwright の hasTouch で (pointer: coarse) が外れ、行が縮んで scrollY が約 2000px 小さくなる）で、直前の正しい位置を縮んだ値で上書きしない。
addEventListener('pagehide',()=>{ if(listDirty || !(history.state && history.state.mise && activeList && history.state.mise.key===activeList.key)) saveListState(); });
// 画面を移る前（pushState の直前）に今の件数とスクロール位置を同期で保存する（scroll の遅延保存は遷移に間に合わないことがある）。
// フォルダの一覧から、同じ階層・範囲の縦ビューへ切り替える。範囲トップ（フォルダも検索も無い状態）でも出す（#178）:
// 絞り込み無しの縦ビューは範囲全体のミックス表示としてフィード側が対応しているので、隠す理由が無い。
function syncFeedEntry() {
  const a=$('#feed-entry');
  a.hidden=false;
  const url = new URL(currentSearch!==null ? stateUrl() : categoryUrl(currentPath), location.origin);
  // ページはフォルダ・絞り込みのある一覧だけの概念（範囲トップの一覧にページは無く、フィードもトップでは page を読まない。#178 レビュー）
  if((currentSearch!==null || currentPath.length) && pageFromLocation()>1) url.searchParams.set('page',String(pageFromLocation()));
  url.searchParams.set('view','feed');
  a.href=url.pathname+url.search;
}
function pushUrl(url,state=null) { saveListState(); history.pushState(state,'',url); }
function saveListState() { const L=activeList; if(!L || L.restore || L.locKey!==location.pathname+location.search) return; try { history.replaceState({...(history.state||{}),mise:{key:L.key,loaded:L.items.length,y:scrollY}},''); listDirty=false; } catch (_) { /* state is best-effort */ } }
// 一覧の入れ替えにだけ短いフェードを付ける（200ms）。画面（範囲・階層・検索語）が変わるときだけ。言語切替の再描画・SSR 初期表示・追記読み込みは対象外。
let lastViewKey=null, activeVt=null, vtPending=false, vtLive=false, vtSeq=0, fromPop=false, animateRedraw=false;
const VT_WAIT_MS=600;
const reducedMotion=()=>matchMedia('(prefers-reduced-motion: reduce)').matches;
function fadeIn(el) { if(reducedMotion() || vtLive) return; el.classList.remove('fade-in'); void el.offsetWidth; el.classList.add('fade-in'); }
// 画面全体（列）のフェード。1200px 以上は列の中に position:fixed のコーナーパネル・ピックアップがあり、列ごと opacity を動かすと 0 から点滅するので、一覧側（#directory/#results）だけにかける。
function fadeInView() {
  const col=$('#view-column'), parts=[$('#directory'),$('#results')], wide=matchMedia('(min-width: 1200px)').matches;
  [col,...parts].forEach(e=>e.classList.remove('fade-in'));
  if(wide) parts.forEach(fadeIn); else fadeIn(col);
}
function swapView(viewKey, animate, fn, noVt=false) {
  const changed=viewKey!==lastViewKey; lastViewKey=viewKey;
  // 入れ替え待ちの遷移がある間の同じ画面の再描画（戻る/進む・範囲切替後の applyLanguage）は、待機中の描画が行うので何もしない。
  if(!changed && vtPending) return;
  const seq=++vtSeq; // 後から別の画面が決まったら、古い遷移の描画コールバックは何もしない（URL と画面を食い違わせない）
  if(changed) vtPending=false;
  if(!animate || !changed || reducedMotion()) { fn(); return; }
  if(activeVt) { try { activeVt.skipTransition(); } catch (_) { /* already finished */ } }
  if(document.startViewTransition && !noVt) {
    vtPending=true;
    // 新しい画面の最初のページ（上限 600ms）を待ってから描画を確定する。旧→空→新の二段にしない。時間切れなら行は後からフェードインする。
    const vt=activeVt=document.startViewTransition(async()=>{
      if(seq!==vtSeq) return;
      vtPending=false; vtLive=true;
      try { fn(); const L=activeList; if(L && L.firstLoad) await Promise.race([L.firstLoad,new Promise(r=>setTimeout(r,VT_WAIT_MS))]); } finally { vtLive=false; }
    });
    vt.ready.catch(()=>{}); vt.updateCallbackDone.catch(()=>{}); // skipTransition() で捨てられた遷移の拒否を未捕捉にしない
    vt.finished.catch(()=>{}).finally(()=>{ if(activeVt===vt) activeVt=null; });
    return;
  }
  fn(); fadeInView();
}
let viewShown=false;
function showDirectory(path, updateHistory=true, preserveSsr=false, {toTop=false}={}) {
  const first=!viewShown; viewShown=true;
  currentPath=path; currentSearch=null; currentTags=[]; tagPath=[]; renderChips(); // 描画が遅れても、以降の再描画（applyLanguage 等）は新しい画面を指す
  // URL は遷移の描画を待たず同期で確定する（遷移中に戻るを押しても URL と画面が食い違わない）
  if(updateHistory && location.pathname+location.search!==categoryUrl(path)) pushUrl(categoryUrl(path));
  swapView(`${currentScope}|${path.join('/')}|`, (!keepRequestOpen || animateRedraw) && !preserveSsr && !first, ()=>{ showDirectoryNow(path, updateHistory, preserveSsr); if(toTop) scrollTo(0,0); }, fromPop && !path.length); // 戻る/進むで一覧の無い画面（ブラウザ標準のスクロール復元）へ戻るときは、描画を同期にする
}
// 画面内の操作（link() のリンク・ロゴ・検索結果の「カテゴリに戻る」）でカテゴリ画面を開くときは、新しい画面を先頭から見せる。scrollTo は描画の中: pushUrl() が前の画面の位置を保存した後で、View Transition では startViewTransition のキャプチャ後。旧像の見え方は既存仕様（style.css の列の上端揃え）。
function openCategory(path) { showDirectory(path,true,false,{toTop:true}); }
function showDirectoryNow(path, updateHistory, preserveSsr) {
  syncFeedEntry();
  if(!keepRequestOpen) setRequestOpen(false);
  currentPath=path; currentSearch=null; currentTags=[]; tagPath=[]; renderChips(); updateTitle(); $('#directory').hidden=false; $('#results').hidden=true;
  const crumbs=$('#breadcrumbs'), box=$('#categories'), siteBox=$('#directory-sites'); crumbs.replaceChildren(); box.replaceChildren();
  if(path.length) {
    crumbs.append(link(t('top'),[],()=>{logActivity('cd /');openCategory([]);resetGlobe();}));
    path.forEach((id,i)=>{ crumbs.append(' › '); const c=categories.find(x=>x.id===id); const label=name(c);
      // 両言語とも名前が無いカテゴリは空リンクにせず、id をテキストで出す（#346。#328 の末端側と同じ流儀。階層の段数と区切りも保つ）
      if(i===path.length-1) crumbs.append(document.createTextNode(label||id));
      else if(label) crumbs.append(link(label,path.slice(0,i+1),()=>{logActivity(`cd /${path.slice(0,i+1).join('/')}`);openCategory(path.slice(0,i+1));}));
      else crumbs.append(id); });
  }
  const children=categories.filter(c=>c.parent_id===(path.at(-1)??null));
  for(const c of children) { if(c===globalThis.MiseFeedEntry.recentFolder) { box.append(renderRecentFolder(c), renderProgressEntry()); continue; } const next=[...path,c.id], div=document.createElement('div'),h=document.createElement('h2'); div.className='category'+(c.site_count?'':' is-empty'); h.append(link(`${name(c)} (${fmtNum(c.site_count)})`,next,()=>{logActivity(`cd /${next.join('/')}`); openCategory(next);})); const hd=document.createElement('div'); hd.className='site-head'; const bl=document.createElement('span'); bl.className='site-bullet'; bl.setAttribute('aria-hidden','true'); const ci=document.createElement('span'); ci.className='site-icon cat-icon'; ci.setAttribute('aria-hidden','true'); hd.append(bl,ci,h); div.append(hd); if(!path.length){const p=document.createElement('p');p.className='sub';categories.filter(x=>x.parent_id===c.id).forEach((x,k)=>{ if(k) p.append(' / '); const s=document.createElement('span'); s.textContent=name(x); p.append(s); });div.append(p);} box.append(div); }
  $('#picks').hidden=false; renderPick();
  const pageNo=path.length ? pageFromLocation() : 1;
  const listKey=`${currentScope}|${path.join('/')}|${pageNo}`;
  // 同じ一覧の言語切替では取得済みの件数を保ち、別一覧の取得中は旧件数を隠す。
  if(!preserveSsr && activeList?.key!==listKey) $('#sample-label').hidden=true;
  startList({ key:listKey, ul:siteBox, foot:$('#directory-foot'), params:path.length?{category:path.at(-1)}:null, startPage:pageNo, preserve:!!preserveSsr,
    onTotal:(total,capped)=>{ $('#sample-label').hidden=!path.length; $('#sample-count').textContent=`(${capped ? formatCap(total) : total.toLocaleString('en-US')})`; $('#directory-empty').hidden=!!children.length || !!total || !path.length; } });
  if(!path.length) { $('#sample-label').hidden=true; $('#directory-empty').hidden=true; }
}
function renderRecentFolder(folder) {
  const path=[folder.id], div=document.createElement('div'), head=document.createElement('div');
  div.className='category category-recent'; head.className='site-head';
  const bullet=document.createElement('span'), icon=document.createElement('span');
  bullet.className='site-bullet'; bullet.setAttribute('aria-hidden','true');
  icon.className='site-icon cat-icon'; icon.setAttribute('aria-hidden','true');
  const heading=document.createElement('h2'), feed=document.createElement('a');
  feed.className='recent-feed'; feed.href=globalThis.MiseFeedEntry.feedEntryHref(currentScope,path);
  feed.rel='nofollow'; feed.textContent=name(folder); heading.append(feed);
  head.append(bullet,icon,heading); div.append(head);
  return div;
}
// 進捗（/progress/）への入口（#415）。カテゴリではなく「審査中」の状態へのリンクなので、カテゴリ一覧の並びに倣った行の形で新着フォルダの直下にだけ出す（トップ階層のみ。新着フォルダ自体がトップ階層にしか現れない）。フッタ下部の仮リンクは廃止した。
function renderProgressEntry() {
  const div=document.createElement('div'), head=document.createElement('div');
  div.className='category category-progress'; head.className='site-head';
  const bullet=document.createElement('span'), icon=document.createElement('span');
  bullet.className='site-bullet'; bullet.setAttribute('aria-hidden','true');
  icon.className='site-icon cat-icon'; icon.setAttribute('aria-hidden','true');
  const heading=document.createElement('h2'), link=document.createElement('a');
  link.className='progress-entry'; link.href='/progress/'; link.textContent=t('underReview');
  heading.append(link);
  head.append(bullet,icon,heading); div.append(head);
  return div;
}
// 描いたときの抽選結果と言語。検索の画面は入力のたびに呼ばれるので、どちらかが変わった（まだ描いていないを含む）ときだけ描き直す。
let drawnPicks=null, drawnLanguage=null;
function refreshPick() { if(drawnPicks!==pickedSites || drawnLanguage!==language) renderPick(); }
function renderPick(dir=1) {
  const list=$('#pick-list'); drawnPicks=pickedSites; drawnLanguage=language;
  list.classList.toggle('is-prev',dir<0);
  // 入れ替えで行が消えても、フォーカス位置と地球儀のホールドを残さない（pointerleave/focusout は来ない）。
  const links=[...list.querySelectorAll('a')], focusIdx=links.indexOf(document.activeElement);
  if(focusIdx>=0 || list.matches(':hover')) window.dispatchEvent(new CustomEvent('mise-fly-release'));
  list.replaceChildren();
  if(!pickedSites.length) return;
  // 高さを一番高い 1 件に合わせるため、全件を同じ升目に重ねて描く（#297）。表示中の 1 件は常に先頭の li で、残りは .pick-idle（不可視）。
  pickedSites.forEach((_,i)=>{ renderSite(list,pickedSites[(pickIndex+i)%pickedSites.length],true); if(i) list.lastElementChild.className='pick-idle'; });
  if(focusIdx>=0){ const nl=list.firstElementChild.querySelectorAll('a'); nl[Math.min(focusIdx,nl.length-1)]?.focus({preventScroll:true}); }
}
const picks=$('#picks');
if(typeof IntersectionObserver!=='undefined') new IntersectionObserver(entries=>{picksVisible=entries[0].isIntersecting;}).observe(picks); else picksVisible=true;
// ---- ピックアップの切替（自動 8 秒 / 横スワイプ / 左右キー、#113）。規則は docs/design/ui.md のピックアップ。 ----
const PICK_AUTO_MS=8000, PICK_HISTORY_MAX=5, SWIPE_MIN_PX=40, SWIPE_DOMINANCE=1.5;
let pickHistory=[], pickTimer=0, pickSwiped=false, pickSwipedTimer=0;
const pickStatus=document.createElement('div'); pickStatus.className='visually-hidden'; pickStatus.setAttribute('role','status'); picks.append(pickStatus);
function startPickTimer() {
  clearInterval(pickTimer);
  pickTimer=setInterval(()=>{
    if(pickedSites.length<2 || picks.hidden || !picksVisible || document.hidden || reducedMotion()) return;
    stepPick(1,false);
  },PICK_AUTO_MS);
}
// dir=1: 次、dir=-1: 前（履歴を戻る。尽きたら何もしない）。manual のときだけ支援技術へ知らせ、自動入れ替えのタイマーを再始動する。
function stepPick(dir, manual) {
  if(pickedSites.length<2) return false;
  if(dir>0) { pickHistory.push(pickIndex); if(pickHistory.length>PICK_HISTORY_MAX) pickHistory.shift(); pickIndex=(pickIndex+1)%pickedSites.length; }
  else if(pickHistory.length) pickIndex=pickHistory.pop(); else return false;
  renderPick(dir);
  if(manual) {
    startPickTimer();
    const n=pickedSites.length;
    pickStatus.textContent=`${t('picks')} ${pickIndex%n+1} / ${n}: ${siteDisplayName(pickedSites[pickIndex%n])}`;
  }
  return true;
}
// 履歴が尽きて前へ戻れないときの控えめな弾み（reduced-motion では出さない）
function nudgePick() {
  if(reducedMotion()) return;
  $('#pick-list').animate?.([{transform:'translateX(0)'},{transform:'translateX(10px)'},{transform:'translateX(0)'}],{duration:180,easing:'ease-out'});
}
let pickDrag=null;
// 言語切替で古い言語の読み上げ文言が残らないよう、切替時に空にする
$('#language-toggle').addEventListener('click',()=>{ pickStatus.textContent=''; });
const abortPickDrag=()=>{
  pickDrag=null;
  removeEventListener('pointerup',endPickDrag,true); removeEventListener('pointercancel',endPickDrag,true);
};
// 枠外で離した等で pointerup が届かなくても、window で受けて後始末する
function endPickDrag(e){ if(pickDrag && pickDrag.id===e.pointerId) abortPickDrag(); }
picks.addEventListener('pointerdown',e=>{
  if(pickDrag && !e.isPrimary) { abortPickDrag(); return; } // 2 本目以降の指（ピンチ等）はスワイプにしない
  if(!e.isPrimary || (e.pointerType==='mouse' && e.button!==0)) return;
  pickSwiped=false; clearTimeout(pickSwipedTimer);
  pickDrag={id:e.pointerId,x:e.clientX,y:e.clientY,done:false};
  addEventListener('pointerup',endPickDrag,true); addEventListener('pointercancel',endPickDrag,true);
});
picks.addEventListener('pointermove',e=>{
  const d=pickDrag; if(!d || d.id!==e.pointerId) return;
  // pointerup を取り逃した場合の保険（macOS の ctrl+クリックでコンテキストメニューが mouseup を取る、ドラッグ中のフォーカス喪失など）。ボタンなしの移動で状態を捨てる
  if(e.pointerType==='mouse' && e.buttons===0) { abortPickDrag(); return; }
  if(d.done) return;
  const dx=e.clientX-d.x, dy=e.clientY-d.y;
  if(Math.abs(dx)<SWIPE_MIN_PX || Math.abs(dx)<Math.abs(dy)*SWIPE_DOMINANCE) return;
  d.done=true; pickSwiped=true; tagDown=null;
  clearTimeout(pickSwipedTimer); pickSwipedTimer=setTimeout(()=>{pickSwiped=false;},600);
  const sel=getSelection(); if(sel && sel.rangeCount && picks.contains(sel.getRangeAt(0).commonAncestorContainer)) sel.removeAllRanges();
  if(!stepPick(dx<0 ? 1 : -1, true)) nudgePick();
});
// ネイティブの dragstart は押下中に数 px 動いた時点で出るため、pickDrag（押下〜離すまで存在）がある間は常に止まる。
// つまりピックアップ内リンクのマウスドラッグ（ブックマークバー/新タブへ）はできない。スワイプを優先する意図的なトレードオフ
// （Cmd/Ctrl/中ボタン/右クリックでの新タブ・コンテキストメニュー、キーボードは従来どおり使える）
picks.addEventListener('dragstart',e=>{ if(pickDrag) e.preventDefault(); });
// スワイプ・ドラッグの最後の pointerup が、タグ/リンクの click を誤発火させない（キャプチャ段階で止める）。キーボード由来（detail 0）は対象外
picks.addEventListener('click',e=>{ if(pickSwiped && e.detail!==0) { pickSwiped=false; e.preventDefault(); e.stopPropagation(); } },true);
picks.addEventListener('keydown',e=>{
  if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||(e.key!=='ArrowLeft'&&e.key!=='ArrowRight')) return;
  e.preventDefault(); stepPick(e.key==='ArrowRight' ? 1 : -1, true);
});
startPickTimer();
function showResults(query) {
  const first=!viewShown; viewShown=true;
  currentSearch=query; renderChips();
  swapView(`${currentScope}||${query}|${currentTags.map(tg=>tg.key).join('\n')}|${currentTags.length?tagPath.join('/'):''}`, (!keepRequestOpen || animateRedraw) && !first, ()=>showResultsNow(query));
}
function setResultTitle(query) {
  const tagText=currentTags.map(tg=>`#${tagLabel(tg)}`).join(' ');
  $('#result-title').textContent=currentTags.length ? (query ? `${t('results')(query)} ${tagText}` : t('taggedSites')(tagText)) : query?t('results')(query):t('all');
}
function showResultsNow(query) {
  syncFeedEntry();
  if(!keepRequestOpen) setRequestOpen(false);
  currentSearch=query; $('#directory').hidden=true; $('#picks').hidden=false; $('#results').hidden=false; refreshPick();
  // タグがあるときは現在のカテゴリ階層とも AND（タグ押下でカテゴリは変えない）。タグなしの検索は従来どおり範囲全体。
  const tagKeys=currentTags.map(tg=>tg.key), cat=tagKeys.length ? tagPath.at(-1) : undefined;
  setResultTitle(query); $('#empty').hidden=true;
  const resultPage=pageFromLocation();
  // ローマ字検索（#9）: ローマ字の語はブラウザ側でカタカナに変換してから検索へ渡す（public/romaji.js）。見出し・URL・入力欄は利用者の入力のまま。
  // 変換した検索が 0 件なら、変換前の入力でもう一度だけ検索する（youtube のような英字の固有名詞を変換が壊さないための受け皿。空表示は受け皿の結果が出るまで出さない）。
  const converted=globalThis.MiseRomaji ? globalThis.MiseRomaji.expandQuery(query) : query;
  const run=(q,raw)=>startList({ key:`${currentScope}|?q|${query}|${tagKeys.join('\n')}|${cat??''}|${resultPage}${raw?'|raw':''}`, ul:$('#result-list'), foot:$('#result-foot'), params:{q,...(tagKeys.length?{tag:tagKeys}:{}),...(cat?{category:cat}:{})}, startPage:resultPage, showCategories:true,
    onTotal:total=>{ const retry=!total && !raw && q!==query; $('#empty').hidden=!!total || retry; if(activeList) resolveTagLabels(activeList.items); if(retry) run(query,true); } });
  run(converted,false);
}
function updateSearch() {
  const q=$('#query').value.trim();
  if(q || currentTags.length) { commitSearchUrl(q); showResults(q); } else { if(!leaveSearchUrl()) showDirectory(currentPath, false); }
}
// 検索（?q= / ?tag=）の URL 反映（#99）。カテゴリ等から検索に入る最初の 1 回だけ pushState、検索中の語の変更は replaceState（入力のたびに履歴を積まない）。
const inSearchUrl=()=>{ const sp=new URLSearchParams(location.search); return sp.has('q') || sp.has('tag'); };
function commitSearchUrl(q) {
  const was=inSearchUrl(); currentSearch=q; const url=stateUrl();
  if(location.pathname+location.search===url) return;
  if(was) history.replaceState(history.state,'',url); else pushUrl(url,{searchPushed:true});
}
// 検索を空にして戻るとき URL を検索の項目のままにしない（#102。仕様は docs/design/ui.md）。
// 返り値 true = history.back() 済みで、描画は popstate が行う（呼び出し側は描画しない）。false = 呼び出し側が showDirectory する。
let leavingSearch=false, leavingTimer=0;
function leaveSearchUrl() {
  if(leavingSearch) return true;
  if(!inSearchUrl()) return false;
  if(history.state && history.state.searchPushed) {
    leavingSearch=true;
    leavingTimer=setTimeout(()=>{ // popstate が来なかったときの安全弁
      if(!leavingSearch) return; leavingSearch=false;
      if(!$('#query').value.trim() && !currentTags.length && inSearchUrl()) { history.replaceState(null,'',categoryUrl(currentPath)); showDirectory(currentPath,false); }
    },1000);
    history.back(); return true;
  }
  const url=categoryUrl(currentPath); if(location.pathname+location.search!==url) history.replaceState(null,'',url);
  return false;
}
let reqStatus = null;
let searchTimer=0; const updateSearchSoon=()=>{ clearTimeout(searchTimer); searchTimer=setTimeout(updateSearch,250); };
$('#search-clear').addEventListener('click',()=>{ const input=$('#query'); input.value=''; input.dispatchEvent(new Event('input',{bubbles:true})); input.focus(); });
let composing = false;
$('#query').addEventListener('compositionstart',()=>{composing=true;});
$('#query').addEventListener('compositionend',()=>{composing=false;updateSearchSoon();});
$('#query').addEventListener('input',event=>{if(!composing && !event.isComposing) updateSearchSoon();});
$('#search-form').addEventListener('submit',e=>{e.preventDefault();clearTimeout(searchTimer);if(composing) return;const q=$('#query').value.trim();if(q) {logActivity(`search ${q}`);commitSearchUrl(q);showResults(q);} else if(currentTags.length) {commitSearchUrl(q);showResults(q);} else {if(!leaveSearchUrl()) showDirectory(currentPath,false);}});
for(const ev of ['pointerdown','focus','contextmenu']) $('#feed-entry').addEventListener(ev,syncFeedEntry); // 押す直前・右クリック/フォーカスのときに href を今の状態へ
$('#clear').addEventListener('click',e=>{e.preventDefault();openCategory(currentPath);}); // カテゴリへ戻るとタグのチップも外れる
$('#home-link').addEventListener('click',e=>{if(e.button!==0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)return;e.preventDefault();logActivity('cd /');$('#query').value='';openCategory([]);resetGlobe();});
function renderReqStatus(){const st=$('#req-status');if(!reqStatus){st.textContent='';return;}st.textContent=t(reqStatus.key);st.dataset.state=reqStatus.state;}
$('#request-form').addEventListener('submit',async e=>{
  e.preventDefault(); const f=e.currentTarget, st=$('#req-status'), btn=$('#req-submit');
  const show=(key,state)=>{reqStatus={key,state};renderReqStatus();};
  if(btn.getAttribute('aria-disabled')==='true') return; // 二重送信ガード(disabled にするとフォーカスが外れて Esc が効かなくなる)
  btn.setAttribute('aria-disabled','true'); show('reqSending','info');
  try {
    const res=await fetch('/api/requests',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:f.type.value,url:f.url.value,reason:f.reason.value,website:f.website.value})});
    if(res.ok){ show('reqOk','ok'); f.url.value=''; f.reason.value=''; }
    else { const j=await res.json().catch(()=>({})); show(t('reqErr_'+j.error)?'reqErr_'+j.error:(res.status===429?'reqErr_rate_limited':'reqErr_other'),'error'); }
  } catch(_) { show('reqErr_other','error'); }
  finally { btn.removeAttribute('aria-disabled'); }
});
// 申請フォームの開閉。開いている間はカテゴリ一覧(パンくず・カテゴリ)を隠す(CSS の .req-open。再描画されても取り残されない)。
function setRequestOpen(open, focus) {
  const m=$('#recommend'), link=$('#recommend-link');
  m.hidden=!open; link.setAttribute('aria-expanded',String(open)); document.documentElement.classList.toggle('req-open',open);
  if(focus) (open?$('#req-type'):link).focus();
}
$('#recommend-link').addEventListener('click',e=>{e.preventDefault();setRequestOpen($('#recommend').hidden,true);});
document.addEventListener('keydown',e=>{ if(e.key==='Escape' && !e.defaultPrevented && !$('#recommend').hidden){ e.preventDefault(); setRequestOpen(false,true); } });
// 範囲切替。国は通常の <a href="/us/"> で、修飾キー付き・中クリックはブラウザ任せ。
const SCOPE_ICON = '<svg class="scope-globe" aria-hidden="true" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.2"/><ellipse cx="8" cy="8" rx="2.8" ry="6.2"/><path d="M1.8 8h12.4"/></svg>';
const SCOPE_CARET = '<svg class="scope-dd-caret" aria-hidden="true" viewBox="0 0 16 16"><path d="M4 6.5 8 10.5 12 6.5"/></svg>';
// 国名は Intl.DisplayNames（countries.js の MiseCountry.name）。全 ISO コードが国名になり、ISO に無いコードはコードのまま。
const countryLabel = (code,lang=language) => MiseCountry.name(code,lang); // 国名は Intl.DisplayNames（countries.js）。表に無いコードはコードのまま
const ddWords = () => window.MISE_SCOPE_DD_WORDS[language];
const scopeIcon = code => MiseCountry.el(code); // 旗が無い・読めない国は国コードのバッジ（countries.js の MiseCountry に集約）
const iconNode = icon => { if(icon instanceof Node) return icon; const tpl=document.createElement('template'); tpl.innerHTML=icon; return tpl.content.firstElementChild; };
const scopeClickable = e => !(e.button!==0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey);
function scopeItem(code, label, count, icon) { // 地球の項目と、国が 1 つ以下のときの国旗の項目
  const li=document.createElement('li'), a=document.createElement('a');
  a.className='scope-item'; a.href=scopePath(code); if(code===currentScope) a.setAttribute('aria-current','page'); else if(currentScope.includes('-') && code===scopeCountry(currentScope)) a.setAttribute('aria-current','true'); // 区画の範囲では、その国を「いま居る国」として示す
  a.append(iconNode(icon));
  const note=code==='all' ? ddWords().note : ''; // 全世界の件数には所在国が未設定のサイトも入る（国の合計と一致しない。#229）
  a.setAttribute('aria-label',ddWords().row(label,count)+(note?`, ${note}`:'')); a.title=label+(note?` — ${note}`:'');
  const c=document.createElement('span'); c.className='scope-count'; c.textContent=fmtNum(count);
  a.append(c);
  a.addEventListener('click',e=>{ if(!scopeClickable(e)) return; e.preventDefault(); chooseScope(code); });
  li.append(a); return li;
}
// 国ドロップダウン（#291）。構造は src/seo.js の scopeNavHtml と同じ（scripts/check-scope-nav-parity.mjs が突き合わせる）。
// 行は 全世界 + 国コード順。検索語は日本語名・英語名・国コード。開く/閉じるは hidden（style.css に [hidden]{display:none} を併記）。
const ddNorm = s => String(s).normalize('NFKC').toLowerCase().trim();
let ddRows = []; // [{ li, hay }]。いまの #scope-nav の行（検索で絞る対象）
function ddEls() { const root=$('#scope-nav .scope-dd'); return root ? { root, btn:root.querySelector('.scope-dd-btn'), back:root.querySelector('.scope-dd-backdrop'), panel:root.querySelector('.scope-dd-panel'), input:root.querySelector('.scope-dd-search'), list:root.querySelector('.scope-dd-list'), empty:root.querySelector('.scope-dd-empty') } : null; }
const ddIsOpen = () => { const d=ddEls(); return !!d && !d.panel.hidden; };
const ddVisible = () => ddRows.filter(r=>!r.li.hidden).map(r=>r.li.firstElementChild);
function ddSetActive(a) {
  const d=ddEls(); if(!d) return;
  d.list.querySelectorAll('.is-active').forEach(x=>x.classList.remove('is-active'));
  if(a) { a.classList.add('is-active'); d.input.setAttribute('aria-activedescendant',a.id); a.scrollIntoView({block:'nearest'}); } else d.input.removeAttribute('aria-activedescendant');
}
function ddFilter(q) {
  const d=ddEls(), n=ddNorm(q); let shown=0;
  for(const r of ddRows) { r.li.hidden = !!n && !r.hay.includes(n); if(!r.li.hidden) shown++; }
  d.empty.hidden = shown>0;
  ddSetActive(ddVisible()[0] ?? null);
}
function ddOpen(prefill='') {
  const d=ddEls(); if(!d || !d.panel.hidden) return;
  d.panel.hidden=false; d.back.hidden=false; d.btn.setAttribute('aria-expanded','true');
  d.input.value=prefill; ddFilter(prefill);
  if(!prefill) { const sel=d.list.querySelector('[aria-selected="true"]'); if(sel && !sel.closest('li').hidden) ddSetActive(sel); }
  if(matchMedia('(pointer: coarse)').matches) { d.list.tabIndex=-1; d.list.focus({preventScroll:true}); } else d.input.focus({preventScroll:true}); // タッチ端末は画面キーボードを勝手に出さない
  d.list.querySelector('.is-active')?.scrollIntoView({block:'center'});
}
function ddClose(refocus=true) {
  const d=ddEls(); if(!d || d.panel.hidden) return;
  d.panel.hidden=true; d.back.hidden=true; d.btn.setAttribute('aria-expanded','false');
  if(refocus) d.btn.focus({preventScroll:true});
}
function ddSelect(a) { ddClose(); chooseScope(a.getAttribute('href').replace(/\//g,'')); }
function buildScopeDropdown() {
  const W=ddWords(), cc=scopeCountry(currentScope).toUpperCase(), cur=currentScope==='all' ? null : scopes.countries.find(r=>r.code===cc);
  const root=document.createElement('div'); root.className='scope-dd';
  const btn=document.createElement('button'); btn.type='button'; btn.className='scope-dd-btn'+(cur?'':' is-placeholder');
  btn.setAttribute('aria-haspopup','listbox'); btn.setAttribute('aria-expanded','false'); btn.setAttribute('aria-controls','scope-dd-panel');
  const name=document.createElement('span'); name.className='scope-dd-name';
  if(cur) { const label=countryLabel(cur.code); btn.setAttribute('aria-label',W.btn(label,cur.count)); btn.title=label; name.textContent=label; const c=document.createElement('span'); c.className='scope-count'; c.textContent=fmtNum(cur.count); btn.append(scopeIcon(cur.code),name,c); }
  else { btn.setAttribute('aria-label',W.pick); btn.title=W.pick; name.textContent=W.pick; btn.append(name); }
  btn.insertAdjacentHTML('beforeend',SCOPE_CARET);
  const back=document.createElement('div'); back.className='scope-dd-backdrop'; back.hidden=true;
  const panel=document.createElement('div'); panel.className='scope-dd-panel'; panel.id='scope-dd-panel'; panel.hidden=true;
  const input=document.createElement('input'); input.className='scope-dd-search'; input.id='scope-dd-search'; input.type='text';
  input.setAttribute('role','combobox'); input.setAttribute('aria-expanded','true'); input.setAttribute('aria-controls','scope-dd-list'); input.setAttribute('aria-autocomplete','list'); input.setAttribute('aria-label',W.search);
  input.placeholder=W.search; input.autocomplete='off'; input.setAttribute('autocapitalize','off'); input.spellcheck=false; input.setAttribute('enterkeyhint','go');
  const list=document.createElement('ul'); list.className='scope-dd-list'; list.id='scope-dd-list'; list.setAttribute('role','listbox'); list.setAttribute('aria-label',W.pick);
  const empty=document.createElement('p'); empty.className='scope-dd-empty'; empty.setAttribute('role','status'); empty.hidden=true; empty.textContent=W.none;
  ddRows=[];
  const row=(code,label,count,icon,selected,hay)=>{
    const li=document.createElement('li'); li.setAttribute('role','presentation');
    const a=document.createElement('a'); a.className='scope-dd-opt'; a.setAttribute('role','option'); a.id=`scope-opt-${code}`; a.href=scopePath(code);
    const note=code==='all' ? W.note : '';
    a.setAttribute('aria-label',W.row(label,count)+(note?`, ${note}`:'')); a.title=label+(note?` — ${note}`:''); a.setAttribute('aria-selected',String(selected));
    const n=document.createElement('span'); n.className='scope-dd-name'; n.textContent=label;
    if(note) { const sm=document.createElement('small'); sm.className='scope-dd-note'; sm.textContent=note; n.append(sm); }
    const c=document.createElement('span'); c.className='scope-count'; c.textContent=fmtNum(count);
    a.append(iconNode(icon),n,c);
    a.addEventListener('click',e=>{ if(!scopeClickable(e)) return; e.preventDefault(); ddSelect(a); });
    li.append(a); list.append(li); ddRows.push({ li, hay:ddNorm(hay) });
  };
  row('all',t('allWorld'),scopes.total,SCOPE_ICON,currentScope==='all','all world 全世界 世界');
  [...scopes.countries].sort((a,b)=>a.code<b.code?-1:a.code>b.code?1:0).forEach(r=>{
    row(r.code.toLowerCase(),countryLabel(r.code),r.count,scopeIcon(r.code),r.code===cc && currentScope!=='all',`${r.code} ${countryLabel(r.code,'ja')} ${countryLabel(r.code,'en')}`);
  });
  panel.append(input,list,empty); root.append(btn,back,panel);
  btn.addEventListener('click',()=>ddIsOpen() ? ddClose() : ddOpen());
  btn.addEventListener('keydown',e=>{
    if(e.altKey||e.ctrlKey||e.metaKey) return;
    if(e.key==='ArrowDown'||e.key==='ArrowUp') { e.preventDefault(); ddOpen(); }
    else if(e.key.length===1 && e.key!==' ') { e.preventDefault(); ddOpen(e.key); } // 先頭文字の入力でそのまま検索を始める（タイプアヘッド）
  });
  back.addEventListener('click',()=>ddClose());
  input.addEventListener('input',()=>ddFilter(input.value));
  panel.addEventListener('keydown',e=>{
    if(e.isComposing) return;
    const vis=ddVisible(), cur=list.querySelector('.is-active'), i=vis.indexOf(cur);
    if(e.key==='ArrowDown') { e.preventDefault(); ddSetActive(vis[Math.min(vis.length-1,i+1)]??null); }
    else if(e.key==='ArrowUp') { e.preventDefault(); ddSetActive(vis[Math.max(0,i-1)]??null); }
    else if(e.key==='Home' && e.target!==input) { e.preventDefault(); ddSetActive(vis[0]??null); }
    else if(e.key==='End' && e.target!==input) { e.preventDefault(); ddSetActive(vis.at(-1)??null); }
    else if(e.key==='Enter') { if(cur){ e.preventDefault(); ddSelect(cur); } else if(vis[0]) { e.preventDefault(); ddSelect(vis[0]); } }
    else if(e.key==='Escape') { e.preventDefault(); e.stopPropagation(); ddClose(); }
    else if(e.key==='Tab') ddClose();
    else if(e.target!==input && e.key.length===1 && !e.ctrlKey && !e.metaKey && !e.altKey) { input.focus({preventScroll:true}); } // 一覧にフォーカスがあっても入力は検索欄へ
  });
  return root;
}
// 外側のクリック・タップで閉じる（フォーカスは触った先に任せる）。Esc はパネル内のキー処理（上）が受ける。
document.addEventListener('pointerdown',e=>{ if(ddIsOpen() && !e.target.closest?.('.scope-dd')) ddClose(false); });
function renderScopeNav() {
  syncFeedEntry();
  const nav=$('#scope-nav'); if(!nav) return;
  // 作り直すとフォーカスが BODY に落ちるので、範囲ナビ内にあったなら同じ項目へ戻す。ドロップダウン内にあったなら、開閉を問わずボタンへ。
  const fa=document.activeElement, hadFocus=nav.contains(fa), inDd=hadFocus && !!fa.closest('.scope-dd'), wasOpen=ddIsOpen(), query=wasOpen?ddEls().input.value:'';
  const list=document.createElement('ul'); list.className='scope-list';
  list.append(scopeItem('all',t('allWorld'),scopes.total,SCOPE_ICON));
  const parts=[list];
  if(scopes.countries.length>=globalThis.MISE_SCOPE_DD_MIN) parts.push(buildScopeDropdown());
  else scopes.countries.forEach(r=>list.append(scopeItem(r.code.toLowerCase(),countryLabel(r.code),r.count,scopeIcon(r.code)))); // 国が 1 つ以下: 従来どおり国旗を並べるだけ
  nav.replaceChildren(...parts);
  if(inDd) { if(wasOpen) { ddOpen(query); } else ddEls().btn.focus({preventScroll:true}); }
  else if(hadFocus) nav.querySelector('[aria-current="page"]')?.focus();
  $('#home-link').href=categoryUrl([]);
  // 地球儀へ「選べる国」と現在の範囲を伝える（目印の点と、背景クリックで国を選ぶ判定に使う）。
  window.MISE_SCOPE={ current:currentScope==='all'?'all':scopeCountry(currentScope), // 地球儀の目印は国単位（区画の範囲でもその国を強調）
    countries:scopes.countries.map(r=>({code:r.code,lat:window.MISE_COUNTRIES?.[r.code]?.lat,lon:window.MISE_COUNTRIES?.[r.code]?.lon})) };
  window.dispatchEvent(new CustomEvent('mise-scope-changed'));
}
// 範囲ごとのデータ（カテゴリ・サイト・活動）を取得する。同じ範囲は一度だけ（ページの寿命の間）。失敗は例外。
function loadScopeData(scope) {
  if(!scopeCache.has(scope)) {
    const q=`?scope=${encodeURIComponent(scope)}`;
    const p=Promise.all([fetch(`/api/categories${q}`),fetch(`/api/picks${q}`).catch(()=>null),fetch(`/api/activity${q}`).catch(()=>null)]).then(async ([a,b,stats])=>{
      if(!a.ok) throw Error('API');
      return { categories:await a.json(), picks:b && b.ok ? await b.json() : [], stats:stats && stats.ok ? await stats.json() : null };
    });
    scopeCache.set(scope,p); p.catch(()=>scopeCache.delete(scope));
  }
  return scopeCache.get(scope);
}
// 範囲のデータを画面の状態に反映する（URL・描画は呼び出し側）。後から来た別の切替が先に完了していたら false。
async function switchData(scope) {
  const token=++scopeToken, data=await loadScopeData(scope);
  if(token!==scopeToken) return false;
  currentScope=scope; categories=[globalThis.MiseFeedEntry.recentFolder,...data.categories]; pickedSites=data.picks; activityStats=data.stats; pickIndex=0; pickHistory=[];
  return true;
}
// 切替後も、カテゴリ階層と検索語は維持する（docs/design/ui.md）。
async function chooseScope(scope) {
  if(scope===currentScope) return;
  logActivity(`scope ${scope}`);
  let ok=false; try { ok=await switchData(scope); } catch (_) { logActivity('scope error'); return; }
  if(!ok) return;
  pushUrl(stateUrl(scope));
  renderScopeNav(); renderStats(); setRequestOpen(false); applyLanguage(true);
  globeForScope(scope);
}
// 地球儀の背景クリック/タップ。選べる国（サイトがある国）だけ範囲にする。
window.addEventListener('mise-globe-pick',e=>{ const code=String(e.detail?.code||''); if(scopes.countries.some(r=>r.code===code)) chooseScope(code.toLowerCase()); });
function restoreLocation() {
  const sp=new URLSearchParams(location.search), q=sp.get('q');
  // ?tag=（複数は AND）。空・重複は無視し、5 個を超える分は捨てる。タグがあるときはカテゴリ階層（?category=）とも AND。
  const keys=[...new Set(sp.getAll('tag').map(x=>x.trim()).filter(x=>x && [...x].length<=100))].slice(0,MAX_TAGS);
  if(keys.length) {
    const path=[]; let parent=null;
    for(const part of sp.getAll('category')) { const c=categories.find(x=>x.parent_id===parent && (x.id===part || x.name_ja===part)); if(!c) { path.length=0; break; } path.push(c.id); parent=c.id; }
    restoredOnce=true; currentPath=path; tagPath=[...path]; currentTags=keys.map(k=>({key:k,ja:k,en:null,resolved:false}));
    $('#query').value=(q||'').trim(); showResults((q||'').trim());
    // 6 個以上・空・重複・不正なカテゴリなどは切り詰めた形に URL を正規化する（履歴は増やさない）。
    const norm=stateUrl(); if(location.pathname+location.search!==norm && (sp.getAll('tag').length!==keys.length || sp.getAll('category').length!==path.length)) history.replaceState(history.state,'',norm);
    return;
  }
  if(q && q.trim()){ currentTags=[]; $('#query').value=q; showResults(q.trim()); return; }
  const first=!restoredOnce; restoredOnce=true;
  $('#query').value='';
  const raw=sp.getAll('category'); let parent=null; const path=[];
  for(const part of raw) { const c=categories.find(x=>x.parent_id===parent && (x.id===part || x.name_ja===part)); if(!c){ history.replaceState(null,'',categoryUrl([]));showDirectory([],false);return; } path.push(c.id); parent=c.id; }
  if(raw.some((part,i)=>part!==path[i])) {
    const url=new URL(categoryUrl(path),location.origin);
    for(const [key,value] of sp) if(key!=='category') url.searchParams.append(key,value);
    url.hash=location.hash;
    history.replaceState(history.state,'',url);
  }
  showDirectory(path,false,first);
}
let restoredOnce=false;
// 戻る/進むは範囲も復元する（範囲が変わるときはそのデータを読んでから階層・検索を復元）。
window.addEventListener('popstate',async()=>{
  const leaving=leavingSearch; leavingSearch=false; clearTimeout(leavingTimer);
  const scope=scopeFromLocation(), changed=scope!==currentScope;
  if(changed) { try { if(!(await switchData(scope))) return; } catch (_) { return; } renderScopeNav(); renderStats(); }
  const typed=leaving ? $('#query').value.trim() : ''; // back() 待ちの間に入力された語は、復元で消さず検索し直す
  fromPop=true; try { restoreLocation(); } finally { fromPop=false; }
  if(typed) { $('#query').value=typed; updateSearch(); }
  applyLanguage();
  if(changed) globeForScope(scope);
});
// インストール提案(#105)。ブラウザ標準の提案は install.js が止め(beforeinstallprompt を握って preventDefault)、ここで画面下部の控えめなバナーに置き換える。
// 起動処理(下の即時関数)が applyStaticLanguage() → renderInstallBanner() を同期で呼ぶので、宣言は必ず起動処理より前に置く(const/let の TDZ)。tests/install-banner.test.mjs が順序を検査する。
// [あとで]・インストール却下は 7 日間出さない(却下時刻は localStorage。読み書きが失敗してもバナー自体は動く)。standalone 起動・iOS Safari(イベントなし)では出さない。
const INSTALL_DISMISS_KEY = 'mise:install-dismissed-at';
// install.js が読めない(404・ネットワーク・拡張機能のブロック)と window.MiseInstall は無い。おまけ機能なので、その場合はバナーを出さないだけで例外にしない。
const installDismissed = () => { const mi = window.MiseInstall; return !!mi && mi.isDismissActive(mi.parseDismissedAt(storage.get(INSTALL_DISMISS_KEY)), Date.now()); };
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
function renderInstallBanner() {
  const box = $('#install-banner'); if (!box) return;
  const mi = window.MiseInstall;
  box.hidden = !(mi && mi.event && !isStandalone() && !installDismissed());
  $('#install-text').textContent = t('installText'); $('#install-add').textContent = t('installAdd'); $('#install-later').textContent = t('installLater');
}
function closeInstallBanner(remember) { if (remember) storage.set(INSTALL_DISMISS_KEY, String(Date.now())); if (window.MiseInstall) window.MiseInstall.event = null; renderInstallBanner(); }
window.addEventListener('miseinstallprompt', renderInstallBanner);
window.addEventListener('appinstalled', () => closeInstallBanner(false));
$('#install-later').addEventListener('click', () => closeInstallBanner(true));
$('#install-add').addEventListener('click', async () => {
  const ev = window.MiseInstall && window.MiseInstall.event; if (!ev) return;
  let dismissed = false;
  try { await ev.prompt(); dismissed = (await ev.userChoice).outcome === 'dismissed'; } catch (_) { /* 二重呼び出し等は黙って閉じる */ }
  closeInstallBanner(dismissed);
});

(async()=>{
  try {
    currentScope=scopeFromLocation();
    applyStaticLanguage();
    const [, sc]=await Promise.all([switchData(currentScope), fetch('/api/scopes').then(r=>r.ok?r.json():null).catch(()=>null)]);
    if(sc) scopes=sc;
    restoreLocation(); applyLanguage();
  } catch (_) { if(!$('#categories').children.length && !$('#directory-sites').children.length) $('#directory').textContent=t('error'); }
  finally { endI18nPending(); window.__miseBooted = true; } // 起動処理が最後まで終わった印(e2e の待ち条件。成否は画面の内容で見る)
})();

// ロゴ: S を M と同じ表示幅にし、4文字の見た目の間隔を均等にそろえる（transform はレイアウトに効かないので余白で補正）
(document.fonts?document.fonts.ready:Promise.resolve()).then(()=>window.__miseLogo&&window.__miseLogo());
