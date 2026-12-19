/**
 * ============================================================================
 * 台股 AI 紀律決策戰情室 — 個人真實持股雲端庫存外掛 V2 (real_holdings.js)
 * ----------------------------------------------------------------------------
 * 功能說明：
 * 1. 零侵入式設計：不動原有 index.html 與其他外掛，自動掛載於：
 *    - 分頁 4（影子帳戶與驗證）最上方：「💼 我的真實持股雲端庫存」主面板
 *    - 分頁 1（今日決策總覽）：有持股時顯示即時損益與觸價快報條
 *    - 分頁 3（單股買賣指令卡）：新增「💼 記為真實持股」一鍵預填按鈕
 * 2. 全台股與 ETF 自動偵測＋自動補抓現價（支援 00878 / 2884 / 00679B 等）：
 *    - 輸入代碼即時三層查名查價：戰情室名單 → 全台股 2,000+ 名錄 → GAS / FinMind
 *    - 名單外存股自動補抓最新現價、當日漲跌幅、10MA 與官方中文股名
 * 3. 手機＋電腦永久雲端同步：透過 GAS 轉接站 V3 (action=holdings_get/set)
 *    自動同步，並連動 13:10 Telegram 尾盤紀律檢查推播。
 * 4. 真實台股稅費試算與四級出場監控（無 alert / confirm，防呆二次點擊）。
 * ============================================================================
 */
(function () {
  'use strict';

  const LOCAL_KEY = 'tw_quant_real_holdings_v1';
  const COLLAPSE_KEY = 'tw_quant_real_holdings_collapsed_v1';
  const CATALOG_CACHE_KEY = 'tw_quant_full_catalog_v1';
  const EXT_QUOTES_KEY = 'tw_quant_real_ext_quotes_v1';
  const STOCK_ID_RE = /^(00\d{2,4}[A-Z]?|[1-9]\d{3,4}[A-Z]?)$/;

  let holdings = [];       // [{ uid, id, name, market, shares, avgCost, stopLoss, tp1, buyDate, note }]
  let externalQuotes = {}; // { [id]: { price, name, changePct, ma10, market, isLive, time, ts } }
  let catalogMapCache = null;
  let syncState = 'local'; // 'syncing' | 'synced' | 'local'
  let lastSyncTs = 0;
  let isCollapsed = false;
  let showForm = false;
  let editingUid = null;
  let pendingDeleteUid = null;
  let lookupSeq = 0;
  let lookupTimer = null;
  let isFetchingQuotes = false;

  // 啟動時載入本機快取
  try {
    isCollapsed = localStorage.getItem(COLLAPSE_KEY) === '1';
    const raw = localStorage.getItem(LOCAL_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.items)) holdings = parsed.items;
    }
    const extRaw = localStorage.getItem(EXT_QUOTES_KEY);
    if (extRaw) {
      const extParsed = JSON.parse(extRaw);
      if (extParsed && typeof extParsed === 'object') {
        const now = Date.now();
        Object.keys(extParsed).forEach(function (k) {
          if (extParsed[k] && (now - (extParsed[k].ts || 0) < 24 * 60 * 60 * 1000)) {
            externalQuotes[k] = extParsed[k];
          }
        });
      }
    }
  } catch (e) {}

  function saveLocal() {
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify({ updatedAt: Date.now(), items: holdings }));
    } catch (e) {}
  }

  function saveExtQuotes() {
    try {
      localStorage.setItem(EXT_QUOTES_KEY, JSON.stringify(externalQuotes));
    } catch (e) {}
  }

  function safeNum(v, fb) {
    const n = Number(v);
    return Number.isFinite(n) ? n : (fb || 0);
  }

  function escHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtMoney(v) {
    const n = Math.round(safeNum(v, 0));
    return (n < 0 ? '-NT$' : 'NT$') + Math.abs(n).toLocaleString('zh-TW');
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

  function getFeeDiscount() {
    try {
      if (typeof cfg !== 'undefined' && cfg && Number(cfg.feeDiscount) > 0) return Number(cfg.feeDiscount);
    } catch (e) {}
    return 0.28;
  }

  function calcFee(amount, shares) {
    if (amount <= 0 || shares <= 0) return 0;
    const raw = Math.floor(amount * 0.001425 * getFeeDiscount());
    return Math.max(shares < 1000 ? 1 : 20, raw);
  }

  function calcTax(amount, id) {
    if (amount <= 0) return 0;
    const rate = String(id || '').indexOf('00') === 0 ? 0.001 : 0.003;
    return Math.floor(amount * rate);
  }

  function getTodayStr() {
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

  function posNum(v, fb) {
    const n = Number(v);
    return (Number.isFinite(n) && n > 0) ? n : (fb || 0);
  }

  function roundTick(p) {
    if (typeof window.roundTwTick === 'function') return window.roundTwTick(p);
    if (!p || p <= 0 || !Number.isFinite(p)) return 0;
    const step = p < 10 ? 0.01 : (p < 50 ? 0.05 : (p < 100 ? 0.1 : (p < 500 ? 0.5 : (p < 1000 ? 1 : 5))));
    return Number((Math.round(p / step) * step).toFixed(2));
  }

  /**
   * 依近 30 日歷史 K 線以與戰情室相同之紀律公式，計算 10MA、絕對停損與第一停利價
   */
  function calcDisciplineLevels(rows, refClose) {
    if (!Array.isArray(rows) || rows.length < 5) {
      return { ma10: 0, stopLoss: 0, tp1: 0 };
    }
    const last = rows[rows.length - 1];
    const close = posNum(refClose, safeNum(last.close, 0));
    if (close <= 0) return { ma10: 0, stopLoss: 0, tp1: 0 };

    // 1. 計算 10MA
    const tail10 = rows.slice(-10);
    const ma10 = Number((tail10.reduce(function (acc, r) { return acc + safeNum(r.close, 0); }, 0) / tail10.length).toFixed(2));

    // 2. 計算 14 日真實波幅 ATR14
    const trs = [];
    for (let i = 0; i < rows.length; i++) {
      const h = safeNum(rows[i].max, safeNum(rows[i].close, close));
      const l = safeNum(rows[i].min, safeNum(rows[i].close, close));
      const prevC = i > 0 ? safeNum(rows[i - 1].close, close) : safeNum(rows[i].open, close);
      trs.push(Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC)));
    }
    const tr14 = trs.slice(-14);
    const rawAtr = tr14.reduce(function (a, b) { return a + b; }, 0) / tr14.length;
    const atr14 = rawAtr > 0 ? rawAtr : (close * 0.025);

    // 3. 計算近 20 日前高壓力
    const tail20 = rows.slice(-20);
    let prev20H = close;
    tail20.forEach(function (r) {
      const h = safeNum(r.max, safeNum(r.close, 0));
      if (h > prev20H) prev20H = h;
    });

    // 4. 比照戰情室 ensureTradePlan 計算絕對停損價與第一停利價（風報比至少 1:2）
    const rawStop = Math.min(ma10 * 0.985, close - 1.8 * atr14);
    let stopLoss = roundTick(Math.max(close * 0.925, Math.min(rawStop, close * 0.96)));
    let entryLow = roundTick(Math.max(ma10, close - 0.5 * atr14));
    let entryHigh = roundTick(close + 0.3 * atr14);
    if (entryLow > entryHigh) {
      const tmp = entryLow;
      entryLow = entryHigh;
      entryHigh = tmp;
    }
    if (stopLoss >= entryLow) stopLoss = roundTick(entryLow * 0.94);

    const refEntry = (entryLow + entryHigh) / 2;
    const risk = Math.max(refEntry - stopLoss, close * 0.03);
    const tp1 = roundTick(Math.max(refEntry + risk * 2, prev20H * 1.06));

    return { ma10: ma10, stopLoss: stopLoss, tp1: tp1 };
  }

  /**
   * 從戰情室名單或 stock_search.js 已快取的全台股 2,000+ 名錄查詢股名與市場別
   */
  function lookupCatalogLocal(sid) {
    const code = String(sid || '').trim().toUpperCase();
    if (!code) return null;

    if (typeof stockMap !== 'undefined' && stockMap && stockMap[code]) {
      const s = stockMap[code];
      return { id: code, name: s.name || '', market: s.market_type === 'otc' ? 'otc' : 'tse' };
    }

    if (!catalogMapCache) {
      catalogMapCache = {};
      try {
        const raw = localStorage.getItem(CATALOG_CACHE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Array.isArray(parsed.items)) {
            parsed.items.forEach(function (it) {
              if (Array.isArray(it) && it[0]) {
                catalogMapCache[String(it[0]).toUpperCase()] = {
                  id: String(it[0]).toUpperCase(),
                  name: String(it[1] || ''),
                  market: it[2] === 'otc' ? 'otc' : 'tse'
                };
              }
            });
          }
        }
      } catch (e) {}
    }

    return catalogMapCache[code] || null;
  }

  /**
   * 向 FinMind 補抓單檔近 50 天歷史價量，精算 10MA、絕對停損、第一停利與官方股名
   */
  async function fetchFinMindFallback(sid) {
    const code = String(sid || '').trim().toUpperCase();
    const token = getFinMindToken();
    const tokQs = token ? '&token=' + encodeURIComponent(token) : '';
    const startDt = new Date();
    startDt.setDate(startDt.getDate() - 52);
    const startStr = startDt.toISOString().slice(0, 10);
    const base = 'https://api.finmindtrade.com/api/v4/data';

    const prevExt = externalQuotes[code] || {};
    const hasFreshGasPrice = prevExt.fromGas && posNum(prevExt.price) > 0 && (Date.now() - (prevExt.ts || 0) < 120000);

    let price = 0;
    let changePct = 0;
    let ma10 = 0;
    let stopLoss = 0;
    let tp1 = 0;
    let name = prevExt.name || '';
    let market = prevExt.market || 'tse';

    const localMeta = lookupCatalogLocal(code);
    if (localMeta) {
      if (!name) name = localMeta.name || '';
      market = localMeta.market || market;
    }

    try {
      const pRes = await fetch(base + '?dataset=TaiwanStockPrice&data_id=' + encodeURIComponent(code) + '&start_date=' + startStr + tokQs);
      if (pRes.ok) {
        const pJson = await pRes.json();
        if (pJson && pJson.status === 200 && Array.isArray(pJson.data) && pJson.data.length > 0) {
          const rows = pJson.data
            .filter(function (r) { return safeNum(r.close) > 0; })
            .sort(function (a, b) { return String(a.date).localeCompare(String(b.date)); });
          if (rows.length > 0) {
            const last = rows[rows.length - 1];
            const prev = rows.length >= 2 ? rows[rows.length - 2] : last;
            price = safeNum(last.close, 0);
            const prevC = safeNum(prev.close, price);
            if (price > 0 && prevC > 0) {
              changePct = Number((((price - prevC) / prevC) * 100).toFixed(2));
            }
            const refPx = hasFreshGasPrice ? safeNum(prevExt.price, price) : price;
            const lv = calcDisciplineLevels(rows, refPx);
            ma10 = lv.ma10;
            stopLoss = lv.stopLoss;
            tp1 = lv.tp1;
          }
        }
      }
    } catch (e) {}

    if (!name) {
      try {
        const iRes = await fetch(base + '?dataset=TaiwanStockInfo&data_id=' + encodeURIComponent(code) + tokQs);
        if (iRes.ok) {
          const iJson = await iRes.json();
          if (iJson && iJson.status === 200 && Array.isArray(iJson.data) && iJson.data.length > 0) {
            const info = iJson.data[0];
            if (info.stock_name) name = String(info.stock_name).trim();
            if (String(info.type || '').toLowerCase() === 'tpex') market = 'otc';
          }
        }
      } catch (e) {}
    }

    const finalPrice = hasFreshGasPrice ? safeNum(prevExt.price) : (price > 0 ? price : safeNum(prevExt.price, 0));
    const finalSl = stopLoss > 0 ? stopLoss : (posNum(prevExt.stopLoss) || (finalPrice > 0 ? roundTick(finalPrice * 0.93) : 0));
    const finalTp1 = tp1 > 0 ? tp1 : (posNum(prevExt.tp1) || (finalPrice > 0 ? roundTick(finalPrice * 1.14) : 0));

    if (finalPrice > 0 || name || ma10 > 0) {
      externalQuotes[code] = {
        price: finalPrice,
        name: name || prevExt.name || '',
        changePct: hasFreshGasPrice ? safeNum(prevExt.changePct, 0) : (price > 0 ? changePct : safeNum(prevExt.changePct, 0)),
        ma10: ma10 > 0 ? ma10 : safeNum(prevExt.ma10, 0),
        stopLoss: finalSl,
        tp1: finalTp1,
        market: market || prevExt.market || 'tse',
        isLive: hasFreshGasPrice ? !!prevExt.isLive : false,
        fromGas: hasFreshGasPrice,
        time: hasFreshGasPrice ? String(prevExt.time || '') : '',
        ts: Date.now(),
        levelsTs: ma10 > 0 ? Date.now() : (prevExt.levelsTs || 0)
      };
      saveExtQuotes();
      return externalQuotes[code];
    }
    return null;
  }

  /**
   * 批次向 GAS 轉接站抓最新價名，並對名單外標的自動向 FinMind 補算 10MA、停損與停利價
   */
  async function fetchExternalQuotes(idList, showMsg) {
    const ids = Array.from(new Set(
      (idList || [])
        .map(function (x) { return String(x || '').trim().toUpperCase(); })
        .filter(function (x) { return STOCK_ID_RE.test(x); })
    ));
    if (!ids.length) return {};

    const gasUrl = getGasEndpoint();
    const resolved = {};
    const needFinMind = new Set();
    const now = Date.now();

    if (gasUrl) {
      for (let i = 0; i < ids.length; i += 25) {
        const chunk = ids.slice(i, i + 25);
        try {
          const sep = gasUrl.indexOf('?') !== -1 ? '&' : '?';
          const res = await fetch(gasUrl + sep + 'codes=' + encodeURIComponent(chunk.join(',')) + '&t=' + Date.now());
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const json = await res.json();
          const quotes = (json && json.ok && json.quotes) ? json.quotes : {};

          chunk.forEach(function (cid) {
            const q = quotes[cid];
            if (q && safeNum(q.price) > 0) {
              const prevExt = externalQuotes[cid] || {};
              const localMeta = lookupCatalogLocal(cid);
              const qName = String(q.name || '').trim() || (localMeta && localMeta.name) || prevExt.name || '';
              const rec = {
                price: safeNum(q.price),
                name: qName,
                changePct: safeNum(q.change_pct, 0),
                ma10: safeNum(prevExt.ma10, 0),
                stopLoss: safeNum(prevExt.stopLoss, 0),
                tp1: safeNum(prevExt.tp1, 0),
                market: (localMeta && localMeta.market) || prevExt.market || 'tse',
                isLive: (typeof liveMode !== 'undefined' && !!liveMode),
                fromGas: true,
                time: String(q.time || ''),
                ts: Date.now(),
                levelsTs: prevExt.levelsTs || 0
              };
              externalQuotes[cid] = rec;
              resolved[cid] = rec;
              if (typeof liveQuotes !== 'undefined' && liveQuotes) {
                liveQuotes[cid] = q;
              }
            } else {
              needFinMind.add(cid);
            }
          });
        } catch (err) {
          chunk.forEach(function (cid) { needFinMind.add(cid); });
        }
      }
    } else {
      ids.forEach(function (cid) { needFinMind.add(cid); });
    }

    // 凡不在戰情室名單內、且尚未算過今日 10MA / 停損 / 停利的標的，一律向 FinMind 補齊技術位階
    ids.forEach(function (cid) {
      const inMap = (typeof stockMap !== 'undefined' && stockMap && !!stockMap[cid]);
      if (inMap) return;
      const ext = externalQuotes[cid];
      const hasFreshLevels = ext && posNum(ext.ma10) > 0 && posNum(ext.stopLoss) > 0 && posNum(ext.tp1) > 0 &&
        (now - (ext.levelsTs || 0) < 6 * 60 * 60 * 1000);
      if (!hasFreshLevels) needFinMind.add(cid);
    });

    const fmList = Array.from(needFinMind);
    for (let j = 0; j < fmList.length; j++) {
      const fb = await fetchFinMindFallback(fmList[j]);
      if (fb) resolved[fmList[j]] = fb;
      if (j < fmList.length - 1) {
        await new Promise(function (r) { setTimeout(r, 200); });
      }
    }

    saveExtQuotes();

    // 若已存持股之前缺中文股名，自動補齊並回寫雲端
    let namePatched = false;
    holdings.forEach(function (h) {
      const ext = externalQuotes[h.id];
      const localMeta = lookupCatalogLocal(h.id);
      const realName = (ext && ext.name) || (localMeta && localMeta.name) || '';
      if (realName && (!h.name || h.name === '台股 ' + h.id || h.name === h.id)) {
        h.name = realName;
        if (localMeta && localMeta.market) h.market = localMeta.market;
        namePatched = true;
      }
    });

    if (namePatched) {
      saveLocal();
      pushToCloud(false);
    }

    // 若表單正開著（使用者正在輸入），避免整張卡片重繪打斷游標
    if (!showForm) {
      refreshAllUi();
    } else {
      renderOverviewStrip();
    }

    if (showMsg && typeof showToast === 'function') {
      const cnt = Object.keys(resolved).length;
      showToast(
        cnt > 0 ? ('📊 已更新 ' + cnt + ' 檔真實持股最新現價、10MA 與停損停利！') : '暫無可更新的新報價，請稍後重試。',
        cnt > 0 ? 'success' : 'warn'
      );
    }
    return resolved;
  }

  /**
   * 掃描所有真實持股，幫名單外或缺少 10MA/停損停利/快取過期的標的自動補抓
   */
  async function fetchMissingHoldingQuotes(forceRefresh, showMsg) {
    if (!holdings.length || isFetchingQuotes) return;
    const now = Date.now();
    const targets = holdings
      .filter(function (h) {
        if (!h || !h.id) return false;
        if (forceRefresh) return true;
        const inMap = (typeof stockMap !== 'undefined' && stockMap && !!stockMap[h.id]);
        const ext = externalQuotes[h.id];
        const hasFreshExt = ext && posNum(ext.price) > 0 && (now - (ext.ts || 0) < 3 * 60 * 1000);
        const hasFreshLevels = ext && posNum(ext.ma10) > 0 && posNum(ext.stopLoss) > 0 && posNum(ext.tp1) > 0 &&
          (now - (ext.levelsTs || 0) < 6 * 60 * 60 * 1000);
        const missingName = !h.name || h.name === '台股 ' + h.id || h.name === h.id;
        return (!inMap && (!hasFreshExt || !hasFreshLevels)) || missingName;
      })
      .map(function (h) { return h.id; });

    if (!targets.length) return;
    isFetchingQuotes = true;
    try {
      await fetchExternalQuotes(targets, showMsg);
    } finally {
      isFetchingQuotes = false;
    }
  }

  /**
   * 計算單檔真實持股的即時現價、含稅費預估淨損益與出場紀律燈號
   */
  function evaluateHolding(h) {
    const s = (typeof stockMap !== 'undefined' && stockMap) ? stockMap[h.id] : null;
    const lq = (typeof liveQuotes !== 'undefined' && liveQuotes) ? liveQuotes[h.id] : null;
    const ext = externalQuotes[h.id] || null;
    const isLiveOn = (typeof liveMode !== 'undefined' && liveMode && lq && safeNum(lq.price) > 0);

    let curPrice = safeNum(h.avgCost);
    let isLive = false;
    let hasQuote = false;
    let dayPct = null;

    if (isLiveOn) {
      curPrice = safeNum(lq.price);
      dayPct = safeNum(lq.change_pct, 0);
      isLive = true;
      hasQuote = true;
    } else if (ext && safeNum(ext.price) > 0) {
      curPrice = safeNum(ext.price);
      dayPct = safeNum(ext.changePct, 0);
      isLive = !!(typeof liveMode !== 'undefined' && liveMode && ext.isLive);
      hasQuote = true;
    } else if (s && typeof getDisplayQuote === 'function') {
      const q = getDisplayQuote(s);
      if (q && q.price > 0) {
        curPrice = q.price;
        dayPct = safeNum(q.changePct, 0);
        isLive = !!q.isLive;
        hasQuote = true;
      }
    } else if (s && safeNum(s.close) > 0) {
      curPrice = safeNum(s.close);
      dayPct = safeNum(s.change_pct, 0);
      hasQuote = true;
    }

    const shares = Math.max(1, Math.round(safeNum(h.shares, 1000)));
    const avgCost = safeNum(h.avgCost, 0);
    const grossBuy = avgCost * shares;
    const buyFee = calcFee(grossBuy, shares);
    const totalCost = grossBuy + buyFee;

    const grossSell = curPrice * shares;
    const sellFee = calcFee(grossSell, shares);
    const sellTax = calcTax(grossSell, h.id);
    const netValue = grossSell - sellFee - sellTax;
    const netPnl = hasQuote ? (netValue - totalCost) : 0;
    const retPct = (hasQuote && totalCost > 0) ? (netPnl / totalCost) * 100 : 0;

    const sl = posNum(h.stopLoss, posNum(s && s.trade_plan ? s.trade_plan.stop_loss : 0, posNum(ext && ext.stopLoss, 0)));
    const tp1 = posNum(h.tp1, posNum(s && s.trade_plan ? s.trade_plan.take_profit_1 : 0, posNum(ext && ext.tp1, 0)));
    const ma10 = posNum(s ? s.ma10 : 0, posNum(ext && ext.ma10, 0));

    let status = {
      code: 'HOLD',
      label: hasQuote ? '✅ 紀律續抱' : '⏳ 補抓現價中',
      cls: 'bg-slate-800 text-slate-300 border-slate-700',
      urgent: false
    };

    if (hasQuote && sl > 0 && curPrice <= sl) {
      status = { code: 'SL', label: '🚨 觸及停損 (' + sl + ')', cls: 'bg-rose-500/20 text-rose-200 border-rose-500/60 font-bold', urgent: true };
    } else if (hasQuote && tp1 > 0 && curPrice >= tp1) {
      status = { code: 'TP1', label: '🎯 達第一停利 (賣一半)', cls: 'bg-amber-500/20 text-amber-200 border-amber-400/60 font-bold', urgent: true };
    } else if (hasQuote && ma10 > 0 && curPrice < ma10 && netPnl > 0) {
      status = { code: 'MA10', label: '⚠️ 跌破10MA (留意停利)', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/40 font-semibold', urgent: false };
    } else if (hasQuote && sl > 0 && curPrice <= sl * 1.02) {
      status = { code: 'NEAR_SL', label: '⚠️ 逼近停損線', cls: 'bg-rose-500/15 text-rose-300 border-rose-500/40', urgent: false };
    }

    return {
      curPrice: curPrice,
      isLive: isLive,
      hasQuote: hasQuote,
      dayPct: dayPct,
      shares: shares,
      totalCost: totalCost,
      grossValue: grossSell,
      netPnl: netPnl,
      retPct: retPct,
      sl: sl,
      tp1: tp1,
      ma10: ma10,
      status: status
    };
  }

  /**
   * 雲端同步：向 GAS V3 讀取真實持股
   */
  async function syncFromCloud(showMsg) {
    const gasUrl = getGasEndpoint();
    if (!gasUrl) {
      syncState = 'local';
      refreshAllUi();
      return;
    }

    syncState = 'syncing';
    if (!showForm) renderPaperHoldingsCard();

    try {
      const sep = gasUrl.indexOf('?') !== -1 ? '&' : '?';
      const res = await fetch(gasUrl + sep + 'action=holdings_get&t=' + Date.now());
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();

      if (!json || !json.ok || json.feature !== 'holdings' || !Array.isArray(json.items)) {
        syncState = 'local';
        if (!showForm) refreshAllUi();
        return;
      }

      lastSyncTs = Date.now();
      if (json.items.length === 0 && holdings.length > 0) {
        await pushToCloud(false);
        return;
      }

      holdings = json.items;
      saveLocal();
      syncState = 'synced';
      if (!showForm) refreshAllUi();
      fetchMissingHoldingQuotes(false, false);

      if (showMsg && typeof showToast === 'function') {
        showToast('☁️ 已同步雲端真實持股（共 ' + holdings.length + ' 檔）', 'success');
      }
    } catch (err) {
      syncState = 'local';
      if (!showForm) refreshAllUi();
      fetchMissingHoldingQuotes(false, false);
    }
  }

  /**
   * 雲端同步：將真實持股寫入 GAS V3
   */
  async function pushToCloud(showMsg) {
    const gasUrl = getGasEndpoint();
    if (!gasUrl) {
      syncState = 'local';
      if (!showForm) refreshAllUi();
      return false;
    }

    syncState = 'syncing';
    if (!showForm) renderPaperHoldingsCard();

    try {
      const sep = gasUrl.indexOf('?') !== -1 ? '&' : '?';
      const dataStr = JSON.stringify(holdings);
      const res = await fetch(gasUrl + sep + 'action=holdings_set&data=' + encodeURIComponent(dataStr) + '&t=' + Date.now());
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();

      if (json && json.ok && json.feature === 'holdings') {
        lastSyncTs = Date.now();
        syncState = 'synced';
        if (!showForm) refreshAllUi();
        if (showMsg && typeof showToast === 'function') {
          showToast('☁️ 真實持股已同步至雲端（手機、電腦與 13:10 尾盤推播皆生效）', 'success');
        }
        return true;
      }
      syncState = 'local';
      if (!showForm) refreshAllUi();
      return false;
    } catch (err) {
      syncState = 'local';
      if (!showForm) refreshAllUi();
      return false;
    }
  }

  /**
   * 渲染分頁 1（今日決策總覽）的真實持股快報條
   */
  function renderOverviewStrip() {
    const cloudStrip = document.getElementById('cloudQuickStrip');
    if (!cloudStrip || !cloudStrip.parentElement) return;

    let strip = document.getElementById('twRealHoldingsOverviewStrip');
    if (!holdings.length) {
      if (strip) strip.remove();
      return;
    }

    if (!strip) {
      strip = document.createElement('div');
      strip.id = 'twRealHoldingsOverviewStrip';
      strip.className = 'cursor-pointer glass-card rounded-2xl px-4 py-3 border-amber-500/40 bg-gradient-to-r from-amber-950/35 via-slate-900 to-slate-900 hover:border-amber-400/70 transition flex flex-wrap items-center justify-between gap-2 text-xs sm:text-sm';
      cloudStrip.parentElement.insertBefore(strip, cloudStrip);
    }

    let totCost = 0;
    let totPnl = 0;
    let slCnt = 0;
    let tpCnt = 0;
    holdings.forEach(function (h) {
      const ev = evaluateHolding(h);
      totCost += ev.totalCost;
      totPnl += ev.netPnl;
      if (ev.status.code === 'SL') slCnt++;
      if (ev.status.code === 'TP1') tpCnt++;
    });
    const totRet = totCost > 0 ? (totPnl / totCost) * 100 : 0;

    let alertBadge = '';
    if (slCnt > 0) {
      alertBadge += '<span class="px-2 py-0.5 text-[11px] font-bold rounded-full bg-rose-500/20 text-rose-200 border border-rose-500/55 animate-pulse">🚨 ' + slCnt + ' 檔觸停損</span>';
    }
    if (tpCnt > 0) {
      alertBadge += '<span class="px-2 py-0.5 text-[11px] font-bold rounded-full bg-amber-500/20 text-amber-200 border border-amber-400/55">🎯 ' + tpCnt + ' 檔達停利</span>';
    }

    strip.innerHTML =
      '<div class="flex flex-wrap items-center gap-2 sm:gap-3 tabular-nums">' +
        '<span class="font-extrabold text-amber-300">💼 我的真實持股 (' + holdings.length + '檔)</span>' +
        '<span class="text-white font-extrabold">預估淨損益 <span class="' + twColor(totPnl) + '">' + fmtMoney(totPnl) + ' (' + fmtSign(totRet, 2, '%') + ')</span></span>' +
        alertBadge +
      '</div>' +
      '<span class="text-xs font-semibold text-amber-300">管理我的真實庫存 →</span>';
  }

  /**
   * 渲染分頁 4（影子帳戶與驗證）最上方的「💼 我的真實持股雲端庫存」主面板
   */
  function renderPaperHoldingsCard() {
    const panel = document.getElementById('panel-paper');
    if (!panel) return;

    let card = document.getElementById('twRealHoldingsCard');
    if (!card) {
      card = document.createElement('div');
      card.id = 'twRealHoldingsCard';
      card.className = 'glass-card rounded-2xl p-4 sm:p-5 border-amber-500/40 bg-gradient-to-br from-slate-900 via-slate-900 to-amber-950/20 space-y-4';
      panel.insertBefore(card, panel.firstChild);
    }

    let totCost = 0;
    let totMktVal = 0;
    let totPnl = 0;
    let urgentCnt = 0;

    const evaluated = holdings.map(function (h) {
      const ev = evaluateHolding(h);
      totCost += ev.totalCost;
      totMktVal += ev.grossValue;
      totPnl += ev.netPnl;
      if (ev.status.urgent) urgentCnt++;
      return { h: h, ev: ev };
    });
    const totRet = totCost > 0 ? (totPnl / totCost) * 100 : 0;

    let syncBadge = '';
    if (syncState === 'synced') {
      syncBadge = '<span class="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">☁️ 手機電腦已同步</span>';
    } else if (syncState === 'syncing') {
      syncBadge = '<span class="text-[11px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/35 animate-pulse">☁️ 同步中...</span>';
    } else {
      syncBadge = '<span class="text-[11px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-400 border border-slate-700">💾 本機儲存（更新 GAS V3 可雲端同步）</span>';
    }

    const editObj = editingUid ? holdings.find(function (x) { return x.uid === editingUid; }) : null;
    const editEv = editObj ? evaluateHolding(editObj) : null;
    const editSlVal = editObj ? (posNum(editObj.stopLoss) || (editEv ? editEv.sl : 0)) : 0;
    const editTpVal = editObj ? (posNum(editObj.tp1) || (editEv ? editEv.tp1 : 0)) : 0;
    const formHtml = showForm ? (
      '<form id="twRealHoldingForm" class="bg-slate-950/95 border border-amber-500/40 rounded-xl p-3.5 space-y-3 text-xs">' +
        '<div class="flex items-center justify-between">' +
          '<span class="font-bold text-amber-300">' + (editObj ? '✏️ 編輯真實持股：' + escHtml(editObj.id + ' ' + editObj.name) : '➕ 新增一筆我的真實持股') + '</span>' +
          '<button type="button" data-rh-cancel-form="1" class="text-slate-400 hover:text-white text-sm">&times; 取消</button>' +
        '</div>' +
        '<div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5">' +
          '<div>' +
            '<label class="block text-slate-400 mb-1">股票／ETF 代號 *</label>' +
            '<input id="rhIdInput" type="text" required placeholder="如 2330, 00878, 00679B" value="' + escHtml(editObj ? editObj.id : '') + '" class="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-white font-mono focus:outline-none focus:border-amber-400" />' +
            '<div id="rhDetectHint" class="text-[10px] text-sky-300 mt-1 min-h-[14px]"></div>' +
          '</div>' +
          '<div>' +
            '<label class="block text-slate-400 mb-1">股名（輸入代號自動偵測）</label>' +
            '<input id="rhNameInput" type="text" placeholder="自動抓取官方股名" value="' + escHtml(editObj ? editObj.name : '') + '" class="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-amber-400" />' +
          '</div>' +
          '<div>' +
            '<label class="block text-slate-400 mb-1">持有股數 *（1張=1000股）</label>' +
            '<input id="rhSharesInput" type="number" required min="1" step="1" placeholder="例 1000 或 300" value="' + (editObj ? editObj.shares : 1000) + '" class="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-white tabular-nums focus:outline-none focus:border-amber-400" />' +
          '</div>' +
          '<div>' +
            '<label class="block text-slate-400 mb-1">我的買進均價 (元) *</label>' +
            '<input id="rhCostInput" type="number" required min="0.01" step="0.01" placeholder="例 22.85" value="' + (editObj ? editObj.avgCost : '') + '" class="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-white tabular-nums focus:outline-none focus:border-amber-400" />' +
          '</div>' +
          '<div>' +
            '<label class="block text-emerald-400 mb-1">絕對停損價 (元)</label>' +
            '<input id="rhSlInput" type="number" min="0" step="0.01" placeholder="輸入代號自動算停損" value="' + (editSlVal || '') + '" class="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-emerald-300 tabular-nums focus:outline-none focus:border-emerald-400" />' +
          '</div>' +
          '<div>' +
            '<label class="block text-amber-300 mb-1">第一停利價 (元)</label>' +
            '<input id="rhTpInput" type="number" min="0" step="0.01" placeholder="輸入代號自動算停利" value="' + (editTpVal || '') + '" class="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-amber-200 tabular-nums focus:outline-none focus:border-amber-400" />' +
          '</div>' +
          '<div>' +
            '<label class="block text-amber-300 mb-1">第一停利價 (元)</label>' +
            '<input id="rhTpInput" type="number" min="0" step="0.01" placeholder="選填，達標推播" value="' + (editObj && editObj.tp1 ? editObj.tp1 : '') + '" class="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-amber-200 tabular-nums focus:outline-none focus:border-amber-400" />' +
          '</div>' +
          '<div>' +
            '<label class="block text-slate-400 mb-1">買進日期</label>' +
            '<input id="rhDateInput" type="date" value="' + escHtml(editObj && editObj.buyDate ? editObj.buyDate : getTodayStr()) + '" class="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-white tabular-nums focus:outline-none focus:border-amber-400" />' +
          '</div>' +
          '<div>' +
            '<label class="block text-slate-400 mb-1">備註（選填）</label>' +
            '<input id="rhNoteInput" type="text" maxlength="40" placeholder="例：長期存股 / 半倉試單" value="' + escHtml(editObj ? editObj.note : '') + '" class="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-white focus:outline-none focus:border-amber-400" />' +
          '</div>' +
        '</div>' +
        '<div class="flex flex-wrap items-center justify-between gap-2 pt-1">' +
          '<span class="text-[11px] text-slate-400">💡 支援全台灣上市櫃與所有 ETF（含 00878、00679B 等），輸入代碼 0.5 秒自動抓中文股名與最新價。</span>' +
          '<button type="submit" class="px-4 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold transition">' + (editObj ? '💾 儲存修改並同步雲端' : '✅ 存入真實持股並同步雲端') + '</button>' +
        '</div>' +
      '</form>'
    ) : '';

    const kpiHtml =
      '<div class="grid grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs tabular-nums">' +
        '<div class="bg-slate-950/90 border border-slate-800 rounded-xl p-3">' +
          '<div class="text-[11px] text-slate-400">總投入成本（含手續費）</div>' +
          '<div class="text-base font-extrabold text-white mt-1">' + fmtMoney(totCost) + '</div>' +
        '</div>' +
        '<div class="bg-slate-950/90 border border-slate-800 rounded-xl p-3">' +
          '<div class="text-[11px] text-slate-400">目前估算總市值</div>' +
          '<div class="text-base font-extrabold text-sky-300 mt-1">' + fmtMoney(totMktVal) + '</div>' +
        '</div>' +
        '<div class="bg-slate-950/90 border border-slate-800 rounded-xl p-3">' +
          '<div class="text-[11px] text-slate-400">預估淨損益（含稅費）</div>' +
          '<div class="text-base font-extrabold mt-1 ' + twColor(totPnl) + '">' + fmtMoney(totPnl) + ' <span class="text-xs">(' + fmtSign(totRet, 2, '%') + ')</span></div>' +
        '</div>' +
        '<div class="bg-slate-950/90 border border-slate-800 rounded-xl p-3">' +
          '<div class="text-[11px] text-slate-400">真實持股檔數</div>' +
          '<div class="text-base font-extrabold text-amber-300 mt-1">' + holdings.length + ' 檔</div>' +
        '</div>' +
      '</div>';

    const rowsHtml = evaluated.length
      ? evaluated.map(function (item) {
          const h = item.h;
          const ev = item.ev;
          const isDelConfirm = pendingDeleteUid === h.uid;
          return (
            '<tr class="hover:bg-slate-800/40 transition">' +
              '<td class="py-2.5 px-3">' +
                '<button type="button" data-rh-open="' + escHtml(h.id) + '" class="text-left group">' +
                  '<div class="font-bold text-white group-hover:text-amber-300 transition">' + escHtml(h.id) + ' ' + escHtml(h.name) + '</div>' +
                  '<div class="text-[10px] text-slate-400">' + escHtml(h.buyDate || '--') + (h.note ? ' · ' + escHtml(h.note) : '') + '</div>' +
                '</button>' +
              '</td>' +
              '<td class="py-2.5 px-3 text-right tabular-nums text-slate-200">' +
                ev.shares.toLocaleString() + '股' +
                '<div class="text-[10px] text-slate-400">(' + (ev.shares / 1000).toFixed(ev.shares % 1000 === 0 ? 0 : 2) + '張)</div>' +
              '</td>' +
              '<td class="py-2.5 px-3 text-right tabular-nums">' +
                '<span class="text-slate-400">' + h.avgCost + '</span> → ' +
                (ev.hasQuote
                  ? ('<strong class="text-white">' + (ev.isLive ? '<span class="text-red-400 mr-0.5">●</span>' : '') + ev.curPrice + '</strong>' +
                    (ev.dayPct !== null ? '<div class="text-[10px] ' + twColor(ev.dayPct) + '">日 ' + fmtSign(ev.dayPct, 2, '%') + '</div>' : ''))
                  : '<span class="text-amber-400 text-[11px]">補抓現價中</span>') +
              '</td>' +
              '<td class="py-2.5 px-3 text-right tabular-nums text-xs">' +
                '<span class="text-emerald-400">' + (ev.sl || '-') + '</span> / ' +
                '<span class="text-amber-300">' + (ev.tp1 || '-') + '</span> / ' +
                '<span class="text-purple-300">' + (ev.ma10 || '-') + '</span>' +
              '</td>' +
              '<td class="py-2.5 px-3 text-right tabular-nums font-bold ' + twColor(ev.netPnl) + '">' +
                fmtMoney(ev.netPnl) + '<div class="text-[11px]">' + fmtSign(ev.retPct, 2, '%') + '</div>' +
              '</td>' +
              '<td class="py-2.5 px-3">' +
                '<span class="inline-block px-2 py-0.5 text-[11px] rounded-full border ' + ev.status.cls + '">' + escHtml(ev.status.label) + '</span>' +
              '</td>' +
              '<td class="py-2.5 px-3 text-right whitespace-nowrap">' +
                '<button type="button" data-rh-edit="' + escHtml(h.uid) + '" class="px-2 py-1 text-[11px] rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 mr-1">編輯</button>' +
                (isDelConfirm
                  ? '<button type="button" data-rh-del-confirm="' + escHtml(h.uid) + '" class="px-2 py-1 text-[11px] font-bold rounded-lg bg-rose-600 hover:bg-rose-500 text-white">確認已出清?</button>'
                  : '<button type="button" data-rh-del="' + escHtml(h.uid) + '" class="px-2 py-1 text-[11px] rounded-lg bg-slate-900 hover:bg-rose-950 text-slate-400 hover:text-rose-300 border border-slate-700">已賣出</button>') +
              '</td>' +
            '</tr>'
          );
        }).join('')
      : '<tr><td colspan="7" class="py-6 text-center text-xs text-slate-400">尚未登錄任何真實持股 — 點右上角「➕ 新增真實持股」，手機、電腦與 13:10 尾盤 Telegram 推播就能自動幫你盯住停損與停利！</td></tr>';

    card.innerHTML =
      '<div class="flex flex-wrap items-center justify-between gap-2">' +
        '<div class="flex flex-wrap items-center gap-2">' +
          '<h2 class="text-sm sm:text-base font-extrabold text-white">💼 我的真實持股雲端庫存（13:10 尾盤紀律監控連動）</h2>' +
          syncBadge +
          (urgentCnt > 0 ? '<span class="text-[11px] font-bold px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-200 border border-rose-500/55 animate-pulse">⚡ ' + urgentCnt + ' 檔觸發紀律條件</span>' : '') +
        '</div>' +
        '<div class="flex flex-wrap items-center gap-1.5 text-xs">' +
          '<button type="button" data-rh-add="1" class="px-3 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold transition">➕ 新增真實持股</button>' +
          '<button type="button" data-rh-sync="1" class="px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition">🔄 同步與更新現價</button>' +
          '<button type="button" data-rh-collapse="1" class="px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold transition">' +
            (isCollapsed ? '展開 ▾' : '收合 ▴') +
          '</button>' +
        '</div>' +
      '</div>' +
      (isCollapsed ? '' : (
        formHtml +
        kpiHtml +
        '<div class="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/65">' +
          '<table class="w-full text-left border-collapse">' +
            '<thead>' +
              '<tr class="bg-slate-950/90 border-b border-slate-800 text-[11px] text-slate-400">' +
                '<th class="py-2.5 px-3">股票 / 買進日</th>' +
                '<th class="py-2.5 px-3 text-right">股數 / 張數</th>' +
                '<th class="py-2.5 px-3 text-right">均價 → 現價</th>' +
                '<th class="py-2.5 px-3 text-right">停損 / TP1 / 10MA</th>' +
                '<th class="py-2.5 px-3 text-right">預估淨損益 / 報酬</th>' +
                '<th class="py-2.5 px-3">尾盤紀律燈號</th>' +
                '<th class="py-2.5 px-3 text-right">管理</th>' +
              '</tr>' +
            '</thead>' +
            '<tbody class="divide-y divide-slate-800/70 text-xs sm:text-sm">' + rowsHtml + '</tbody>' +
          '</table>' +
        '</div>'
      ));
  }

  /**
   * 僅在使用者未手動覆寫時自動填入欄位值（避免打亂使用者手輸內容）
   */
  function setAutoInputValue(inputEl, newVal, forCode) {
    if (!inputEl || newVal === '' || newVal === null || newVal === undefined) return;
    const prevAuto = inputEl.dataset.autoVal || '';
    const curVal = String(inputEl.value || '').trim();
    if (!curVal || curVal === prevAuto) {
      inputEl.value = String(newVal);
      inputEl.dataset.autoVal = String(newVal);
      inputEl.dataset.autoCode = forCode;
    }
  }

  /**
   * 輸入任意台股或 ETF 代碼時：三層自動偵測（戰情室名單 → 全台股名錄 → GAS / FinMind）
   */
  function autoFillStockFields(rawId) {
    const sid = String(rawId || '').trim().toUpperCase();
    const hintEl = document.getElementById('rhDetectHint');
    const nameInp = document.getElementById('rhNameInput');
    const costInp = document.getElementById('rhCostInput');
    const slInp = document.getElementById('rhSlInput');
    const tpInp = document.getElementById('rhTpInput');

    if (lookupTimer) {
      clearTimeout(lookupTimer);
      lookupTimer = null;
    }

    const s = (typeof stockMap !== 'undefined' && stockMap) ? stockMap[sid] : null;
    const localMeta = lookupCatalogLocal(sid);
    const cachedExt = externalQuotes[sid] || null;

    if (s) {
      const q = (typeof getDisplayQuote === 'function') ? getDisplayQuote(s) : { price: s.close };
      const px = q.price || s.close || '';
      setAutoInputValue(nameInp, s.name || '', sid);
      setAutoInputValue(costInp, px, sid);
      if (s.trade_plan) {
        setAutoInputValue(slInp, s.trade_plan.stop_loss || '', sid);
        setAutoInputValue(tpInp, s.trade_plan.take_profit_1 || '', sid);
      }
      if (hintEl) hintEl.textContent = '✅ 已偵測：' + sid + ' ' + (s.name || '') + (px ? '｜最新價 ' + px : '');
      return;
    }

    if (localMeta && localMeta.name) {
      setAutoInputValue(nameInp, localMeta.name, sid);
    }

    const hasCompleteExt = cachedExt && posNum(cachedExt.price) > 0 && posNum(cachedExt.ma10) > 0 &&
      posNum(cachedExt.stopLoss) > 0 && posNum(cachedExt.tp1) > 0 &&
      (Date.now() - (cachedExt.levelsTs || 0) < 6 * 60 * 60 * 1000);

    if (hasCompleteExt) {
      const displayName = cachedExt.name || (localMeta && localMeta.name) || '';
      if (displayName) setAutoInputValue(nameInp, displayName, sid);
      setAutoInputValue(costInp, cachedExt.price, sid);
      setAutoInputValue(slInp, cachedExt.stopLoss, sid);
      setAutoInputValue(tpInp, cachedExt.tp1, sid);
      if (hintEl) {
        hintEl.textContent = '✅ 已偵測：' + sid + ' ' + displayName +
          '｜價 ' + cachedExt.price + '｜10MA ' + cachedExt.ma10 + '｜損 ' + cachedExt.stopLoss + '｜利 ' + cachedExt.tp1;
      }
      return;
    }

    if (hintEl) {
      hintEl.textContent = '⏳ 正在查詢 ' + sid + (localMeta && localMeta.name ? ' (' + localMeta.name + ')' : '') + ' 現價、10MA 與停損停利...';
    }

    const mySeq = ++lookupSeq;
    lookupTimer = setTimeout(async function () {
      const resMap = await fetchExternalQuotes([sid], false);
      if (mySeq !== lookupSeq) return;

      const curInput = document.getElementById('rhIdInput');
      if (!curInput || String(curInput.value || '').trim().toUpperCase() !== sid) return;

      const info = resMap[sid] || externalQuotes[sid] || null;
      const latestHint = document.getElementById('rhDetectHint');
      const nInp = document.getElementById('rhNameInput');
      const cInp = document.getElementById('rhCostInput');
      const sInp = document.getElementById('rhSlInput');
      const tInp = document.getElementById('rhTpInput');

      if (info && (info.name || info.price > 0)) {
        const finalName = info.name || (localMeta && localMeta.name) || '';
        if (finalName) setAutoInputValue(nInp, finalName, sid);
        if (posNum(info.price) > 0) setAutoInputValue(cInp, info.price, sid);
        if (posNum(info.stopLoss) > 0) setAutoInputValue(sInp, info.stopLoss, sid);
        if (posNum(info.tp1) > 0) setAutoInputValue(tInp, info.tp1, sid);
        if (latestHint) {
          latestHint.textContent = '✅ 已抓到：' + sid + ' ' + finalName +
            (posNum(info.price) > 0 ? '｜價 ' + info.price : '') +
            (posNum(info.ma10) > 0 ? '｜10MA ' + info.ma10 : '') +
            (posNum(info.stopLoss) > 0 ? '｜損 ' + info.stopLoss : '') +
            (posNum(info.tp1) > 0 ? '｜利 ' + info.tp1 : '');
        }
      } else if (latestHint) {
        latestHint.textContent = (localMeta && localMeta.name)
          ? ('⚠️ 已帶出股名 ' + localMeta.name + '，暫無歷史報價（存檔後會自動重試補抓）')
          : '⚠️ 查無此代號報價，請確認代碼是否正確或手動填寫';
      }
    }, 350);
  }

  /**
   * 在分頁 3（單股買賣指令卡）頂部加上「💼 記為真實持股」快捷按鈕
   */
  function enhanceCommandCardButton() {
    const sid = (typeof selectedStockId !== 'undefined' && selectedStockId) ? selectedStockId : '';
    if (!sid) return;
    const buyBtn = document.querySelector('#panel-command button[onclick*="openQuickBuyModal"]');
    if (!buyBtn || !buyBtn.parentElement) return;

    let btn = document.getElementById('twCmdAddRealHoldingBtn');
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'twCmdAddRealHoldingBtn';
      btn.type = 'button';
      btn.className = 'px-3.5 py-1.5 text-xs font-bold rounded-xl bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 border border-amber-400/55 transition';
      buyBtn.parentElement.appendChild(btn);
    }
    btn.setAttribute('data-rh-quick-log', sid);
    const held = holdings.some(function (h) { return h.id === sid; });
    btn.textContent = held ? '💼 已在真實庫存（加碼）' : '💼 記為真實持股';
  }

  function openQuickLogFromCommand(sid) {
    editingUid = null;
    showForm = true;
    isCollapsed = false;
    if (typeof switchTab === 'function') switchTab('paper');
    renderPaperHoldingsCard();

    const idInp = document.getElementById('rhIdInput');
    if (idInp) idInp.value = sid;
    autoFillStockFields(sid);

    const card = document.getElementById('twRealHoldingsCard');
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function handleFormSubmit(e) {
    e.preventDefault();
    const id = String((document.getElementById('rhIdInput') || {}).value || '').trim().toUpperCase();
    if (!STOCK_ID_RE.test(id)) {
      if (typeof showToast === 'function') {
        showToast('請輸入正確的台股或 ETF 代號（如 2330、00878、00679B）', 'warn');
      }
      return;
    }

    const s = (typeof stockMap !== 'undefined' && stockMap) ? stockMap[id] : null;
    const localMeta = lookupCatalogLocal(id);
    const ext = externalQuotes[id] || null;
    const name = String((document.getElementById('rhNameInput') || {}).value || '').trim() ||
      (s ? s.name : '') ||
      (ext && ext.name ? ext.name : '') ||
      (localMeta && localMeta.name ? localMeta.name : '') ||
      ('台股 ' + id);

    const shares = Math.max(1, Math.round(safeNum((document.getElementById('rhSharesInput') || {}).value, 1000)));
    const avgCost = safeNum((document.getElementById('rhCostInput') || {}).value, 0);
    if (avgCost <= 0) {
      if (typeof showToast === 'function') showToast('請輸入正確的買進均價！', 'warn');
      return;
    }

    const stopLoss = posNum((document.getElementById('rhSlInput') || {}).value, posNum(s && s.trade_plan ? s.trade_plan.stop_loss : 0, posNum(ext && ext.stopLoss, 0)));
    const tp1 = posNum((document.getElementById('rhTpInput') || {}).value, posNum(s && s.trade_plan ? s.trade_plan.take_profit_1 : 0, posNum(ext && ext.tp1, 0)));
    const buyDate = String((document.getElementById('rhDateInput') || {}).value || getTodayStr()).slice(0, 10);
    const note = String((document.getElementById('rhNoteInput') || {}).value || '').trim().slice(0, 40);
    const market = (s && s.market_type === 'otc')
      ? 'otc'
      : ((localMeta && localMeta.market === 'otc') ? 'otc' : 'tse');

    if (editingUid) {
      const target = holdings.find(function (x) { return x.uid === editingUid; });
      if (target) {
        target.id = id;
        target.name = name;
        target.market = market;
        target.shares = shares;
        target.avgCost = avgCost;
        target.stopLoss = stopLoss;
        target.tp1 = tp1;
        target.buyDate = buyDate;
        target.note = note;
      }
    } else {
      holdings.unshift({
        uid: 'rh_' + Date.now() + '_' + Math.random().toString(36).slice(2, 5),
        id: id,
        name: name,
        market: market,
        shares: shares,
        avgCost: avgCost,
        stopLoss: stopLoss,
        tp1: tp1,
        buyDate: buyDate,
        note: note
      });
    }

    showForm = false;
    editingUid = null;
    pendingDeleteUid = null;
    saveLocal();
    refreshAllUi();
    pushToCloud(true);
    fetchMissingHoldingQuotes(true, false);
  }

  function refreshAllUi() {
    renderOverviewStrip();
    renderPaperHoldingsCard();
    enhanceCommandCardButton();
  }

  function bindEvents() {
    document.addEventListener('click', function (e) {
      if (e.target.closest('#twRealHoldingsOverviewStrip')) {
        if (typeof switchTab === 'function') switchTab('paper');
        return;
      }

      if (e.target.closest('[data-rh-add]')) {
        editingUid = null;
        showForm = !showForm;
        isCollapsed = false;
        renderPaperHoldingsCard();
        if (showForm) {
          const inp = document.getElementById('rhIdInput');
          if (inp) inp.focus();
        }
        return;
      }

      if (e.target.closest('[data-rh-cancel-form]')) {
        showForm = false;
        editingUid = null;
        renderPaperHoldingsCard();
        return;
      }

      if (e.target.closest('[data-rh-collapse]')) {
        isCollapsed = !isCollapsed;
        try { localStorage.setItem(COLLAPSE_KEY, isCollapsed ? '1' : '0'); } catch (err) {}
        renderPaperHoldingsCard();
        return;
      }

      if (e.target.closest('[data-rh-sync]')) {
        syncFromCloud(true);
        fetchMissingHoldingQuotes(true, true);
        return;
      }

      const editBtn = e.target.closest('[data-rh-edit]');
      if (editBtn) {
        editingUid = editBtn.getAttribute('data-rh-edit');
        showForm = true;
        isCollapsed = false;
        pendingDeleteUid = null;
        renderPaperHoldingsCard();
        return;
      }

      const delBtn = e.target.closest('[data-rh-del]');
      if (delBtn) {
        pendingDeleteUid = delBtn.getAttribute('data-rh-del');
        renderPaperHoldingsCard();
        return;
      }

      const delConfirm = e.target.closest('[data-rh-del-confirm]');
      if (delConfirm) {
        const uid = delConfirm.getAttribute('data-rh-del-confirm');
        const removed = holdings.find(function (x) { return x.uid === uid; });
        holdings = holdings.filter(function (x) { return x.uid !== uid; });
        pendingDeleteUid = null;
        saveLocal();
        refreshAllUi();
        if (removed && typeof showToast === 'function') {
          showToast('已從真實持股庫存移除 <strong>' + escHtml(removed.id + ' ' + removed.name) + '</strong>', 'info');
        }
        pushToCloud(false);
        return;
      }

      const openBtn = e.target.closest('[data-rh-open]');
      if (openBtn) {
        const sid = openBtn.getAttribute('data-rh-open');
        if (typeof stockMap !== 'undefined' && stockMap && stockMap[sid] && typeof openCommandCard === 'function') {
          openCommandCard(sid);
        } else {
          const inp = document.getElementById('universalSearchInput');
          if (inp && typeof window.handleUniversalSearch === 'function') {
            inp.value = sid;
            window.handleUniversalSearch();
          }
        }
        return;
      }

      const quickLogBtn = e.target.closest('[data-rh-quick-log]');
      if (quickLogBtn) {
        openQuickLogFromCommand(quickLogBtn.getAttribute('data-rh-quick-log'));
      }
    });

    document.addEventListener('submit', function (e) {
      if (e.target && e.target.id === 'twRealHoldingForm') {
        handleFormSubmit(e);
      }
    });

    document.addEventListener('input', function (e) {
      if (e.target && e.target.id === 'rhIdInput') {
        const val = String(e.target.value || '').trim().toUpperCase();
        if (STOCK_ID_RE.test(val)) {
          autoFillStockFields(val);
        } else {
          if (lookupTimer) { clearTimeout(lookupTimer); lookupTimer = null; }
          const hint = document.getElementById('rhDetectHint');
          if (hint) hint.textContent = '';
        }
      }
    });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && (Date.now() - lastSyncTs > 25000)) {
        syncFromCloud(false);
      }
    });
  }

  function hookCore() {
    if (typeof window.renderOverviewTab === 'function') {
      const origOv = window.renderOverviewTab;
      window.renderOverviewTab = function () {
        origOv.apply(this, arguments);
        renderOverviewStrip();
      };
    }
    if (typeof window.renderPaperTab === 'function') {
      const origPaper = window.renderPaperTab;
      window.renderPaperTab = function () {
        origPaper.apply(this, arguments);
        if (!showForm) renderPaperHoldingsCard();
      };
    }
    if (typeof window.renderCommandTab === 'function') {
      const origCmd = window.renderCommandTab;
      window.renderCommandTab = function () {
        origCmd.apply(this, arguments);
        enhanceCommandCardButton();
      };
    }
    if (typeof window.fetchLiveQuotes === 'function') {
      const origLive = window.fetchLiveQuotes;
      window.fetchLiveQuotes = async function () {
        const res = await origLive.apply(this, arguments);
        fetchMissingHoldingQuotes(true, false);
        return res;
      };
    }
  }

  window.TWRealHoldings = {
    getItems: function () { return holdings.slice(); },
    syncNow: function () {
      fetchMissingHoldingQuotes(true, false);
      return syncFromCloud(true);
    },
    refreshQuotes: function () { return fetchMissingHoldingQuotes(true, true); }
  };

  hookCore();
  bindEvents();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      refreshAllUi();
      setTimeout(function () {
        syncFromCloud(false);
        fetchMissingHoldingQuotes(false, false);
      }, 800);
    });
  } else {
    refreshAllUi();
    syncFromCloud(false);
    fetchMissingHoldingQuotes(false, false);
  }
})();
