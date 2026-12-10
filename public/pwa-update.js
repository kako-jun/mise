// PWA 更新検知 → 自動再起動(#310。3min・hanoba・ummma と同じ体験)。sw.js は install で skipWaiting 済みなので、新しい SW が制御を握る controllerchange を待って reload する。
// 純粋な判定は MisePwaUpdate に公開し tests/pwa-update.test.mjs が実挙動で検査する。DOM・SW・sessionStorage は createUpdater に注入する。
(function () {
  const UPDATE_COOLDOWN_MS = 10000; // reload ループ防止(直近にこの更新で reload していたら再度はしない)
  const STORAGE_KEY = 'mise:sw-update-time';
  const DEFER_CHECK_INTERVAL_MS = 3000; // 入力中は待って、この間隔で再確認
  const MAX_DEFER_MS = 60000; // 入力中が続いても、これで待つのをやめて進める
  const OVERLAY_DELAY_MS = 1200; // overlay を見せてから reload するまで(気づかせる猶予)
  const FALLBACK_RELOAD_MS = 2000; // 新 SW を検知しても controllerchange が来ないときの reload までの猶予
  const MESSAGES = { ja: '新しいバージョンがあります。再起動します...', en: 'New version available. Restarting...' };
  const messageFor = lang => (lang === 'ja' ? MESSAGES.ja : MESSAGES.en);
  const isCooldownActive = (last, now, ms = UPDATE_COOLDOWN_MS) => last !== null && now - last >= 0 && now - last < ms; // 未来時刻(時計巻き戻し)は無効扱い(3min と同じ)
  const parseLast = raw => { if (typeof raw !== 'string' || !/^\d{1,15}$/.test(raw)) return null; const n = Number(raw); return Number.isSafeInteger(n) ? n : null; };
  const isEditing = el => !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable === true);
  const shouldDefer = (el, deferredMs, max = MAX_DEFER_MS) => isEditing(el) && deferredMs < max;
  const canStart = applying => !applying; // 進行中の更新フローがあれば新たに始めない(overlay・reload の二重発生防止)

  // env: { sw(navigator.serviceWorker), doc, storage, reload, now, setTimeout, lang }
  function createUpdater(env) {
    let applying = false, reloaded = false, deferredMs = 0, overlay = null;
    const read = () => { try { return parseLast(env.storage.getItem(STORAGE_KEY)); } catch (_) { return null; } };
    const mark = () => { try { env.storage.setItem(STORAGE_KEY, String(env.now())); } catch (_) {} };
    const showOverlay = () => {
      if (overlay) return;
      overlay = env.doc.createElement('div');
      overlay.className = 'pwa-update-overlay';
      overlay.setAttribute('role', 'status');
      overlay.textContent = messageFor(env.lang());
      env.doc.body.appendChild(overlay);
    };
    const reloadOnce = () => { if (reloaded) return; reloaded = true; mark(); env.reload(); };
    const hideOverlay = () => { if (!overlay) return; try { overlay.remove(); } catch (_) {} overlay = null; };
    // reload 直前に入力中かを再評価する(overlay 表示中にフォーカスされた場合は overlay を消して defer に戻る)。
    const commit = () => { if (reloaded) return; if (shouldDefer(env.doc.activeElement, deferredMs)) { loop(); return; } reloadOnce(); };
    const loop = () => {
      if (shouldDefer(env.doc.activeElement, deferredMs)) { hideOverlay(); deferredMs += DEFER_CHECK_INTERVAL_MS; env.setTimeout(loop, DEFER_CHECK_INTERVAL_MS); return; }
      showOverlay();
      env.setTimeout(commit, OVERLAY_DELAY_MS);
    };
    // 更新を検知したときの入口。cooldown より先に進行中を見る(cooldown は defer 待ちより短く、すり抜けて二重に走るため)。
    const trigger = () => {
      if (!canStart(applying)) return;
      if (isCooldownActive(read(), env.now())) return;
      applying = true;
      loop();
    };
    const start = reg => {
      const sw = env.sw;
      let hadController = !!sw.controller; // 初回インストール(controller なし)の claim では再起動しない。controller が null のページ(Shift リロード直後など)も更新を検知しても再起動しない(意図的な制約)
      sw.addEventListener('controllerchange', () => { if (hadController) trigger(); hadController = true; });
      const watch = worker => {
        if (!worker) return;
        const onInstalled = () => {
          if (!sw.controller) return; // 初回インストール
          try { (reg.waiting || worker).postMessage({ type: 'SKIP_WAITING' }); } catch (_) {}
          env.setTimeout(trigger, FALLBACK_RELOAD_MS); // controllerchange が来なくても reload へ(二重は applying で弾く)
        };
        if (worker.state === 'installed') onInstalled();
        else worker.addEventListener('statechange', () => { if (worker.state === 'installed') onInstalled(); });
      };
      reg.addEventListener('updatefound', () => watch(reg.installing));
      if (reg.waiting) watch(reg.waiting);
      reg.update().catch(() => {}); // 起動時に更新を確認
      env.doc.addEventListener('visibilitychange', () => { if (env.doc.visibilityState === 'visible') reg.update().catch(() => {}); });
    };
    return { trigger, start, state: () => ({ applying, reloaded, deferredMs, overlay }) };
  }

  const api = { UPDATE_COOLDOWN_MS, STORAGE_KEY, DEFER_CHECK_INTERVAL_MS, MAX_DEFER_MS, OVERLAY_DELAY_MS, FALLBACK_RELOAD_MS, messageFor, isCooldownActive, parseLast, isEditing, shouldDefer, canStart, createUpdater };
  if (typeof window === 'undefined') return;
  window.MisePwaUpdate = api;
  if (!('serviceWorker' in navigator)) return;
  const lang = () => { let l = null; try { l = localStorage.getItem('mise:language'); } catch (_) {} if (l !== 'ja' && l !== 'en') l = ((navigator.languages && navigator.languages[0]) || navigator.language || '').toLowerCase().indexOf('ja') === 0 ? 'ja' : 'en'; return l; };
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').then(reg => {
      createUpdater({ sw: navigator.serviceWorker, doc: document, storage: sessionStorage, reload: () => location.reload(), now: Date.now, setTimeout: (f, ms) => setTimeout(f, ms), lang }).start(reg);
    }).catch(() => {});
  });
})();
