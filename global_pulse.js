/**
 * ============================================================================
 * 台股 AI 紀律決策戰情室 — 美股與台指期夜盤風向儀外掛 (global_pulse.js)
 * ----------------------------------------------------------------------------
 * 功能說明：
 * 1. 零侵入式設計：完全不動原有 index.html 結構，自動掛載於「分頁 1：今日
 *    決策總覽」最上方（大盤紅綠燈橫幅正上方）。
 * 2. 串接 GAS 轉接站 V2 (action=global_pulse)：
 *    - 台灣期交所台指期夜盤／日盤即時點數與漲跌點
 *    - 美股四大領先指標：費城半導體 (SOX)、台積電 ADR (TSM)、那斯達克、標普500
 * 3. 白話開盤風向與紀律建議：自動綜合夜盤與美股強弱，翻譯為明確的台股開盤
 *    防追高／避接刀操作對策；內建本機快取、每 3 分鐘自動更新與一鍵收合。
 * ============================================================================
 */
(function () {
  'use strict';

  const CACHE_KEY = 'tw_quant_global_pulse_v1';
  const COLLAPSE_KEY = 'tw_quant_global_pulse_collapsed_v1';
  const AUTO_REFRESH_MS = 3 * 60 * 1000; // 每 3 分鐘自動更新一次

  let pulseData = null;
  let fetchState = 'idle'; // 'idle' | 'loading' | 'ok' | 'no_gas' | 'error'
  let errorMsg = '';
  let isCollapsed = false;
  let refreshTimer = null;

  try {
    isCollapsed = localStorage.getItem(COLLAPSE_KEY) === '1';
    const cachedRaw = localStorage.getItem(CACHE_KEY);
    if (cachedRaw) {
      const cached = JSON.parse(cachedRaw);
      if (cached && cached.data && (Date.now() - cached.ts < 12 * 60 * 60 * 1000)) {
        pulseData = cached.data;
        fetchState = 'ok';
      }
    }
  } catch (e) {}

  function safeNum(v, fb) {
    const n = Number(v);
    return Number.isFinite(n) ? n : (fb || 0);
  }

  function fmtSign(v, dec, suf) {
    const n = safeNum(v, 0);
    return (n > 0 ? '+' : '') + n.toFixed(dec) + (suf || '');
  }

  function twColor(v) {
    const n = safeNum(v, 0);
    if (n > 0) return 'text-red-400';
    if (n < 0) return 'text-emerald-400';
    return 'text-slate-300';
  }

  function getGasEndpoint() {
    try {
      if (typeof getGasUrl === 'function') return (getGasUrl() || '').trim();
    } catch (e) {}
    return '';
  }

  /**
   * 綜合美股四大指標與台指期夜盤，計算台股開盤風向與白話紀律提醒
   */
  function evaluateOpeningPlaybook(data) {
    if (!data) {
      return {
        badge: '⏳ 載入中',
        badgeCls: 'bg-slate-800 text-slate-300 border-slate-700',
        boxCls: 'border-slate-800',
        text: '正在連線抓取美股與台指期夜盤最新行情...'
      };
    }

    const us = Array.isArray(data.us_markets) ? data.us_markets : [];
    const tx = data.taifex || null;

    const findPct = function (sym) {
      const hit = us.find(function (x) { return x && x.symbol === sym; });
      return hit ? safeNum(hit.change_pct, 0) : null;
    };

    const sox = findPct('^SOX');
    const tsm = findPct('TSM');
    const ixic = findPct('^IXIC');
    const spx = findPct('^GSPC');

    // 加權綜合風向分數（台指期夜盤與台積電ADR、費半對台股權重最高）
    let weightSum = 0;
    let scoreSum = 0;
    if (tx && Number.isFinite(Number(tx.change_pct))) {
      scoreSum += safeNum(tx.change_pct) * 0.40;
      weightSum += 0.40;
    }
    if (tsm !== null) {
      scoreSum += tsm * 0.25;
      weightSum += 0.25;
    }
    if (sox !== null) {
      scoreSum += sox * 0.20;
      weightSum += 0.20;
    }
    if (ixic !== null) {
      scoreSum += ixic * 0.10;
      weightSum += 0.10;
    }
    if (spx !== null) {
      scoreSum += spx * 0.05;
      weightSum += 0.05;
    }

    const composite = weightSum > 0 ? (scoreSum / weightSum) : 0;
    const txPts = tx ? safeNum(tx.change, 0) : 0;

    if (composite >= 1.4 || txPts >= 220) {
      return {
        badge: '🚀 強勢跳空開高預警',
        badgeCls: 'bg-red-500/20 text-red-300 border-red-500/50',
        boxCls: 'border-red-500/40',
        text: '美股與台指夜盤強勢噴出，台股開盤跳空大漲機率極高！紀律提醒：想買的標的切忌 09:00 開盤直接市價硬追（容易買在早盤最高點），請耐心等早盤獲利賣壓消化、拉回「買進區間」再分批承接。'
      };
    }

    if (composite >= 0.45 || txPts >= 80) {
      return {
        badge: '🌤️ 國際盤偏暖・溫和偏多',
        badgeCls: 'bg-amber-500/20 text-amber-300 border-amber-500/45',
        boxCls: 'border-amber-500/35',
        text: '昨晚美股與夜盤氣氛偏多，有利台股多方延續攻勢；開盤後可聚焦「🟢 符合買點」且具備 4～5 燈共振的強勢股，嚴守買進區間與停損價操作。'
      };
    }

    if (composite <= -1.4 || txPts <= -220) {
      return {
        badge: '🚨 開低重挫避險警報',
        badgeCls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/50',
        boxCls: 'border-emerald-500/45',
        text: '美股或台指夜盤出現重挫，台股早盤恐面臨明顯跳空賣壓！紀律提醒：開盤前 15 分鐘（09:00～09:15）先觀望絕不急著接刀，手上有持股者務必盯緊「絕對停損價」與盤中即時警報。'
      };
    }

    if (composite <= -0.45 || txPts <= -80) {
      return {
        badge: '🌧️ 國際盤偏弱・開低震盪',
        badgeCls: 'bg-sky-500/15 text-sky-300 border-sky-500/40',
        boxCls: 'border-sky-500/35',
        text: '昨晚美股或夜盤偏弱收跌，台股早盤容易開低回測均線支撐；空手者不急著抄底，先觀察開盤後 30 分鐘是否出量守穩，或等拉回理想買點再小額試單。'
      };
    }

    return {
      badge: '⚖️ 國際盤平穩・個股表現',
      badgeCls: 'bg-slate-800 text-slate-200 border-slate-600',
      boxCls: 'border-slate-700/80',
      text: '美股與台指夜盤波動溫和，對台股開盤衝擊有限；今日預計回歸台股自身籌碼與主流題材輪動，優先鎖定法人土洋合買的強勢標的。'
    };
  }

  /**
   * 掛載卡片於分頁 1 (#marketHealthBanner 正上方)
   */
  function ensureMounted() {
    const banner = document.getElementById('marketHealthBanner');
    if (!banner || !banner.parentElement) return null;

    let card = document.getElementById('twGlobalPulseCard');
    if (!card) {
      card = document.createElement('div');
      card.id = 'twGlobalPulseCard';
      card.className = 'glass-card rounded-2xl p-4 sm:p-5 space-y-3';
      banner.parentElement.insertBefore(card, banner);
    }
    return card;
  }

  /**
   * 渲染美股與台指期夜盤風向儀卡片
   */
  function renderCard() {
    const card = ensureMounted();
    if (!card) return;

    const playbook = evaluateOpeningPlaybook(pulseData);
    const timeStr = (pulseData && pulseData.server_time) ? String(pulseData.server_time).slice(5, 16) : '--';

    let statusPill = '';
    if (fetchState === 'loading') {
      statusPill = '<span class="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/35 animate-pulse">⏳ 更新國際盤中...</span>';
    } else if (fetchState === 'ok') {
      statusPill = '<span class="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 tabular-nums">🟢 同步 ' + timeStr + '</span>';
    } else if (fetchState === 'no_gas') {
      statusPill = '<span class="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/35">⚠️ 尚未設定 GAS 網址</span>';
    } else if (fetchState === 'error') {
      statusPill = '<span class="text-[10px] px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-300 border border-rose-500/35">⚠️ 暫時連線受限</span>';
    }

    // 組合 5 格核心指標卡片（台指期夜/日盤 + 美股4大指標）
    let tilesHtml = '';
    if (fetchState === 'no_gas') {
      tilesHtml = '<div class="bg-slate-950/90 border border-amber-500/30 rounded-xl p-3 text-xs text-amber-200">請確認右上角 ⚙️ 設定或程式碼中已填入您的 GAS 轉接站 V2 網址，即可自動顯示美股四大指數與台指期夜盤！</div>';
    } else if (!pulseData) {
      tilesHtml = '<div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">' +
        ['台指期夜盤', '費城半導體', '台積電ADR', '那斯達克', '標普500'].map(function (name) {
          return '<div class="bg-slate-950/80 border border-slate-800 rounded-xl p-3 animate-pulse">' +
            '<div class="text-[11px] text-slate-400">' + name + '</div>' +
            '<div class="h-5 w-20 bg-slate-800 rounded mt-1.5"></div>' +
            '<div class="h-3.5 w-16 bg-slate-800/70 rounded mt-1.5"></div>' +
          '</div>';
        }).join('') +
      '</div>';
    } else {
      const tx = pulseData.taifex;
      const us = Array.isArray(pulseData.us_markets) ? pulseData.us_markets : [];

      const txCard = tx
        ? (
          '<div class="bg-gradient-to-br from-indigo-950/45 via-slate-950 to-slate-950 border border-indigo-500/40 rounded-xl p-3 flex flex-col justify-between tabular-nums">' +
            '<div class="flex items-center justify-between gap-1">' +
              '<span class="text-[11px] font-bold text-indigo-300">🌙 ' + tx.session + '</span>' +
              '<span class="text-[10px] text-slate-400 font-mono">' + (tx.contract || 'TXF') + '</span>' +
            '</div>' +
            '<div class="text-base sm:text-lg font-extrabold text-white mt-1">' + safeNum(tx.price).toLocaleString() + '</div>' +
            '<div class="text-xs font-bold mt-0.5 ' + twColor(tx.change) + '">' +
              fmtSign(tx.change, 0, '點') + ' (' + fmtSign(tx.change_pct, 2, '%') + ')' +
            '</div>' +
          '</div>'
        )
        : (
          '<div class="bg-slate-950/90 border border-slate-800 rounded-xl p-3 flex flex-col justify-between">' +
            '<div class="text-[11px] font-bold text-indigo-300">🌙 台指期夜/日盤</div>' +
            '<div class="text-xs font-semibold text-slate-400 mt-1.5">期交所休市或維護中</div>' +
            '<div class="text-[10px] text-slate-500 mt-0.5">改以費半與台積ADR評估</div>' +
          '</div>'
        );

      const usCards = us.map(function (m) {
        const isKey = m.symbol === '^SOX' || m.symbol === 'TSM';
        return (
          '<div class="bg-slate-950/90 border ' + (isKey ? 'border-slate-700' : 'border-slate-800') + ' rounded-xl p-3 flex flex-col justify-between tabular-nums">' +
            '<div class="flex items-center justify-between gap-1">' +
              '<span class="text-[11px] font-semibold ' + (isKey ? 'text-amber-200' : 'text-slate-300') + '">' + m.label + '</span>' +
              '<span class="text-[10px] text-slate-500 font-mono">' + m.symbol.replace('^', '') + '</span>' +
            '</div>' +
            '<div class="text-base sm:text-lg font-extrabold text-white mt-1">' + safeNum(m.price).toLocaleString('en-US', { maximumFractionDigits: 2 }) + '</div>' +
            '<div class="text-xs font-bold mt-0.5 ' + twColor(m.change_pct) + '">' +
              fmtSign(m.change, 2, '') + ' (' + fmtSign(m.change_pct, 2, '%') + ')' +
            '</div>' +
          '</div>'
        );
      }).join('');

      tilesHtml = '<div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">' + txCard + usCards + '</div>';
    }

    card.className = 'glass-card rounded-2xl p-4 sm:p-5 space-y-3 ' + playbook.boxCls;
    card.innerHTML =
      '<div class="flex flex-wrap items-center justify-between gap-2">' +
        '<div class="flex flex-wrap items-center gap-2">' +
          '<h2 class="text-sm sm:text-base font-extrabold text-white">🌏 美股與台指期夜盤・開盤風向儀</h2>' +
          '<span class="text-[11px] font-bold px-2.5 py-0.5 rounded-full border ' + playbook.badgeCls + '">' + playbook.badge + '</span>' +
          statusPill +
        '</div>' +
        '<div class="flex items-center gap-1.5 text-xs">' +
          '<button type="button" data-gp-reload="1" title="立即重新抓取美股與台指期夜盤" class="px-2.5 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition">🔄 更新</button>' +
          '<button type="button" data-gp-collapse="1" class="px-2.5 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold transition">' +
            (isCollapsed ? '展開 ▾' : '收合 ▴') +
          '</button>' +
        '</div>' +
      '</div>' +
      (isCollapsed ? '' : (
        tilesHtml +
        (fetchState === 'error' && errorMsg
          ? '<div class="text-[11px] text-rose-300 bg-rose-950/30 border border-rose-500/30 rounded-xl px-3 py-2">⚠️ ' + errorMsg + '</div>'
          : '') +
        '<div class="bg-slate-950/85 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200 leading-relaxed">' +
          '<span class="font-bold text-amber-300 mr-1">🧭 台股開盤紀律提醒：</span>' + playbook.text +
        '</div>'
      ));
  }

  /**
   * 呼叫 GAS 轉接站 V2 抓取美股與台指期夜盤
   */
  async function loadGlobalPulse(manual) {
    const gasUrl = getGasEndpoint();
    if (!gasUrl) {
      fetchState = 'no_gas';
      renderCard();
      return;
    }

    fetchState = 'loading';
    errorMsg = '';
    renderCard();

    try {
      const sep = gasUrl.indexOf('?') !== -1 ? '&' : '?';
      const res = await fetch(gasUrl + sep + 'action=global_pulse&t=' + Date.now());
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();

      if (!json || !json.ok || json.feature !== 'global_pulse') {
        throw new Error('GAS 尚未更新為 V2 版本或回傳格式異常');
      }

      pulseData = json;
      fetchState = 'ok';

      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), data: json }));
      } catch (e) {}

      renderCard();
      if (manual && typeof showToast === 'function') {
        showToast('🌏 已更新最新美股與台指期夜盤行情！', 'success');
      }
    } catch (err) {
      fetchState = pulseData ? 'ok' : 'error';
      errorMsg = '連線暫時受限（' + (err && err.message ? err.message : err) + '），請稍後按「🔄 更新」重試。';
      renderCard();
      if (manual && typeof showToast === 'function') {
        showToast('美股／夜盤更新失敗：' + (err && err.message ? err.message : err), 'warn');
      }
    }
  }

  function bindEvents() {
    document.addEventListener('click', function (e) {
      if (e.target.closest('[data-gp-reload]')) {
        loadGlobalPulse(true);
        return;
      }
      if (e.target.closest('[data-gp-collapse]')) {
        isCollapsed = !isCollapsed;
        try { localStorage.setItem(COLLAPSE_KEY, isCollapsed ? '1' : '0'); } catch (err) {}
        renderCard();
      }
    });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') {
        loadGlobalPulse(false);
      }
    });
  }

  function hookOverview() {
    if (typeof window.renderOverviewTab === 'function') {
      const origOverview = window.renderOverviewTab;
      window.renderOverviewTab = function () {
        origOverview.apply(this, arguments);
        renderCard();
      };
    }
  }

  window.TWGlobalPulse = {
    reload: function () { return loadGlobalPulse(true); },
    getData: function () { return pulseData; }
  };

  hookOverview();
  bindEvents();

  function start() {
    renderCard();
    setTimeout(function () { loadGlobalPulse(false); }, 350);
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(function () {
      if (document.visibilityState === 'visible') loadGlobalPulse(false);
    }, AUTO_REFRESH_MS);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
