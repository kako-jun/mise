(() => {
  let savedLanguage = null; try { savedLanguage = localStorage.getItem('mise-language'); } catch {}
  const lang = (savedLanguage || navigator.language || 'en').startsWith('ja') ? 'ja' : 'en';
  document.documentElement.lang = lang;
  document.querySelectorAll('[data-ja][data-en]').forEach(e => { e.textContent = e.dataset[lang]; });
  document.querySelectorAll('[data-ja-placeholder][data-en-placeholder]').forEach(e => { e.placeholder = e.dataset[`${lang}Placeholder`]; });
  document.querySelectorAll('[data-ja-label][data-en-label]').forEach(e => { e.setAttribute('aria-label', e.dataset[`${lang}Label`]); });
  document.title = lang === 'ja' ? '収集・掲載の進捗 — MISE' : 'Processing status — MISE';

  const tbody = document.querySelector('#rows'), form = document.querySelector('#filters');
  const queryInput = document.querySelector('#query'), sourceSelect = document.querySelector('#source');
  const stateSelect = document.querySelector('#state'), missingSelect = document.querySelector('#missing');
  const sizes = [...document.querySelectorAll('.page-size-select')], pages = [...document.querySelectorAll('.page-count')];
  const pageInputs = [...document.querySelectorAll('.page-input')], pageButtons = [...document.querySelectorAll('[data-page-action]')];
  const validStates = ['all','discovered','queued','fetched','candidate','reviewing','approved','rejected','failed','blocked','published'];
  const validSources = ['all','discovered','request'], validMissing = ['all','favicon','thumbnail','media'], validLimits = [25,50,100];
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  // スマホ幅では表を積み上げて見せる(progress.css の media query)。列見出しは thead から取る
  // (上の多言語化で現在の言語になっている)。各セルに data-label で付けておき、CSS が表示する。
  const colLabels = [...document.querySelectorAll('thead th')].map(th => th.textContent.trim());
  const L = i => colLabels[i] || '';
  const cell = (ok, yes, no='…', label) => `<td${label ? ` data-label="${esc(label)}"` : ''} class="${ok ? 'done' : 'wait'}">${ok ? yes : no}</td>`;
  const states = {discovered:0,queued:1,fetched:2,candidate:3,reviewing:4,approved:5,rejected:5,failed:2,blocked:2,published:8};
  const done = (ok, dash=false, label) => cell(ok, '✓', dash ? '—' : '…', label);
  let total = 0, page = 1, pageSize = 50, loadSeq = 0;
  let filters = { q:'', source:'all', state:'all', missing:'all' };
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
  // 猫の顔アイコンは、縦フィードの吹き出し(#307、feed.js の CAT_FACE / .f-bubble-icon)と同型・同色にする。
  // 白猫: 白い顔。黒猫: 濃い顔に明るい目。よもぎ猫: 淡い顔によもぎ色の斑。輪郭の濃色は使わない(既存の猫絵の流儀)
  const CAT_FACE = {
    shiro: { face: '#fff8e9', patch: null, eye: '#17252b' },
    kuro: { face: '#252c30', patch: null, eye: '#fff3df' },
    yomogi: { face: '#fff3df', patch: '#7c9a52', eye: '#17252b' },
  };
  const catFaceSvg = cat => { const c = CAT_FACE[cat] || CAT_FACE.shiro; return `<svg viewBox="0 0 16 16" width="26" height="26" aria-hidden="true" shape-rendering="crispEdges"><path fill="${c.face}" d="M2 1.5 6 4 3 6.5z"/><path fill="${c.face}" d="M14 1.5 10 4l3 2.5z"/><path d="M3 5.5h10v6.5c0 1.5-1.6 2.5-5 2.5s-5-1-5-2.5z" fill="${c.face}"/>${c.patch ? `<path d="M3 5.5h4.5l-1 4H3z" fill="${c.patch}"/>` : ''}<circle cx="6" cy="9.5" r=".9" fill="${c.eye}"/><circle cx="10" cy="9.5" r=".9" fill="${c.eye}"/></svg>`; };

  function readUrl() {
    const p = new URLSearchParams(location.search), lim = Number(p.get('limit'));
    filters = { q:(p.get('q') || '').slice(0,100), source:validSources.includes(p.get('source')) ? p.get('source') : 'all', state:validStates.includes(p.get('state')) ? p.get('state') : 'all', missing:validMissing.includes(p.get('missing')) ? p.get('missing') : 'all' };
    pageSize = validLimits.includes(lim) ? lim : 50;
    page = Math.max(1, Math.min(Math.floor(1000000 / pageSize) + 1, Math.trunc(Number(p.get('page')) || 1)));
    syncForm();
  }
  function syncForm() {
    queryInput.value = filters.q; sourceSelect.value = filters.source; stateSelect.value = filters.state; missingSelect.value = filters.missing;
    sizes.forEach(s => { s.value = String(pageSize); }); pageInputs.forEach(i => { i.value = String(page); });
  }
  function updateUrl(push) {
    const url = new URL(location.href), p = new URLSearchParams();
    if (filters.q) p.set('q', filters.q);
    if (filters.source !== 'all') p.set('source', filters.source);
    if (filters.state !== 'all') p.set('state', filters.state);
    if (filters.missing !== 'all') p.set('missing', filters.missing);
    if (pageSize !== 50) p.set('limit', String(pageSize));
    if (page !== 1) p.set('page', String(page));
    url.search = p.toString();
    history[push ? 'pushState' : 'replaceState']({}, '', url);
  }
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
    tbody.innerHTML = `<tr><td colspan="12">${lang === 'ja' ? '読み込み中…' : 'Loading…'}</td></tr>`;
    try {
      const p = new URLSearchParams({limit:String(pageSize),offset:String((page-1)*pageSize),source:filters.source,state:filters.state,missing:filters.missing});
      if (filters.q) p.set('q', filters.q);
      const r = await fetch(`/api/progress?${p}`); if (!r.ok) throw new Error();
      const data = await r.json(); if (seq !== loadSeq) return;
      total = data.total;
      const pageTotal = Math.max(1, Math.ceil(total / pageSize));
      if (page > pageTotal) { page = pageTotal; syncForm(); return load(false); }
      tbody.innerHTML = data.results.map((x, i) => {
        const rank = states[x.state] ?? 0, live = x.state === 'published';
        const kinds = lang === 'ja' ? {add:'追加',remove:'取り下げ',correct:'訂正'} : {add:'Add',remove:'Remove',correct:'Correct'};
        const statuses = lang === 'ja' ? {pending:'審査待ち',approved:'承認',rejected:'却下'} : {pending:'Pending',approved:'Approved',rejected:'Rejected'};
        const mediaStates = lang === 'ja' ? {pending:'待機',failed:'再試行待ち',none:'なし',ok:'完了',excluded:'除外'} : {pending:'Queued',failed:'Retrying',none:'None',ok:'Ready',excluded:'Excluded'};
        const mediaCell = (state, present, label) => {
          if (!state && !live) return `<td data-label="${esc(label)}" class="">—</td>`;
          const value = state || (present ? 'ok' : 'pending');
          return `<td data-label="${esc(label)}" class="${value === 'ok' || value === 'none' || value === 'excluded' ? 'done' : 'wait'}">${esc(mediaStates[value] || '—')}</td>`;
        };
        const request = x.request_type ? `${kinds[x.request_type]}: ${statuses[x.request_status]}` : '—';
        return `<tr class="site-row" data-url="${esc(x.url)}" tabindex="0" role="button" aria-expanded="false" aria-controls="progress-detail-${i}" aria-label="${lang === 'ja' ? `${esc(x.url)} の審議の詳細` : `Deliberation details for ${esc(x.url)}`}"><td class="url"><a href="${esc(x.url)}" rel="nofollow noopener" target="_blank">${esc(x.url)}</a></td>`+
          `<td data-label="${esc(L(1))}">${x.source === 'request' ? (lang === 'ja' ? 'ユーザー申請' : 'User request') : (lang === 'ja' ? '自動発見' : 'Discovered')}</td>`+
          `${done(rank >= 2, false, L(2))}${done(rank >= 5, false, L(3))}`+
          `<td data-label="${esc(L(4))}" class="desc ${x.description_ja || rank >= 5 ? 'done' : 'wait'}">${esc(x.description_ja || (rank >= 5 ? '✓' : '…'))}</td><td data-label="${esc(L(5))}" class="desc ${x.description_en || rank >= 5 ? 'done' : 'wait'}">${esc(x.description_en || (rank >= 5 ? '✓' : '…'))}</td>`+
          `${cell(x.tags_count > 0 || rank >= 5, x.tags_count ? `${x.tags_count}${lang === 'ja' ? '件' : ''}` : rank >= 5 ? '✓' : '…', '…', L(6))}`+
          `${cell(x.categories_count > 0 || rank >= 5, x.categories_count ? `${x.categories_count}${lang === 'ja' ? '件' : ''}` : rank >= 5 ? '✓' : '…', '…', L(7))}`+
          `<td data-label="${esc(L(8))}" class="${x.request_status === 'pending' ? 'wait' : x.request_status ? 'done' : ''}">${esc(request)}</td>`+
          `${mediaCell(x.favicon_state, !!x.favicon, L(9))}${mediaCell(x.thumbnail_state, !!x.thumbnail, L(10))}${cell(live, lang === 'ja' ? '掲載済み' : 'Live', '…', L(11))}</tr>`;
      }).join('') || `<tr><td colspan="12">${lang === 'ja' ? '該当するURLはありません。' : 'No matching URLs.'}</td></tr>`;
      const start = total ? (page - 1) * pageSize + 1 : 0, end = Math.min(page * pageSize, total);
      document.querySelector('#summary').textContent = lang === 'ja' ? `${start.toLocaleString()}〜${end.toLocaleString()} 件 / ${total.toLocaleString()} 件` : `Showing ${start.toLocaleString()}–${end.toLocaleString()} of ${total.toLocaleString()}`;
      updatePager();
    } catch {
      if (seq === loadSeq) tbody.innerHTML = `<tr><td colspan="12">${lang === 'ja' ? '読み込めませんでした。再読み込みしてください。' : 'Could not load. Reload the page.'}</td></tr>`;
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
      return `<section class="council-cat"><h3><span class="council-icon">${catFaceSvg(cat.key)}</span>${cat.name}<span class="council-view">${cat.view}</span></h3>` +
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
    detail.innerHTML = `<td colspan="12">${lang === 'ja' ? '審議を読み込み中…' : 'Loading the deliberation…'}</td>`;
    row.after(detail);
    row.setAttribute('aria-expanded', 'true');
    const url = row.dataset.url;
    try {
      const post = await fetchCouncil(url);
      if (detail.isConnected) detail.firstElementChild.innerHTML = councilHtml(post);
    } catch {
      councilCache.delete(url);
      if (detail.isConnected) detail.firstElementChild.innerHTML = `<p class="council-none">${lang === 'ja' ? '審議を読み込めませんでした。閉じてもう一度開くと再試行します。' : 'Could not load the deliberation. Close it and open it again to retry.'}</p>`;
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
  form.addEventListener('submit', e => { e.preventDefault(); filters = {q:queryInput.value.trim(),source:sourceSelect.value,state:stateSelect.value,missing:missingSelect.value}; page=1; load(true); });
  document.querySelector('#clear-filters').addEventListener('click', () => { filters = {q:'',source:'all',state:'all',missing:'all'}; page=1; syncForm(); load(true); });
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
  if (themeToggle) themeToggle.addEventListener('click', () => { const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = t; try { localStorage.setItem('mise-theme', t); } catch {} });
  const languageToggle = document.querySelector('#language-toggle');
  if (languageToggle) languageToggle.addEventListener('click', () => { try { localStorage.setItem('mise-language', lang === 'ja' ? 'en' : 'ja'); } catch {} location.reload(); });
  readUrl(); load(false);
})();
