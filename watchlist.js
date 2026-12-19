/**
 * ============================================================================
 * 台股 AI 紀律決策戰情室 — 我的最愛雲端同步外掛 (watchlist.js)
 * ----------------------------------------------------------------------------
 * 功能說明：
 * 1. 零侵入式設計：不修改原有 index.html 結構，只在總覽卡片、海選黑馬表與
 *    單股指令卡自動加上「☆ / ★ 我的最愛」收藏星號。
 * 2. 手機＋電腦永久自動雲端同步：透過您已部署的 GAS 轉接站 V2 儲存於雲端；
 *    切換裝置或重新打開網頁時自動雙向同步，離線時自動保留本機備援。
 * 3. 總覽專屬「⭐ 我的最愛快捷列」：支援一鍵「只看我的最愛」過濾看板，並
 *    可直接點選曾收藏的冷門股快速開啟即時診斷。
 * ============================================================================
 */
(function () {
  'use strict';

  const LOCAL_KEY = 'tw_quant_watchlist_v1';
  let favItems = []; // [{ id, name, market }]
  let onlyFavMode = false;
  let syncState = 'local'; // 'syncing' | 'synced' | 'local'
  let lastSyncTs = 0;

  function escHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function loadLocal() {
    try {
      const raw = localStorage.getItem(LOCAL_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.items)) {
          favItems = parsed.items;
        }
      }
    } catch (e) {}
  }

  function saveLocal() {
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify({
        updatedAt: Date.now(),
        items: favItems
      }));
    } catch (e) {}
  }

  function getGasEndpoint() {
    try {
      if (typeof getGasUrl === 'function') return getGasUrl() || '';
    } catch (e) {}
    return '';
  }

  function isFavorite(id) {
    const sid = String(id || '').trim().toUpperCase();
    return favItems.some(function (x) { return x.id === sid; });
  }

  function resolveMeta(id, fallbackName, fallbackMarket) {
    const sid = String(id || '').trim().toUpperCase();
    const s = (typeof stockMap !== 'undefined' && stockMap && stockMap[sid]) ? stockMap[sid] : null;
    const prev = favItems.find(function (x) { return x.id === sid; });
    return {
      id: sid,
      name: (s && s.name && s.name !== '台股 ' + sid) ? s.name : (fallbackName || (prev && prev.name) || ('台股 ' + sid)),
      market: (s && s.market_type) ? s.market_type : (fallbackMarket || (prev && prev.market) || 'tse')
    };
  }

  function serializeItems(list) {
    return list.map(function (it) {
      const safeName = String(it.name || '').replace(/[,|]/g, '');
      return it.id + '|' + safeName + '|' + (it.market === 'otc' ? 'otc' : 'tse');
    }).join(',');
  }

  /**
   * 從 GAS 雲端拉取最新最愛清單
   */
  async function syncFromCloud(showMsg) {
    const gasUrl = getGasEndpoint();
    if (!gasUrl) {
      syncState = 'local';
      renderWatchlistBar();
      return;
    }

    syncState = 'syncing';
    renderWatchlistBar();

    try {
      const sep = gasUrl.indexOf('?') !== -1 ? '&' : '?';
      const res = await fetch(gasUrl + sep + 'action=watchlist_get&t=' + Date.now());
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();

      if (!json || !json.ok || json.feature !== 'watchlist' || !Array.isArray(json.items)) {
        // 代表 GAS 還是舊版，優雅退回本機模式
        syncState = 'local';
        renderWatchlistBar();
        return;
      }

      lastSyncTs = Date.now();
      // 若雲端剛啟用為空、但本機已有收藏，自動將本機清單上傳到雲端
      if (json.items.length === 0 && favItems.length > 0) {
        await pushToCloud(false);
        return;
      }

      favItems = json.items.map(function (it) {
        return resolveMeta(it.id, it.name, it.market);
      });
      saveLocal();
      syncState = 'synced';
      refreshAllUi();
      if (showMsg && typeof showToast === 'function') {
        showToast('☁️ 已同步雲端我的最愛（共 ' + favItems.length + ' 檔）', 'success');
      }
    } catch (err) {
      syncState = 'local';
      renderWatchlistBar();
    }
  }

  /**
   * 將最愛清單寫入 GAS 雲端，手機與電腦即時永久同步
   */
  async function pushToCloud(notify) {
    const gasUrl = getGasEndpoint();
    if (!gasUrl) {
      syncState = 'local';
      renderWatchlistBar();
      return false;
    }

    syncState = 'syncing';
    renderWatchlistBar();

    try {
      const sep = gasUrl.indexOf('?') !== -1 ? '&' : '?';
      const payload = serializeItems(favItems);
      const res = await fetch(gasUrl + sep + 'action=watchlist_set&items=' + encodeURIComponent(payload) + '&t=' + Date.now());
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();

      if (json && json.ok && json.feature === 'watchlist') {
        lastSyncTs = Date.now();
        syncState = 'synced';
        renderWatchlistBar();
        if (notify && typeof showToast === 'function') {
          showToast('☁️ 我的最愛已同步至雲端（手機與電腦皆生效）', 'success');
        }
        return true;
      }
      syncState = 'local';
      renderWatchlistBar();
      return false;
    } catch (err) {
      syncState = 'local';
      renderWatchlistBar();
      return false;
    }
  }

  /**
   * 加入或取消我的最愛
   */
  function toggleFavorite(id, fallbackName, fallbackMarket) {
    const meta = resolveMeta(id, fallbackName, fallbackMarket);
    if (!meta.id) return;

    const idx = favItems.findIndex(function (x) { return x.id === meta.id; });
    let added = false;
    if (idx >= 0) {
      favItems.splice(idx, 1);
      added = false;
    } else {
      favItems.unshift(meta);
      added = true;
    }

    saveLocal();
    refreshAllUi();

    if (typeof showToast === 'function') {
      showToast(
        added
          ? '★ 已將 <strong>' + escHtml(meta.id + ' ' + meta.name) + '</strong> 加入我的最愛'
          : '☆ 已將 <strong>' + escHtml(meta.id + ' ' + meta.name) + '</strong> 移出我的最愛',
        added ? 'success' : 'info'
      );
    }

    pushToCloud(false);
  }

  /**
   * 點擊快捷列上的收藏標的：若已在清單直開指令卡，否則自動呼叫即時診斷
   */
  function openFavStock(id) {
    const sid = String(id || '').trim().toUpperCase();
    if (!sid) return;
    if (typeof stockMap !== 'undefined' && stockMap && stockMap[sid]) {
      if (typeof openCommandCard === 'function') openCommandCard(sid);
      return;
    }
    const input = document.getElementById('universalSearchInput');
    if (input && typeof window.handleUniversalSearch === 'function') {
      input.value = sid;
      window.handleUniversalSearch();
    }
  }

  function makeStarBtnHtml(id, extraCls) {
    const active = isFavorite(id);
    const cls = active
      ? 'bg-amber-500/20 text-amber-300 border-amber-400/60 shadow-sm shadow-amber-900/30'
      : 'bg-slate-800/90 text-slate-400 border-slate-700 hover:text-amber-300 hover:border-amber-400/50';
    return (
      '<button type="button" data-fav-toggle="' + escHtml(id) + '" ' +
      'title="' + (active ? '點擊取消最愛' : '點擊加入我的最愛') + '" ' +
      'class="tw-fav-btn inline-flex items-center justify-center rounded-lg border transition ' + cls + ' ' + (extraCls || 'w-6 h-6 text-xs') + '">' +
      (active ? '★' : '☆') +
      '</button>'
    );
  }

  /**
   * 渲染總覽頁頂部的「⭐ 我的最愛快捷與雲端同步列」
   */
  function renderWatchlistBar() {
    const filterBar = document.getElementById('signalFilterBar');
    if (!filterBar || !filterBar.parentElement) return;

    let bar = document.getElementById('twWatchlistBar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'twWatchlistBar';
      bar.className = 'glass-card rounded-2xl p-3 border-amber-500/30 bg-gradient-to-r from-amber-950/20 via-slate-900/95 to-slate-900/95 space-y-2.5';
      filterBar.parentElement.insertBefore(bar, filterBar);
    }

    // 同步狀態徽章
    let syncBadge = '';
    if (syncState === 'synced') {
      syncBadge = '<span class="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">☁️ 手機電腦已同步</span>';
    } else if (syncState === 'syncing') {
      syncBadge = '<span class="text-[11px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/35 animate-pulse">☁️ 同步中...</span>';
    } else {
      syncBadge = '<span class="text-[11px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-400 border border-slate-700" title="更新 GAS 轉接站 V2 後將自動跨裝置雲端同步">💾 本機模式（升級 GAS 可雲端同步）</span>';
    }

    const filterBtnCls = onlyFavMode
      ? 'bg-amber-500 text-slate-950 border-amber-300 font-extrabold shadow-lg shadow-amber-900/40'
      : 'bg-slate-800/90 hover:bg-slate-700 text-amber-200 border-amber-500/40 font-bold';

    const chipsHtml = favItems.length
      ? favItems.map(function (it) {
          const s = (typeof stockMap !== 'undefined' && stockMap) ? stockMap[it.id] : null;
          let priceHtml = '';
          if (s && typeof getDisplayQuote === 'function') {
            const q = getDisplayQuote(s);
            const col = q.changePct > 0 ? 'text-red-400' : (q.changePct < 0 ? 'text-emerald-400' : 'text-slate-300');
            priceHtml = '<span class="tabular-nums font-bold ' + col + '">' + q.price + '</span>';
          }
          return (
            '<div class="inline-flex items-center rounded-xl bg-slate-950/90 border border-slate-700/90 hover:border-amber-400/60 overflow-hidden transition">' +
              '<button type="button" data-fav-open="' + escHtml(it.id) + '" class="px-2.5 py-1 text-xs flex items-center gap-1.5 text-slate-100 hover:bg-slate-800/70 transition">' +
                '<span class="text-amber-400 text-[11px]">★</span>' +
                '<span class="font-mono text-[11px] text-amber-300">' + escHtml(it.id) + '</span>' +
                '<span class="font-semibold">' + escHtml(s && s.name ? s.name : it.name) + '</span>' +
                priceHtml +
              '</button>' +
              '<button type="button" data-fav-toggle="' + escHtml(it.id) + '" title="取消最愛" class="px-1.5 py-1 text-[11px] text-slate-500 hover:text-rose-400 hover:bg-slate-800/70 border-l border-slate-800 transition">&times;</button>' +
            '</div>'
          );
        }).join('')
      : '<div class="text-xs text-slate-400">尚未收藏任何股票 — 點擊下方任一張指令卡或查詢個股旁的 <span class="text-amber-300 font-bold">☆</span>，即可加入永久追蹤清單！</div>';

    bar.innerHTML =
      '<div class="flex flex-wrap items-center justify-between gap-2">' +
        '<div class="flex flex-wrap items-center gap-2">' +
          '<button type="button" id="twOnlyFavToggleBtn" class="px-3 py-1.5 text-xs rounded-xl border transition flex items-center gap-1.5 ' + filterBtnCls + '">' +
            '<span>' + (onlyFavMode ? '★ 正在只看我的最愛' : '⭐ 只看我的最愛') + '</span>' +
            '<span class="tabular-nums px-1.5 py-0.2 rounded-md bg-black/25">' + favItems.length + '</span>' +
          '</button>' +
          syncBadge +
        '</div>' +
        '<button type="button" id="twFavSyncNowBtn" class="px-2.5 py-1 text-[11px] font-medium rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition">🔄 立即同步</button>' +
      '</div>' +
      '<div class="flex flex-wrap gap-1.5 pt-0.5">' + chipsHtml + '</div>';
  }

  /**
   * 增強分頁 1（今日決策總覽）：每張指令卡注入星號 + 套用「只看最愛」過濾
   */
  function enhanceOverview() {
    renderWatchlistBar();

    const grid = document.getElementById('actionCardGrid');
    if (!grid) return;

    // 移除先前的空白提示卡
    const oldEmpty = document.getElementById('twFavEmptyNotice');
    if (oldEmpty) oldEmpty.remove();

    const cards = Array.from(grid.children);
    let visibleCount = 0;

    cards.forEach(function (card) {
      const openBtn = card.querySelector('button[onclick*="openCommandCard("]');
      if (!openBtn) return;
      const m = openBtn.getAttribute('onclick').match(/openCommandCard\(['"]([^'"]+)['"]\)/);
      if (!m) return;
      const sid = m[1];

      // 注入或更新卡片上的星號按鈕
      const oldBtn = card.querySelector('.tw-fav-btn');
      if (oldBtn) oldBtn.remove();
      const titleRow = card.querySelector('.flex.items-center.gap-1\\.5');
      if (titleRow) {
        titleRow.insertAdjacentHTML('afterbegin', makeStarBtnHtml(sid, 'w-6 h-6 text-xs shrink-0'));
      }

      // 套用「只看我的最愛」篩選
      if (onlyFavMode) {
        const keep = isFavorite(sid);
        card.classList.toggle('hidden', !keep);
        if (keep) visibleCount++;
      } else {
        card.classList.remove('hidden');
        visibleCount++;
      }
    });

    if (onlyFavMode && visibleCount === 0) {
      const emptyEl = document.createElement('div');
      emptyEl.id = 'twFavEmptyNotice';
      emptyEl.className = 'col-span-full glass-card rounded-2xl p-8 text-center space-y-2';
      emptyEl.innerHTML =
        '<div class="text-sm font-bold text-amber-300">⭐ 目前篩選條件下沒有已收藏的看板股票</div>' +
        '<p class="text-xs text-slate-400">如果您收藏的是手動搜尋的冷門股，直接點擊上方「我的最愛快捷列」即可立即診斷；或切回「全部標的」查看全部指令卡。</p>';
      grid.appendChild(emptyEl);
    }
  }

  /**
   * 增強分頁 2（全市場海選黑馬表）：每列注入星號收藏鈕
   */
  function enhanceDarkHorses() {
    const tbody = document.getElementById('darkHorsesTableBody');
    if (!tbody) return;
    const rows = tbody.querySelectorAll('tr[onclick*="openCommandCard("]');
    rows.forEach(function (tr) {
      const m = tr.getAttribute('onclick').match(/openCommandCard\(['"]([^'"]+)['"]\)/);
      if (!m) return;
      const sid = m[1];
      const oldBtn = tr.querySelector('.tw-fav-btn');
      if (oldBtn) oldBtn.remove();
      const firstCellTitle = tr.querySelector('td:first-child .font-bold');
      if (firstCellTitle) {
        firstCellTitle.insertAdjacentHTML('afterbegin', makeStarBtnHtml(sid, 'w-6 h-6 text-xs shrink-0'));
      }
    });
  }

  /**
   * 增強分頁 3（單股買賣指令卡）：在頂部操作列加入大顆「☆ 加入我的最愛 / ★ 已追蹤」按鈕
   */
  function enhanceCommandCard() {
    const sid = (typeof selectedStockId !== 'undefined' && selectedStockId) ? selectedStockId : '';
    if (!sid) return;

    const buyBtn = document.querySelector('#panel-command button[onclick*="openQuickBuyModal"]');
    if (!buyBtn || !buyBtn.parentElement) return;

    let favBtn = document.getElementById('twCmdFavBtn');
    if (!favBtn) {
      favBtn = document.createElement('button');
      favBtn.id = 'twCmdFavBtn';
      favBtn.type = 'button';
      buyBtn.parentElement.insertBefore(favBtn, buyBtn);
    }

    const active = isFavorite(sid);
    favBtn.setAttribute('data-fav-toggle', sid);
    favBtn.className = active
      ? 'px-3.5 py-1.5 text-xs font-bold rounded-xl bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-400/60 transition'
      : 'px-3.5 py-1.5 text-xs font-bold rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition';
    favBtn.textContent = active ? '★ 已在我的最愛' : '☆ 加入我的最愛';
  }

  function refreshAllUi() {
    enhanceOverview();
    enhanceDarkHorses();
    enhanceCommandCard();
  }

  /**
   * 掛鉤原本的渲染函式（零入侵且確保每次切換或即時刷新都保有星號）
   */
  function hookRenderers() {
    if (typeof window.renderOverviewTab === 'function') {
      const origOverview = window.renderOverviewTab;
      window.renderOverviewTab = function () {
        origOverview.apply(this, arguments);
        enhanceOverview();
      };
    }
    if (typeof window.renderDarkHorsesTab === 'function') {
      const origDh = window.renderDarkHorsesTab;
      window.renderDarkHorsesTab = function () {
        origDh.apply(this, arguments);
        enhanceDarkHorses();
      };
    }
    if (typeof window.renderCommandTab === 'function') {
      const origCmd = window.renderCommandTab;
      window.renderCommandTab = function () {
        origCmd.apply(this, arguments);
        enhanceCommandCard();
      };
    }
  }

  /**
   * 統一事件委派（避免重複綁定與冒泡觸發列點擊）
   */
  function bindEvents() {
    document.addEventListener('click', function (e) {
      const toggleBtn = e.target.closest('[data-fav-toggle]');
      if (toggleBtn) {
        e.preventDefault();
        e.stopPropagation();
        const sid = toggleBtn.getAttribute('data-fav-toggle');
        toggleFavorite(sid);
        return;
      }

      const openChip = e.target.closest('[data-fav-open]');
      if (openChip) {
        e.preventDefault();
        openFavStock(openChip.getAttribute('data-fav-open'));
        return;
      }

      if (e.target.closest('#twOnlyFavToggleBtn')) {
        onlyFavMode = !onlyFavMode;
        enhanceOverview();
        return;
      }

      if (e.target.closest('#twFavSyncNowBtn')) {
        syncFromCloud(true);
      }
    });

    // 手機切回瀏覽器或電腦重新聚焦時，若超過 20 秒自動背景拉取最新雲端最愛
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && (Date.now() - lastSyncTs > 20000)) {
        syncFromCloud(false);
      }
    });
  }

  // 對外暴露工具介面（供後續外掛共用）
  window.TWWatchlist = {
    getItems: function () { return favItems.slice(); },
    has: isFavorite,
    toggle: toggleFavorite,
    syncNow: function () { return syncFromCloud(true); }
  };

  function init() {
    loadLocal();
    hookRenderers();
    bindEvents();
    refreshAllUi();
    // 稍等主程式載入完 stockMap 後再向雲端同步
    setTimeout(function () { syncFromCloud(false); }, 600);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
