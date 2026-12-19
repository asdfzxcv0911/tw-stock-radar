/**
 * ============================================================================
 * 台股 AI 紀律決策戰情室 — 台股三大防雷濾網外掛 (risk_shield.js)
 * ----------------------------------------------------------------------------
 * 功能說明：
 * 1. 零侵入式設計：完全不動原有 index.html、後端排程與其他外掛。
 * 2. 四道台股實戰防雷盾牌（串接 FinMind Open API v4，內建 12 小時快取）：
 *    - ⚡ 當沖／隔日沖過熱 (TaiwanStockDayTrading)：計算當沖佔比與 5 日均當沖比
 *    - 💳 融資浮額／散戶接刀 (TaiwanStockMarginPurchaseShortSale)：5日融資增減、
 *      融資使用率與高券資比軋空偵測
 *    - 🏭 月營收基本面底線 (TaiwanStockMonthRevenue)：最新月營收年增率 YoY 與
 *      近 3 個月趨勢（00 開頭 ETF 自動豁免）
 *    - 🔍 價量結構防雷（離線即算）：爆量收黑、長上影線出貨、外資一日隔日沖警戒
 * 3. 自動掛載位置：
 *    - 分頁 3（單股買賣指令卡）：在部位計算機下方顯示完整防雷掃描儀
 *    - 分頁 1（今日決策總覽）& 分頁 2（海選黑馬）：支援「一鍵掃描買點股防雷」，
 *      並於每張指令卡與黑馬列即時貼上 🛡️ 安全 / ⚠️ 警戒 / 💣 地雷 徽章
 * ============================================================================
 */
(function () {
  'use strict';

  const CACHE_KEY = 'tw_quant_risk_shield_cache_v1';
  const COLLAPSE_KEY = 'tw_quant_risk_shield_collapsed_v1';
  const CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 快取 12 小時
  const MAX_CACHE_ENTRIES = 80;

  // 專有名詞白話解釋（點擊卡片上虛線名詞直接看懂）
  const SHIELD_GLOSSARY = {
    '當沖佔比': '【當沖成交佔比】當天「買了馬上賣掉」的短線客佔總成交量的比例。超過 55% 代表裡面充滿隔日沖與當沖客，常出現早盤衝高後突然下殺，新手非常容易追高被套。',
    '融資浮額': '【散戶融資餘額】散戶向券商借錢買股票的張數。如果「法人在賣、散戶融資卻暴增」，代表籌碼從大戶流到散戶手上（最容易套牢）；反之「融資減少」代表浮額洗乾淨，更好拉抬。',
    '月營收YoY': '【月營收年增率 (YoY)】這個月公司賺的營收，跟「去年同月」相比成長了幾 %。只要大於 0% 代表公司生意還在成長；若大幅衰退超過 -10%，就要小心基本面惡化或財報利空暴雷。',
    '價量出貨警訊': '【主力出貨型態偵測】綜合檢查是否出現「高檔爆量收黑K」、「長上影線拉高出貨」、「月線乖離過大」或「外資突然單日急買卻沒投信配合的隔日沖手法」。'
  };

  let shieldCache = {}; // { [stockId]: { ts, marketDate, dayTrade, margin, revenue, okCount } }
  let inFlight = {};    // { [stockId]: Promise }
  let isCollapsed = false;
  let batchRunning = false;
  let batchProgressText = '';

  try {
    isCollapsed = localStorage.getItem(COLLAPSE_KEY) === '1';
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') shieldCache = parsed;
    }
  } catch (e) {}

  function saveCache() {
    try {
      const keys = Object.keys(shieldCache);
      if (keys.length > MAX_CACHE_ENTRIES) {
        keys
          .sort(function (a, b) { return (shieldCache[a].ts || 0) - (shieldCache[b].ts || 0); })
          .slice(0, keys.length - MAX_CACHE_ENTRIES)
          .forEach(function (k) { delete shieldCache[k]; });
      }
      localStorage.setItem(CACHE_KEY, JSON.stringify(shieldCache));
    } catch (e) {}
  }

  function safeNum(v, fb) {
    const n = Number(v);
    return Number.isFinite(n) ? n : (fb || 0);
  }

  function fmtSign(v, dec, suf) {
    const n = safeNum(v, 0);
    return (n > 0 ? '+' : '') + n.toFixed(dec) + (suf || '');
  }

  function escHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getMarketDateStr() {
    try {
      if (typeof marketData !== 'undefined' && marketData && marketData.market && marketData.market.date) {
        return String(marketData.market.date);
      }
    } catch (e) {}
    return new Date().toISOString().slice(0, 10);
  }

  function getFinMindToken() {
    try {
      if (typeof cfg !== 'undefined' && cfg && cfg.finmindToken) return String(cfg.finmindToken).trim();
    } catch (e) {}
    return '';
  }

  function getActiveStock() {
    try {
      const sid = (typeof selectedStockId !== 'undefined') ? selectedStockId : null;
      if (sid && typeof stockMap !== 'undefined' && stockMap && stockMap[sid]) {
        return stockMap[sid];
      }
    } catch (e) {}
    return null;
  }

  function isFreshCache(entry) {
    if (!entry || !entry.ts) return false;
    if (Date.now() - entry.ts > CACHE_TTL_MS) return false;
    const curDate = getMarketDateStr();
    if (curDate && entry.marketDate && entry.marketDate < curDate) return false;
    return true;
  }

  function getDateDaysAgo(days) {
    const dt = new Date();
    dt.setDate(dt.getDate() - days);
    return dt.toISOString().slice(0, 10);
  }

  async function fetchFinMindDataset(dataset, stockId, startDate) {
    const token = getFinMindToken();
    const url = 'https://api.finmindtrade.com/api/v4/data?dataset=' + encodeURIComponent(dataset) +
      '&data_id=' + encodeURIComponent(stockId) +
      '&start_date=' + encodeURIComponent(startDate) +
      (token ? '&token=' + encodeURIComponent(token) : '');
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    if (!json || json.status !== 200 || !Array.isArray(json.data)) {
      throw new Error((json && json.msg) ? json.msg : '無資料');
    }
    return json.data;
  }

  /**
   * 1. 解析當沖交易資料 (TaiwanStockDayTrading)
   */
  function parseDayTrading(rows, stock) {
    if (!Array.isArray(rows) || !rows.length) return null;
    const sorted = rows.slice().sort(function (a, b) {
      return String(a.date).localeCompare(String(b.date));
    });

    // 建立歷史總成交量對照表（張數）
    const volByDate = {};
    if (stock && Array.isArray(stock.history)) {
      stock.history.forEach(function (b) {
        if (b && b.d && safeNum(b.v) > 0) volByDate[String(b.d)] = safeNum(b.v);
      });
    }

    const recent = sorted.slice(-5);
    const ratios = [];
    let latestDate = '';
    let latestRatio = null;
    let latestDtLots = 0;

    recent.forEach(function (r) {
      const d = String(r.date || '');
      const dtShares = safeNum(r.Volume, 0);
      const dtLots = Math.round(dtShares / 1000);
      const totLots = volByDate[d] || (stock ? safeNum(stock.vol_lots, 0) : 0);
      if (totLots > 0 && dtLots >= 0) {
        // 台股官方當沖比 = 當沖成交張數 / 總成交張數 * 100
        const ratio = Math.min(99.9, Math.max(0, (dtLots / totLots) * 100));
        ratios.push(ratio);
        latestDate = d;
        latestRatio = Number(ratio.toFixed(1));
        latestDtLots = dtLots;
      }
    });

    if (latestRatio === null) return null;
    const avg5 = ratios.reduce(function (a, b) { return a + b; }, 0) / ratios.length;
    return {
      date: latestDate,
      ratio: latestRatio,
      avg5: Number(avg5.toFixed(1)),
      dtLots: latestDtLots
    };
  }

  /**
   * 2. 解析融資融券餘額變化 (TaiwanStockMarginPurchaseShortSale)
   */
  function parseMarginData(rows) {
    if (!Array.isArray(rows) || !rows.length) return null;
    const sorted = rows.slice().sort(function (a, b) {
      return String(a.date).localeCompare(String(b.date));
    });
    const last = sorted[sorted.length - 1];
    const todayBal = safeNum(last.MarginPurchaseTodayBalance, 0);
    const yestBal = safeNum(last.MarginPurchaseYesterdayBalance, todayBal);
    const delta1 = Math.round(todayBal - yestBal);

    // 近 5 日累計融資增減（張）
    const slice5 = sorted.slice(-5);
    let delta5 = 0;
    slice5.forEach(function (r) {
      delta5 += (safeNum(r.MarginPurchaseTodayBalance, 0) - safeNum(r.MarginPurchaseYesterdayBalance, 0));
    });
    delta5 = Math.round(delta5);

    const limit = safeNum(last.MarginPurchaseLimit, 0);
    const usagePct = limit > 0 ? Number(((todayBal / limit) * 100).toFixed(1)) : null;

    const shortBal = safeNum(last.ShortSaleTodayBalance, 0);
    const shortRatioPct = todayBal > 0 ? Number(((shortBal / todayBal) * 100).toFixed(1)) : 0;

    return {
      date: String(last.date || ''),
      todayBal: Math.round(todayBal),
      delta1: delta1,
      delta5: delta5,
      usagePct: usagePct,
      shortBal: Math.round(shortBal),
      shortRatioPct: shortRatioPct
    };
  }

  /**
   * 3. 解析月營收年增率 YoY 與近 3 個月趨勢 (TaiwanStockMonthRevenue)
   */
  function parseMonthRevenue(rows) {
    if (!Array.isArray(rows) || !rows.length) return null;
    const byYm = {};
    const list = [];

    rows.forEach(function (r) {
      const y = parseInt(r.revenue_year, 10);
      const m = parseInt(r.revenue_month, 10);
      const rev = safeNum(r.revenue, 0);
      if (!y || !m || rev <= 0) return;
      const key = y * 100 + m;
      if (!byYm[key]) {
        const item = { year: y, month: m, key: key, rev: rev };
        byYm[key] = item;
        list.push(item);
      }
    });

    if (!list.length) return null;
    list.sort(function (a, b) { return a.key - b.key; });
    const latest = list[list.length - 1];

    const calcYoY = function (it) {
      const prevY = byYm[(it.year - 1) * 100 + it.month];
      if (!prevY || prevY.rev <= 0) return null;
      return Number((((it.rev - prevY.rev) / prevY.rev) * 100).toFixed(1));
    };

    const latestYoY = calcYoY(latest);
    const prevMonth = list.length >= 2 ? list[list.length - 2] : null;
    const momPct = (prevMonth && prevMonth.rev > 0)
      ? Number((((latest.rev - prevMonth.rev) / prevMonth.rev) * 100).toFixed(1))
      : null;

    // 近 3 個月平均 YoY（避免單月出貨遞延造成誤判）
    const yoys3 = [];
    list.slice(-3).forEach(function (it) {
      const yv = calcYoY(it);
      if (yv !== null) yoys3.push(yv);
    });
    const avg3YoY = yoys3.length
      ? Number((yoys3.reduce(function (a, b) { return a + b; }, 0) / yoys3.length).toFixed(1))
      : latestYoY;

    return {
      ymLabel: latest.year + '/' + String(latest.month).padStart(2, '0'),
      revBillion: Number((latest.rev / 1e8).toFixed(2)),
      yoy: latestYoY,
      mom: momPct,
      avg3YoY: avg3YoY
    };
  }

  /**
   * 4. 離線即算：價量結構與隔日沖出貨警訊（零 API 消耗）
   */
  function analyzePriceVolumeTrap(stock) {
    if (!stock) {
      return { light: 'YELLOW', val: '待診斷', note: '尚無個股資料' };
    }
    const chgPct = safeNum(stock.change_pct, 0);
    const volRatio = safeNum(stock.vol_ratio, 1);
    const bias20 = safeNum(stock.bias20, 0);
    const fLots = safeNum(stock.foreign_lots, 0);
    const tLots = safeNum(stock.trust_lots, 0);
    const fStreak = safeNum(stock.foreign_streak, 0);

    const flags = [];
    let severe = false;

    // 1. 高檔爆量收黑（主力倒貨警訊）
    if (chgPct <= -2.0 && volRatio >= 1.6) {
      flags.push('爆量收黑(' + volRatio.toFixed(1) + 'x)');
      severe = true;
    }

    // 2. 帶量長上影線（拉高出貨）
    if (Array.isArray(stock.history) && stock.history.length > 0) {
      const lastBar = stock.history[stock.history.length - 1];
      const o = safeNum(lastBar.o);
      const c = safeNum(lastBar.c);
      const h = safeNum(lastBar.h);
      const l = safeNum(lastBar.l);
      const totalRange = h - l;
      const upperShadow = h - Math.max(o, c);
      if (totalRange > 0 && (upperShadow / totalRange) >= 0.55 && volRatio >= 1.45 && (totalRange / Math.max(1, c)) >= 0.03) {
        flags.push('出量長上影線');
        severe = true;
      }
    }

    // 3. 疑似隔日沖外資單日急拉（外資連買僅 1 天大漲、投信沒跟）
    if (fLots >= 800 && fStreak === 1 && tLots <= 0 && chgPct >= 4.8 && volRatio >= 1.8) {
      flags.push('外資單日急拉慎防隔日沖');
    }

    // 4. 20MA 正乖離過熱
    if (bias20 >= 12) {
      flags.push('月乖離 +' + bias20.toFixed(1) + '% 過熱');
    }

    if (severe) {
      return {
        light: 'RED',
        val: flags[0],
        note: '偵測到主力拉高出貨或爆量下殺型態：' + flags.join('、') + '，請勿貿然進場。'
      };
    }
    if (flags.length > 0) {
      return {
        light: 'YELLOW',
        val: flags[0],
        note: '留意短線追價風險（' + flags.join('、') + '），嚴守買進區間不硬追。'
      };
    }
    return {
      light: 'GREEN',
      val: '量價健康無異常',
      note: '無爆量長黑、無長上影線出貨跡象，K線與籌碼結構正常。'
    };
  }

  /**
   * 平行向 FinMind 抓取三大防雷數據（獨立容錯 + 12 小時快取）
   */
  async function fetchShieldData(stock, forceRefresh) {
    if (!stock || !stock.id) return null;
    const sid = String(stock.id).trim().toUpperCase();

    if (!forceRefresh && isFreshCache(shieldCache[sid])) {
      return shieldCache[sid];
    }

    if (inFlight[sid]) return inFlight[sid];

    const isEtf = sid.indexOf('00') === 0;
    const start18 = getDateDaysAgo(22);
    const startRev = getDateDaysAgo(495);

    const task = (async function () {
      const promises = [
        fetchFinMindDataset('TaiwanStockDayTrading', sid, start18).catch(function () { return null; }),
        fetchFinMindDataset('TaiwanStockMarginPurchaseShortSale', sid, start18).catch(function () { return null; }),
        isEtf
          ? Promise.resolve('ETF_EXEMPT')
          : fetchFinMindDataset('TaiwanStockMonthRevenue', sid, startRev).catch(function () { return null; })
      ];

      const results = await Promise.all(promises);
      const dtData = results[0] ? parseDayTrading(results[0], stock) : null;
      const mgData = results[1] ? parseMarginData(results[1]) : null;
      const rvData = results[2] === 'ETF_EXEMPT'
        ? { isEtf: true }
        : (results[2] ? parseMonthRevenue(results[2]) : null);

      const okCount = (dtData ? 1 : 0) + (mgData ? 1 : 0) + (rvData ? 1 : 0);
      const record = {
        ts: Date.now(),
        marketDate: getMarketDateStr(),
        dayTrade: dtData,
        margin: mgData,
        revenue: rvData,
        okCount: okCount
      };

      // 只要有任一項成功就寫入快取（避免全失敗把空資料快取 12 小時）
      if (okCount > 0) {
        shieldCache[sid] = record;
        saveCache();
      }
      return record;
    })();

    inFlight[sid] = task;
    try {
      return await task;
    } finally {
      delete inFlight[sid];
    }
  }

  /**
   * 綜合評估單檔股票的四道防雷結果
   */
  function evaluateShield(stock, apiData, isLoading) {
    const isEtf = stock && String(stock.id || '').indexOf('00') === 0;
    const volLots = safeNum(stock && stock.vol_lots, 1000);
    const instNet = safeNum(stock && stock.foreign_lots, 0) + safeNum(stock && stock.trust_lots, 0);

    // ---- 防線 1：當沖比 ----
    let cDt;
    if (apiData && apiData.dayTrade) {
      const dt = apiData.dayTrade;
      if (dt.ratio >= 55 || dt.avg5 >= 55) {
        cDt = {
          light: 'RED', title: '⚡ 當沖／隔日沖', term: '當沖佔比',
          val: dt.ratio + '% (5日均 ' + dt.avg5 + '%)',
          note: '當沖比破 55% 高危險區！極易早盤衝高後殺尾盤，切忌開盤追價。'
        };
      } else if (dt.ratio >= 40) {
        cDt = {
          light: 'YELLOW', title: '⚡ 當沖／隔日沖', term: '當沖佔比',
          val: dt.ratio + '% (5日均 ' + dt.avg5 + '%)',
          note: '短線當沖客偏多，盤中容易上下洗刷，建議等拉回買進區下緣承接。'
        };
      } else {
        cDt = {
          light: 'GREEN', title: '⚡ 當沖／隔日沖', term: '當沖佔比',
          val: dt.ratio + '% (5日均 ' + dt.avg5 + '%)',
          note: '當沖比例健康安定，波段資金主導，不易被一日隔日沖洗出場。'
        };
      }
    } else {
      cDt = {
        light: 'PENDING', title: '⚡ 當沖／隔日沖', term: '當沖佔比',
        val: isLoading ? '掃描中...' : '暫無當沖數據',
        note: isLoading ? '向 FinMind 查詢近 5 日當沖成交比重...' : '此標的暫無當沖回傳或查詢額度受限，可按重新掃描。'
      };
    }

    // ---- 防線 2：融資浮額 & 券資比 ----
    let cMg;
    if (apiData && apiData.margin) {
      const mg = apiData.margin;
      const surgeThreshold = Math.max(800, Math.round(volLots * 0.28));
      const isHighUsage = mg.usagePct !== null && mg.usagePct >= 65;
      const isRetailDumpTrap = (mg.delta5 >= surgeThreshold && instNet <= 0) || (mg.delta5 >= surgeThreshold * 1.6) || isHighUsage;
      const squeezeNote = mg.shortRatioPct >= 20 ? '（🔥 券資比 ' + mg.shortRatioPct + '% 具軋空潛力！）' : '';

      if (isRetailDumpTrap) {
        cMg = {
          light: 'RED', title: '💳 融資浮額檢查', term: '融資浮額',
          val: '5日 ' + fmtSign(mg.delta5, 0, '張') + (mg.usagePct !== null ? ' · 使用率' + mg.usagePct + '%' : ''),
          note: '散戶融資明顯暴增或使用率偏高，慎防主力把籌碼倒給散戶！' + squeezeNote
        };
      } else if (mg.delta5 > Math.max(250, Math.round(volLots * 0.1))) {
        cMg = {
          light: 'YELLOW', title: '💳 融資浮額檢查', term: '融資浮額',
          val: '5日 ' + fmtSign(mg.delta5, 0, '張') + ' (今日 ' + fmtSign(mg.delta1, 0, '') + ')',
          note: '散戶融資小幅增加，需持續觀察法人是否續買以消化浮額。' + squeezeNote
        };
      } else {
        cMg = {
          light: 'GREEN', title: '💳 融資浮額檢查', term: '融資浮額',
          val: '5日 ' + fmtSign(mg.delta5, 0, '張') + (mg.shortRatioPct >= 15 ? ' · 券資' + mg.shortRatioPct + '%' : ''),
          note: (mg.delta5 <= 0 ? '近5日散戶融資減少，籌碼沉澱乾淨利於波段上攻！' : '融資變化溫和，無散戶失控追價跡象。') + squeezeNote
        };
      }
    } else {
      cMg = {
        light: 'PENDING', title: '💳 融資浮額檢查', term: '融資浮額',
        val: isLoading ? '掃描中...' : '暫無融資數據',
        note: isLoading ? '向 FinMind 查詢近 5 日融資餘額增減...' : '暫無融資券回傳（可能未開放信用交易或查詢受限）。'
      };
    }

    // ---- 防線 3：月營收基本面 YoY ----
    let cRv;
    if (isEtf || (apiData && apiData.revenue && apiData.revenue.isEtf)) {
      cRv = {
        light: 'GREEN', title: '🏭 月營收基本面', term: '月營收YoY',
        val: 'ETF 豁免檢核',
        note: '追蹤一籃子成分股之 ETF 無單一公司月營收暴雷風險。'
      };
    } else if (apiData && apiData.revenue && apiData.revenue.yoy !== null) {
      const rv = apiData.revenue;
      const yoyStr = fmtSign(rv.yoy, 1, '%');
      const avg3Str = rv.avg3YoY !== null ? fmtSign(rv.avg3YoY, 1, '%') : '--';
      if (rv.yoy <= -10 && (rv.avg3YoY === null || rv.avg3YoY < 0)) {
        cRv = {
          light: 'RED', title: '🏭 月營收 (' + rv.ymLabel + ')', term: '月營收YoY',
          val: '年增 ' + yoyStr + ' (近3月 ' + avg3Str + ')',
          note: '月營收較去年同期大減逾 10%，基本面明顯衰退，慎防財報利空重擊！'
        };
      } else if (rv.yoy < 0) {
        cRv = {
          light: 'YELLOW', title: '🏭 月營收 (' + rv.ymLabel + ')', term: '月營收YoY',
          val: '年增 ' + yoyStr + ' (近3月 ' + avg3Str + ')',
          note: '單月營收略呈年減，基本面成長力道放緩，操作宜偏短波段、守緊停損。'
        };
      } else if (rv.yoy >= 15) {
        cRv = {
          light: 'GREEN', title: '🏭 月營收 (' + rv.ymLabel + ')', term: '月營收YoY',
          val: '年增 ' + yoyStr + ' (' + rv.revBillion + '億)',
          note: '基本面業績強勁爆發（近3月均年增 ' + avg3Str + '），籌碼與業績雙重護航！'
        };
      } else {
        cRv = {
          light: 'GREEN', title: '🏭 月營收 (' + rv.ymLabel + ')', term: '月營收YoY',
          val: '年增 ' + yoyStr + ' (' + rv.revBillion + '億)',
          note: '月營收維持正成長（近3月均 ' + avg3Str + '），順利通過基本面防雷底線。'
        };
      }
    } else {
      cRv = {
        light: 'PENDING', title: '🏭 月營收基本面', term: '月營收YoY',
        val: isLoading ? '掃描中...' : '暫無營收數據',
        note: isLoading ? '向 FinMind 查詢近 15 個月營收計算年增率...' : '暫無月營收資料或查詢額度受限，可按重新掃描。'
      };
    }

    // ---- 防線 4：價量結構出貨偵測（永遠即時可用） ----
    const pv = analyzePriceVolumeTrap(stock);
    const cPv = {
      light: pv.light,
      title: '🔍 價量出貨偵測',
      term: '價量出貨警訊',
      val: pv.val,
      note: pv.note
    };

    const checks = [cDt, cMg, cRv, cPv];
    const redCnt = checks.filter(function (c) { return c.light === 'RED'; }).length;
    const yellowCnt = checks.filter(function (c) { return c.light === 'YELLOW'; }).length;
    const pendingCnt = checks.filter(function (c) { return c.light === 'PENDING'; }).length;

    if (redCnt >= 1) {
      return {
        level: 'DANGER',
        shortBadge: '💣 防雷紅燈(' + redCnt + ')',
        shortCls: 'bg-rose-500/20 text-rose-300 border-rose-500/55',
        badge: '💣 踩中 ' + redCnt + ' 項高風險地雷・強烈建議避開或降級觀望',
        badgeCls: 'bg-rose-500/20 text-rose-200 border-rose-500/60',
        borderCls: 'border-rose-500/50',
        verdict: '即使技術面看起來很強，但已觸發台股高風險地雷警報！紀律建議：空手者直接略過或改找「🛡️ 防雷過關」的乾淨標的；若真要試單，部位請強制砍半並絕不開盤追高。',
        checks: checks
      };
    }

    if (yellowCnt >= 2) {
      return {
        level: 'WARN',
        shortBadge: '⚠️ 留意警戒',
        shortCls: 'bg-amber-500/20 text-amber-200 border-amber-500/50',
        badge: '⚠️ 防雷黃燈（' + yellowCnt + ' 項提醒・建議部位打 7 折）',
        badgeCls: 'bg-amber-500/20 text-amber-200 border-amber-400/55',
        borderCls: 'border-amber-500/40',
        verdict: '未見致命地雷，但有部分短線過熱或浮額雜音。建議只等股價拉回「買進區間下緣」再承接，並將部位計算機建議股數略縮至 7 成。',
        checks: checks
      };
    }

    if (pendingCnt >= 3 && isLoading) {
      return {
        level: 'PENDING',
        shortBadge: '⏳ 掃描中',
        shortCls: 'bg-sky-500/15 text-sky-300 border-sky-500/40',
        badge: '⏳ 正在向 FinMind 掃描三大防雷指標...',
        badgeCls: 'bg-sky-500/15 text-sky-300 border-sky-500/40 animate-pulse',
        borderCls: 'border-slate-700',
        verdict: '正在即時檢查當沖佔比、近5日融資餘額與最新月營收年增率，請稍候 1～2 秒...',
        checks: checks
      };
    }

    if (yellowCnt === 1) {
      return {
        level: 'SAFE_NOTE',
        shortBadge: '🛡️ 過關(1提醒)',
        shortCls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
        badge: '🛡️ 防雷過關（含 1 項輕微提醒・整體結構尚可）',
        badgeCls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/45',
        borderCls: 'border-emerald-500/35',
        verdict: '沒有踩中重大籌碼或營收地雷，僅有 1 項小提醒；可搭配「以損定量」部位計算機與買進區間照紀律操作。',
        checks: checks
      };
    }

    return {
      level: 'SAFE',
      shortBadge: '🛡️ 防雷過關',
      shortCls: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/55',
      badge: '🛡️ 四道防雷全數過關・籌碼與基本面乾淨！',
      badgeCls: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/60',
      borderCls: 'border-emerald-500/45',
      verdict: '當沖不失控、散戶融資不凌亂、基本面營收過關且無主力倒貨型態！若同時達成「🟢 符合買點」與「4～5 燈技術共振」，就是最值得重兵紀律執行的優質標的。',
      checks: checks
    };
  }

  /**
   * 掛載並渲染單股指令卡（分頁 3）的「🛡️ 台股三大防雷掃描儀」
   */
  function ensureCommandCardContainer() {
    const anchor = document.getElementById('twPositionSizerCard') || document.getElementById('cmdHeroCard');
    if (!anchor || !anchor.parentElement) return null;

    let card = document.getElementById('twRiskShieldCard');
    if (!card) {
      card = document.createElement('div');
      card.id = 'twRiskShieldCard';
      card.className = 'glass-card rounded-2xl p-4 sm:p-5 space-y-3.5';
      anchor.parentElement.insertBefore(card, anchor.nextSibling);
    }
    return card;
  }

  function renderCommandShield(stock, isLoading) {
    const card = ensureCommandCardContainer();
    if (!card || !stock) return;

    const cached = shieldCache[stock.id] || null;
    const ev = evaluateShield(stock, cached, isLoading);

    const styleMap = {
      GREEN:   { icon: '🟢', box: 'bg-emerald-950/25 border-emerald-500/35', valCls: 'text-emerald-300' },
      YELLOW:  { icon: '🟡', box: 'bg-amber-950/20 border-amber-500/30',     valCls: 'text-amber-300' },
      RED:     { icon: '🔴', box: 'bg-rose-950/30 border-rose-500/45',       valCls: 'text-rose-300' },
      PENDING: { icon: '⏳', box: 'bg-slate-950/80 border-slate-800',        valCls: 'text-slate-400' }
    };

    const checksHtml = ev.checks.map(function (c) {
      const st = styleMap[c.light] || styleMap.PENDING;
      return (
        '<div class="rounded-xl border p-3 flex flex-col justify-between space-y-1.5 ' + st.box + '">' +
          '<div class="flex items-center justify-between gap-1">' +
            '<span class="text-xs font-bold text-slate-200 term-help" data-shield-term="' + escHtml(c.term) + '">' + escHtml(c.title) + '</span>' +
            '<span class="text-sm leading-none">' + st.icon + '</span>' +
          '</div>' +
          '<div class="text-xs sm:text-sm font-extrabold tabular-nums ' + st.valCls + '">' + escHtml(c.val) + '</div>' +
          '<div class="text-[11px] text-slate-400 leading-snug">' + escHtml(c.note) + '</div>' +
        '</div>'
      );
    }).join('');

    const syncHint = cached && cached.ts
      ? '<span class="text-[10px] text-slate-400 tabular-nums">已快取 ' + new Date(cached.ts).toTimeString().slice(0, 5) + '</span>'
      : '';

    card.className = 'glass-card rounded-2xl p-4 sm:p-5 space-y-3.5 ' + ev.borderCls;
    card.innerHTML =
      '<div class="flex flex-wrap items-center justify-between gap-2">' +
        '<div class="flex flex-wrap items-center gap-2">' +
          '<h3 class="text-sm sm:text-base font-extrabold text-white">🛡️ 台股三大防雷掃描儀（當沖／融資／月營收）</h3>' +
          '<span class="text-[11px] font-bold px-2.5 py-0.5 rounded-full border ' + ev.badgeCls + '">' + escHtml(ev.badge) + '</span>' +
        '</div>' +
        '<div class="flex items-center gap-1.5 text-xs">' +
          syncHint +
          '<button type="button" data-shield-rescan="' + escHtml(stock.id) + '" title="強制重新抓取最新防雷資料" class="px-2.5 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition">🔄 重新掃雷</button>' +
          '<button type="button" data-shield-collapse="1" class="px-2.5 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold transition">' +
            (isCollapsed ? '展開 ▾' : '收合 ▴') +
          '</button>' +
        '</div>' +
      '</div>' +
      (isCollapsed ? '' : (
        '<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">' + checksHtml + '</div>' +
        '<div class="bg-slate-950/85 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-200 leading-relaxed">' +
          '🛡️ <strong>防雷綜合判讀：</strong>' + escHtml(ev.verdict) +
        '</div>'
      ));
  }

  /**
   * 切換到某檔單股指令卡時自動啟動防雷掃描
   */
  async function loadAndRenderCurrentCommand(forceRefresh) {
    const stock = getActiveStock();
    if (!stock) return;

    const needFetch = forceRefresh || !isFreshCache(shieldCache[stock.id]);
    renderCommandShield(stock, needFetch);

    if (needFetch) {
      await fetchShieldData(stock, forceRefresh);
      // 確認使用者還停留在同一檔再重繪
      const cur = getActiveStock();
      if (cur && cur.id === stock.id) {
        renderCommandShield(cur, false);
      }
      stampOverviewBadges();
      stampDarkHorseBadges();
    }
  }

  /**
   * 渲染總覽頁的「🛡️ 一鍵防雷掃描」快捷列，並把已掃描的盾牌貼上每張指令卡
   */
  function renderOverviewBatchBar() {
    const grid = document.getElementById('actionCardGrid');
    if (!grid || !grid.parentElement) return;

    let bar = document.getElementById('twRiskBatchBar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'twRiskBatchBar';
      bar.className = 'flex flex-wrap items-center justify-between gap-2 bg-slate-900/80 border border-slate-800 rounded-xl px-3.5 py-2 text-xs';
      grid.parentElement.insertBefore(bar, grid);
    }

    const cachedIds = Object.keys(shieldCache).filter(function (k) { return isFreshCache(shieldCache[k]); });
    let dangerCnt = 0;
    let safeCnt = 0;
    cachedIds.forEach(function (sid) {
      const s = (typeof stockMap !== 'undefined' && stockMap) ? stockMap[sid] : null;
      if (!s) return;
      const ev = evaluateShield(s, shieldCache[sid], false);
      if (ev.level === 'DANGER') dangerCnt++;
      else if (ev.level === 'SAFE' || ev.level === 'SAFE_NOTE') safeCnt++;
    });

    bar.innerHTML =
      '<div class="flex flex-wrap items-center gap-2 text-slate-300">' +
        '<span class="font-bold text-white">🛡️ 台股三大防雷盾</span>' +
        '<span class="text-slate-400">已掃描 <strong class="text-white tabular-nums">' + cachedIds.length + '</strong> 檔' +
          (cachedIds.length ? '（<span class="text-emerald-300">' + safeCnt + ' 過關</span> · <span class="text-rose-300">' + dangerCnt + ' 地雷</span>）' : '（點進任一指令卡或點右側按鈕立即排雷）') +
        '</span>' +
      '</div>' +
      '<button type="button" id="twRunBatchShieldBtn" ' + (batchRunning ? 'disabled' : '') + ' class="px-3 py-1.5 rounded-lg font-bold transition ' +
        (batchRunning
          ? 'bg-sky-600/40 text-sky-200 cursor-wait'
          : 'bg-emerald-600/90 hover:bg-emerald-500 text-white shadow-sm') + '">' +
        (batchRunning ? ('⏳ ' + escHtml(batchProgressText || '掃雷中...')) : '🛡️ 一鍵掃描買點股防雷') +
      '</button>';
  }

  function stampOverviewBadges() {
    renderOverviewBatchBar();
    const grid = document.getElementById('actionCardGrid');
    if (!grid) return;

    Array.from(grid.children).forEach(function (card) {
      const openBtn = card.querySelector('button[onclick*="openCommandCard("]');
      if (!openBtn) return;
      const m = openBtn.getAttribute('onclick').match(/openCommandCard\(['"]([^'"]+)['"]\)/);
      if (!m) return;
      const sid = m[1];
      const stock = (typeof stockMap !== 'undefined' && stockMap) ? stockMap[sid] : null;
      if (!stock) return;

      const old = card.querySelector('.tw-shield-badge');
      if (old) old.remove();

      const cached = shieldCache[sid];
      if (!cached || !isFreshCache(cached)) return;

      const ev = evaluateShield(stock, cached, false);
      const titleRow = card.querySelector('.flex.items-center.gap-1\\.5');
      if (titleRow) {
        titleRow.insertAdjacentHTML(
          'beforeend',
          '<span class="tw-shield-badge text-[10px] font-bold px-1.5 py-0.5 rounded border ' + ev.shortCls + '">' + escHtml(ev.shortBadge) + '</span>'
        );
      }
    });
  }

  function stampDarkHorseBadges() {
    const tbody = document.getElementById('darkHorsesTableBody');
    if (!tbody) return;
    tbody.querySelectorAll('tr[onclick*="openCommandCard("]').forEach(function (tr) {
      const m = tr.getAttribute('onclick').match(/openCommandCard\(['"]([^'"]+)['"]\)/);
      if (!m) return;
      const sid = m[1];
      const stock = (typeof stockMap !== 'undefined' && stockMap) ? stockMap[sid] : null;
      if (!stock) return;

      const old = tr.querySelector('.tw-shield-badge');
      if (old) old.remove();

      const cached = shieldCache[sid];
      if (!cached || !isFreshCache(cached)) return;

      const ev = evaluateShield(stock, cached, false);
      const cell = tr.querySelector('td:first-child .font-bold');
      if (cell) {
        cell.insertAdjacentHTML(
          'beforeend',
          '<span class="tw-shield-badge text-[10px] font-bold px-1.5 py-0.5 rounded border ' + ev.shortCls + '">' + escHtml(ev.shortBadge) + '</span>'
        );
      }
    });
  }

  /**
   * 一鍵批次掃描「🟢 符合買點」與「我的最愛」標的（節流保護 FinMind 額度，單次最多 10 檔）
   */
  async function runBatchScan() {
    if (batchRunning) return;
    if (typeof stockMap === 'undefined' || !stockMap) return;

    const all = Object.values(stockMap).filter(function (s) { return s && s.id !== '0050'; });
    const favSet = new Set();
    try {
      if (window.TWWatchlist && typeof window.TWWatchlist.getItems === 'function') {
        window.TWWatchlist.getItems().forEach(function (x) { favSet.add(x.id); });
      }
    } catch (e) {}

    // 優先掃描：🟢 符合買點 -> 我的最愛 -> 評分前幾名
    const targets = all
      .filter(function (s) {
        return (s.trade_plan && s.trade_plan.signal_code === 'BUY') || favSet.has(s.id);
      })
      .sort(function (a, b) {
        const aBuy = (a.trade_plan && a.trade_plan.signal_code === 'BUY') ? 1 : 0;
        const bBuy = (b.trade_plan && b.trade_plan.signal_code === 'BUY') ? 1 : 0;
        if (bBuy !== aBuy) return bBuy - aBuy;
        return safeNum(b.score) - safeNum(a.score);
      })
      .filter(function (s) { return !isFreshCache(shieldCache[s.id]); })
      .slice(0, 10);

    if (!targets.length) {
      if (typeof showToast === 'function') {
        showToast('🛡️ 所有符合買點與最愛標的皆已完成今日最新防雷掃描！', 'success');
      }
      stampOverviewBadges();
      return;
    }

    batchRunning = true;
    let done = 0;
    let dangerFound = 0;

    try {
      for (let i = 0; i < targets.length; i++) {
        const s = targets[i];
        batchProgressText = '排雷中 ' + (i + 1) + '/' + targets.length + ' (' + s.id + ')';
        renderOverviewBatchBar();

        const rec = await fetchShieldData(s, false);
        done++;
        if (rec) {
          const ev = evaluateShield(s, rec, false);
          if (ev.level === 'DANGER') dangerFound++;
        }
        stampOverviewBadges();
        stampDarkHorseBadges();

        // 每次間隔 350ms，友善保護 FinMind 免費查詢額度
        if (i < targets.length - 1) {
          await new Promise(function (r) { setTimeout(r, 350); });
        }
      }

      if (typeof showToast === 'function') {
        showToast(
          '🛡️ 防雷掃描完成（共 ' + done + ' 檔）！' +
          (dangerFound > 0
            ? ' 抓出 <strong class="text-rose-300">' + dangerFound + ' 檔高風險地雷</strong>，已標註於卡片上！'
            : ' 全部安全過關，無紅燈地雷！'),
          dangerFound > 0 ? 'warn' : 'success'
        );
      }
    } finally {
      batchRunning = false;
      batchProgressText = '';
      stampOverviewBadges();
      stampDarkHorseBadges();
    }
  }

  function bindEvents() {
    document.addEventListener('click', function (e) {
      const termEl = e.target.closest('[data-shield-term]');
      if (termEl && typeof showGlossary === 'function') {
        const k = termEl.getAttribute('data-shield-term');
        showGlossary(k, SHIELD_GLOSSARY[k] || '');
        return;
      }

      if (e.target.closest('[data-shield-collapse]')) {
        isCollapsed = !isCollapsed;
        try { localStorage.setItem(COLLAPSE_KEY, isCollapsed ? '1' : '0'); } catch (err) {}
        const s = getActiveStock();
        if (s) renderCommandShield(s, false);
        return;
      }

      const rescanBtn = e.target.closest('[data-shield-rescan]');
      if (rescanBtn) {
        loadAndRenderCurrentCommand(true);
        return;
      }

      if (e.target.closest('#twRunBatchShieldBtn')) {
        runBatchScan();
      }
    });
  }

  function hookCore() {
    if (typeof window.renderCommandTab === 'function') {
      const origCmd = window.renderCommandTab;
      window.renderCommandTab = function () {
        origCmd.apply(this, arguments);
        loadAndRenderCurrentCommand(false);
      };
    }

    if (typeof window.renderOverviewTab === 'function') {
      const origOverview = window.renderOverviewTab;
      window.renderOverviewTab = function () {
        origOverview.apply(this, arguments);
        stampOverviewBadges();
      };
    }

    if (typeof window.renderDarkHorsesTab === 'function') {
      const origDh = window.renderDarkHorsesTab;
      window.renderDarkHorsesTab = function () {
        origDh.apply(this, arguments);
        stampDarkHorseBadges();
      };
    }
  }

  window.TWRiskShield = {
    scanCurrent: function () { return loadAndRenderCurrentCommand(true); },
    scanBatch: runBatchScan,
    getCache: function () { return shieldCache; }
  };

  hookCore();
  bindEvents();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      stampOverviewBadges();
      if (typeof currentTab !== 'undefined' && currentTab === 'command') {
        loadAndRenderCurrentCommand(false);
      }
    });
  } else {
    stampOverviewBadges();
  }
})();
