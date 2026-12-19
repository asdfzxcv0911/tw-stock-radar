/**
 * ============================================================================
 * 台股 AI 紀律決策戰情室 — 櫃買指數 (OTC) 雙大盤防拉積盤雷達 (otc_radar.js)
 * ----------------------------------------------------------------------------
 * 功能說明：
 * 1. 零侵入式設計：完全不動原有 index.html 與其他外掛，自動掛載於「分頁 1：
 *    今日決策總覽」之大盤 K 線卡片 (#twMarketKlineCard) 或大盤橫幅正下方。
 * 2. 真實櫃買指數串接：自動向 FinMind Open API (TaiwanStockPrice / TPEx)
 *    抓取櫃買指數近 170 天歷史資料，計算 5/10/20/60MA 與日KD(9,3,3)，
 *    內建 6 小時瀏覽器快取與多重備援機制。
 * 3. 台股獨有「防拉積盤」交叉診斷：
 *    - 比對加權指數 (TAIEX) 與櫃買指數 (TPEx) 之月線 (20MA) 水位
 *    - 偵測 2330 台積電是否獨強撐盤、導致中小型黑馬出現背離
 *    - 結合戰情室追蹤池上漲家數廣度，產出 4 級雙大盤燈號與中小型股部位建議
 * 4. 雙模式互動圖表（Canvas，支援滑鼠與手機觸控）：
 *    - 「櫃買 K 線」：近 60 日紅綠 K 棒 + 5/10/20/60MA + 成交金額副圖
 *    - 「防拉積盤對比」：近 30 日加權 vs 櫃買累計報酬 (%) + 強弱差值柱狀圖
 * ============================================================================
 */
(function () {
  'use strict';

  const CACHE_KEY = 'tw_quant_tpex_kline_v1';
  const TAIEX_CACHE_KEY = 'tw_quant_taiex_kline_v1';
  const COLLAPSE_KEY = 'tw_quant_otc_radar_collapsed_v1';
  const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 快取 6 小時

  let otcBars = [];
  let dataSource = 'loading'; // 'loading' | 'finmind' | 'fallback'
  let chartMode = 'kline';    // 'kline' | 'compare'
  let hoverIdx = -1;
  let isFetching = false;
  let isCollapsed = false;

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
   * 補算櫃買指數之 5/10/20/60MA、5日均量與日 KD(9,3,3)
   */
  function enrichOtcBars(bars) {
    if (!Array.isArray(bars) || !bars.length) return [];

    const sorted = bars.slice().sort(function (a, b) {
      return String(a.d).localeCompare(String(b.d));
    });

    const n = sorted.length;
    const out = new Array(n);
    let prevK = 50;
    let prevD = 50;

    for (let i = 0; i < n; i++) {
      const b = sorted[i];
      const c = safeNum(b.c);
      const o = safeNum(b.o, c);
      const h = safeNum(b.h, Math.max(o, c));
      const l = safeNum(b.l, Math.min(o, c));
      const amt = safeNum(b.amt, 0);
      const prevC = i > 0 ? safeNum(sorted[i - 1].c, c) : o;
      const chg = Number((c - prevC).toFixed(2));
      const chgPct = prevC > 0 ? Number(((chg / prevC) * 100).toFixed(2)) : 0;

      const calcMa = function (len) {
        if (i < len - 1) return null;
        let sum = 0;
        for (let j = i - len + 1; j <= i; j++) sum += safeNum(sorted[j].c);
        return Number((sum / len).toFixed(2));
      };

      let amt5 = amt;
      if (i >= 4) {
        let sAmt = 0;
        for (let j = i - 4; j <= i; j++) sAmt += safeNum(sorted[j].amt, 0);
        amt5 = Number((sAmt / 5).toFixed(1));
      }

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
        dVal: Number(d.toFixed(1))
      };

      prevK = k;
      prevD = d;
    }
    return out;
  }

  /**
   * 讀取 market_kline.js 已快取的加權指數 (TAIEX) 序列（零額外 API 消耗）
   */
  function getCachedTaiexBars() {
    try {
      const raw = localStorage.getItem(TAIEX_CACHE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.bars) && parsed.bars.length >= 20) {
        return parsed.bars;
      }
    } catch (e) {}
    return [];
  }

  /**
   * 離線備援生成器（僅在 FinMind 無法連線或額度受限時啟用）
   */
  function buildFallbackOtcBars() {
    const m = (typeof marketData !== 'undefined' && marketData && marketData.market) ? marketData.market : {};
    const endDateStr = m.date || new Date().toISOString().slice(0, 10);
    const dates = [];
    const dt = new Date(endDateStr + 'T00:00:00');
    if (isNaN(dt.getTime())) dt.setTime(Date.now());
    while (dates.length < 90) {
      if (dt.getDay() !== 0 && dt.getDay() !== 6) dates.unshift(dt.toISOString().slice(0, 10));
      dt.setDate(dt.getDate() - 1);
    }

    // 結合目前戰情室上櫃股的平均表現估算最後一日方向
    let otcAvgChg = safeNum(m.change_pct, 0);
    try {
      if (typeof stockMap !== 'undefined' && stockMap) {
        const otcStocks = Object.values(stockMap).filter(function (s) { return s && s.market_type === 'otc'; });
        if (otcStocks.length >= 2) {
          otcAvgChg = otcStocks.reduce(function (acc, s) { return acc + safeNum(s.change_pct, 0); }, 0) / otcStocks.length;
        }
      }
    } catch (e) {}

    let seed = 20260719;
    const rand = function () {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    const bars = [];
    let p = 258.0;
    for (let i = 0; i < dates.length; i++) {
      const isLast = i === dates.length - 1;
      const pct = isLast
        ? (otcAvgChg / 100)
        : (Math.sin(i / 7.5) * 0.005 + (rand() - 0.495) * 0.022);
      const o = p;
      const c = Math.max(150, o * (1 + pct));
      const h = Math.max(o, c) * (1 + rand() * 0.008);
      const l = Math.min(o, c) * (1 - rand() * 0.008);
      const amt = Math.round(720 + rand() * 480);
      bars.push({ d: dates[i], o: o, h: h, l: l, c: c, amt: amt });
      p = c;
    }
    return enrichOtcBars(bars);
  }

  /**
   * 向 FinMind 抓取真實櫃買指數 (TPEx) 日 K（含多資料集備援）
   */
  async function loadOtcData(forceRefresh) {
    if (isFetching) return;
    const latestMarketDate = (typeof marketData !== 'undefined' && marketData && marketData.market && marketData.market.date)
      ? String(marketData.market.date)
      : '';

    if (!forceRefresh) {
      try {
        const cachedRaw = localStorage.getItem(CACHE_KEY);
        if (cachedRaw) {
          const cached = JSON.parse(cachedRaw);
          if (cached && Array.isArray(cached.bars) && cached.bars.length >= 30) {
            const lastDate = String(cached.bars[cached.bars.length - 1].d || '');
            const isFresh = (Date.now() - cached.ts) < CACHE_TTL_MS;
            const isUpToDate = !latestMarketDate || lastDate >= latestMarketDate;
            if (isFresh && isUpToDate) {
              otcBars = enrichOtcBars(cached.bars);
              dataSource = 'finmind';
              renderCard();
              return;
            }
          }
        }
      } catch (e) {}
    }

    isFetching = true;
    dataSource = 'loading';
    renderCard();

    try {
      const startDt = new Date();
      startDt.setDate(startDt.getDate() - 170);
      const startStr = startDt.toISOString().slice(0, 10);
      const token = (typeof cfg !== 'undefined' && cfg && cfg.finmindToken) ? cfg.finmindToken.trim() : '';
      const base = 'https://api.finmindtrade.com/api/v4/data';
      const qs = function (dataset, dataId) {
        return base + '?dataset=' + dataset + '&data_id=' + encodeURIComponent(dataId) +
          '&start_date=' + encodeURIComponent(startStr) + (token ? '&token=' + encodeURIComponent(token) : '');
      };

      // 依序嘗試 TaiwanStockPrice (TPEx -> TPEX) 與 TaiwanStockTotalReturnIndex (TPEx)
      const attempts = [
        { url: qs('TaiwanStockPrice', 'TPEx'), mode: 'ohlc' },
        { url: qs('TaiwanStockPrice', 'TPEX'), mode: 'ohlc' },
        { url: qs('TaiwanStockTotalReturnIndex', 'TPEx'), mode: 'price' }
      ];

      let compact = [];
      for (let i = 0; i < attempts.length; i++) {
        try {
          const res = await fetch(attempts[i].url);
          if (!res.ok) continue;
          const json = await res.json();
          if (!json || json.status !== 200 || !Array.isArray(json.data) || json.data.length < 25) continue;

          if (attempts[i].mode === 'ohlc') {
            compact = json.data
              .filter(function (r) { return safeNum(r.close) > 50; })
              .map(function (r) {
                const money = safeNum(r.Trading_money, 0);
                const vol = safeNum(r.Trading_Volume, 0);
                const amtB = money > 1e7 ? (money / 1e8) : (vol > 1e7 ? (vol / 1e8) : 0);
                return {
                  d: String(r.date),
                  o: safeNum(r.open, r.close),
                  h: safeNum(r.max, r.close),
                  l: safeNum(r.min, r.close),
                  c: safeNum(r.close),
                  amt: Number(amtB.toFixed(1))
                };
              });
          } else {
            compact = json.data
              .filter(function (r) { return safeNum(r.price) > 50; })
              .map(function (r) {
                const p = safeNum(r.price);
                return { d: String(r.date), o: p, h: p, l: p, c: p, amt: 0 };
              });
          }

          if (compact.length >= 25) break;
        } catch (innerErr) {}
      }

      if (compact.length < 25) throw new Error('櫃買指數回傳資料不足');

      otcBars = enrichOtcBars(compact);
      dataSource = 'finmind';
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), bars: compact }));
      } catch (e) {}
    } catch (err) {
      console.warn('[otc_radar] FinMind 櫃買指數抓取受限，改用推估備援:', err);
      otcBars = buildFallbackOtcBars();
      dataSource = 'fallback';
    } finally {
      isFetching = false;
      renderCard();
    }
  }

  /**
   * 統計戰情室追蹤池的內部漲跌廣度 & 台積電當日強弱
   */
  function getInternalBreadthAndTsmc() {
    let up = 0;
    let down = 0;
    let flat = 0;
    let otcUp = 0;
    let otcTotal = 0;
    let tsmcPct = null;

    try {
      if (typeof stockMap !== 'undefined' && stockMap) {
        Object.values(stockMap).forEach(function (s) {
          if (!s || s.id === '0050') return;
          const q = (typeof getDisplayQuote === 'function')
            ? getDisplayQuote(s)
            : { changePct: safeNum(s.change_pct, 0) };
          const pct = safeNum(q.changePct, 0);
          if (s.id === '2330') tsmcPct = pct;
          if (pct > 0) up++;
          else if (pct < 0) down++;
          else flat++;

          if (s.market_type === 'otc') {
            otcTotal++;
            if (pct > 0) otcUp++;
          }
        });
      }
    } catch (e) {}

    const total = up + down + flat;
    return {
      up: up,
      down: down,
      total: total,
      upRatio: total > 0 ? Math.round((up / total) * 100) : 50,
      otcUpRatio: otcTotal > 0 ? Math.round((otcUp / otcTotal) * 100) : null,
      tsmcPct: tsmcPct
    };
  }

  /**
   * 核心演算法：雙大盤交叉診斷 ＋ 「防拉積盤」偵測引擎
   */
  function evaluateDualMarket(otcLast) {
    const m = (typeof marketData !== 'undefined' && marketData && marketData.market) ? marketData.market : {};
    const taiexClose = safeNum(m.close, 0);
    const taiexMa20 = safeNum(m.ma20, 0);
    const taiexChgPct = safeNum(m.change_pct, 0);
    const taiexAbove20 = taiexMa20 > 0 ? (taiexClose >= taiexMa20) : true;

    const otcClose = otcLast ? otcLast.c : 0;
    const otcMa20 = otcLast && otcLast.ma20 != null ? otcLast.ma20 : otcClose;
    const otcMa60 = otcLast && otcLast.ma60 != null ? otcLast.ma60 : otcClose;
    const otcChgPct = otcLast ? otcLast.chgPct : 0;
    const otcAbove20 = otcMa20 > 0 ? (otcClose >= otcMa20) : true;
    const otcAbove60 = otcMa60 > 0 ? (otcClose >= otcMa60) : true;

    const breadth = getInternalBreadthAndTsmc();
    const baseCap = safeNum(m.position_cap, 50);

    // 偵測「單日拉積盤」：加權漲但櫃買跌，或台積電大漲卻帶不動櫃買與個股廣度
    const isIntradayLaJi = (
      (taiexChgPct >= 0.4 && otcChgPct <= -0.3) ||
      (breadth.tsmcPct !== null && breadth.tsmcPct >= 1.2 && (breadth.tsmcPct - otcChgPct) >= 1.5 && breadth.upRatio < 48)
    );

    // 計算近 20 日相對強弱 (櫃買 20日漲幅 - 加權 20日漲幅)
    const rs20 = calcRelativeStrength20();

    if (taiexAbove20 && otcAbove20) {
      if (isIntradayLaJi) {
        return {
          code: 'LAJI_WARN',
          badge: '⚠️ 雙多頭但今日「拉積盤」警訊',
          badgeCls: 'bg-amber-500/20 text-amber-200 border-amber-400/60',
          cardBorder: 'border-amber-500/45',
          smCapText: '中小型黑馬建議縮至 ' + Math.max(20, Math.round(baseCap * 0.6)) + '%',
          summary: '雖然加權與櫃買中線都還在月線之上，但今日明顯出現「拉台積電撐指數、中小型股漲不動」的拉積現象（追蹤池上漲率僅 ' + breadth.upRatio + '%）。今日切忌追高中小型黑馬，等尾盤或拉回買進區間再觀察。',
          taiexAbove20: taiexAbove20,
          otcAbove20: otcAbove20,
          otcAbove60: otcAbove60,
          breadth: breadth,
          rs20: rs20
        };
      }
      return {
        code: 'DUAL_BULL',
        badge: '🟢 雙大盤共振偏多（加權＋櫃買齊站月線）',
        badgeCls: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/60',
        cardBorder: 'border-emerald-500/40',
        smCapText: '中小型黑馬可正常執行（上限 ' + baseCap + '%）',
        summary: '加權指數與櫃買指數同步站穩月線（20MA）之上，屬於權值股與中小型黑馬一起賺錢的健康多頭環境！可照「以損定量」部位計算機積極布局 4～5 燈共振標的。',
        taiexAbove20: taiexAbove20,
        otcAbove20: otcAbove20,
        otcAbove60: otcAbove60,
        breadth: breadth,
        rs20: rs20
      };
    }

    if (taiexAbove20 && !otcAbove20) {
      return {
        code: 'LAJI_TRAP',
        badge: '🚨 典型「拉積盤」結構（加權站月線・櫃買破月線）',
        badgeCls: 'bg-amber-500/25 text-amber-200 border-amber-400/70',
        cardBorder: 'border-amber-500/55',
        smCapText: '中小型黑馬部位請減半（上限 ' + Math.max(15, Math.round(baseCap * 0.5)) + '%）',
        summary: '最容易「賺了指數、賠了價差」的危險盤勢！大盤靠權值股撐在月線之上，但代表中小型股的櫃買指數已跌破月線（' + otcMa20 + '），海選黑馬假突破機率大增。建議中小型股部位直接砍半，資金改集中權值龍頭或嚴選 5 燈全亮股。',
        taiexAbove20: taiexAbove20,
        otcAbove20: otcAbove20,
        otcAbove60: otcAbove60,
        breadth: breadth,
        rs20: rs20
      };
    }

    if (!taiexAbove20 && otcAbove20) {
      return {
        code: 'DOMESTIC_HOLD',
        badge: '🌤️ 內資主力撐場（加權破月線・櫃買站穩月線）',
        badgeCls: 'bg-sky-500/20 text-sky-300 border-sky-400/55',
        cardBorder: 'border-sky-500/40',
        smCapText: '可精選投信買超中小股（上限 ' + Math.min(50, Math.max(30, baseCap)) + '%）',
        summary: '外資正在調節大型權值股導致加權偏弱，但本土投信與內資主力仍把櫃買指數護在月線（' + otcMa20 + '）之上！屬於「選股不選市」行情，優先鎖定投信連買的強勢黑馬，但務必縮緊單筆停損。',
        taiexAbove20: taiexAbove20,
        otcAbove20: otcAbove20,
        otcAbove60: otcAbove60,
        breadth: breadth,
        rs20: rs20
      };
    }

    return {
      code: 'DUAL_BEAR',
      badge: '🔴 雙大盤空頭防禦（加權＋櫃買雙破月線）',
      badgeCls: 'bg-rose-500/20 text-rose-300 border-rose-500/60',
      cardBorder: 'border-rose-500/45',
      smCapText: '中小型黑馬嚴守低水位（上限 ' + Math.min(20, baseCap) + '% / 建議空手）',
      summary: '加權與櫃買雙雙跌破月線（櫃買 ' + (otcAbove60 ? '回測季線 ' + otcMa60 : '連季線 ' + otcMa60 + ' 也已失守') + '），全市場進入系統性賣壓期！此時搶反彈勝率極低，把現金留著等櫃買率先站回 10MA／月線再出手，少賠就是大賺。',
      taiexAbove20: taiexAbove20,
      otcAbove20: otcAbove20,
      otcAbove60: otcAbove60,
      breadth: breadth,
      rs20: rs20
    };
  }

  /**
   * 計算近 20 日「櫃買 vs 加權」對齊比較序列（起點歸零 %）
   */
  function buildAlignedCompareSeries(days) {
    const taiexRaw = getCachedTaiexBars();
    if (!otcBars.length || !taiexRaw.length) return [];

    const txMap = {};
    taiexRaw.forEach(function (b) { txMap[String(b.d)] = safeNum(b.c); });

    const joined = [];
    otcBars.forEach(function (ob) {
      const tc = txMap[String(ob.d)];
      if (tc > 0 && ob.c > 0) {
        joined.push({ d: ob.d, otc: ob.c, taiex: tc });
      }
    });

    const sliced = joined.slice(-(days || 30));
    if (sliced.length < 2) return [];

    const baseOtc = sliced[0].otc;
    const baseTx = sliced[0].taiex;
    return sliced.map(function (pt) {
      const otcRet = ((pt.otc - baseOtc) / baseOtc) * 100;
      const txRet = ((pt.taiex - baseTx) / baseTx) * 100;
      return {
        d: pt.d,
        otc: pt.otc,
        taiex: pt.taiex,
        otcRet: Number(otcRet.toFixed(2)),
        txRet: Number(txRet.toFixed(2)),
        spread: Number((otcRet - txRet).toFixed(2))
      };
    });
  }

  function calcRelativeStrength20() {
    const seq = buildAlignedCompareSeries(20);
    if (!seq.length) return null;
    const last = seq[seq.length - 1];
    return {
      otc20: last.otcRet,
      tx20: last.txRet,
      spread20: last.spread
    };
  }

  /**
   * 掛載卡片於 #twMarketKlineCard（若已存在）或 #marketHealthBanner 正下方
   */
  function ensureMounted() {
    const anchor = document.getElementById('twMarketKlineCard') || document.getElementById('marketHealthBanner');
    if (!anchor || !anchor.parentElement) return null;

    let card = document.getElementById('twOtcRadarCard');
    if (!card) {
      card = document.createElement('div');
      card.id = 'twOtcRadarCard';
      card.className = 'glass-card rounded-2xl p-4 sm:p-5 space-y-3.5';
      anchor.parentElement.insertBefore(card, anchor.nextSibling);
    }
    return card;
  }

  function renderCard() {
    const card = ensureMounted();
    if (!card) return;

    const last = otcBars.length ? otcBars[otcBars.length - 1] : null;
    const diag = evaluateDualMarket(last);
    const m = (typeof marketData !== 'undefined' && marketData && marketData.market) ? marketData.market : {};

    const srcBadge = dataSource === 'finmind'
      ? '<span class="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 font-semibold">🟢 FinMind 櫃買實盤 (' + (last ? last.d : '--') + ')</span>'
      : (dataSource === 'loading'
        ? '<span class="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/35 animate-pulse">⏳ 抓取櫃買指數中...</span>'
        : '<span class="text-[10px] px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/35">🟡 離線推估參考</span>');

    const tabBtnCls = function (active) {
      return active
        ? 'px-2.5 py-1 rounded-lg font-semibold bg-slate-800 text-white transition'
        : 'px-2.5 py-1 rounded-lg font-medium text-slate-400 hover:text-white transition';
    };

    const rsText = diag.rs20
      ? ('近20日 櫃買 ' + fmtSign(diag.rs20.otc20, 1, '%') + ' vs 加權 ' + fmtSign(diag.rs20.tx20, 1, '%') +
         '（<strong class="' + (diag.rs20.spread20 >= 0 ? 'text-purple-300' : 'text-amber-300') + '">' +
         (diag.rs20.spread20 >= 0 ? '中小型領先 +' : '權值股領先 ') + diag.rs20.spread20.toFixed(1) + '%</strong>）')
      : '等待大盤 K 線同步後顯示 20 日相對強弱';

    const statsHtml =
      '<div class="grid grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs tabular-nums">' +
        // 1. 櫃買指數報價
        '<div class="bg-slate-950/90 border border-purple-500/35 rounded-xl p-3">' +
          '<div class="flex items-center justify-between">' +
            '<span class="text-[11px] text-purple-300 font-semibold">櫃買指數 (OTC)</span>' +
            '<span class="text-[10px] px-1.5 py-0.2 rounded ' + (diag.otcAbove20 ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300') + '">' + (diag.otcAbove20 ? '站上月線' : '跌破月線') + '</span>' +
          '</div>' +
          '<div class="text-lg font-extrabold text-white mt-1">' + (last ? last.c.toFixed(2) : '--') + '</div>' +
          '<div class="text-[11px] font-bold mt-0.5 ' + (last ? twColor(last.chg) : 'text-slate-400') + '">' +
            (last ? (fmtSign(last.chg, 2, '') + ' (' + fmtSign(last.chgPct, 2, '%') + ')') : '--') +
          '</div>' +
        '</div>' +

        // 2. 櫃買均線與日KD
        '<div class="bg-slate-950/90 border border-slate-800 rounded-xl p-3">' +
          '<div class="text-[11px] text-slate-400 font-semibold">櫃買月線 / 季線 / KD</div>' +
          '<div class="text-sm font-extrabold text-white mt-1.5">' +
            '<span class="' + (diag.otcAbove20 ? 'text-red-400' : 'text-emerald-400') + '">' + (last && last.ma20 ? last.ma20.toFixed(1) : '--') + '</span>' +
            ' / ' +
            '<span class="' + (diag.otcAbove60 ? 'text-red-400' : 'text-emerald-400') + '">' + (last && last.ma60 ? last.ma60.toFixed(1) : '--') + '</span>' +
          '</div>' +
          '<div class="text-[11px] text-slate-400 mt-1">日KD：K<strong class="text-amber-300">' + (last ? last.k : '--') + '</strong> / D<strong class="text-sky-300">' + (last ? last.dVal : '--') + '</strong></div>' +
        '</div>' +

        // 3. 雙大盤對比 & 台積電偵測
        '<div class="bg-slate-950/90 border border-slate-800 rounded-xl p-3">' +
          '<div class="text-[11px] text-slate-400 font-semibold">拉積盤偵測（加權 / 台積電）</div>' +
          '<div class="text-sm font-extrabold mt-1.5">' +
            '<span class="' + twColor(m.change_pct) + '">加權 ' + fmtSign(m.change_pct, 2, '%') + '</span>' +
          '</div>' +
          '<div class="text-[11px] text-slate-400 mt-1">' +
            '台積電 ' + (diag.breadth.tsmcPct !== null ? '<strong class="' + twColor(diag.breadth.tsmcPct) + '">' + fmtSign(diag.breadth.tsmcPct, 2, '%') + '</strong>' : '--') +
            ' · 追蹤上漲率 <strong class="' + (diag.breadth.upRatio >= 55 ? 'text-red-400' : 'text-emerald-400') + '">' + diag.breadth.upRatio + '%</strong>' +
          '</div>' +
        '</div>' +

        // 4. 中小型黑馬部位建議
        '<div class="bg-slate-950/90 border border-amber-500/35 rounded-xl p-3">' +
          '<div class="text-[11px] text-amber-300 font-semibold">🛡️ 中小型黑馬風控建議</div>' +
          '<div class="text-xs sm:text-sm font-extrabold text-white mt-1.5 leading-snug">' + diag.smCapText + '</div>' +
          '<div class="text-[10px] text-slate-400 mt-1">追蹤池 ' + diag.breadth.up + ' 漲 / ' + diag.breadth.down + ' 跌</div>' +
        '</div>' +
      '</div>';

    card.className = 'glass-card rounded-2xl p-4 sm:p-5 space-y-3.5 ' + diag.cardBorder;
    card.innerHTML =
      '<div class="flex flex-wrap items-center justify-between gap-2">' +
        '<div class="flex flex-wrap items-center gap-2">' +
          '<h2 class="text-sm sm:text-base font-extrabold text-white">📊 櫃買指數 (OTC) 雙大盤防拉積盤雷達</h2>' +
          '<span class="text-[11px] font-bold px-2.5 py-0.5 rounded-full border ' + diag.badgeCls + '">' + diag.badge + '</span>' +
          srcBadge +
        '</div>' +
        '<div class="flex flex-wrap items-center gap-1.5 text-xs">' +
          (!isCollapsed ? (
            '<div class="flex bg-slate-950 rounded-xl border border-slate-800 p-0.5">' +
              '<button type="button" data-otc-mode="kline" class="' + tabBtnCls(chartMode === 'kline') + '">櫃買 K 線</button>' +
              '<button type="button" data-otc-mode="compare" class="' + tabBtnCls(chartMode === 'compare') + '">防拉積盤對比</button>' +
            '</div>' +
            '<button type="button" data-otc-reload="1" title="重新抓取櫃買指數" class="px-2 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition">🔄</button>'
          ) : '') +
          '<button type="button" data-otc-collapse="1" class="px-2.5 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold transition">' +
            (isCollapsed ? '展開櫃買雷達 ▾' : '收合 ▴') +
          '</button>' +
        '</div>' +
      '</div>' +
      (isCollapsed ? '' : (
        statsHtml +
        '<div class="bg-slate-950/85 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200 leading-relaxed space-y-1">' +
          '<div>🧭 <strong>雙大盤實戰解讀：</strong>' + diag.summary + '</div>' +
          '<div class="text-[11px] text-slate-400">⚖️ ' + rsText + '</div>' +
        '</div>' +
        '<div class="relative w-full h-[250px] sm:h-[290px] bg-slate-950 rounded-xl border border-slate-800 overflow-hidden select-none touch-none">' +
          '<canvas id="twOtcCanvas" class="w-full h-full block cursor-crosshair"></canvas>' +
          '<div id="twOtcTooltip" class="hidden pointer-events-none absolute top-2.5 left-2.5 z-20 bg-slate-900/95 border border-slate-700 rounded-xl p-2.5 shadow-2xl text-[11px] sm:text-xs space-y-0.5"></div>' +
        '</div>'
      ));

    if (!isCollapsed) {
      bindCanvasEvents();
      drawOtcChart();
    }
  }

  /**
   * 繪製櫃買指數 K 線圖 或 雙大盤相對強弱對比圖
   */
  function drawOtcChart() {
    if (isCollapsed || !otcBars.length) return;
    const canvas = document.getElementById('twOtcCanvas');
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
    const padR = 54;
    const padT = 18;
    const padB = 22;

    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, W, H);

    if (chartMode === 'compare') {
      drawCompareChart(ctx, W, H, padL, padR, padT, padB);
    } else {
      drawOtcKlineChart(ctx, W, H, padL, padR, padT, padB);
    }
  }

  function drawOtcKlineChart(ctx, W, H, padL, padR, padT, padB) {
    const data = otcBars.slice(-60);
    const count = data.length;
    if (!count) return;

    const mainH = (H - padT - padB) * 0.72;
    const subTop = padT + mainH + 12;
    const subH = (H - padT - padB) - mainH - 12;
    const plotW = W - padL - padR;
    const stepX = plotW / count;
    const barW = Math.max(3, stepX * 0.62);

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
    const padP = (maxP - minP) * 0.08 || 2;
    minP -= padP;
    maxP += padP;
    const yOf = function (v) { return padT + ((maxP - v) / (maxP - minP)) * mainH; };

    // 水平格線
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
      ctx.fillText(pVal.toFixed(1), W - padR + 5, y + 3);
    }

    // K 棒
    data.forEach(function (d, i) {
      const cx = padL + i * stepX + stepX / 2;
      const col = d.c >= d.o ? '#ef4444' : '#22c55e';
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.moveTo(cx, yOf(d.h));
      ctx.lineTo(cx, yOf(d.l));
      ctx.stroke();

      ctx.fillStyle = col;
      ctx.fillRect(cx - barW / 2, Math.min(yOf(d.o), yOf(d.c)), barW, Math.max(1.5, Math.abs(yOf(d.c) - yOf(d.o))));
    });

    // 均線
    const drawMa = function (key, col, w) {
      ctx.strokeStyle = col;
      ctx.lineWidth = w;
      ctx.beginPath();
      let started = false;
      data.forEach(function (d, i) {
        if (d[key] == null) return;
        const x = padL + i * stepX + stepX / 2;
        const y = yOf(d[key]);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      });
      ctx.stroke();
    };
    drawMa('ma60', '#f472b6', 1.5);
    drawMa('ma20', '#c084fc', 1.6);
    drawMa('ma10', '#38bdf8', 1.25);
    drawMa('ma5', '#fbbf24', 1.25);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '10px Inter, Noto Sans TC, sans-serif';
    ctx.fillText('櫃買指數日K   黃5MA  藍10MA  紫20MA(月線)  粉60MA(季線)', padL + 4, padT - 4);

    // 副圖：成交金額
    ctx.strokeStyle = 'rgba(51,65,85,0.5)';
    ctx.beginPath();
    ctx.moveTo(padL, subTop - 4);
    ctx.lineTo(W - padR, subTop - 4);
    ctx.stroke();

    const maxAmt = Math.max(1, Math.max.apply(null, data.map(function (d) { return d.amt; })));
    data.forEach(function (d, i) {
      const cx = padL + i * stepX + stepX / 2;
      const h = (d.amt / maxAmt) * subH;
      ctx.fillStyle = d.c >= d.o ? 'rgba(192,132,252,0.58)' : 'rgba(34,197,94,0.52)';
      ctx.fillRect(cx - barW / 2, subTop + subH - h, barW, h);
    });
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('櫃買成交額(億)', padL + 4, subTop + 8);

    // X 軸日期
    ctx.fillStyle = '#64748b';
    const stepLbl = Math.max(1, Math.floor(count / 6));
    for (let i = 0; i < count; i += stepLbl) {
      ctx.fillText(String(data[i].d).slice(5), padL + i * stepX, H - 6);
    }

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

  function drawCompareChart(ctx, W, H, padL, padR, padT, padB) {
    const seq = buildAlignedCompareSeries(30);
    if (!seq.length) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '12px Noto Sans TC, sans-serif';
      ctx.fillText('請先展開上方「加權指數 K 線」載入加權資料後，即可顯示近 30 日雙大盤強弱對比圖。', padL + 12, H / 2);
      return;
    }

    const count = seq.length;
    const mainH = (H - padT - padB) * 0.68;
    const subTop = padT + mainH + 14;
    const subH = (H - padT - padB) - mainH - 14;
    const plotW = W - padL - padR;
    const xOf = function (i) { return count === 1 ? padL + plotW / 2 : padL + (i / (count - 1)) * plotW; };

    let minV = 0;
    let maxV = 0;
    seq.forEach(function (pt) {
      minV = Math.min(minV, pt.otcRet, pt.txRet);
      maxV = Math.max(maxV, pt.otcRet, pt.txRet);
    });
    const span = Math.max(2, maxV - minV);
    minV -= span * 0.14;
    maxV += span * 0.14;
    const yOf = function (v) { return padT + ((maxV - v) / (maxV - minV)) * mainH; };

    ctx.strokeStyle = 'rgba(51,65,85,0.35)';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#94a3b8';
    ctx.font = '10px Inter, sans-serif';
    for (let i = 0; i <= 4; i++) {
      const y = padT + (mainH / 4) * i;
      const v = maxV - ((maxV - minV) / 4) * i;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(W - padR, y);
      ctx.stroke();
      ctx.fillText(v.toFixed(1) + '%', W - padR + 5, y + 3);
    }

    // 零軸虛線
    const y0 = yOf(0);
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = 'rgba(148,163,184,0.45)';
    ctx.beginPath();
    ctx.moveTo(padL, y0);
    ctx.lineTo(W - padR, y0);
    ctx.stroke();
    ctx.restore();

    // 加權指數累計報酬 (紅線)
    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = 2;
    ctx.beginPath();
    seq.forEach(function (pt, i) {
      if (i === 0) ctx.moveTo(xOf(i), yOf(pt.txRet)); else ctx.lineTo(xOf(i), yOf(pt.txRet));
    });
    ctx.stroke();

    // 櫃買指數累計報酬 (紫線)
    ctx.strokeStyle = '#c084fc';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    seq.forEach(function (pt, i) {
      if (i === 0) ctx.moveTo(xOf(i), yOf(pt.otcRet)); else ctx.lineTo(xOf(i), yOf(pt.otcRet));
    });
    ctx.stroke();

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '10px Inter, Noto Sans TC, sans-serif';
    ctx.fillText('近30日歸零對比：  紫線＝櫃買(OTC)   紅線＝加權(TAIEX)', padL + 4, padT - 4);

    // 副圖：櫃買 - 加權 強弱差值柱狀體
    ctx.strokeStyle = 'rgba(51,65,85,0.5)';
    ctx.beginPath();
    ctx.moveTo(padL, subTop - 5);
    ctx.lineTo(W - padR, subTop - 5);
    ctx.stroke();

    const maxSp = Math.max(1, Math.max.apply(null, seq.map(function (p) { return Math.abs(p.spread); })));
    const midY = subTop + subH / 2;
    ctx.strokeStyle = 'rgba(100,116,139,0.35)';
    ctx.beginPath();
    ctx.moveTo(padL, midY);
    ctx.lineTo(W - padR, midY);
    ctx.stroke();

    const barW = Math.max(3, (plotW / count) * 0.62);
    seq.forEach(function (pt, i) {
      const cx = xOf(i);
      const h = (Math.abs(pt.spread) / maxSp) * (subH / 2);
      ctx.fillStyle = pt.spread >= 0 ? 'rgba(192,132,252,0.75)' : 'rgba(251,191,36,0.68)';
      ctx.fillRect(cx - barW / 2, pt.spread >= 0 ? midY - h : midY, barW, Math.max(1, h));
    });
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('紫柱＝中小型領先  ｜  黃柱＝權值/拉積盤領先', padL + 4, subTop + 8);

    // X 軸日期
    ctx.fillStyle = '#64748b';
    const stepLbl = Math.max(1, Math.floor(count / 5));
    for (let i = 0; i < count; i += stepLbl) {
      ctx.fillText(String(seq[i].d).slice(5), Math.max(padL, xOf(i) - 12), H - 6);
    }

    if (hoverIdx >= 0 && hoverIdx < count) {
      const cx = xOf(hoverIdx);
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

  function bindCanvasEvents() {
    const canvas = document.getElementById('twOtcCanvas');
    if (!canvas || canvas.dataset.otcBound === '1') return;
    canvas.dataset.otcBound = '1';

    const onMove = function (clientX) {
      const rect = canvas.getBoundingClientRect();
      const tip = document.getElementById('twOtcTooltip');
      if (!tip) return;

      if (chartMode === 'compare') {
        const seq = buildAlignedCompareSeries(30);
        if (!seq.length) return;
        const idx = seq.length === 1
          ? 0
          : Math.round(((clientX - rect.left - 10) / (rect.width - 64)) * (seq.length - 1));
        if (idx >= 0 && idx < seq.length) {
          hoverIdx = idx;
          drawOtcChart();
          const pt = seq[idx];
          tip.classList.remove('hidden');
          tip.innerHTML =
            '<div class="font-bold text-white tabular-nums">' + pt.d + '（近30日累計）</div>' +
            '<div class="tabular-nums text-purple-300">櫃買(OTC)：<strong>' + fmtSign(pt.otcRet, 2, '%') + '</strong> (' + pt.otc.toFixed(2) + ')</div>' +
            '<div class="tabular-nums text-red-400">加權(TAIEX)：<strong>' + fmtSign(pt.txRet, 2, '%') + '</strong> (' + Math.round(pt.taiex).toLocaleString() + ')</div>' +
            '<div class="tabular-nums text-amber-300">強弱差 (櫃買-加權)：<strong>' + fmtSign(pt.spread, 2, '%') + '</strong></div>';
        }
      } else {
        const data = otcBars.slice(-60);
        if (!data.length) return;
        const idx = Math.floor(((clientX - rect.left) - 10) / ((rect.width - 64) / data.length));
        if (idx >= 0 && idx < data.length) {
          hoverIdx = idx;
          drawOtcChart();
          const d = data[idx];
          tip.classList.remove('hidden');
          tip.innerHTML =
            '<div class="font-bold text-white tabular-nums">' + d.d + ' ｜ <span class="' + twColor(d.chg) + '">' + d.c.toFixed(2) + ' (' + fmtSign(d.chgPct, 2, '%') + ')</span></div>' +
            '<div class="tabular-nums text-slate-300">開 ' + d.o.toFixed(2) + ' · 高 ' + d.h.toFixed(2) + ' · 低 ' + d.l.toFixed(2) + '</div>' +
            '<div class="tabular-nums text-slate-300">月線 ' + (d.ma20 || '-') + ' · 季線 ' + (d.ma60 || '-') + ' · KD K' + d.k + '/D' + d.dVal + '</div>';
        }
      }
    };

    canvas.addEventListener('mousemove', function (e) { onMove(e.clientX); });
    canvas.addEventListener('touchmove', function (e) {
      if (e.touches && e.touches[0]) onMove(e.touches[0].clientX);
    }, { passive: true });
    canvas.addEventListener('mouseleave', function () {
      hoverIdx = -1;
      const tip = document.getElementById('twOtcTooltip');
      if (tip) tip.classList.add('hidden');
      drawOtcChart();
    });
  }

  function bindCardEvents() {
    document.addEventListener('click', function (e) {
      const modeBtn = e.target.closest('[data-otc-mode]');
      if (modeBtn) {
        chartMode = modeBtn.getAttribute('data-otc-mode') || 'kline';
        hoverIdx = -1;
        renderCard();
        return;
      }

      if (e.target.closest('[data-otc-collapse]')) {
        isCollapsed = !isCollapsed;
        try { localStorage.setItem(COLLAPSE_KEY, isCollapsed ? '1' : '0'); } catch (err) {}
        renderCard();
        return;
      }

      if (e.target.closest('[data-otc-reload]')) {
        loadOtcData(true);
      }
    });
  }

  function hookOverview() {
    if (typeof window.renderOverviewTab === 'function') {
      const origOverview = window.renderOverviewTab;
      window.renderOverviewTab = function () {
        origOverview.apply(this, arguments);
        renderCard();
        if (!otcBars.length && !isFetching) loadOtcData(false);
      };
    }
  }

  window.TWOtcRadar = {
    reload: function () { return loadOtcData(true); },
    redraw: drawOtcChart
  };

  hookOverview();
  bindCardEvents();
  window.addEventListener('resize', drawOtcChart);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      renderCard();
      setTimeout(function () {
        if (!otcBars.length && !isFetching) loadOtcData(false);
      }, 650);
    });
  } else {
    renderCard();
    loadOtcData(false);
  }
})();
