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
  window.__miseProgress = { validStates, groups, validGroups, groupOfState, badgeOf, resolveGroup, summarizeCounts, descFullHtml };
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
        return `<tr class="site-row" data-url="${esc(x.url)}" tabindex="0" role="button" aria-expanded="false" aria-controls="progress-detail-${i}" aria-label="${lang === 'ja' ? `${esc(x.url)} の審議の詳細` : `Deliberation details for ${esc(x.url)}`}"><td data-label="${esc(L(0))}"><span class="badge b-${badgeClass}">${badgeLabel}</span></td>`+
          `<td class="url"><a href="${esc(x.url)}" rel="nofollow noopener" target="_blank">${esc(x.url)}</a><span class="src-sub">${x.source === 'request' ? (lang === 'ja' ? 'ユーザー申請' : 'User request') : (lang === 'ja' ? '自動発見' : 'Discovered')}</span>${request}</td>`+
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
  async function toggleDetail(row) {
    const next = row.nextElementSibling;
    if (next && next.classList.contains('detail-row')) { next.remove(); row.setAttribute('aria-expanded', 'false'); return; }
    const detail = document.createElement('tr');
    detail.className = 'detail-row';
    const controls = row.getAttribute('aria-controls');
    if (controls) detail.id = controls;
    // 説明は一覧では最大2行に省略するので、全文はここで出す(#416)。
    const descHtml = descFullHtml(rowsByUrl.get(row.dataset.url), [L(2), L(3)]);
    detail.innerHTML = `<td colspan="6">${descHtml}<div class="council-box">${lang === 'ja' ? '審議を読み込み中…' : 'Loading the deliberation…'}</div></td>`;
    row.after(detail);
    row.setAttribute('aria-expanded', 'true');
    const url = row.dataset.url;
    const box = detail.querySelector('.council-box');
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
