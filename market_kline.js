/**
 * ============================================================================
 * 台股 AI 紀律決策戰情室 — 大盤加權指數 (TAIEX) 近 60 日 K 線外掛 (market_kline.js)
 * ----------------------------------------------------------------------------
 * 功能說明：
 * 1. 零侵入式設計：完全不動原有 index.html 與其他外掛，自動掛載於「分頁 1：
 *    今日決策總覽」的大盤紅綠燈橫幅正下方。
 * 2. 真實大盤走勢串接：自動向 FinMind Open API (TaiwanStockPrice / TAIEX)
 *    抓取加權指數近 150 天歷史資料並計算 5/10/20/60MA、日KD(9,3,3) 與
 *    MACD(12,26,9)，支援 6 小時瀏覽器快取與離線平滑備援。
 * 3. 互動式大盤 K 線圖：支援「近60日 / 近30日」切換、「成交金額 / 日KD / MACD」
 *    三副圖切換、滑鼠與手機觸控十字準星查價，以及一鍵收合／展開（自動記憶狀態）。
 * ============================================================================
 */
(function () {
  'use strict';

  const CACHE_KEY = 'tw_quant_taiex_kline_v1';
  const COLLAPSE_KEY = 'tw_quant_taiex_kline_collapsed_v1';
  const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 快取 6 小時

  let rawBars = [];       // 完整歷史序列（含均線、KD、MACD）
  let dataSource = 'loading'; // 'loading' | 'finmind' | 'fallback'
  let subMode = 'vol';    // 'vol' | 'kd' | 'macd'
  let viewRange = 60;     // 60 | 30
  let hoverIdx = -1;
  let isFetching = false;
  let isCollapsed = false;

  // 讀取使用者先前的收合偏好
  try {
    isCollapsed = localStorage.getItem(COLLAPSE_KEY) === '1';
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

  /**
   * 計算完整技術序列：5/10/20/60MA、日KD(9,3,3)、MACD(12,26,9)
   */
  function enrichMarketBars(bars) {
    if (!Array.isArray(bars) || !bars.length) return [];

    const sorted = bars.slice().sort(function (a, b) {
      return String(a.d).localeCompare(String(b.d));
    });

    const n = sorted.length;
    const out = new Array(n);

    let prevK = 50;
    let prevD = 50;
    let ema12 = safeNum(sorted[0].c);
    let ema26 = safeNum(sorted[0].c);
    let dem = 0;
    let prevOsc = 0;

    for (let i = 0; i < n; i++) {
      const b = sorted[i];
      const o = safeNum(b.o, b.c);
      const h = safeNum(b.h, Math.max(o, b.c));
      const l = safeNum(b.l, Math.min(o, b.c));
      const c = safeNum(b.c);
      const amt = safeNum(b.amt, 0); // 成交金額（億元）
      const prevC = i > 0 ? safeNum(sorted[i - 1].c, c) : o;
      const chg = Number((c - prevC).toFixed(2));
      const chgPct = prevC > 0 ? Number(((chg / prevC) * 100).toFixed(2)) : 0;

      // 移動平均線
      const calcMa = function (len) {
        if (i < len - 1) return null;
        let sum = 0;
        for (let j = i - len + 1; j <= i; j++) sum += safeNum(sorted[j].c);
        return Number((sum / len).toFixed(1));
      };

      // 5日均量
      let amt5 = amt;
      if (i >= 4) {
        let sAmt = 0;
        for (let j = i - 4; j <= i; j++) sAmt += safeNum(sorted[j].amt, 0);
        amt5 = Number((sAmt / 5).toFixed(1));
      }

      // 日 KD (9, 3, 3)
      let hi9 = -Infinity;
      let lo9 = Infinity;
      for (let j = Math.max(0, i - 8); j <= i; j++) {
        const hh = safeNum(sorted[j].h, sorted[j].c);
        const ll = safeNum(sorted[j].l, sorted[j].c);
        if (hh > hi9) hi9 = hh;
        if (ll < lo9) lo9 = ll;
      }
      const rsv = hi9 > lo9 ? ((c - lo9) / (hi9 - lo9)) * 100 : 50;
      const k = (2 / 3) * prevK + (1 / 3) * rsv;
      const d = (2 / 3) * prevD + (1 / 3) * k;
      const kdGolden = i > 0 && prevK <= prevD && k > d;
      const kdDeath = i > 0 && prevK >= prevD && k < d;

      // MACD (12, 26, 9)
      if (i > 0) {
        ema12 = c * (2 / 13) + ema12 * (11 / 13);
        ema26 = c * (2 / 27) + ema26 * (25 / 27);
      }
      const dif = ema12 - ema26;
      dem = i === 0 ? dif : (dif * (2 / 10) + dem * (8 / 10));
      const osc = dif - dem;

      out[i] = {
        d: b.d,
        o: Number(o.toFixed(2)),
        h: Number(h.toFixed(2)),
        l: Number(l.toFixed(2)),
        c: Number(c.toFixed(2)),
        amt: Number(amt.toFixed(1)),
        amt5: amt5,
        chg: chg,
        chgPct: chgPct,
        ma5: calcMa(5),
        ma10: calcMa(10),
        ma20: calcMa(20),
        ma60: calcMa(60),
        k: Number(k.toFixed(1)),
        dVal: Number(d.toFixed(1)),
        kdGolden: kdGolden,
        kdDeath: kdDeath,
        dif: Number(dif.toFixed(1)),
        dem: Number(dem.toFixed(1)),
        osc: Number(osc.toFixed(1)),
        prevOsc: Number(prevOsc.toFixed(1))
      };

      prevK = k;
      prevD = d;
      prevOsc = osc;
    }

    return out;
  }

  /**
   * 離線備援走勢生成器（僅在 FinMind 無法連線時啟用，錨定目前大盤收盤與月季線）
   */
  function buildFallbackMarketBars() {
    const m = (typeof marketData !== 'undefined' && marketData && marketData.market) ? marketData.market : {};
    const endClose = safeNum(m.close, 23200);
    const ma60Ref = safeNum(m.ma60, endClose * 0.97);
    const volRef = safeNum(m.volume_billion, 3800);
    const endDateStr = m.date || new Date().toISOString().slice(0, 10);

    const dates = [];
    const dt = new Date(endDateStr + 'T00:00:00');
    if (isNaN(dt.getTime())) dt.setTime(Date.now());
    while (dates.length < 95) {
      if (dt.getDay() !== 0 && dt.getDay() !== 6) {
        dates.unshift(dt.toISOString().slice(0, 10));
      }
      dt.setDate(dt.getDate() - 1);
    }

    // 使用固定種子確保每次重繪走勢一致不閃爍
    let seed = 20261219;
    const rand = function () {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    const bars = [];
    let p = ma60Ref * 0.985;
    const driftPerDay = (endClose - p) / dates.length;
    for (let i = 0; i < dates.length; i++) {
      const wave = Math.sin(i / 6.5) * (endClose * 0.0045);
      const noise = (rand() - 0.49) * (endClose * 0.015);
      const o = p;
      const c = Math.max(8000, o + driftPerDay + wave * 0.2 + noise);
      const h = Math.max(o, c) + rand() * (endClose * 0.006);
      const l = Math.min(o, c) - rand() * (endClose * 0.006);
      const amt = Math.max(1800, volRef * (0.72 + rand() * 0.56));
      bars.push({ d: dates[i], o: o, h: h, l: l, c: c, amt: amt });
      p = c;
    }

    // 校準最後一日對齊 marketData.market.close
    const scale = endClose / bars[bars.length - 1].c;
    bars.forEach(function (b) {
      b.o *= scale;
      b.h *= scale;
      b.l *= scale;
      b.c *= scale;
    });
    if (m.volume_billion > 0) bars[bars.length - 1].amt = safeNum(m.volume_billion);

    return enrichMarketBars(bars);
  }

  /**
   * 讀取快取或向 FinMind 抓取真實台灣加權指數 (TAIEX) 歷史日 K
   */
  async function loadTaiexData(forceRefresh) {
    if (isFetching) return;
    const latestMarketDate = (typeof marketData !== 'undefined' && marketData && marketData.market && marketData.market.date)
      ? String(marketData.market.date)
      : '';

    // 1. 優先檢查瀏覽器快取（未過期且日期不落後於目前戰情室資料日）
    if (!forceRefresh) {
      try {
        const cachedRaw = localStorage.getItem(CACHE_KEY);
        if (cachedRaw) {
          const cached = JSON.parse(cachedRaw);
          if (cached && Array.isArray(cached.bars) && cached.bars.length >= 40) {
            const lastCachedDate = String(cached.bars[cached.bars.length - 1].d || '');
            const isFresh = (Date.now() - cached.ts) < CACHE_TTL_MS;
            const isUpToDate = !latestMarketDate || lastCachedDate >= latestMarketDate;
            if (isFresh && isUpToDate) {
              rawBars = enrichMarketBars(cached.bars);
              dataSource = 'finmind';
              renderCard();
              return;
            }
          }
        }
      } catch (e) {}
    }

    // 2. 向 FinMind Open API 抓取近 160 天加權指數（確保 60MA 與近 60 日 K 線都完整）
    isFetching = true;
    dataSource = 'loading';
    renderCard();

    try {
      const startDt = new Date();
      startDt.setDate(startDt.getDate() - 170);
      const startStr = startDt.toISOString().slice(0, 10);
      const token = (typeof cfg !== 'undefined' && cfg && cfg.finmindToken) ? cfg.finmindToken.trim() : '';
      const url = 'https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=TAIEX&start_date=' +
        encodeURIComponent(startStr) + (token ? '&token=' + encodeURIComponent(token) : '');

      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();
      if (!json || json.status !== 200 || !Array.isArray(json.data) || json.data.length < 30) {
        throw new Error(json && json.msg ? json.msg : '加權指數回傳資料不足');
      }

      const compact = json.data
        .filter(function (r) { return safeNum(r.close) > 1000; })
        .map(function (r) {
          const money = safeNum(r.Trading_money, 0);
          const vol = safeNum(r.Trading_Volume, 0);
          // FinMind 的 Trading_money 單位為新台幣元，除以 1e8 轉「億元」
          const amtBillion = money > 1e8 ? (money / 1e8) : (vol > 1e8 ? (vol / 1e8) : 0);
          return {
            d: String(r.date),
            o: safeNum(r.open, r.close),
            h: safeNum(r.max, r.close),
            l: safeNum(r.min, r.close),
            c: safeNum(r.close),
            amt: Number(amtBillion.toFixed(1))
          };
        });

      if (compact.length < 25) throw new Error('有效交易日數不足');

      rawBars = enrichMarketBars(compact);
      dataSource = 'finmind';

      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), bars: compact }));
      } catch (e) {}
    } catch (err) {
      console.warn('[market_kline] FinMind 抓取失敗，啟用備援走勢:', err);
      rawBars = buildFallbackMarketBars();
      dataSource = 'fallback';
    } finally {
      isFetching = false;
      renderCard();
    }
  }

  /**
   * 確保大盤 K 線卡片已建立並掛載於 #marketHealthBanner 正下方
   */
  function ensureCardMounted() {
    const banner = document.getElementById('marketHealthBanner');
    if (!banner || !banner.parentElement) return null;

    let card = document.getElementById('twMarketKlineCard');
    if (!card) {
      card = document.createElement('div');
      card.id = 'twMarketKlineCard';
      card.className = 'glass-card rounded-2xl p-4 sm:p-5 space-y-3.5';
      banner.parentElement.insertBefore(card, banner.nextSibling);
    }
    return card;
  }

  /**
   * 產生大盤技術面一句話白話總結
   */
  function buildMarketVerdict(last) {
    if (!last) return '正在讀取台灣加權指數歷史資料...';
    const above20 = last.ma20 != null ? last.c >= last.ma20 : true;
    const above60 = last.ma60 != null ? last.c >= last.ma60 : true;
    const kdState = last.kdGolden
      ? '日KD 剛出現黃金交叉'
      : (last.k > last.dVal ? (last.k >= 80 ? '日KD 偏多但進入高檔過熱區' : '日KD 維持多頭向上') : '日KD 偏弱整理');
    const macdState = last.osc >= 0 ? 'MACD 紅柱偏多' : (last.osc > last.prevOsc ? 'MACD 綠柱縮腳收斂' : 'MACD 綠柱空方賣壓未消');

    if (above20 && above60) {
      return '大盤站穩月線（' + last.ma20 + '）與季線（' + last.ma60 + '）之上，中長期格局偏多；' + kdState + '、' + macdState + '，適合優先鎖定 4～5 燈共振的強勢股。';
    }
    if (!above20 && above60) {
      return '大盤回測跌破月線（' + last.ma20 + '）但仍守季線（' + last.ma60 + '）之上，屬於中期震盪洗盤格局；' + kdState + '、' + macdState + '，操作切忌追高，嚴守買進區間。';
    }
    if (above20 && !above60) {
      return '大盤站回月線（' + last.ma20 + '）展開反彈，但上方仍有季線（' + last.ma60 + '）反壓；' + kdState + '、' + macdState + '，建議先以短波段操作並控管總持股水位。';
    }
    return '大盤目前位於月線（' + last.ma20 + '）與季線（' + last.ma60 + '）雙線之下，屬於偏空防禦格局；' + kdState + '、' + macdState + '，務必嚴守低持股上限、保留現金等止跌訊號。';
  }

  /**
   * 渲染大盤 K 線外掛卡片 HTML 與重繪圖表
   */
  function renderCard() {
    const card = ensureCardMounted();
    if (!card) return;

    const last = rawBars.length ? rawBars[rawBars.length - 1] : null;
    const srcBadge = dataSource === 'finmind'
      ? '<span class="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 font-semibold">🟢 FinMind 真實日K (' + (last ? last.d : '--') + ')</span>'
      : (dataSource === 'loading'
        ? '<span class="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/35 animate-pulse">⏳ 抓取大盤K線中...</span>'
        : '<span class="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/35">🟡 離線推估參考</span>');

    const pillCls = function (active) {
      return active
        ? 'px-2.5 py-1 rounded-lg font-semibold bg-slate-800 text-white transition'
        : 'px-2.5 py-1 rounded-lg font-medium text-slate-400 hover:text-white transition';
    };

    const maStripHtml = last ? (
      '<div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-xs tabular-nums">' +
        '<div class="bg-slate-950/90 border border-slate-800 rounded-xl px-3 py-2">' +
          '<div class="text-[10px] text-amber-400">5MA (週線)</div>' +
          '<div class="font-bold mt-0.5 ' + (last.ma5 && last.c >= last.ma5 ? 'text-red-400' : 'text-emerald-400') + '">' + (last.ma5 ? last.ma5.toLocaleString() : '--') + '</div>' +
        '</div>' +
        '<div class="bg-slate-950/90 border border-slate-800 rounded-xl px-3 py-2">' +
          '<div class="text-[10px] text-sky-400">10MA (雙週線)</div>' +
          '<div class="font-bold mt-0.5 ' + (last.ma10 && last.c >= last.ma10 ? 'text-red-400' : 'text-emerald-400') + '">' + (last.ma10 ? last.ma10.toLocaleString() : '--') + '</div>' +
        '</div>' +
        '<div class="bg-slate-950/90 border border-slate-800 rounded-xl px-3 py-2">' +
          '<div class="text-[10px] text-purple-400">20MA (月線)</div>' +
          '<div class="font-bold mt-0.5 ' + (last.ma20 && last.c >= last.ma20 ? 'text-red-400' : 'text-emerald-400') + '">' + (last.ma20 ? last.ma20.toLocaleString() : '--') + '</div>' +
        '</div>' +
        '<div class="bg-slate-950/90 border border-slate-800 rounded-xl px-3 py-2">' +
          '<div class="text-[10px] text-pink-400">60MA (季線)</div>' +
          '<div class="font-bold mt-0.5 ' + (last.ma60 && last.c >= last.ma60 ? 'text-red-400' : 'text-emerald-400') + '">' + (last.ma60 ? last.ma60.toLocaleString() : '--') + '</div>' +
        '</div>' +
        '<div class="bg-slate-950/90 border border-slate-800 rounded-xl px-3 py-2">' +
          '<div class="text-[10px] text-slate-400">大盤日KD</div>' +
          '<div class="font-bold mt-0.5 text-white">K<span class="text-amber-300">' + last.k + '</span> / D<span class="text-sky-300">' + last.dVal + '</span></div>' +
        '</div>' +
        '<div class="bg-slate-950/90 border border-slate-800 rounded-xl px-3 py-2">' +
          '<div class="text-[10px] text-slate-400">大盤 MACD柱</div>' +
          '<div class="font-bold mt-0.5 ' + twColor(last.osc) + '">' + fmtSign(last.osc, 1, '') + '</div>' +
        '</div>' +
      '</div>'
    ) : '';

    card.innerHTML =
      '<div class="flex flex-wrap items-center justify-between gap-2">' +
        '<div class="flex flex-wrap items-center gap-2">' +
          '<h2 class="text-sm sm:text-base font-extrabold text-white">📈 台灣加權指數 (TAIEX) K 線走勢</h2>' +
          srcBadge +
        '</div>' +
        '<div class="flex flex-wrap items-center gap-1.5 text-xs">' +
          (!isCollapsed ? (
            '<div class="flex bg-slate-950 rounded-xl border border-slate-800 p-0.5">' +
              '<button type="button" data-mk-range="30" class="' + pillCls(viewRange === 30) + '">30日</button>' +
              '<button type="button" data-mk-range="60" class="' + pillCls(viewRange === 60) + '">60日</button>' +
            '</div>' +
            '<div class="flex bg-slate-950 rounded-xl border border-slate-800 p-0.5">' +
              '<button type="button" data-mk-sub="vol" class="' + pillCls(subMode === 'vol') + '">成交金額</button>' +
              '<button type="button" data-mk-sub="kd" class="' + pillCls(subMode === 'kd') + '">日KD</button>' +
              '<button type="button" data-mk-sub="macd" class="' + pillCls(subMode === 'macd') + '">MACD</button>' +
            '</div>' +
            '<button type="button" data-mk-reload="1" title="重新抓取大盤最新K線" class="px-2 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition">🔄</button>'
          ) : '') +
          '<button type="button" data-mk-collapse="1" class="px-2.5 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold transition">' +
            (isCollapsed ? '展開大盤K線 ▾' : '收合 ▴') +
          '</button>' +
        '</div>' +
      '</div>' +
      (isCollapsed ? '' : (
        maStripHtml +
        '<div class="relative w-full h-[320px] sm:h-[380px] bg-slate-950 rounded-xl border border-slate-800 overflow-hidden select-none touch-none">' +
          '<canvas id="twMarketKlineCanvas" class="w-full h-full block cursor-crosshair"></canvas>' +
          '<div id="twMarketKlineTooltip" class="hidden pointer-events-none absolute top-2.5 left-2.5 z-20 bg-slate-900/95 border border-slate-700 rounded-xl p-2.5 shadow-2xl text-[11px] sm:text-xs space-y-0.5"></div>' +
        '</div>' +
        '<div class="bg-slate-950/80 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-300 leading-relaxed flex flex-wrap items-center justify-between gap-2">' +
          '<span>🧭 ' + buildMarketVerdict(last) + '</span>' +
          '<span class="text-[11px] text-slate-400 shrink-0">' +
            '<span class="text-amber-400">━ 5MA</span> · <span class="text-sky-400">━ 10MA</span> · <span class="text-purple-400">━ 20MA</span> · <span class="text-pink-400">━ 60MA</span>' +
          '</span>' +
        '</div>'
      ));

    if (!isCollapsed) {
      bindCanvasEvents();
      drawMarketKline();
    }
  }

  /**
   * 繪製大盤加權指數 K 線主圖 + 三選一副圖
   */
  function drawMarketKline() {
    if (isCollapsed || !rawBars.length) return;
    const canvas = document.getElementById('twMarketKlineCanvas');
    if (!canvas || !canvas.parentElement) return;
    const rect = canvas.parentElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const W = rect.width;
    const H = rect.height;
    const padL = 10;
    const padR = 58;
    const padT = 18;
    const padB = 22;
    const mainH = (H - padT - padB) * 0.69;
    const subTop = padT + mainH + 14;
    const subH = (H - padT - padB) - mainH - 14;

    const data = rawBars.slice(-viewRange);
    const count = data.length;
    if (!count) return;
    const plotW = W - padL - padR;
    const stepX = plotW / count;
    const barW = Math.max(3, stepX * 0.62);

    // 清空背景
    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, W, H);

    // 計算主圖價格上下界（納入 5/10/20/60MA 確保均線不裁切）
    let minP = Infinity;
    let maxP = -Infinity;
    data.forEach(function (d) {
      minP = Math.min(minP, d.l);
      maxP = Math.max(maxP, d.h);
      ['ma5', 'ma10', 'ma20', 'ma60'].forEach(function (k) {
        if (d[k] != null) {
          minP = Math.min(minP, d[k]);
          maxP = Math.max(maxP, d[k]);
        }
      });
    });
    const padP = (maxP - minP) * 0.08 || 100;
    minP -= padP;
    maxP += padP;
    const yOf = function (v) {
      return padT + ((maxP - v) / (maxP - minP)) * mainH;
    };

    // 水平格線與右軸指數刻度
    ctx.strokeStyle = 'rgba(51,65,85,0.35)';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#94a3b8';
    ctx.font = '10px Inter, sans-serif';
    for (let i = 0; i <= 4; i++) {
      const y = padT + (mainH / 4) * i;
      const pVal = maxP - ((maxP - minP) / 4) * i;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(W - padR, y);
      ctx.stroke();
      ctx.fillText(Math.round(pVal).toLocaleString(), W - padR + 5, y + 3);
    }

    // 近 20 日前高壓力與前低支撐線
    const recent20 = data.slice(-20);
    const hi20 = Math.max.apply(null, recent20.map(function (x) { return x.h; }));
    const lo20 = Math.min.apply(null, recent20.map(function (x) { return x.l; }));
    [
      { val: hi20, col: 'rgba(248,113,113,0.55)', label: '20日前高 ' + Math.round(hi20).toLocaleString() },
      { val: lo20, col: 'rgba(52,211,153,0.55)', label: '20日前低 ' + Math.round(lo20).toLocaleString() }
    ].forEach(function (lv) {
      const y = yOf(lv.val);
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = lv.col;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(W - padR, y);
      ctx.stroke();
      ctx.fillStyle = lv.col;
      ctx.font = 'bold 10px Noto Sans TC, sans-serif';
      ctx.fillText(lv.label, padL + 4, y - 3);
      ctx.restore();
    });

    // 繪製 K 棒（台股紅漲綠跌）
    data.forEach(function (d, i) {
      const cx = padL + i * stepX + stepX / 2;
      const isUp = d.c >= d.o;
      const col = isUp ? '#ef4444' : '#22c55e';
      const yO = yOf(d.o);
      const yC = yOf(d.c);
      const yH = yOf(d.h);
      const yL = yOf(d.l);

      ctx.strokeStyle = col;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(cx, yH);
      ctx.lineTo(cx, yL);
      ctx.stroke();

      ctx.fillStyle = col;
      ctx.fillRect(cx - barW / 2, Math.min(yO, yC), barW, Math.max(1.5, Math.abs(yC - yO)));
    });

    // 繪製 5 / 10 / 20 / 60MA
    const drawMa = function (key, color, width) {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      let started = false;
      data.forEach(function (d, i) {
        if (d[key] == null) return;
        const x = padL + i * stepX + stepX / 2;
        const y = yOf(d[key]);
        if (!started) { ctx.moveTo(x, y); started = true; }
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    };
    drawMa('ma60', '#f472b6', 1.6);
    drawMa('ma20', '#c084fc', 1.5);
    drawMa('ma10', '#38bdf8', 1.35);
    drawMa('ma5', '#fbbf24', 1.35);

    // ---- 副圖區 ----
    ctx.strokeStyle = 'rgba(51,65,85,0.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, subTop - 5);
    ctx.lineTo(W - padR, subTop - 5);
    ctx.stroke();

    if (subMode === 'vol') {
      const maxAmt = Math.max(1, Math.max.apply(null, data.map(function (d) { return d.amt; })));
      data.forEach(function (d, i) {
        const cx = padL + i * stepX + stepX / 2;
        const h = (d.amt / maxAmt) * subH;
        ctx.fillStyle = d.c >= d.o ? 'rgba(239,68,68,0.58)' : 'rgba(34,197,94,0.58)';
        ctx.fillRect(cx - barW / 2, subTop + subH - h, barW, h);
      });

      // 5日均量線
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      data.forEach(function (d, i) {
        const x = padL + i * stepX + stepX / 2;
        const y = subTop + subH - (d.amt5 / maxAmt) * subH;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      const lastB = data[count - 1];
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '10px Inter, Noto Sans TC, sans-serif';
      ctx.fillText('大盤成交金額(億)  最新:' + Math.round(lastB.amt).toLocaleString() + '億  5日均:' + Math.round(lastB.amt5).toLocaleString() + '億', padL + 4, subTop + 9);
      ctx.fillStyle = '#64748b';
      ctx.fillText(Math.round(maxAmt) + '億', W - padR + 5, subTop + 9);
    } else if (subMode === 'kd') {
      const yKd = function (v) {
        const cl = Math.max(0, Math.min(100, v));
        return subTop + ((100 - cl) / 100) * subH;
      };
      [
        { v: 80, col: 'rgba(244,63,94,0.45)' },
        { v: 50, col: 'rgba(100,116,139,0.28)' },
        { v: 20, col: 'rgba(16,185,129,0.45)' }
      ].forEach(function (lv) {
        const y = yKd(lv.v);
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = lv.col;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(W - padR, y);
        ctx.stroke();
        ctx.restore();
        ctx.fillStyle = '#64748b';
        ctx.font = '10px Inter, sans-serif';
        ctx.fillText(String(lv.v), W - padR + 6, y + 3);
      });

      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      data.forEach(function (d, i) {
        const x = padL + i * stepX + stepX / 2;
        if (i === 0) ctx.moveTo(x, yKd(d.dVal)); else ctx.lineTo(x, yKd(d.dVal));
      });
      ctx.stroke();

      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      data.forEach(function (d, i) {
        const x = padL + i * stepX + stepX / 2;
        if (i === 0) ctx.moveTo(x, yKd(d.k)); else ctx.lineTo(x, yKd(d.k));
      });
      ctx.stroke();

      data.forEach(function (d, i) {
        if (!d.kdGolden && !d.kdDeath) return;
        const x = padL + i * stepX + stepX / 2;
        ctx.fillStyle = d.kdGolden ? '#ef4444' : '#22c55e';
        ctx.beginPath();
        ctx.arc(x, yKd(d.k), 2.8, 0, Math.PI * 2);
        ctx.fill();
      });

      const lastK = data[count - 1];
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '10px Inter, Noto Sans TC, sans-serif';
      ctx.fillText('大盤日KD(9,3,3)  黃K:' + lastK.k + '  藍D:' + lastK.dVal, padL + 4, subTop + 9);
    } else if (subMode === 'macd') {
      let maxAbs = 1;
      data.forEach(function (d) {
        maxAbs = Math.max(maxAbs, Math.abs(d.dif), Math.abs(d.dem), Math.abs(d.osc));
      });
      maxAbs *= 1.15;
      const yM = function (v) { return subTop + ((maxAbs - v) / (2 * maxAbs)) * subH; };
      const yZero = yM(0);

      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(148,163,184,0.45)';
      ctx.beginPath();
      ctx.moveTo(padL, yZero);
      ctx.lineTo(W - padR, yZero);
      ctx.stroke();
      ctx.restore();

      data.forEach(function (d, i) {
        const cx = padL + i * stepX + stepX / 2;
        const yVal = yM(d.osc);
        const h = Math.max(1, Math.abs(yVal - yZero));
        const top = d.osc >= 0 ? yVal : yZero;
        if (d.osc >= 0) {
          ctx.fillStyle = d.osc >= d.prevOsc ? 'rgba(239,68,68,0.82)' : 'rgba(239,68,68,0.38)';
        } else {
          ctx.fillStyle = d.osc <= d.prevOsc ? 'rgba(34,197,94,0.82)' : 'rgba(34,197,94,0.38)';
        }
        ctx.fillRect(cx - barW / 2, top, barW, h);
      });

      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      data.forEach(function (d, i) {
        const x = padL + i * stepX + stepX / 2;
        if (i === 0) ctx.moveTo(x, yM(d.dem)); else ctx.lineTo(x, yM(d.dem));
      });
      ctx.stroke();

      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      data.forEach(function (d, i) {
        const x = padL + i * stepX + stepX / 2;
        if (i === 0) ctx.moveTo(x, yM(d.dif)); else ctx.lineTo(x, yM(d.dif));
      });
      ctx.stroke();

      const lastM = data[count - 1];
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '10px Inter, Noto Sans TC, sans-serif';
      ctx.fillText('大盤MACD  DIF:' + lastM.dif + '  DEM:' + lastM.dem + '  OSC:' + fmtSign(lastM.osc, 1, ''), padL + 4, subTop + 9);
      ctx.fillStyle = '#64748b';
      ctx.fillText('0', W - padR + 6, yZero + 3);
    }

    // X 軸日期刻度
    ctx.fillStyle = '#64748b';
    ctx.font = '10px Inter, sans-serif';
    const stepLbl = Math.max(1, Math.floor(count / 6));
    for (let i = 0; i < count; i += stepLbl) {
      ctx.fillText(String(data[i].d).slice(5), padL + i * stepX, H - 6);
    }

    // 十字準星
    if (hoverIdx >= 0 && hoverIdx < count) {
      const cx = padL + hoverIdx * stepX + stepX / 2;
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(226,232,240,0.45)';
      ctx.beginPath();
      ctx.moveTo(cx, padT);
      ctx.lineTo(cx, H - padB);
      ctx.stroke();
      ctx.restore();
    }
  }

  /**
   * 綁定滑鼠與手機觸控十字準星事件
   */
  function bindCanvasEvents() {
    const canvas = document.getElementById('twMarketKlineCanvas');
    if (!canvas || canvas.dataset.mkBound === '1') return;
    canvas.dataset.mkBound = '1';

    const handleMove = function (clientX) {
      if (!rawBars.length) return;
      const data = rawBars.slice(-viewRange);
      const rect = canvas.getBoundingClientRect();
      const idx = Math.floor(((clientX - rect.left) - 10) / ((rect.width - 68) / data.length));
      if (idx >= 0 && idx < data.length) {
        hoverIdx = idx;
        drawMarketKline();
        const d = data[idx];
        const tip = document.getElementById('twMarketKlineTooltip');
        if (!tip) return;
        tip.classList.remove('hidden');
        tip.innerHTML =
          '<div class="font-bold text-white tabular-nums">' + d.d + ' ｜ <span class="' + twColor(d.chg) + '">' + d.c.toLocaleString() + ' (' + fmtSign(d.chgPct, 2, '%') + ')</span></div>' +
          '<div class="tabular-nums text-slate-300">開 ' + d.o.toLocaleString() + ' · 高 ' + d.h.toLocaleString() + ' · 低 ' + d.l.toLocaleString() + '</div>' +
          '<div class="tabular-nums text-slate-300">成交額 ' + Math.round(d.amt).toLocaleString() + '億 · KD <span class="text-amber-300">K' + d.k + '</span>/<span class="text-sky-300">D' + d.dVal + '</span> · OSC <span class="' + twColor(d.osc) + '">' + fmtSign(d.osc, 1, '') + '</span></div>' +
          '<div class="tabular-nums text-slate-400">5MA ' + (d.ma5 || '-') + ' · 10MA ' + (d.ma10 || '-') + ' · 20MA ' + (d.ma20 || '-') + ' · 60MA ' + (d.ma60 || '-') + '</div>';
      }
    };

    canvas.addEventListener('mousemove', function (e) { handleMove(e.clientX); });
    canvas.addEventListener('touchmove', function (e) {
      if (e.touches && e.touches[0]) handleMove(e.touches[0].clientX);
    }, { passive: true });
    canvas.addEventListener('mouseleave', function () {
      hoverIdx = -1;
      const tip = document.getElementById('twMarketKlineTooltip');
      if (tip) tip.classList.add('hidden');
      drawMarketKline();
    });
  }

  /**
   * 卡片內按鈕事件委派
   */
  function bindCardClickEvents() {
    document.addEventListener('click', function (e) {
      const rangeBtn = e.target.closest('[data-mk-range]');
      if (rangeBtn) {
        viewRange = parseInt(rangeBtn.getAttribute('data-mk-range'), 10) || 60;
        hoverIdx = -1;
        renderCard();
        return;
      }

      const subBtn = e.target.closest('[data-mk-sub]');
      if (subBtn) {
        subMode = subBtn.getAttribute('data-mk-sub') || 'vol';
        renderCard();
        return;
      }

      if (e.target.closest('[data-mk-collapse]')) {
        isCollapsed = !isCollapsed;
        try { localStorage.setItem(COLLAPSE_KEY, isCollapsed ? '1' : '0'); } catch (err) {}
        renderCard();
        return;
      }

      if (e.target.closest('[data-mk-reload]')) {
        loadTaiexData(true);
      }
    });
  }

  /**
   * 掛鉤 renderOverviewTab，確保切換回分頁 1 時圖表正確呈現
   */
  function hookOverview() {
    if (typeof window.renderOverviewTab === 'function') {
      const origOverview = window.renderOverviewTab;
      window.renderOverviewTab = function () {
        origOverview.apply(this, arguments);
        renderCard();
        if (!rawBars.length && !isFetching) {
          loadTaiexData(false);
        }
      };
    }
  }

  window.TWMarketKline = {
    reload: function () { return loadTaiexData(true); },
    redraw: drawMarketKline
  };

  hookOverview();
  bindCardClickEvents();
  window.addEventListener('resize', drawMarketKline);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      renderCard();
      setTimeout(function () {
        if (!rawBars.length && !isFetching) loadTaiexData(false);
      }, 450);
    });
  } else {
    renderCard();
    loadTaiexData(false);
  }
})();
