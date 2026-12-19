/**
 * ============================================================================
 * 台股 AI 紀律決策戰情室 — 過去 1 年歷史回測實驗室外掛 (backtest_lab.js)
 * ----------------------------------------------------------------------------
 * 功能說明：
 * 1. 零侵入式設計：完全不動原本 index.html 與其他外掛，自動掛載於「分頁 4：
 *    影子帳戶與驗證 (#panel-paper)」底部，提供專業量化實驗室對比介面。
 * 2. 自動讀取雲端回測報告 (./data/backtest_report.json)：
 *    - 呈現「策略 A（原版規則）」vs.「策略 B（五燈共振嚴選版）」vs.「0050 大盤」
 *      的完整並列成績單（報酬率、Alpha、勝率、賺賠比、獲利因子、最大回撤 MDD）。
 *    - 互動式三線淨值曲線 Canvas 圖（支援滑鼠與手機觸控查閱每日報酬差）。
 *    - 可切換檢視兩套策略最近 25 筆真實模擬平倉交易明細。
 * 3. 即時預覽模式：若尚未執行雲端 1 年回測，提供「⚡ 60 日快速試算預覽」，
 *    直接用目前戰情室已載入的 60 日個股 K 線立即跑出對比圖表！
 * ============================================================================
 */
(function () {
  'use strict';

  const COLLAPSE_KEY = 'tw_quant_backtest_lab_collapsed_v1';

  let report = null;
  let reportMode = 'loading'; // 'loading' | 'cloud_1y' | 'local_60d' | 'empty'
  let tradeTab = 'B';         // 'B' | 'A'
  let hoverIdx = -1;
  let isCollapsed = false;
  let hasLoadedOnce = false;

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

  function fmtMoney(v) {
    const n = Math.round(safeNum(v, 0));
    return (n < 0 ? '-NT$' : 'NT$') + Math.abs(n).toLocaleString('zh-TW');
  }

  function twColor(v) {
    const n = safeNum(v, 0);
    if (n > 0) return 'text-red-400';
    if (n < 0) return 'text-emerald-400';
    return 'text-slate-300';
  }

  function escHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /**
   * 讀取由 GitHub Actions (scripts/backtest_1y.py) 產出的 1 年回測報告
   */
  async function fetchCloudReport(manual) {
    reportMode = 'loading';
    renderCard();

    try {
      const res = await fetch('./data/backtest_report.json?t=' + Date.now());
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();
      if (!json || !json.strategy_a || !json.strategy_b) {
        throw new Error('回測 JSON 格式不完整');
      }
      report = json;
      reportMode = 'cloud_1y';
      hasLoadedOnce = true;
      renderCard();
      if (manual && typeof showToast === 'function') {
        showToast('🧪 已載入最新 1 年雲端回測報告（' + json.period_start + ' ～ ' + json.period_end + '）', 'success');
      }
    } catch (err) {
      hasLoadedOnce = true;
      if (reportMode !== 'local_60d') {
        report = null;
        reportMode = 'empty';
      }
      renderCard();
      if (manual && typeof showToast === 'function') {
        showToast('尚未偵測到雲端 1 年回測報告，請先到 GitHub Actions 執行 Run 1-Year Strategy Backtest。', 'warn');
      }
    }
  }

  /**
   * 備援功能：利用目前戰情室已載入的 60 日個股 K 線，於瀏覽器端即時試算原版 vs 五燈嚴選版
   */
  function runInstant60DayPreview() {
    if (typeof stockMap === 'undefined' || !stockMap) return;
    const pool = Object.values(stockMap).filter(function (s) {
      return s && s.id !== '0050' && Array.isArray(s.history) && s.history.length >= 35;
    });
    if (pool.length < 3) {
      if (typeof showToast === 'function') showToast('目前可用歷史 K 線個股不足，請直接執行雲端 1 年回測。', 'warn');
      return;
    }

    // 收集所有共同日期
    const dateSet = new Set();
    pool.forEach(function (s) {
      s.history.forEach(function (b) { if (b && b.d) dateSet.add(String(b.d)); });
    });
    const dates = Array.from(dateSet).sort().slice(-40);
    if (dates.length < 15) return;

    const s0050 = stockMap['0050'];
    const benchMap = {};
    if (s0050 && Array.isArray(s0050.history)) {
      s0050.history.forEach(function (b) { benchMap[String(b.d)] = safeNum(b.c); });
    }

    // 為每檔個股補算簡易 KD / MACD / 買點旗標
    const featByStock = {};
    pool.forEach(function (s) {
      const hist = s.history;
      let prevK = 50, prevD = 50, ema12 = safeNum(hist[0].c), ema26 = safeNum(hist[0].c), dem = 0;
      const map = {};
      for (let i = 0; i < hist.length; i++) {
        const b = hist[i];
        const c = safeNum(b.c);
        const o = safeNum(b.o, c);
        const h = safeNum(b.h, c);
        const l = safeNum(b.l, c);
        const ma5 = safeNum(b.ma5, c);
        const ma10 = safeNum(b.ma10, c);
        const ma20 = safeNum(b.ma20, c);

        let hi9 = h, lo9 = l;
        for (let j = Math.max(0, i - 8); j <= i; j++) {
          hi9 = Math.max(hi9, safeNum(hist[j].h, c));
          lo9 = Math.min(lo9, safeNum(hist[j].l, c));
        }
        const rsv = hi9 > lo9 ? ((c - lo9) / (hi9 - lo9)) * 100 : 50;
        const k = (2 / 3) * prevK + (1 / 3) * rsv;
        const dVal = (2 / 3) * prevD + (1 / 3) * k;

        if (i > 0) {
          ema12 = c * (2 / 13) + ema12 * (11 / 13);
          ema26 = c * (2 / 27) + ema26 * (25 / 27);
        }
        const dif = ema12 - ema26;
        dem = i === 0 ? dif : (dif * (2 / 10) + dem * (8 / 10));
        const osc = dif - dem;

        const bias20 = ma20 > 0 ? ((c - ma20) / ma20) * 100 : 0;
        const inst = safeNum(b.inst, 0);
        const buyA = i >= 20 && c >= ma10 && c >= ma20 && bias20 < 9.5 && inst > 0;
        const buyB = buyA && (c >= ma5) && (k > dVal && k < 80) && (osc > 0);

        map[String(b.d)] = {
          id: s.id, name: s.name, o: o, h: h, l: l, c: c, ma10: ma10,
          sl: Number((c * 0.94).toFixed(2)), tp1: Number((c * 1.12).toFixed(2)),
          buyA: buyA, buyB: buyB
        };
        prevK = k; prevD = dVal;
      }
      featByStock[s.id] = map;
    });

    const sim = function (key) {
      let cash = 1000000, peak = 1000000, mdd = 0, fees = 0;
      let holds = [], pend = [], closed = [], curve = [];
      let b0 = null;
      dates.forEach(function (d, idx) {
        if (!b0 && benchMap[d] > 0) b0 = benchMap[d];

        // 執行昨日排隊買單
        pend.forEach(function (o) {
          const bar = featByStock[o.id] && featByStock[o.id][d];
          if (!bar || holds.some(function (x) { return x.id === o.id; })) return;
          const budget = Math.min(150000, cash * 0.95);
          const sh = Math.floor(budget / (bar.o * 1.002) / 100) * 100;
          if (sh < 100) return;
          const gross = bar.o * sh;
          const fee = Math.max(20, Math.floor(gross * 0.001425 * 0.28));
          cash -= (gross + fee);
          fees += fee;
          holds.push({
            id: o.id, name: o.name, entry_date: d, dayIdx: idx,
            entry_price: bar.o, shares: sh, buyFee: fee,
            sl: o.sl, tp1: o.tp1, last: bar.o
          });
        });
        pend = [];

        // 檢查出場
        const nextH = [];
        holds.forEach(function (h) {
          const bar = featByStock[h.id] && featByStock[h.id][d];
          if (!bar) { nextH.push(h); return; }
          h.last = bar.c;
          const days = idx - h.dayIdx;
          let exitP = null, reason = '';
          if (bar.l <= h.sl) { exitP = h.sl; reason = '觸及停損'; }
          else if (bar.h >= h.tp1) { exitP = h.tp1; reason = '達停利目標'; }
          else if (days >= 2 && bar.c < bar.ma10) { exitP = bar.c; reason = '跌破10MA出場'; }

          if (exitP) {
            const gross = exitP * h.shares;
            const sf = Math.max(20, Math.floor(gross * 0.001425 * 0.28));
            const tx = Math.floor(gross * 0.003);
            const net = gross - sf - tx;
            const cost = h.entry_price * h.shares + h.buyFee;
            const pnl = net - cost;
            cash += net;
            fees += (sf + tx);
            closed.push({
              id: h.id, name: h.name, entry_date: h.entry_date, exit_date: d,
              hold_days: Math.max(1, days), shares: h.shares,
              entry_price: h.entry_price, exit_price: exitP,
              net_pnl: Math.round(pnl), return_pct: Number(((pnl / cost) * 100).toFixed(2)),
              reason: reason
            });
          } else {
            nextH.push(h);
          }
        });
        holds = nextH;

        // 盤後鎖單
        const heldSet = new Set(holds.map(function (x) { return x.id; }));
        const cands = [];
        Object.keys(featByStock).forEach(function (sid) {
          if (heldSet.has(sid)) return;
          const bar = featByStock[sid][d];
          if (bar && bar[key === 'B' ? 'buyB' : 'buyA']) cands.push(bar);
        });
        pend = cands.slice(0, 3);

        const eq = cash + holds.reduce(function (a, b) { return a + b.last * b.shares; }, 0);
        if (eq > peak) peak = eq;
        const dd = ((eq - peak) / peak) * 100;
        if (dd < mdd) mdd = dd;
        const bRet = (b0 && benchMap[d]) ? ((benchMap[d] - b0) / b0) * 100 : 0;
        curve.push({
          date: d, total_equity: Math.round(eq),
          return_pct: Number((((eq - 1000000) / 1000000) * 100).toFixed(2)),
          benchmark_return_pct: Number(bRet.toFixed(2)),
          holdings_count: holds.length
        });
      });

      const wins = closed.filter(function (t) { return t.net_pnl > 0; });
      const losses = closed.filter(function (t) { return t.net_pnl <= 0; });
      const totRet = curve.length ? curve[curve.length - 1].return_pct : 0;
      const bFin = curve.length ? curve[curve.length - 1].benchmark_return_pct : 0;
      const wr = closed.length ? (wins.length / closed.length) * 100 : 0;
      const aw = wins.length ? wins.reduce(function (a, b) { return a + b.return_pct; }, 0) / wins.length : 0;
      const al = losses.length ? losses.reduce(function (a, b) { return a + b.return_pct; }, 0) / losses.length : 0;
      const pf = losses.length ? (wins.reduce(function (a, b) { return a + b.net_pnl; }, 0) / Math.abs(losses.reduce(function (a, b) { return a + b.net_pnl; }, 0) || 1)) : (wins.length ? 9.99 : 0);

      return {
        metrics: {
          initial_capital: 1000000,
          final_equity: curve.length ? curve[curve.length - 1].total_equity : 1000000,
          total_pnl: (curve.length ? curve[curve.length - 1].total_equity : 1000000) - 1000000,
          total_return_pct: totRet,
          alpha_vs_0050_pct: Number((totRet - bFin).toFixed(2)),
          max_drawdown_pct: Number(mdd.toFixed(2)),
          total_trades: closed.length,
          win_count: wins.length,
          loss_count: losses.length,
          win_rate_pct: Number(wr.toFixed(1)),
          avg_win_pct: Number(aw.toFixed(2)),
          avg_loss_pct: Number(al.toFixed(2)),
          payoff_ratio: al < 0 ? Number((aw / Math.abs(al)).toFixed(2)) : (aw > 0 ? 9.99 : 0),
          profit_factor: Number(pf.toFixed(2)),
          expectancy_pct: Number(((wr / 100) * aw + (1 - wr / 100) * al).toFixed(2)),
          avg_hold_days: closed.length ? Number((closed.reduce(function (a, b) { return a + b.hold_days; }, 0) / closed.length).toFixed(1)) : 0,
          total_fees_and_tax: Math.round(fees)
        },
        equity_curve: curve,
        recent_trades: closed.slice(-20).reverse()
      };
    };

    const rA = sim('A');
    const rB = sim('B');
    const bEndRet = rA.equity_curve.length ? rA.equity_curve[rA.equity_curve.length - 1].benchmark_return_pct : 0;

    report = {
      generated_at: '本機近 40 日快速試算預覽',
      period_start: dates[0],
      period_end: dates[dates.length - 1],
      trading_days: dates.length,
      stock_count: pool.length,
      rules_summary: '本機快速預覽（使用現有戰情室個股近 40 日資料估算；完整 1 年真實回測請至 GitHub Actions 點 Run 1-Year Strategy Backtest）',
      benchmark_0050: { total_return_pct: bEndRet, max_drawdown_pct: 0 },
      strategy_a: Object.assign({ name: '策略 A：原版規則 (預覽)', desc: '站上 10MA/20MA ＋ 法人買超 ＋ 月乖離 < 9.5%' }, rA),
      strategy_b: Object.assign({ name: '策略 B：五燈共振嚴選 (預覽)', desc: '加上 KD 多頭<80 ＋ MACD 紅柱濾網' }, rB),
      verdict: '⚡ 這是使用戰情室現有 40 個交易日資料跑出的快速預覽！要看涵蓋多頭與空頭震盪的完整「過去 1 年真實對決」，請至 GitHub Actions 點擊 Run 1-Year Strategy Backtest 產生正式報告。'
    };
    reportMode = 'local_60d';
    renderCard();
  }

  /**
   * 掛載實驗室卡片至分頁 4 (#panel-paper) 最下方
   */
  function ensureMounted() {
    const panel = document.getElementById('panel-paper');
    if (!panel) return null;

    let card = document.getElementById('twBacktestLabCard');
    if (!card) {
      card = document.createElement('div');
      card.id = 'twBacktestLabCard';
      card.className = 'glass-card rounded-2xl p-4 sm:p-5 border-indigo-500/40 bg-gradient-to-br from-slate-900 via-slate-900 to-indigo-950/25 space-y-4';
      panel.appendChild(card);
    }
    return card;
  }

  function renderCard() {
    const card = ensureMounted();
    if (!card) return;

    let statusBadge = '';
    if (reportMode === 'cloud_1y' && report) {
      statusBadge = '<span class="text-[11px] px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/40 font-bold tabular-nums">🟢 1年實盤回測 (' + escHtml(report.period_start) + ' ~ ' + escHtml(report.period_end) + ')</span>';
    } else if (reportMode === 'local_60d') {
      statusBadge = '<span class="text-[11px] px-2.5 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/40 font-bold">⚡ 近40日快速預覽模式</span>';
    } else if (reportMode === 'loading') {
      statusBadge = '<span class="text-[11px] px-2.5 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/35 animate-pulse">⏳ 讀取回測報告中...</span>';
    } else {
      statusBadge = '<span class="text-[11px] px-2.5 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700">等待首次雲端回測</span>';
    }

    let bodyHtml = '';
    if (!report) {
      bodyHtml =
        '<div class="bg-slate-950/90 border border-slate-800 rounded-xl p-5 text-center space-y-3">' +
          '<div class="text-sm font-bold text-white">尚未偵測到 <code>data/backtest_report.json</code>（過去 1 年正式回測檔）</div>' +
          '<p class="text-xs text-slate-400 max-w-xl mx-auto leading-relaxed">' +
            '請至你的 GitHub 專案 → <strong>Actions</strong> → 左側點 <strong>Run 1-Year Strategy Backtest</strong> → 點右邊 <strong>Run workflow</strong>，約 1 分鐘跑完後按「🔄 重新載入」即可看到過去 1 年真實對決報告！' +
          '</p>' +
          '<div class="flex flex-wrap justify-center gap-2 pt-1">' +
            '<button type="button" data-bt-preview="1" class="px-4 py-2 text-xs font-bold rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white transition">⚡ 先用現有資料快速試算預覽</button>' +
            '<button type="button" data-bt-reload="1" class="px-4 py-2 text-xs font-semibold rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition">🔄 重新載入 1 年雲端報告</button>' +
          '</div>' +
        '</div>';
    } else {
      const mA = report.strategy_a.metrics || {};
      const mB = report.strategy_b.metrics || {};
      const b0050 = report.benchmark_0050 || {};

      const bBetterRet = safeNum(mB.total_return_pct) >= safeNum(mA.total_return_pct);
      const bBetterWr = safeNum(mB.win_rate_pct) >= safeNum(mA.win_rate_pct);
      const bBetterMdd = safeNum(mB.max_drawdown_pct) >= safeNum(mA.max_drawdown_pct);

      const activeTrades = (tradeTab === 'B' ? report.strategy_b.recent_trades : report.strategy_a.recent_trades) || [];

      bodyHtml =
        // 結論提示框
        '<div class="bg-slate-950/90 border border-indigo-500/35 rounded-xl p-3.5 text-xs sm:text-sm text-slate-100 leading-relaxed space-y-1.5">' +
          '<div><span class="font-extrabold text-indigo-300 mr-1">🎯 客觀回測結論：</span>' + escHtml(report.verdict) + '</div>' +
          '<div class="text-[11px] text-slate-400">⚙️ 測試條件：樣本 ' + safeNum(report.stock_count) + ' 檔核心台股 · ' + safeNum(report.trading_days) + ' 個交易日 · ' + escHtml(report.rules_summary || '') + '</div>' +
        '</div>' +

        // 三方成績對決表
        '<div class="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/75">' +
          '<table class="w-full text-left border-collapse text-xs sm:text-sm tabular-nums">' +
            '<thead>' +
              '<tr class="bg-slate-950 border-b border-slate-800 text-[11px] text-slate-400">' +
                '<th class="py-2.5 px-3">評估指標</th>' +
                '<th class="py-2.5 px-3 text-right text-amber-300">策略 A：原版規則</th>' +
                '<th class="py-2.5 px-3 text-right text-red-400">🔥 策略 B：五燈共振嚴選</th>' +
                '<th class="py-2.5 px-3 text-right text-sky-300">0050 大盤基準</th>' +
              '</tr>' +
            '</thead>' +
            '<tbody class="divide-y divide-slate-800/70">' +
              '<tr>' +
                '<td class="py-2.5 px-3 font-semibold text-slate-200">累計報酬率（期末資產）</td>' +
                '<td class="py-2.5 px-3 text-right font-bold ' + twColor(mA.total_return_pct) + '">' + fmtSign(mA.total_return_pct, 2, '%') + '<div class="text-[10px] text-slate-400 font-normal">' + fmtMoney(mA.final_equity) + '</div></td>' +
                '<td class="py-2.5 px-3 text-right font-extrabold ' + twColor(mB.total_return_pct) + '">' + (bBetterRet ? '👑 ' : '') + fmtSign(mB.total_return_pct, 2, '%') + '<div class="text-[10px] text-slate-400 font-normal">' + fmtMoney(mB.final_equity) + '</div></td>' +
                '<td class="py-2.5 px-3 text-right font-bold ' + twColor(b0050.total_return_pct) + '">' + fmtSign(b0050.total_return_pct, 2, '%') + '</td>' +
              '</tr>' +
              '<tr>' +
                '<td class="py-2.5 px-3 text-slate-300">超額報酬 (vs 0050 Alpha)</td>' +
                '<td class="py-2.5 px-3 text-right font-semibold ' + twColor(mA.alpha_vs_0050_pct) + '">' + fmtSign(mA.alpha_vs_0050_pct, 2, '%') + '</td>' +
                '<td class="py-2.5 px-3 text-right font-bold ' + twColor(mB.alpha_vs_0050_pct) + '">' + fmtSign(mB.alpha_vs_0050_pct, 2, '%') + '</td>' +
                '<td class="py-2.5 px-3 text-right text-slate-500">基準 0.00%</td>' +
              '</tr>' +
              '<tr>' +
                '<td class="py-2.5 px-3 text-slate-300">已平倉勝率 (勝/敗)</td>' +
                '<td class="py-2.5 px-3 text-right font-semibold text-white">' + safeNum(mA.win_rate_pct).toFixed(1) + '% <span class="text-[11px] text-slate-400">(' + safeNum(mA.win_count) + '勝/' + safeNum(mA.loss_count) + '敗)</span></td>' +
                '<td class="py-2.5 px-3 text-right font-bold text-amber-300">' + (bBetterWr ? '👑 ' : '') + safeNum(mB.win_rate_pct).toFixed(1) + '% <span class="text-[11px] text-slate-400">(' + safeNum(mB.win_count) + '勝/' + safeNum(mB.loss_count) + '敗)</span></td>' +
                '<td class="py-2.5 px-3 text-right text-slate-500">--</td>' +
              '</tr>' +
              '<tr>' +
                '<td class="py-2.5 px-3 text-slate-300">賺賠比 / 獲利因子 (PF)</td>' +
                '<td class="py-2.5 px-3 text-right text-slate-200">' + safeNum(mA.payoff_ratio).toFixed(2) + 'x / PF ' + safeNum(mA.profit_factor).toFixed(2) + '</td>' +
                '<td class="py-2.5 px-3 text-right font-bold text-sky-300">' + safeNum(mB.payoff_ratio).toFixed(2) + 'x / PF ' + safeNum(mB.profit_factor).toFixed(2) + '</td>' +
                '<td class="py-2.5 px-3 text-right text-slate-500">--</td>' +
              '</tr>' +
              '<tr>' +
                '<td class="py-2.5 px-3 text-slate-300">最大回撤 (MDD，越小越穩)</td>' +
                '<td class="py-2.5 px-3 text-right font-semibold text-emerald-400">' + safeNum(mA.max_drawdown_pct).toFixed(2) + '%</td>' +
                '<td class="py-2.5 px-3 text-right font-bold text-emerald-300">' + (bBetterMdd ? '🛡️ ' : '') + safeNum(mB.max_drawdown_pct).toFixed(2) + '%</td>' +
                '<td class="py-2.5 px-3 text-right text-slate-400">' + (b0050.max_drawdown_pct ? safeNum(b0050.max_drawdown_pct).toFixed(2) + '%' : '--') + '</td>' +
              '</tr>' +
              '<tr>' +
                '<td class="py-2.5 px-3 text-slate-300">總交易筆數 / 平均持有 / 稅費</td>' +
                '<td class="py-2.5 px-3 text-right text-slate-300">' + safeNum(mA.total_trades) + '筆 · ' + safeNum(mA.avg_hold_days) + '天 · ' + fmtMoney(mA.total_fees_and_tax) + '</td>' +
                '<td class="py-2.5 px-3 text-right text-slate-200">' + safeNum(mB.total_trades) + '筆 · ' + safeNum(mB.avg_hold_days) + '天 · ' + fmtMoney(mB.total_fees_and_tax) + '</td>' +
                '<td class="py-2.5 px-3 text-right text-slate-500">買進持有</td>' +
              '</tr>' +
            '</tbody>' +
          '</table>' +
        '</div>' +

        // 三線淨值曲線圖
        '<div class="space-y-2">' +
          '<div class="flex flex-wrap items-center justify-between gap-2 text-xs">' +
            '<span class="font-bold text-white">📈 三方淨值報酬曲線對比 (%)</span>' +
            '<span class="text-[11px] text-slate-400">' +
              '<span class="text-red-400 font-bold">━ 策略B 五燈嚴選</span> · ' +
              '<span class="text-amber-400 font-semibold">━ 策略A 原版</span> · ' +
              '<span class="text-sky-400">┅ 0050基準</span>' +
            '</span>' +
          '</div>' +
          '<div class="relative w-full h-[250px] sm:h-[290px] bg-slate-950 rounded-xl border border-slate-800 overflow-hidden select-none touch-none">' +
            '<canvas id="twBacktestCanvas" class="w-full h-full block cursor-crosshair"></canvas>' +
            '<div id="twBacktestTooltip" class="hidden pointer-events-none absolute top-2.5 left-2.5 z-20 bg-slate-900/95 border border-slate-700 rounded-xl p-2.5 shadow-2xl text-[11px] sm:text-xs space-y-0.5"></div>' +
          '</div>' +
        '</div>' +

        // 近期模擬平倉交易明細切換
        '<div class="space-y-2">' +
          '<div class="flex flex-wrap items-center justify-between gap-2">' +
            '<span class="text-xs font-bold text-white">📜 回測近期平倉交易抽樣明細</span>' +
            '<div class="flex bg-slate-950 rounded-xl border border-slate-800 p-0.5 text-xs">' +
              '<button type="button" data-bt-ttab="B" class="px-2.5 py-1 rounded-lg font-semibold ' + (tradeTab === 'B' ? 'bg-red-600 text-white' : 'text-slate-400 hover:text-white') + '">策略 B 嚴選 (' + safeNum(mB.total_trades) + '筆)</button>' +
              '<button type="button" data-bt-ttab="A" class="px-2.5 py-1 rounded-lg font-semibold ' + (tradeTab === 'A' ? 'bg-amber-600 text-white' : 'text-slate-400 hover:text-white') + '">策略 A 原版 (' + safeNum(mA.total_trades) + '筆)</button>' +
            '</div>' +
          '</div>' +
          '<div class="overflow-x-auto max-h-64 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950/60">' +
            '<table class="w-full text-left border-collapse text-xs tabular-nums">' +
              '<thead class="bg-slate-950 sticky top-0 text-[11px] text-slate-400 border-b border-slate-800">' +
                '<tr>' +
                  '<th class="py-2 px-3">股票</th>' +
                  '<th class="py-2 px-3">進 → 出場日</th>' +
                  '<th class="py-2 px-3 text-right">買 → 賣價</th>' +
                  '<th class="py-2 px-3 text-right">淨損益 / 報酬</th>' +
                  '<th class="py-2 px-3">出場原因</th>' +
                '</tr>' +
              '</thead>' +
              '<tbody class="divide-y divide-slate-800/70">' +
                (activeTrades.length
                  ? activeTrades.map(function (t) {
                      return (
                        '<tr class="hover:bg-slate-800/40">' +
                          '<td class="py-2 px-3 font-bold text-white">' + escHtml(t.id + ' ' + t.name) + '</td>' +
                          '<td class="py-2 px-3 text-slate-400">' + escHtml(t.entry_date) + ' → ' + escHtml(t.exit_date) + ' <span class="text-[10px]">(' + safeNum(t.hold_days) + '天)</span></td>' +
                          '<td class="py-2 px-3 text-right text-slate-300">' + t.entry_price + ' → ' + t.exit_price + '</td>' +
                          '<td class="py-2 px-3 text-right font-bold ' + twColor(t.net_pnl) + '">' + fmtMoney(t.net_pnl) + ' (' + fmtSign(t.return_pct, 2, '%') + ')</td>' +
                          '<td class="py-2 px-3 text-slate-300">' + escHtml(t.reason) + '</td>' +
                        '</tr>'
                      );
                    }).join('')
                  : '<tr><td colspan="5" class="py-6 text-center text-slate-500">此策略於測試期間尚未產生平倉紀錄</td></tr>') +
              '</tbody>' +
            '</table>' +
          '</div>' +
        '</div>';
    }

    card.innerHTML =
      '<div class="flex flex-wrap items-center justify-between gap-2">' +
        '<div class="flex flex-wrap items-center gap-2">' +
          '<h2 class="text-sm sm:text-base font-extrabold text-white">🧪 過去 1 年歷史回測實驗室（原版 vs. 五燈共振嚴選 vs. 0050）</h2>' +
          statusBadge +
        '</div>' +
        '<div class="flex items-center gap-1.5 text-xs">' +
          '<button type="button" data-bt-reload="1" title="重新讀取雲端 1 年回測報告" class="px-2.5 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition">🔄 重新載入</button>' +
          '<button type="button" data-bt-collapse="1" class="px-2.5 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold transition">' +
            (isCollapsed ? '展開實驗室 ▾' : '收合 ▴') +
          '</button>' +
        '</div>' +
      '</div>' +
      (isCollapsed ? '' : bodyHtml);

    if (!isCollapsed && report) {
      bindCanvasEvents();
      drawBacktestChart();
    }
  }

  /**
   * 繪製三線對比淨值曲線（策略 B 紅線 / 策略 A 黃線 / 0050 藍虛線）
   */
  function drawBacktestChart() {
    if (isCollapsed || !report) return;
    const cA = (report.strategy_a && report.strategy_a.equity_curve) || [];
    const cB = (report.strategy_b && report.strategy_b.equity_curve) || [];
    const count = Math.min(cA.length, cB.length);
    if (!count) return;

    const canvas = document.getElementById('twBacktestCanvas');
    if (!canvas || !canvas.parentElement) return;
    const rect = canvas.parentElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const W = rect.width, H = rect.height;
    const padL = 14, padR = 50, padT = 18, padB = 24;
    const plotW = W - padL - padR, plotH = H - padT - padB;

    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, W, H);

    let minV = 0, maxV = 0;
    for (let i = 0; i < count; i++) {
      minV = Math.min(minV, safeNum(cA[i].return_pct), safeNum(cB[i].return_pct), safeNum(cA[i].benchmark_return_pct));
      maxV = Math.max(maxV, safeNum(cA[i].return_pct), safeNum(cB[i].return_pct), safeNum(cA[i].benchmark_return_pct));
    }
    const span = Math.max(4, maxV - minV);
    minV -= span * 0.12;
    maxV += span * 0.12;

    const xOf = function (i) { return count === 1 ? padL + plotW / 2 : padL + (i / (count - 1)) * plotW; };
    const yOf = function (v) { return padT + ((maxV - v) / (maxV - minV)) * plotH; };

    // 水平格線與右軸百分比
    ctx.strokeStyle = 'rgba(51,65,85,0.35)';
    ctx.lineWidth = 1;
    ctx.fillStyle = '#94a3b8';
    ctx.font = '10px Inter, sans-serif';
    for (let i = 0; i <= 4; i++) {
      const y = padT + (plotH / 4) * i;
      const v = maxV - ((maxV - minV) / 4) * i;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
      ctx.fillText(v.toFixed(1) + '%', W - padR + 5, y + 3);
    }

    // 0% 基準線
    const y0 = yOf(0);
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = 'rgba(148,163,184,0.45)';
    ctx.beginPath(); ctx.moveTo(padL, y0); ctx.lineTo(W - padR, y0); ctx.stroke();
    ctx.restore();

    // 1. 0050 大盤基準（藍虛線）
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const x = xOf(i), y = yOf(safeNum(cA[i].benchmark_return_pct));
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();

    // 2. 策略 A 原版（琥珀黃線）
    ctx.strokeStyle = '#fbbf24';
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const x = xOf(i), y = yOf(safeNum(cA[i].return_pct));
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // 3. 策略 B 五燈嚴選（鮮紅粗線）
    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const x = xOf(i), y = yOf(safeNum(cB[i].return_pct));
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // X 軸日期
    ctx.fillStyle = '#64748b';
    const step = Math.max(1, Math.floor(count / 5));
    for (let i = 0; i < count; i += step) {
      ctx.fillText(String(cA[i].date).slice(2, 10), Math.max(padL, xOf(i) - 18), H - 7);
    }

    if (hoverIdx >= 0 && hoverIdx < count) {
      const cx = xOf(hoverIdx);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(226,232,240,0.5)';
      ctx.beginPath(); ctx.moveTo(cx, padT); ctx.lineTo(cx, H - padB); ctx.stroke();
      ctx.restore();
    }
  }

  function bindCanvasEvents() {
    const canvas = document.getElementById('twBacktestCanvas');
    if (!canvas || canvas.dataset.btBound === '1') return;
    canvas.dataset.btBound = '1';

    const onMove = function (clientX) {
      if (!report) return;
      const cA = report.strategy_a.equity_curve || [];
      const cB = report.strategy_b.equity_curve || [];
      const count = Math.min(cA.length, cB.length);
      if (!count) return;

      const rect = canvas.getBoundingClientRect();
      const idx = count === 1 ? 0 : Math.round(((clientX - rect.left - 14) / (rect.width - 64)) * (count - 1));
      if (idx >= 0 && idx < count) {
        hoverIdx = idx;
        drawBacktestChart();
        const tip = document.getElementById('twBacktestTooltip');
        if (!tip) return;
        tip.classList.remove('hidden');
        tip.innerHTML =
          '<div class="font-bold text-white tabular-nums">' + escHtml(cA[idx].date) + '</div>' +
          '<div class="tabular-nums text-red-400">策略 B 五燈嚴選：<strong>' + fmtSign(cB[idx].return_pct, 2, '%') + '</strong> (' + fmtMoney(cB[idx].total_equity) + ')</div>' +
          '<div class="tabular-nums text-amber-300">策略 A 原版規則：<strong>' + fmtSign(cA[idx].return_pct, 2, '%') + '</strong> (' + fmtMoney(cA[idx].total_equity) + ')</div>' +
          '<div class="tabular-nums text-sky-400">0050 大盤基準：<strong>' + fmtSign(cA[idx].benchmark_return_pct, 2, '%') + '</strong></div>';
      }
    };

    canvas.addEventListener('mousemove', function (e) { onMove(e.clientX); });
    canvas.addEventListener('touchmove', function (e) {
      if (e.touches && e.touches[0]) onMove(e.touches[0].clientX);
    }, { passive: true });
    canvas.addEventListener('mouseleave', function () {
      hoverIdx = -1;
      const tip = document.getElementById('twBacktestTooltip');
      if (tip) tip.classList.add('hidden');
      drawBacktestChart();
    });
  }

  function bindEvents() {
    document.addEventListener('click', function (e) {
      if (e.target.closest('[data-bt-reload]')) {
        fetchCloudReport(true);
        return;
      }
      if (e.target.closest('[data-bt-preview]')) {
        runInstant60DayPreview();
        return;
      }
      if (e.target.closest('[data-bt-collapse]')) {
        isCollapsed = !isCollapsed;
        try { localStorage.setItem(COLLAPSE_KEY, isCollapsed ? '1' : '0'); } catch (err) {}
        renderCard();
        return;
      }
      const tabBtn = e.target.closest('[data-bt-ttab]');
      if (tabBtn) {
        tradeTab = tabBtn.getAttribute('data-bt-ttab') || 'B';
        renderCard();
      }
    });
  }

  function hookPaperTab() {
    if (typeof window.renderPaperTab === 'function') {
      const origPaper = window.renderPaperTab;
      window.renderPaperTab = function () {
        origPaper.apply(this, arguments);
        renderCard();
        if (!hasLoadedOnce) fetchCloudReport(false);
      };
    }
  }

  window.TWBacktestLab = {
    reload: function () { return fetchCloudReport(true); },
    preview60d: runInstant60DayPreview
  };

  hookPaperTab();
  bindEvents();
  window.addEventListener('resize', drawBacktestChart);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      renderCard();
      setTimeout(function () {
        if (!hasLoadedOnce) fetchCloudReport(false);
      }, 900);
    });
  } else {
    renderCard();
    fetchCloudReport(false);
  }
})();
