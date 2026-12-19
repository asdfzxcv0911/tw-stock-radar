/**
 * ============================================================================
 * 台股 AI 紀律決策戰情室 — 「以損定量」部位計算機外掛 (position_sizer.js)
 * ----------------------------------------------------------------------------
 * 功能說明：
 * 1. 零侵入式設計：完全不動原本 index.html 與其他外掛，自動掛載於「分頁 3：
 *    單股買賣指令卡」的核心買賣指令大卡 (#cmdHeroCard) 正下方。
 * 2. 專業量化「以損定量」公式：
 *    先鎖定「單筆最大可承受虧損金額（總本金 × 風險%）」，再結合該股的預計
 *    買進價、絕對停損價與台股真實稅費，反推最精準的「建議買進股數／張數」。
 * 3. 三重資金保護護欄：
 *    - 單筆最大虧損保護（杜絕一筆大賠吃掉前面五筆小賺）
 *    - 單檔資金比例上限保護（預設 25%，避免重押單一低波動股）
 *    - 大盤紅綠燈持股上限連動（大盤轉弱時自動提醒並收緊部位）
 * 4. 支援整張／零股切換、一鍵套用「買進區間中值 / 目前現價 / 自訂買價」，
 *    並自動產生「先試單 50% ＋ 確認後加碼 50%」分批執行劇本。
 * ============================================================================
 */
(function () {
  'use strict';

  const STORAGE_KEY = 'tw_quant_pos_sizer_v1';
  const COLLAPSE_KEY = 'tw_quant_pos_sizer_collapsed_v1';

  let state = {
    totalCapital: 300000,   // 投資總本金（元）
    riskPct: 1.5,           // 單筆最大可承受虧損比例（%）
    maxSinglePct: 25,       // 單檔最大資金佔比上限（%）
    allowOddLot: true,      // 是否允許買盤中零股
    respectMarketCap: true, // 是否連動大盤紅綠燈建議上限
    entryMode: 'mid',       // 'mid' (買進區間中值) | 'live' (目前現價) | 'custom' (自訂買價)
    customEntryPrice: ''
  };

  let isCollapsed = false;
  let lastBoundStockId = '';

  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed && typeof parsed === 'object') {
        state = Object.assign({}, state, parsed);
      }
    }
    isCollapsed = localStorage.getItem(COLLAPSE_KEY) === '1';
  } catch (e) {}

  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        totalCapital: state.totalCapital,
        riskPct: state.riskPct,
        maxSinglePct: state.maxSinglePct,
        allowOddLot: state.allowOddLot,
        respectMarketCap: state.respectMarketCap,
        entryMode: state.entryMode
      }));
    } catch (e) {}
  }

  function safeNum(v, fb) {
    const n = Number(v);
    return Number.isFinite(n) ? n : (fb || 0);
  }

  function fmtMoney(v) {
    const n = Math.round(safeNum(v, 0));
    return (n < 0 ? '-NT$' : 'NT$') + Math.abs(n).toLocaleString('zh-TW');
  }

  function fmtSharesText(shares) {
    const sh = Math.max(0, Math.floor(safeNum(shares, 0)));
    if (sh === 0) return '0 股';
    const lots = Math.floor(sh / 1000);
    const rem = sh % 1000;
    if (lots > 0 && rem > 0) return lots + ' 張 ' + rem + ' 股（共 ' + sh.toLocaleString() + ' 股）';
    if (lots > 0) return lots + ' 張（' + sh.toLocaleString() + ' 股）';
    return rem.toLocaleString() + ' 股（零股）';
  }

  function getFeeDiscount() {
    try {
      if (typeof cfg !== 'undefined' && cfg && Number(cfg.feeDiscount) > 0) {
        return Number(cfg.feeDiscount);
      }
    } catch (e) {}
    return 0.28;
  }

  function calcBrokerFee(amount, shares) {
    if (amount <= 0 || shares <= 0) return 0;
    const raw = Math.floor(amount * 0.001425 * getFeeDiscount());
    // 盤中零股普遍享有 1 元低消，整張以標準 20 元低消估算
    const minFee = shares < 1000 ? 1 : 20;
    return Math.max(minFee, raw);
  }

  function calcSecTax(amount, stockId) {
    if (amount <= 0) return 0;
    const rate = String(stockId || '').indexOf('00') === 0 ? 0.001 : 0.003;
    return Math.floor(amount * rate);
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

  function getMarketCapPct() {
    try {
      if (typeof marketData !== 'undefined' && marketData && marketData.market && marketData.market.position_cap) {
        return safeNum(marketData.market.position_cap, 80);
      }
    } catch (e) {}
    return 80;
  }

  function getMarketLight() {
    try {
      if (typeof marketData !== 'undefined' && marketData && marketData.market && marketData.market.light) {
        return String(marketData.market.light);
      }
    } catch (e) {}
    return 'YELLOW';
  }

  function getResolvedEntryPrice(stock) {
    const tp = stock.trade_plan || {};
    const q = (typeof getDisplayQuote === 'function')
      ? getDisplayQuote(stock)
      : { price: safeNum(stock.close, 0) };
    const midPrice = (safeNum(tp.entry_low) > 0 && safeNum(tp.entry_high) > 0)
      ? Number(((safeNum(tp.entry_low) + safeNum(tp.entry_high)) / 2).toFixed(2))
      : safeNum(q.price, safeNum(stock.close));

    if (state.entryMode === 'live') return safeNum(q.price, midPrice);
    if (state.entryMode === 'custom') {
      const custom = parseFloat(state.customEntryPrice);
      if (Number.isFinite(custom) && custom > 0) return custom;
    }
    return midPrice;
  }

  /**
   * 掛載計算機卡片容器於 #cmdHeroCard 正下方（只建立一次外框，避免打字時失焦）
   */
  function ensureCardShell() {
    const hero = document.getElementById('cmdHeroCard');
    if (!hero || !hero.parentElement) return null;

    let card = document.getElementById('twPositionSizerCard');
    if (!card) {
      card = document.createElement('div');
      card.id = 'twPositionSizerCard';
      card.className = 'glass-card rounded-2xl p-4 sm:p-5 border-amber-500/35 bg-gradient-to-br from-slate-900 via-slate-900 to-amber-950/20 space-y-4';
      hero.parentElement.insertBefore(card, hero.nextSibling);
      buildShellHtml(card);
    }
    return card;
  }

  function buildShellHtml(card) {
    card.innerHTML =
      '<div class="flex flex-wrap items-center justify-between gap-2">' +
        '<div class="flex flex-wrap items-center gap-2">' +
          '<h3 class="text-sm sm:text-base font-extrabold text-white">💰 以損定量・部位計算機（這檔到底該買幾股？）</h3>' +
          '<span id="psStockTag" class="text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/35">--</span>' +
        '</div>' +
        '<button type="button" id="psCollapseBtn" class="px-2.5 py-1 text-xs font-semibold rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition">' +
          (isCollapsed ? '展開計算機 ▾' : '收合 ▴') +
        '</button>' +
      '</div>' +

      '<div id="psBodyWrap" class="' + (isCollapsed ? 'hidden ' : '') + 'space-y-4">' +
        // 參數輸入區
        '<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">' +
          // 1. 投資總本金
          '<div class="bg-slate-950/85 border border-slate-800 rounded-xl p-3 space-y-2">' +
            '<div class="flex items-center justify-between">' +
              '<label for="psCapitalInput" class="text-slate-300 font-semibold">投資總本金 (NT$)</label>' +
              '<span class="text-[10px] text-slate-500">自動記憶</span>' +
            '</div>' +
            '<input id="psCapitalInput" type="number" step="50000" min="10000" value="' + state.totalCapital + '" class="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-white font-bold tabular-nums focus:outline-none focus:border-amber-400" />' +
            '<div class="flex flex-wrap gap-1">' +
              '<button type="button" data-ps-cap="100000" class="px-2 py-0.5 text-[10px] rounded bg-slate-800 hover:bg-slate-700 text-slate-300">10萬</button>' +
              '<button type="button" data-ps-cap="300000" class="px-2 py-0.5 text-[10px] rounded bg-slate-800 hover:bg-slate-700 text-slate-300">30萬</button>' +
              '<button type="button" data-ps-cap="500000" class="px-2 py-0.5 text-[10px] rounded bg-slate-800 hover:bg-slate-700 text-slate-300">50萬</button>' +
              '<button type="button" data-ps-cap="1000000" class="px-2 py-0.5 text-[10px] rounded bg-slate-800 hover:bg-slate-700 text-slate-300">100萬</button>' +
            '</div>' +
          '</div>' +

          // 2. 單筆最大可承受風險 (%)
          '<div class="bg-slate-950/85 border border-slate-800 rounded-xl p-3 space-y-2">' +
            '<div class="flex items-center justify-between">' +
              '<label for="psRiskInput" class="text-slate-300 font-semibold">單筆最多願賠 (%)</label>' +
              '<span id="psRiskAmtHint" class="text-[10px] text-emerald-400 font-bold tabular-nums">--</span>' +
            '</div>' +
            '<input id="psRiskInput" type="number" step="0.1" min="0.2" max="5" value="' + state.riskPct + '" class="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-white font-bold tabular-nums focus:outline-none focus:border-amber-400" />' +
            '<div class="flex flex-wrap gap-1">' +
              '<button type="button" data-ps-risk="1" class="px-2 py-0.5 text-[10px] rounded bg-slate-800 hover:bg-slate-700 text-slate-300">1% 保守</button>' +
              '<button type="button" data-ps-risk="1.5" class="px-2 py-0.5 text-[10px] rounded bg-slate-800 hover:bg-slate-700 text-slate-300">1.5% 標準</button>' +
              '<button type="button" data-ps-risk="2" class="px-2 py-0.5 text-[10px] rounded bg-slate-800 hover:bg-slate-700 text-slate-300">2% 積極</button>' +
            '</div>' +
          '</div>' +

          // 3. 預計買進價基準
          '<div class="bg-slate-950/85 border border-slate-800 rounded-xl p-3 space-y-2">' +
            '<div class="flex items-center justify-between">' +
              '<span class="text-slate-300 font-semibold">預計買進價</span>' +
              '<div class="flex gap-1">' +
                '<button type="button" data-ps-emode="mid" class="ps-emode-btn px-1.5 py-0.5 text-[10px] rounded">買區中值</button>' +
                '<button type="button" data-ps-emode="live" class="ps-emode-btn px-1.5 py-0.5 text-[10px] rounded">現價</button>' +
                '<button type="button" data-ps-emode="custom" class="ps-emode-btn px-1.5 py-0.5 text-[10px] rounded">自訂</button>' +
              '</div>' +
            '</div>' +
            '<input id="psEntryPriceInput" type="number" step="0.1" min="0" class="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-sky-300 font-bold tabular-nums focus:outline-none focus:border-sky-400" />' +
            '<div id="psStopLossHint" class="text-[10px] text-slate-400 tabular-nums">對應絕對停損價：--</div>' +
          '</div>' +

          // 4. 風控護欄選項
          '<div class="bg-slate-950/85 border border-slate-800 rounded-xl p-3 space-y-2">' +
            '<div class="flex items-center justify-between">' +
              '<label for="psMaxSingleInput" class="text-slate-300 font-semibold">單檔資金上限 (%)</label>' +
              '<span id="psMktCapHint" class="text-[10px] text-amber-300 tabular-nums">--</span>' +
            '</div>' +
            '<input id="psMaxSingleInput" type="number" step="5" min="5" max="100" value="' + state.maxSinglePct + '" class="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-700 rounded-lg text-white font-bold tabular-nums focus:outline-none focus:border-amber-400" />' +
            '<div class="flex items-center justify-between gap-2 pt-0.5 text-[11px] text-slate-300">' +
              '<label class="flex items-center gap-1 cursor-pointer"><input id="psOddLotChk" type="checkbox" ' + (state.allowOddLot ? 'checked' : '') + ' class="accent-amber-400" /><span>允許零股</span></label>' +
              '<label class="flex items-center gap-1 cursor-pointer"><input id="psMktCapChk" type="checkbox" ' + (state.respectMarketCap ? 'checked' : '') + ' class="accent-emerald-400" /><span>守大盤上限</span></label>' +
            '</div>' +
          '</div>' +
        '</div>' +

        // 精算結果輸出區（每次輸入只刷新此區，完全不干擾輸入框游標）
        '<div id="psResultBox" class="space-y-3"></div>' +
      '</div>';
  }

  function updateEntryModeButtons() {
    const btns = document.querySelectorAll('.ps-emode-btn');
    btns.forEach(function (btn) {
      const m = btn.getAttribute('data-ps-emode');
      if (m === state.entryMode) {
        btn.className = 'ps-emode-btn px-1.5 py-0.5 text-[10px] rounded font-bold bg-sky-600 text-white';
      } else {
        btn.className = 'ps-emode-btn px-1.5 py-0.5 text-[10px] rounded bg-slate-800 text-slate-400 hover:text-white';
      }
    });
  }

  /**
   * 執行「以損定量」精算並更新結果區塊
   */
  function updateCalculationOutput(syncEntryInput) {
    const stock = getActiveStock();
    const resBox = document.getElementById('psResultBox');
    if (!stock || !resBox) return;

    const tp = stock.trade_plan || {};
    const stopLoss = safeNum(tp.stop_loss, 0);
    const tp1 = safeNum(tp.take_profit_1, 0);
    const sigCode = tp.signal_code || 'WAIT';

    // 更新標籤與輸入框狀態
    const tagEl = document.getElementById('psStockTag');
    if (tagEl) tagEl.textContent = stock.id + ' ' + stock.name;

    const capital = Math.max(10000, safeNum(state.totalCapital, 300000));
    const riskPct = Math.min(10, Math.max(0.1, safeNum(state.riskPct, 1.5)));
    const maxSinglePct = Math.min(100, Math.max(5, safeNum(state.maxSinglePct, 25)));
    const maxRiskBudget = capital * (riskPct / 100);

    const riskHint = document.getElementById('psRiskAmtHint');
    if (riskHint) riskHint.textContent = '最多賠 ' + fmtMoney(maxRiskBudget);

    const mktCapPct = getMarketCapPct();
    const mktCapHint = document.getElementById('psMktCapHint');
    if (mktCapHint) mktCapHint.textContent = '大盤上限 ' + mktCapPct + '%';

    const entryPrice = getResolvedEntryPrice(stock);
    const entryInput = document.getElementById('psEntryPriceInput');
    if (entryInput && syncEntryInput) {
      entryInput.value = entryPrice > 0 ? entryPrice : '';
    }
    updateEntryModeButtons();

    const slHint = document.getElementById('psStopLossHint');
    if (slHint) {
      const distPct = entryPrice > 0 ? (((stopLoss - entryPrice) / entryPrice) * 100).toFixed(1) : '0.0';
      slHint.textContent = '絕對停損價 ' + stopLoss + ' 元（距離 ' + distPct + '%）';
    }

    // 訊號狀態警示條（防止拿計算機硬買紅燈避開股）
    let sigWarningHtml = '';
    if (sigCode === 'AVOID') {
      sigWarningHtml =
        '<div class="rounded-xl px-3.5 py-2.5 bg-rose-950/55 border border-rose-500/50 text-xs text-rose-200 leading-relaxed">' +
          '🚨 <strong>紀律紅燈警告：</strong>此檔目前評定為 <strong>🔴 賣出／避開</strong>，下方部位計算僅供學習參考，<strong>請嚴守空手不進場！</strong>' +
        '</div>';
    } else if (sigCode === 'HOLD') {
      sigWarningHtml =
        '<div class="rounded-xl px-3.5 py-2.5 bg-sky-950/50 border border-sky-500/45 text-xs text-sky-200 leading-relaxed">' +
          'ℹ️ <strong>防追高提醒：</strong>此檔目前為 <strong>🔵 持股續抱（短線乖離偏大）</strong>，空手者建議改點「買區中值」等拉回再照算出的股數分批買進。' +
        '</div>';
    } else if (sigCode === 'WAIT') {
      sigWarningHtml =
        '<div class="rounded-xl px-3.5 py-2.5 bg-amber-950/40 border border-amber-500/40 text-xs text-amber-200 leading-relaxed">' +
          '🟡 <strong>埋伏規劃中：</strong>此檔目前為 <strong>掛單埋伏</strong>，請先看好下方建議股數，等股價回到買進區間或帶量突破再執行。' +
        '</div>';
    }

    // 防呆：預計買進價不可低於或等於停損價
    if (!entryPrice || !stopLoss || entryPrice <= stopLoss) {
      resBox.innerHTML =
        sigWarningHtml +
        '<div class="rounded-xl p-4 bg-slate-950 border border-amber-500/40 text-xs sm:text-sm text-amber-200">' +
          '⚠️ 預計買進價（' + entryPrice + ' 元）低於或等於絕對停損價（' + stopLoss + ' 元），無法計算合理停損距離，請調整買進價或先觀望。' +
        '</div>';
      return;
    }

    // 核心以損定量精算（計入真實手續費與證交稅）
    const feeRate = 0.001425 * getFeeDiscount();
    const taxRate = String(stock.id || '').indexOf('00') === 0 ? 0.001 : 0.003;
    const perShareCost = entryPrice * (1 + feeRate);
    const perShareSlNet = stopLoss * (1 - feeRate - taxRate);
    const riskPerShare = Math.max(0.01, perShareCost - perShareSlNet);

    // 1. 依停損風險反推最大股數
    const sharesByRisk = Math.floor(maxRiskBudget / riskPerShare);

    // 2. 依單檔資金上限 & 大盤水位上限計算最大股數
    const effectiveCapPct = state.respectMarketCap ? Math.min(maxSinglePct, mktCapPct) : maxSinglePct;
    const maxPosBudget = capital * (effectiveCapPct / 100);
    const sharesByCap = Math.floor(maxPosBudget / perShareCost);

    let rawShares = Math.min(sharesByRisk, sharesByCap);
    let cappedReason = '';
    if (sharesByCap < sharesByRisk) {
      if (state.respectMarketCap && mktCapPct < maxSinglePct) {
        cappedReason = '大盤目前建議持股上限為 ' + mktCapPct + '%（' + (getMarketLight() === 'RED' ? '🔴 空頭警戒' : '🟡 震盪水位') + '），系統已自動幫你把這筆部位縮在 ' + mktCapPct + '% 以內保護本金！';
      } else {
        cappedReason = '停損距離很近，但為避免單押過重，已自動受限於「單檔上限 ' + maxSinglePct + '%」。';
      }
    }

    let finalShares = state.allowOddLot ? rawShares : (Math.floor(rawShares / 1000) * 1000);
    // 盤中零股最小單位 1 股，整張最小單位 1000 股
    finalShares = Math.max(0, finalShares);

    // 若關閉零股導致 0 張，給予友善提醒
    let oddLotHintHtml = '';
    if (!state.allowOddLot && finalShares === 0 && rawShares > 0) {
      const oneLotLoss = Math.round(1000 * riskPerShare);
      oddLotHintHtml =
        '<div class="rounded-xl px-3.5 py-2.5 bg-amber-950/50 border border-amber-500/45 text-xs text-amber-200 leading-relaxed">' +
          '⚠️ <strong>買 1 整張會超標！</strong>此檔買 1 張（1,000股）若觸發停損會賠約 <strong>' + fmtMoney(oneLotLoss) + '</strong>，已超過你設定的單筆上限 ' + fmtMoney(maxRiskBudget) + '。<br>' +
          '👉 <strong>建議解法：</strong>勾選右上角「<strong>允許零股</strong>」（可買 ' + rawShares.toLocaleString() + ' 股），或改挑選股價較低的強勢標的。' +
        '</div>';
    }

    // 計算實際花費、看錯實際虧損、看對達第一停利實際獲利
    const grossBuy = finalShares * entryPrice;
    const buyFee = calcBrokerFee(grossBuy, finalShares);
    const totalOutlay = grossBuy + buyFee;
    const posPct = capital > 0 ? (totalOutlay / capital) * 100 : 0;

    const grossSl = finalShares * stopLoss;
    const slNetProceeds = grossSl - calcBrokerFee(grossSl, finalShares) - calcSecTax(grossSl, stock.id);
    const actualLoss = finalShares > 0 ? (slNetProceeds - totalOutlay) : 0;
    const actualLossPctOfCap = capital > 0 ? (Math.abs(actualLoss) / capital) * 100 : 0;

    const grossTp1 = finalShares * tp1;
    const tp1NetProceeds = grossTp1 - calcBrokerFee(grossTp1, finalShares) - calcSecTax(grossTp1, stock.id);
    const actualWinTp1 = finalShares > 0 ? (tp1NetProceeds - totalOutlay) : 0;
    const realRR = actualLoss < 0 ? (actualWinTp1 / Math.abs(actualLoss)) : 0;

    // 分批進場劇本（先試單 50% ＋ 確認站穩加碼 50%）
    const batch1 = state.allowOddLot
      ? Math.floor(finalShares * 0.5)
      : (Math.floor((finalShares / 1000) / 2) * 1000 || finalShares);
    const batch2 = Math.max(0, finalShares - batch1);

    resBox.innerHTML =
      sigWarningHtml +
      oddLotHintHtml +
      '<div class="grid grid-cols-2 lg:grid-cols-4 gap-2.5 tabular-nums">' +
        // 卡片 1：建議買進股數
        '<div class="bg-slate-950 border border-amber-500/50 rounded-xl p-3">' +
          '<div class="text-[11px] text-amber-300 font-semibold">🎯 建議買進股數</div>' +
          '<div class="text-base sm:text-lg font-extrabold text-white mt-1">' + fmtSharesText(finalShares) + '</div>' +
          '<div class="text-[10px] text-slate-400 mt-0.5">每 1 股實質停損風險約 ' + riskPerShare.toFixed(2) + ' 元</div>' +
        '</div>' +

        // 卡片 2：預計投入資金
        '<div class="bg-slate-950 border border-slate-800 rounded-xl p-3">' +
          '<div class="text-[11px] text-slate-400 font-semibold">💵 預計投入資金（含手續費）</div>' +
          '<div class="text-base sm:text-lg font-extrabold text-sky-300 mt-1">' + fmtMoney(totalOutlay) + '</div>' +
          '<div class="text-[10px] text-slate-400 mt-0.5">佔總本金 <strong class="text-white">' + posPct.toFixed(1) + '%</strong>（上限 ' + effectiveCapPct + '%）</div>' +
        '</div>' +

        // 卡片 3：看錯停損實賠
        '<div class="bg-slate-950 border border-emerald-500/35 rounded-xl p-3">' +
          '<div class="text-[11px] text-emerald-400 font-semibold">🛡️ 看錯觸停損最多賠</div>' +
          '<div class="text-base sm:text-lg font-extrabold text-emerald-400 mt-1">' + fmtMoney(actualLoss) + '</div>' +
          '<div class="text-[10px] text-slate-400 mt-0.5">僅傷總本金 <strong class="text-emerald-300">' + actualLossPctOfCap.toFixed(2) + '%</strong>（已含稅費）</div>' +
        '</div>' +

        // 卡片 4：看對達第一停利實賺
        '<div class="bg-slate-950 border border-red-500/35 rounded-xl p-3">' +
          '<div class="text-[11px] text-red-400 font-semibold">🚀 達第一停利 (' + tp1 + ') 預估賺</div>' +
          '<div class="text-base sm:text-lg font-extrabold text-red-400 mt-1">+' + fmtMoney(actualWinTp1) + '</div>' +
          '<div class="text-[10px] text-slate-400 mt-0.5">扣除稅費後真實風報比 <strong class="text-amber-300">1 : ' + realRR.toFixed(2) + '</strong></div>' +
        '</div>' +
      '</div>' +

      // 分批掛單實戰腳本
      '<div class="bg-slate-950/90 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-300 leading-relaxed space-y-1">' +
        (finalShares > 0
          ? (
            '<div>📌 <strong>分批紀律掛單建議：</strong>' +
              (batch2 > 0
                ? '先在 <strong class="text-sky-300">' + entryPrice + ' 元</strong> 附近試單買進 <strong class="text-white">' + fmtSharesText(batch1) + '</strong>，確認站穩不破 10MA 後再加碼剩餘 <strong class="text-white">' + fmtSharesText(batch2) + '</strong>。'
                : '於 <strong class="text-sky-300">' + entryPrice + ' 元</strong> 附近買進 <strong class="text-white">' + fmtSharesText(finalShares) + '</strong>，並同步設定停損警示 <strong class="text-emerald-400">' + stopLoss + ' 元</strong>。') +
            '</div>'
          )
          : '<div>📌 目前可配置股數為 0，請依上方提示調整零股設定或等待更佳風險回報標的。</div>') +
        (cappedReason ? '<div class="text-amber-300 text-[11px]">🔒 ' + cappedReason + '</div>' : '') +
      '</div>';
  }

  /**
   * 綁定卡片內所有輸入與按鈕事件（事件委派，不影響原本程式）
   */
  function bindEvents() {
    document.addEventListener('click', function (e) {
      if (e.target.closest('#psCollapseBtn')) {
        isCollapsed = !isCollapsed;
        try { localStorage.setItem(COLLAPSE_KEY, isCollapsed ? '1' : '0'); } catch (err) {}
        const wrap = document.getElementById('psBodyWrap');
        const btn = document.getElementById('psCollapseBtn');
        if (wrap) wrap.classList.toggle('hidden', isCollapsed);
        if (btn) btn.textContent = isCollapsed ? '展開計算機 ▾' : '收合 ▴';
        return;
      }

      const capBtn = e.target.closest('[data-ps-cap]');
      if (capBtn) {
        state.totalCapital = safeNum(capBtn.getAttribute('data-ps-cap'), 300000);
        const inp = document.getElementById('psCapitalInput');
        if (inp) inp.value = state.totalCapital;
        saveState();
        updateCalculationOutput(false);
        return;
      }

      const riskBtn = e.target.closest('[data-ps-risk]');
      if (riskBtn) {
        state.riskPct = safeNum(riskBtn.getAttribute('data-ps-risk'), 1.5);
        const inp = document.getElementById('psRiskInput');
        if (inp) inp.value = state.riskPct;
        saveState();
        updateCalculationOutput(false);
        return;
      }

      const modeBtn = e.target.closest('[data-ps-emode]');
      if (modeBtn) {
        state.entryMode = modeBtn.getAttribute('data-ps-emode') || 'mid';
        saveState();
        updateCalculationOutput(true);
        if (state.entryMode === 'custom') {
          const inp = document.getElementById('psEntryPriceInput');
          if (inp) inp.focus();
        }
      }
    });

    document.addEventListener('input', function (e) {
      const id = e.target && e.target.id;
      if (!id) return;

      if (id === 'psCapitalInput') {
        state.totalCapital = safeNum(e.target.value, 300000);
        saveState();
        updateCalculationOutput(false);
      } else if (id === 'psRiskInput') {
        state.riskPct = safeNum(e.target.value, 1.5);
        saveState();
        updateCalculationOutput(false);
      } else if (id === 'psMaxSingleInput') {
        state.maxSinglePct = safeNum(e.target.value, 25);
        saveState();
        updateCalculationOutput(false);
      } else if (id === 'psEntryPriceInput') {
        state.entryMode = 'custom';
        state.customEntryPrice = e.target.value;
        updateCalculationOutput(false);
      }
    });

    document.addEventListener('change', function (e) {
      const id = e.target && e.target.id;
      if (id === 'psOddLotChk') {
        state.allowOddLot = !!e.target.checked;
        saveState();
        updateCalculationOutput(false);
      } else if (id === 'psMktCapChk') {
        state.respectMarketCap = !!e.target.checked;
        saveState();
        updateCalculationOutput(false);
      }
    });
  }

  /**
   * 掛鉤 renderCommandTab，每次切換股票或盤中報價更新時自動重算
   */
  function refreshForCurrentStock() {
    const stock = getActiveStock();
    if (!stock) return;
    ensureCardShell();

    const switched = stock.id !== lastBoundStockId;
    if (switched) {
      lastBoundStockId = stock.id;
      if (state.entryMode === 'custom') {
        state.entryMode = 'mid';
        state.customEntryPrice = '';
      }
    }
    updateCalculationOutput(switched || state.entryMode !== 'custom');
  }

  function hookCommandTab() {
    if (typeof window.renderCommandTab === 'function') {
      const origRenderCmd = window.renderCommandTab;
      window.renderCommandTab = function () {
        origRenderCmd.apply(this, arguments);
        refreshForCurrentStock();
      };
    }
  }

  window.TWPositionSizer = {
    refresh: refreshForCurrentStock,
    getState: function () { return Object.assign({}, state); }
  };

  hookCommandTab();
  bindEvents();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', refreshForCurrentStock);
  } else {
    refreshForCurrentStock();
  }
})();
