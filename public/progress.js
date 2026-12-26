(() => {
  let savedLanguage = null; try { savedLanguage = localStorage.getItem('mise:language'); } catch {}
  const lang = (savedLanguage || navigator.language || 'en').startsWith('ja') ? 'ja' : 'en';
  document.documentElement.lang = lang;
  document.querySelectorAll('[data-ja][data-en]').forEach(e => { e.textContent = e.dataset[lang]; });
  document.querySelectorAll('[data-ja-placeholder][data-en-placeholder]').forEach(e => { e.placeholder = e.dataset[`${lang}Placeholder`]; });
  document.querySelectorAll('[data-ja-label][data-en-label]').forEach(e => { e.setAttribute('aria-label', e.dataset[`${lang}Label`]); });
  document.title = lang === 'ja' ? '収集・掲載の進捗 — MISE' : 'Processing status — MISE';

  const tbody = document.querySelector('#rows'), form = document.querySelector('#filters');
  const queryInput = document.querySelector('#query'), sourceSelect = document.querySelector('#source');
  const missingSelect = document.querySelector('#missing'), advanced = document.querySelector('.advanced');
  const chips = [...document.querySelectorAll('.stage-chips .chip')];
  const sizes = [...document.querySelectorAll('.page-size-select')], pages = [...document.querySelectorAll('.page-count')];
  const pageInputs = [...document.querySelectorAll('.page-input')], pageButtons = [...document.querySelectorAll('[data-page-action]')];
  const validSources = ['all','discovered','request'], validMissing = ['all','favicon','thumbnail','media'], validLimits = [25,50,100];
  // スマホ幅では表を積み上げて見せる(progress.css の media query)。列見出しは thead から取る
  // (上の多言語化で現在の言語になっている)。各セルに data-label で付けておき、CSS が表示する。
  const colLabels = [...document.querySelectorAll('thead th')].map(th => th.textContent.trim());
  const L = i => colLabels[i] || '';
// progress-groups:begin
  // 来訪者向けの状態チップ(#416): 内部の10状態を4グループに束ねる。対応は docs/design/ui.md の進捗ページ節。
  // approved は審査中グループに入り、行バッジだけ「掲載待ち」で区別する。
  // この区画は純関数だけにし、実ブラウザ無しでテストする(tests/url-progress.test.mjs)。
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const validStates = ['all','discovered','queued','fetched','candidate','reviewing','approved','rejected','failed','blocked','published'];
  const groups = { prep:['discovered','queued','fetched','candidate'], review:['reviewing','approved'], live:['published'], skip:['rejected','failed','blocked'] };
  const validGroups = ['all', ...Object.keys(groups)];
  const groupOfState = s => Object.keys(groups).find(g => groups[g].includes(s)) || 'all';
  // 行頭の状態バッジ: [CSS クラス, 表示文]。内部状態から来訪者向けの言葉に写す。
  const badgeOf = (s, lang) => s === 'published' ? ['live', lang === 'ja' ? '掲載済み' : 'Published']
    : s === 'approved' ? ['soon', lang === 'ja' ? '掲載待ち' : 'Publishing soon']
    : s === 'reviewing' ? ['review', lang === 'ja' ? '審査中' : 'In review']
    : groups.prep.includes(s) ? ['prep', lang === 'ja' ? '準備中' : 'Preparing']
    : ['skip', lang === 'ja' ? '見送り' : 'Passed over'];
  // URL の group / state パラメータからチップ選択を決める。group が優先。従来の ?state=<内部状態> は
  // チップへ写像し、どちらも無い・不正なときは初期表示の審査中に倒れる。
  const resolveGroup = (groupParam, stateParam) => validGroups.includes(groupParam) ? groupParam
    : stateParam === 'all' ? 'all'
    : validStates.includes(stateParam) ? groupOfState(stateParam) : 'review';
  // API の状態別件数(counts)をチップのグループに合算する。all は4グループの合計(未知キーは数えない)。
  const summarizeCounts = counts => {
    const per = { all: 0 };
    for (const g of Object.keys(groups)) per[g] = groups[g].reduce((n, s) => n + (counts[s] || 0), 0);
    per.all = Object.keys(groups).reduce((n, g) => n + per[g], 0);
    return per;
  };
  // 詳細行に出す説明全文の HTML(#416): 一覧で最大2行に省略した説明を、列見出しのラベル付きで全文出す。
  // labels は [日本語の説明, 英語の説明]。説明が無い言語は出さず、両方無ければ空文字。
  const descFullHtml = (item, labels) => {
    const pairs = item ? [[labels[0], item.description_ja], [labels[1], item.description_en]].filter(([, t]) => t) : [];
    return pairs.length ? `<div class="desc-full">${pairs.map(([label, text]) => `<p class="desc-line"><span class="desc-label">${esc(label)}</span>${esc(text)}</p>`).join('')}</div>` : '';
  };
  // 判定理由コード → 来訪者向け文言(#434)。url_progress.reason_code(短コード)を変換する。
  // 内部コードをそのまま出さない。写像に無いコードは null(表示側は記録文か「記録なし」に倒す)。
  const reasonTexts = {
    robots: ['サイト側の robots 設定で、自動でのアクセスが許可されませんでした', "The site's robots settings do not allow automated access"],
    robots_disallowed: ['サイト側の robots 設定で、自動でのアクセスが許可されませんでした', "The site's robots settings do not allow automated access"],
    robots_unavailable: ['サイトの robots.txt を取得できず、確認を終えられませんでした', "The site's robots.txt could not be fetched"],
    dns: ['ドメインの名前解決ができず、サイトにたどり着けませんでした', 'The domain name could not be resolved'],
    dns_nxdomain: ['ドメインの名前解決ができず、サイトにたどり着けませんでした', 'The domain name could not be resolved'],
    connect: ['サイトに接続できませんでした', 'The site could not be reached'],
    protocol: ['サイトとの通信がうまくいかず、ページを取得できませんでした', 'Communication with the site failed'],
    no_response: ['サイトから応答がありませんでした', 'The site did not respond'],
    too_many_redirects: ['リダイレクトが繰り返され、ページにたどり着けませんでした', 'Too many redirects to reach the page'],
    noindex: ['サイト側が掲載を拒否する設定（noindex）のため、見送りました', 'The site opts out of being listed (noindex)'],
    parking_or_default_page: ['独自の内容がまだ無いページ（初期ページ・駐車ページ）のため、見送りました', 'No original content yet (a default or parked page)'],
    not_html: ['ページが HTML ではなかったため、内容を確認できませんでした', 'The page was not HTML'],
    ssrf_blocked: ['安全確認の都合で、ページを取得できませんでした', 'Fetching was stopped by a safety check'],
    invalid_host: ['URL のホスト名が正しくなかったため、取得できませんでした', 'The host name of the URL was not valid'],
    platform_page: ['大手サービスの中のお店・利用者のページのため、見送りました', 'A shop or user page inside a large platform'],
    redirect_offsite: ['トップページが別のサイトへ転送されるため、見送りました', 'The top page redirects to a different site'],
    bad_port: ['通常でないポート番号の URL のため、取得できませんでした', 'The URL uses a non-standard port'],
    bad_url: ['URL の形が正しくなかったため、取得できませんでした', 'The URL was malformed'],
    not_jp: ['日本のサイトを集める範囲に合わなかったため、見送りました', 'Outside the scope of Japanese sites being collected'],
    government: ['官公庁のサイトは別の台帳で扱うため、ここには載せません', 'Government sites are kept in a separate roster'],
    shared_service_user: ['共有サービス上の利用者ページのため、見送りました', 'A user page on a shared service'],
    spam_like_name: ['量産ドメインの形と判断したため、見送りました', 'The domain name looked mass-produced'],
    empty_content: ['ページの本文が無く、内容を確認できませんでした', 'The page had no readable content'],
    no_description: ['紹介文を作る材料が本文に無かったため、見送りました', 'Not enough material on the page to write a description'],
    not_pass: ['掲載の基準を満たさなかったため、見送りました', 'It did not meet the listing criteria'],
    judge_failed: ['自動判定が繰り返し失敗したため、処理を終えられませんでした', 'Automated review failed repeatedly'],
    judge_refused: ['自動判定が回答できなかったため、人の確認待ちになりました', 'Automated review could not answer; waiting for a human'],
    suspect_spam: ['スパムの疑いが残ったため、見送りました', 'It remained suspected of being spam'],
    stale_individual: ['個人サイトの更新が長く止まっていると判断したため、見送りました', 'A personal site judged long inactive'],
    'deliberation:reject': ['3匹の猫の合議の結果、見送りになりました', 'The council of the three cats decided not to list it'],
  };
  const reasonTextOf = (code, lang) => {
    if (!code) return null;
    const i = lang === 'ja' ? 0 : 1;
    if (reasonTexts[code]) return reasonTexts[code][i];
    const http = /^http_(\d{3})$/.exec(code);
    if (http) return lang === 'ja' ? `サイトがエラーを返しました（HTTP ${http[1]}）` : `The site returned an error (HTTP ${http[1]})`;
    if (code.startsWith('spam:')) return lang === 'ja' ? '広告やスパムと判断されたため、見送りました' : 'Judged to be advertising or spam';
    if (code.startsWith('gate:') || code.startsWith('quality:')) return lang === 'ja' ? '掲載前の品質確認で基準に届かなかったため、見送りました' : 'It fell short in the pre-listing quality check';
    if (code.startsWith('deliberation:')) return lang === 'ja' ? '3匹の猫の合議の結果です' : 'Decided by the council of the three cats';
    if (code.startsWith('exception:')) return lang === 'ja' ? '処理中にエラーが起きたため、終えられませんでした' : 'Processing ended with an error';
    return null;
  };
  // 一覧の行に最初から出す分(#434): 合議の票と理由・猫の感想コメント・見送りの理由を、詳細を
  // 開かなくても行の中で見せる。データが無い行には何も出さない(「記録なし」等の文言は詳細側だけ)。
  // 詳細側(合議カード・吹き出し)とは別物の、地の文の小さな表示にする。合議の理由・コメント・
  // 理由の記録文は最大2行で省略して全文は詳細で出す(理由の写像文は短い固定文なのでそのまま出す)。
  const catHeads = [
    { key:'shiro', ja:'白猫', en:'White cat' },
    { key:'kuro', ja:'黒猫', en:'Black cat' },
    { key:'yomogi', ja:'よもぎ猫', en:'Yomogi cat' },
  ];
  const voteLabels = { approve:['承認','Approve'], hold:['保留','Hold'], reject:['却下','Reject'] };
  const catIconTag = key => `<img src="/cat-icon-${key}.png" alt="" width="18" height="18">`;
  // 合議の一覧表示: 猫ごとに アイコン+票+理由(2行まで)。決定・会議中は見出しで一言だけ添える。
  const inlineCouncilHtml = (post, lang) => {
    if (!post) return '';
    const i = lang === 'ja' ? 0 : 1;
    const cats = catHeads.map(cat => {
      const vote = post[`${cat.key}_vote`], reason = post[`${cat.key}_reason`];
      if (!vote && !reason) return '';
      return `<div class="inline-cat"><span class="inline-cat-head">${catIconTag(cat.key)}<b>${esc(cat[lang === 'ja' ? 'ja' : 'en'])}</b><span class="inline-vote ${vote ? `vote-${esc(vote)}` : ''}">${vote ? esc((voteLabels[vote] || [])[i] || vote) : '—'}</span></span>` +
        (reason ? `<span class="inline-text clamp">${esc(reason)}</span>` : '') + `</div>`;
    }).join('');
    if (!cats) return '';
    const head = post.status === 'meeting' ? (lang === 'ja' ? '合議（会議中）' : 'Council (in deliberation)')
      : post.decision === 'approve' ? (lang === 'ja' ? '合議（承認）' : 'Council (approved)')
      : post.decision === 'reject' ? (lang === 'ja' ? '合議（却下）' : 'Council (rejected)')
      : (lang === 'ja' ? '合議' : 'Council');
    return `<div class="row-council"><span class="row-note-head">${head}</span>${cats}</div>`;
  };
  // 猫の感想コメントの一覧表示: 詳細の吹き出しとは別物として、地の文で猫名+本文(2行まで)。
  const inlineCommentsHtml = (comments, lang) => {
    const byCat = new Map((comments || []).map(cm => [cm.cat, cm]));
    const items = catHeads.filter(cat => byCat.has(cat.key)).map(cat => {
      const cm = byCat.get(cat.key);
      const text = lang === 'en' ? (cm.en || cm.ja) : (cm.ja || cm.en);
      return text ? `<p class="inline-comment">${catIconTag(cat.key)}<span class="inline-text"><b>${esc(cat[lang === 'ja' ? 'ja' : 'en'])}</b> <span class="clamp">${esc(text)}</span></span></p>` : '';
    }).join('');
    return items ? `<div class="row-comments">${items}</div>` : '';
  };
  // 見送りの理由の一覧表示: 詳細と同じ写像(reasonTextOf)と記録文を使う。理由が無い行には出さない。
  const inlineReasonHtml = (x, lang) => {
    if (!x || !groups.skip.includes(x.state)) return '';
    const mapped = reasonTextOf(x.reason_code, lang), text = x.reason_text || null;
    if (!mapped && !text) return '';
    return `<div class="row-reason"><span class="row-note-head">${lang === 'ja' ? '判定の理由' : 'Why this outcome'}</span>` +
      (mapped ? `<span class="inline-text">${esc(mapped)}</span>` : '') +
      (text ? `<span class="inline-text clamp">${esc(text)}</span>` : '') + `</div>`;
  };
  window.__miseProgress = { validStates, groups, validGroups, groupOfState, badgeOf, resolveGroup, summarizeCounts, descFullHtml, reasonTextOf, inlineCouncilHtml, inlineCommentsHtml, inlineReasonHtml };
// progress-groups:end
  const groupLabels = lang === 'ja' ? {all:'すべて', prep:'準備中', review:'審査中', live:'掲載済み', skip:'見送り'} : {all:'All', prep:'Preparing', review:'In review', live:'Published', skip:'Passed over'};
  let total = 0, page = 1, pageSize = 50, loadSeq = 0;
  // 初期表示は審査中(#416): 「審査中」入口(#415)からでも直接開いても同じ。
  let filters = { q:'', source:'all', group:'review', missing:'all' };
  // 審議(#53): 行を開いたときにだけ GET /api/council(公開投影)を読む。結果は URL ごとに覚える。
  const councilCache = new Map();
  // 審議のページング: 1ページは API の上限の100件。同じホストの審議が100件を超える共有ホスト
  // (note.com 等)でも取りこぼさないよう、見つかるか全件を引き終えるまで offset を進める。
  // 無限には引かない: 上限(100ページ=1ホスト1万件)に達したら諦めて「審議なし」として扱い、console に残す。
  const COUNCIL_PAGE_SIZE = 100, COUNCIL_MAX_PAGES = 100;
  const councilCats = [
    { key:'shiro', name: lang === 'ja' ? '白猫' : 'White cat', view: lang === 'ja' ? '安全と法' : 'Safety and law' },
    { key:'kuro', name: lang === 'ja' ? '黒猫' : 'Black cat', view: lang === 'ja' ? '独立性と質' : 'Independence and quality' },
    { key:'yomogi', name: lang === 'ja' ? 'よもぎ猫' : 'Yomogi cat', view: lang === 'ja' ? '発見の面白さ' : 'Delight of discovery' },
  ];
  const councilVotes = lang === 'ja' ? {approve:'承認', hold:'保留', reject:'却下'} : {approve:'Approve', hold:'Hold', reject:'Reject'};
  // 猫の顔アイコンは、縦フィードの吹き出し(#307)と共通の画像生成アイコン(public/cat-icon-*.png)にする。
  // 白猫・黒猫・よもぎ猫(縞とよもぎ色の斑)が見分けられ、小さい表示でも読めるもの
  const CAT_ICON = { shiro: '/cat-icon-shiro.png', kuro: '/cat-icon-kuro.png', yomogi: '/cat-icon-yomogi.png' };
  const catIconImg = cat => `<img src="${CAT_ICON[cat] || CAT_ICON.shiro}" alt="" width="26" height="26">`;

  function readUrl() {
    const p = new URLSearchParams(location.search), lim = Number(p.get('limit'));
    // 従来の ?state=<内部状態> のリンクは生き続け、チップのグループへ写像する(#416)。
    filters = { q:(p.get('q') || '').slice(0,100), source:validSources.includes(p.get('source')) ? p.get('source') : 'all', group:resolveGroup(p.get('group'), p.get('state')), missing:validMissing.includes(p.get('missing')) ? p.get('missing') : 'all' };
    pageSize = validLimits.includes(lim) ? lim : 50;
    page = Math.max(1, Math.min(Math.floor(1000000 / pageSize) + 1, Math.trunc(Number(p.get('page')) || 1)));
    syncForm();
    // 折りたたみ内の絞り込み(キーワード検索・発見元・画像)が効いた状態で開いたら、畳んだ中身が見えるよう開いておく
    // (URL からの復元時も同じ。手で閉じた後の通常の再描画では readUrl を通らないので開き直さない)。
    if (advanced && (filters.q !== '' || filters.missing !== 'all' || filters.source !== 'all')) advanced.open = true;
  }
  function syncForm() {
    queryInput.value = filters.q; sourceSelect.value = filters.source; missingSelect.value = filters.missing;
    chips.forEach(ch => { const on = ch.dataset.group === filters.group; ch.classList.toggle('is-on', on); ch.setAttribute('aria-pressed', String(on)); });
    sizes.forEach(s => { s.value = String(pageSize); }); pageInputs.forEach(i => { i.value = String(page); });
  }
  function updateUrl(push) {
    const url = new URL(location.href), p = new URLSearchParams();
    if (filters.q) p.set('q', filters.q);
    if (filters.source !== 'all') p.set('source', filters.source);
    if (filters.group !== 'review') p.set('group', filters.group);
    if (filters.missing !== 'all') p.set('missing', filters.missing);
    if (pageSize !== 50) p.set('limit', String(pageSize));
    if (page !== 1) p.set('page', String(page));
    url.search = p.toString();
    history[push ? 'pushState' : 'replaceState']({}, '', url);
  }
  // チップの件数: API の状態別件数(counts)をグループに合算して出す。counts が無い応答では触らない。
  function renderCounts(counts) {
    if (!counts) return;
    const per = summarizeCounts(counts);
    chips.forEach(ch => { const n = ch.querySelector('.chip-n'); if (n) n.textContent = (per[ch.dataset.group] || 0).toLocaleString(); });
  }
  // 表示中のページの行データ(URL→結果)。詳細行で説明の全文を出すために引く。
  let rowsByUrl = new Map();
  function updatePager() {
    const pageTotal = Math.max(1, Math.ceil(total / pageSize));
    pageInputs.forEach(i => { i.value = String(page); i.max = String(pageTotal); });
    pages.forEach(e => { e.textContent = pageTotal.toLocaleString(); });
    pageButtons.forEach(b => {
      const action = b.dataset.pageAction;
      b.disabled = (action === 'first' || action === 'prev') ? page <= 1 : (action === 'next' || action === 'last') ? page >= pageTotal : false;
    });
  }
  async function load(push=false) {
    const seq = ++loadSeq;
    updateUrl(push);
    tbody.innerHTML = `<tr><td colspan="6">${lang === 'ja' ? '読み込み中…' : 'Loading…'}</td></tr>`;
    try {
      const p = new URLSearchParams({limit:String(pageSize),offset:String((page-1)*pageSize),source:filters.source,state:filters.group === 'all' ? 'all' : groups[filters.group].join(','),missing:filters.missing});
      if (filters.q) p.set('q', filters.q);
      const r = await fetch(`/api/progress?${p}`); if (!r.ok) throw new Error();
      const data = await r.json(); if (seq !== loadSeq) return;
      total = data.total;
      rowsByUrl = new Map(data.results.map(x => [x.url, x]));
      renderCounts(data.counts);
      const pageTotal = Math.max(1, Math.ceil(total / pageSize));
      if (page > pageTotal) { page = pageTotal; syncForm(); return load(false); }
      tbody.innerHTML = data.results.map((x, i) => {
        const kinds = lang === 'ja' ? {add:'追加',remove:'取り下げ',correct:'訂正'} : {add:'Add',remove:'Remove',correct:'Correct'};
        const statuses = lang === 'ja' ? {pending:'審査待ち',approved:'承認',rejected:'却下'} : {pending:'Pending',approved:'Approved',rejected:'Rejected'};
        const [badgeClass, badgeLabel] = badgeOf(x.state, lang);
        // 画像は「完了 / 未収集」を言葉で出す(#416)。収集ジョブの状態が無い行(未掲載など)は未収集として扱う。
        const mediaWord = (state, present) => {
          const value = state || (present ? 'ok' : 'pending');
          if (value === 'ok') return `<b class="done">${lang === 'ja' ? '完了' : 'Done'}</b>`;
          if (value === 'excluded') return `<b>${lang === 'ja' ? '対象外' : 'Excluded'}</b>`;
          if (value === 'none') return `<b>${lang === 'ja' ? 'なし' : 'None'}</b>`;
          return `<b class="wait">${lang === 'ja' ? '未収集' : 'Not collected'}</b>`;
        };
        const media = `<span class="media"><span>${lang === 'ja' ? 'アイコン' : 'Icon'} ${mediaWord(x.favicon_state, !!x.favicon)}</span><span>${lang === 'ja' ? 'サムネイル' : 'Thumbnail'} ${mediaWord(x.thumbnail_state, !!x.thumbnail)}</span></span>`;
        // 説明は通常の文字色で最大2行まで(clamp)。未記入だけ黄で「これから書きます」。
        const desc = text => text ? `<span class="clamp">${esc(text)}</span>` : `<span class="wait">${lang === 'ja' ? 'これから書きます' : 'Not written yet'}</span>`;
        const tagsCell = (x.tags_count > 0 || x.categories_count > 0)
          ? [x.tags_count > 0 ? `${lang === 'ja' ? 'タグ' : 'Tags'} ${x.tags_count}${lang === 'ja' ? '件' : ''}` : '', x.categories_count > 0 ? `${lang === 'ja' ? 'カテゴリ' : 'Categories'} ${x.categories_count}${lang === 'ja' ? '件' : ''}` : ''].filter(Boolean).join('<br>')
          : `<span class="wait">${lang === 'ja' ? 'これから付けます' : 'Not added yet'}</span>`;
        const request = x.request_type ? `<span class="src-sub">${esc(kinds[x.request_type] || '')}${lang === 'ja' ? '申請・' : ' request · '}${esc(statuses[x.request_status] || '')}</span>` : '';
        // 合議・猫コメント・見送り理由は一覧の行に最初から出す(#434)。データが無い行には何も足さない。
        const notes = inlineCouncilHtml(x.council, lang) + inlineCommentsHtml(x.comments, lang) + inlineReasonHtml(x, lang);
        return `<tr class="site-row" data-url="${esc(x.url)}" tabindex="0" role="button" aria-expanded="false" aria-controls="progress-detail-${i}" aria-label="${lang === 'ja' ? `${esc(x.url)} の審議の詳細` : `Deliberation details for ${esc(x.url)}`}"><td data-label="${esc(L(0))}"><span class="badge b-${badgeClass}">${badgeLabel}</span></td>`+
          `<td class="url"><a href="${esc(x.url)}" rel="nofollow noopener" target="_blank">${esc(x.url)}</a><span class="src-sub">${x.source === 'request' ? (lang === 'ja' ? 'ユーザー申請' : 'User request') : (lang === 'ja' ? '自動発見' : 'Discovered')}</span>${request}${notes}</td>`+
          `<td data-label="${esc(L(2))}" class="desc">${desc(x.description_ja)}</td><td data-label="${esc(L(3))}" class="desc">${desc(x.description_en)}</td>`+
          `<td data-label="${esc(L(4))}">${tagsCell}</td>`+
          `<td data-label="${esc(L(5))}">${media}</td></tr>`;
      }).join('') || `<tr><td colspan="6">${lang === 'ja' ? '該当するURLはありません。' : 'No matching URLs.'}</td></tr>`;
      const start = total ? (page - 1) * pageSize + 1 : 0, end = Math.min(page * pageSize, total);
      const groupLabel = groupLabels[filters.group];
      document.querySelector('#summary').textContent = total === 0
        ? (lang === 'ja' ? `${groupLabel} 0件` : `${groupLabel}: 0`)
        : (lang === 'ja' ? `${groupLabel} ${total.toLocaleString()}件のうち ${start.toLocaleString()}〜${end.toLocaleString()}件を表示` : `${groupLabel}: showing ${start.toLocaleString()}–${end.toLocaleString()} of ${total.toLocaleString()}`);
      updatePager();
    } catch {
      if (seq === loadSeq) tbody.innerHTML = `<tr><td colspan="6">${lang === 'ja' ? '読み込めませんでした。再読み込みしてください。' : 'Could not load. Reload the page.'}</td></tr>`;
    }
  }
  function councilHtml(post) {
    if (!post) return `<p class="council-none">${lang === 'ja' ? 'このサイトは3匹の猫の合議にはかかっていません。合議は、自動判定で判断が割れそうな場合にだけ開かれます。' : 'This site has not been through the council of the three cats. A council is held only when the automated review looks likely to split.'}</p>`;
    const decision = post.status === 'meeting'
      ? (lang === 'ja' ? '会議中（保留）— 意見が割れたため、人の判断待ちです' : 'In deliberation (on hold) — the cats disagreed, so a human decides')
      : post.decision === 'approve' ? (lang === 'ja' ? '決定：承認' : 'Decision: Approved')
      : post.decision === 'reject' ? (lang === 'ja' ? '決定：却下' : 'Decision: Rejected') : '';
    const date = post.decided_at ? `（${esc(String(post.decided_at).slice(0, 10))}）` : '';
    const cats = councilCats.map(cat => {
      const vote = post[`${cat.key}_vote`], reason = post[`${cat.key}_reason`];
      return `<section class="council-cat"><h3><span class="council-icon">${catIconImg(cat.key)}</span>${cat.name}<span class="council-view">${cat.view}</span></h3>` +
        `<p class="council-vote ${vote ? `vote-${esc(vote)}` : ''}">${vote ? esc(councilVotes[vote] || vote) : '—'}</p>` +
        (reason ? `<p class="council-reason">${esc(reason)}</p>` : '') + `</section>`;
    }).join('');
    const adult = post.adult === 'yes' ? `<p class="council-adult">${lang === 'ja' ? '成人向けの内容を含むサイトです（属性だけを表示しています）。' : 'This site contains adult content (shown as an attribute only).'}</p>` : '';
    return `<p class="council-head"><strong>${esc(post.name || post.host)}</strong> <span class="council-host">${esc(post.host)}</span></p>` +
      `<p class="council-decision">${esc(decision)}${date}</p><div class="council-cats">${cats}</div>${adult}`;
  }
  async function fetchCouncil(url) {
    if (!councilCache.has(url)) {
      councilCache.set(url, (async () => {
        let host = url; try { host = new URL(url).hostname; } catch {}
        for (let page = 0; page < COUNCIL_MAX_PAGES; page++) {
          const offset = page * COUNCIL_PAGE_SIZE;
          const r = await fetch(`/api/council?q=${encodeURIComponent(host)}&limit=${COUNCIL_PAGE_SIZE}&offset=${offset}`);
          if (!r.ok) throw new Error();
          const data = await r.json();
          const found = data.results.find(p => p.url === url);
          if (found) return found;
          if (offset + data.results.length >= data.total) return null;
        }
        console.warn(`council lookup gave up after ${COUNCIL_MAX_PAGES} pages (host: ${host})`);
        return null;
      })());
    }
    return councilCache.get(url);
  }
  // 行詳細(#434): 判定理由と猫の感想コメントは /api/progress/detail(公開表だけ)から取る。結果は URL ごとに覚える。
  const detailCache = new Map();
  async function fetchDetail(url) {
    if (!detailCache.has(url)) {
      detailCache.set(url, (async () => {
        const r = await fetch(`/api/progress/detail?url=${encodeURIComponent(url)}`);
        if (!r.ok) throw new Error();
        return r.json();
      })());
    }
    return detailCache.get(url);
  }
  // 判定理由の節: 見送り(却下・失敗・ブロック)では必ず出し、理由が無ければ「記録なし」と正直に出す。
  // それ以外の状態では、理由がある行だけ出す。記録文(reason_text)は判定時の事実文をそのまま添える。
  function reasonHtml(d) {
    const mapped = reasonTextOf(d.reason_code, lang), text = d.reason_text || null;
    if (!groups.skip.includes(d.state) && !mapped && !text) return '';
    const head = lang === 'ja' ? '判定の理由' : 'Why this outcome';
    if (!mapped && !text) {
      // コードはあるのに写像が無い場合は「記録なし」とは言わない(記録自体はある)。
      const none = d.reason_code
        ? (lang === 'ja' ? '理由は記録されていますが、この画面では表示できません。' : 'A reason is recorded, but it cannot be shown here.')
        : (lang === 'ja' ? 'この行には理由の記録がありません（理由が記録されるようになる前からの行です）。' : 'No reason was recorded for this row (it predates reason recording).');
      return `<section class="detail-reason"><h3>${head}</h3><p class="reason-none">${none}</p></section>`;
    }
    return `<section class="detail-reason"><h3>${head}</h3>` +
      (mapped ? `<p class="reason-main">${esc(mapped)}</p>` : '') +
      (text ? `<p class="reason-text">${esc(text)}</p>` : '') + `</section>`;
  }
  // 猫の感想コメント(#307)の節: 合議(票と理由)とは別物なので、吹き出しの見た目で区別する。
  function commentsHtml(d) {
    const byCat = new Map((d.comments || []).map(cm => [cm.cat, cm]));
    const items = councilCats.filter(cat => byCat.has(cat.key)).map(cat => {
      const cm = byCat.get(cat.key);
      const text = lang === 'en' ? (cm.en || cm.ja) : cm.ja;
      return `<div class="cat-comment"><span class="council-icon">${catIconImg(cat.key)}</span><p class="comment-bubble"><span class="comment-cat">${esc(cat.name)}</span>${esc(text)}</p></div>`;
    }).join('');
    return items ? `<section class="detail-comments"><h3>${lang === 'ja' ? '3匹の猫のコメント' : 'Comments from the three cats'}</h3>${items}</section>` : '';
  }
  async function toggleDetail(row) {
    const next = row.nextElementSibling;
    if (next && next.classList.contains('detail-row')) { next.remove(); row.setAttribute('aria-expanded', 'false'); return; }
    const detail = document.createElement('tr');
    detail.className = 'detail-row';
    const controls = row.getAttribute('aria-controls');
    if (controls) detail.id = controls;
    // 説明は一覧では最大2行に省略するので、全文はここで出す(#416)。
    const descHtml = descFullHtml(rowsByUrl.get(row.dataset.url), [L(2), L(3)]);
    detail.innerHTML = `<td colspan="6">${descHtml}<div class="detail-extra"></div><div class="council-box">${lang === 'ja' ? '審議を読み込み中…' : 'Loading the deliberation…'}</div></td>`;
    row.after(detail);
    row.setAttribute('aria-expanded', 'true');
    const url = row.dataset.url;
    const box = detail.querySelector('.council-box');
    const extra = detail.querySelector('.detail-extra');
    fetchDetail(url).then(d => { if (detail.isConnected) extra.innerHTML = reasonHtml(d) + commentsHtml(d); })
      .catch(() => { detailCache.delete(url); });
    try {
      const post = await fetchCouncil(url);
      if (detail.isConnected) box.innerHTML = councilHtml(post);
    } catch {
      councilCache.delete(url);
      if (detail.isConnected) box.innerHTML = `<p class="council-none">${lang === 'ja' ? '審議を読み込めませんでした。閉じてもう一度開くと再試行します。' : 'Could not load the deliberation. Close it and open it again to retry.'}</p>`;
    }
  }
  tbody.addEventListener('click', e => {
    if (e.target.closest('a')) return;
    const row = e.target.closest('tr.site-row');
    if (row) toggleDetail(row);
  });
  // 開閉の操作子は行自身(ボタンは置かない)。行にフォーカスして Enter / Space でも開閉できる。
  // URL リンクにフォーカスがあるときのキーは、リンクの既定動作に任せる。
  tbody.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('tr.site-row');
    if (!row || e.target !== row) return;
    e.preventDefault();
    toggleDetail(row);
  });
  // 絞り込みはボタンで確定せず、入力・選択・チップ切替のたびに即時反映する(#416)。
  let queryTimer = 0;
  queryInput.addEventListener('input', () => {
    clearTimeout(queryTimer);
    queryTimer = setTimeout(() => { const q = queryInput.value.trim(); if (q === filters.q) return; filters.q = q; page = 1; load(false); }, 300);
  });
  sourceSelect.addEventListener('change', () => { filters.source = sourceSelect.value; page = 1; load(true); });
  missingSelect.addEventListener('change', () => { filters.missing = missingSelect.value; page = 1; load(true); });
  chips.forEach(ch => ch.addEventListener('click', () => { if (filters.group === ch.dataset.group) return; filters.group = ch.dataset.group; page = 1; syncForm(); load(true); }));
  form.addEventListener('submit', e => { e.preventDefault(); clearTimeout(queryTimer); filters.q = queryInput.value.trim(); filters.source = sourceSelect.value; filters.missing = missingSelect.value; page = 1; load(true); });
  // クリアは絞り込みの全解除(状態チップも「すべて」に戻す)。初期表示の審査中とは別扱いにする。
  document.querySelector('#clear-filters').addEventListener('click', () => { filters = {q:'',source:'all',group:'all',missing:'all'}; page=1; syncForm(); load(true); });
  sizes.forEach(s => s.addEventListener('change', () => { pageSize=Number(s.value); page=1; syncForm(); load(true); }));
  pageButtons.forEach(b => b.addEventListener('click', () => {
    const last = Math.max(1, Math.ceil(total / pageSize)), action = b.dataset.pageAction;
    if (action === 'first') page=1; else if (action === 'prev') page=Math.max(1,page-1); else if (action === 'next') page=Math.min(last,page+1); else if (action === 'last') page=last;
    else { const wanted=Number(b.closest('.pager')?.querySelector('.page-input')?.value); if (!Number.isFinite(wanted)) return; page=Math.max(1,Math.min(last,Math.trunc(wanted))); }
    syncForm(); load(true);
  }));
  pageInputs.forEach(i => i.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); const wanted=Number(i.value), last=Math.max(1,Math.ceil(total/pageSize)); if (Number.isFinite(wanted)) { page=Math.max(1,Math.min(last,Math.trunc(wanted))); syncForm(); load(true); } } }));
  window.addEventListener('popstate', () => { readUrl(); load(false); });
  // テーマ・言語の切替はトップページと共通(保存キーも共通)。テーマはその場で、言語は再読み込みで切り替える。
  const prefs = document.querySelector('.preferences');
  if (prefs) prefs.hidden = false;
  const themeToggle = document.querySelector('#theme-toggle');
  if (themeToggle) themeToggle.addEventListener('click', () => { const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = t; try { localStorage.setItem('mise:theme', t); } catch {} });
  const languageToggle = document.querySelector('#language-toggle');
  if (languageToggle) languageToggle.addEventListener('click', () => { try { localStorage.setItem('mise:language', lang === 'ja' ? 'en' : 'ja'); } catch {} location.reload(); });
  readUrl(); load(false);
})();
