/**
 * ============================================================================
 * 台股 AI 紀律決策戰情室 — KD/MACD 副圖與技術面五大燈號共振外掛 (tech_panel.js)
 * ----------------------------------------------------------------------------
 * 功能說明：
 * 1. 零侵入式設計：完全不動原本 index.html 結構，不影響搜尋與我的最愛外掛。
 * 2. 即時技術指標引擎：由每檔股票的近 60 日歷史 K 線即時計算：
 *    - 日 KD (9, 3, 3) 與黃金／死亡交叉偵測
 *    - MACD (12, 26, 9) 之 DIF、DEM 與 OSC 柱狀體動能
 *    - 14 日 RSI (Wilder 平滑法)
 * 3. K 線圖四副圖切換：在原「成交量 / 法人買賣」旁無縫新增「日KD」與「MACD」
 *    副圖，並於十字準星懸浮框同步顯示當日 KD、RSI、MACD 精準數值。
 * 4. 技術面五大燈號嚴選共振卡：以「寧缺勿濫」原則檢核五大技術與籌碼共振條件，
 *    給出 0~5 顆綠燈的嚴選等級與白話判斷依據，過濾高風險假突破。
 * ============================================================================
 */
(function () {
  'use strict';

  let extSubMode = 'vol'; // 'vol' | 'inst' | 'kd' | 'macd'
  let cachedSeriesStockId = '';
  let cachedSeriesLen = 0;
  let cachedSeriesLastClose = 0;
  let cachedSeries = [];

  // 擴充名詞白話解釋（供點擊術語彈窗使用）
  const TECH_GLOSSARY = {
    '日KD': '【日 KD (9,3,3) 隨機指標】衡量短線買賣強弱與轉折。K線(黃)由下往上穿過D線(藍)為「黃金交叉」偏多；K值大於 80 代表短線過熱勿追高，小於 20 代表超跌有機會反彈。',
    'MACD': '【MACD (12,26,9) 波段趨勢指標】判斷波段大方向。黃線(DIF)在藍線(DEM)上方且紅柱擴大，代表波段多頭動能強；綠柱擴大代表空方賣壓重。',
    'RSI': '【14日 RSI 相對強弱指標】衡量買盤與賣盤力道（0~100）。52～74 為最健康的多頭推進區間；超過 75 代表短線過熱易震盪；低於 45 代表賣盤佔優。',
    '均線排列': '【均線多頭排列】股價 > 5MA > 10MA > 20MA，代表近一週到一個月進場的人大多在賺錢，上方套牢賣壓輕，是最容易走出波段的結構。',
    '量價法人共振': '【量價與法人共振】有量能配合（不爆天量收黑）加上外資或投信站在買方，代表不是散戶拉抬的一日行情，能有效過濾假突破、提高波段勝率。'
  };

  function safeNum(v, fb) {
    const n = Number(v);
    return Number.isFinite(n) ? n : (fb || 0);
  }

  function openTechGlossary(key) {
    if (typeof showGlossary === 'function') {
      showGlossary(key, TECH_GLOSSARY[key] || '');
    }
  }

  /**
   * 依據近 60 日歷史 K 線即時計算 KD(9,3,3)、MACD(12,26,9)、RSI(14)
   */
  function computeTechSeries(history) {
    if (!Array.isArray(history) || history.length === 0) return [];

    const n = history.length;
    const out = new Array(n);

    // KD 初始值
    let prevK = 50;
    let prevD = 50;

    // MACD 初始值
    let ema12 = safeNum(history[0].c);
    let ema26 = safeNum(history[0].c);
    let dem = 0;
    let prevOsc = 0;

    // RSI 14 (Wilder) 變數
    let avgGain = 0;
    let avgLoss = 0;
    let initGainSum = 0;
    let initLossSum = 0;

    for (let i = 0; i < n; i++) {
      const bar = history[i];
      const close = safeNum(bar.c);

      // ---- 1. 日 KD (9, 3, 3) ----
      let hi9 = -Infinity;
      let lo9 = Infinity;
      const start9 = Math.max(0, i - 8);
      for (let j = start9; j <= i; j++) {
        const h = safeNum(history[j].h, close);
        const l = safeNum(history[j].l, close);
        if (h > hi9) hi9 = h;
        if (l < lo9) lo9 = l;
      }
      const rsv = (hi9 > lo9) ? ((close - lo9) / (hi9 - lo9)) * 100 : 50;
      const k = (2 / 3) * prevK + (1 / 3) * rsv;
      const d = (2 / 3) * prevD + (1 / 3) * k;
      const kdGolden = i > 0 && prevK <= prevD && k > d;
      const kdDeath = i > 0 && prevK >= prevD && k < d;

      // ---- 2. MACD (12, 26, 9) ----
      if (i > 0) {
        ema12 = close * (2 / 13) + ema12 * (11 / 13);
        ema26 = close * (2 / 27) + ema26 * (25 / 27);
      }
      const dif = ema12 - ema26;
      dem = (i === 0) ? dif : (dif * (2 / 10) + dem * (8 / 10));
      const osc = dif - dem;
      const macdGolden = i > 0 && prevOsc <= 0 && osc > 0;
      const macdDeath = i > 0 && prevOsc >= 0 && osc < 0;

      // ---- 3. 14日 RSI (Wilder 平滑) ----
      let rsi14 = 50;
      if (i > 0) {
        const diff = close - safeNum(history[i - 1].c, close);
        const gain = diff > 0 ? diff : 0;
        const loss = diff < 0 ? -diff : 0;

        if (i <= 14) {
          initGainSum += gain;
          initLossSum += loss;
          const cnt = i;
          const gAvg = initGainSum / cnt;
          const lAvg = initLossSum / cnt;
          if (i === 14) {
            avgGain = gAvg;
            avgLoss = lAvg;
          }
          rsi14 = (gAvg + lAvg) > 0 ? (gAvg / (gAvg + lAvg)) * 100 : 50;
        } else {
          avgGain = (avgGain * 13 + gain) / 14;
          avgLoss = (avgLoss * 13 + loss) / 14;
          rsi14 = (avgGain + avgLoss) > 0 ? (avgGain / (avgGain + avgLoss)) * 100 : 50;
        }
      }

      out[i] = {
        k: Number(k.toFixed(1)),
        d: Number(d.toFixed(1)),
        kdGolden: kdGolden,
        kdDeath: kdDeath,
        dif: Number(dif.toFixed(2)),
        dem: Number(dem.toFixed(2)),
        osc: Number(osc.toFixed(2)),
        prevOsc: Number(prevOsc.toFixed(2)),
        macdGolden: macdGolden,
        macdDeath: macdDeath,
        rsi14: Number(rsi14.toFixed(1))
      };

      prevK = k;
      prevD = d;
      prevOsc = osc;
    }

    return out;
  }

  /**
   * 取得目前選中股票的快取技術指標序列（避免每次滑鼠移動重複重算）
   */
  function getStockTechSeries(stock) {
    if (!stock || !Array.isArray(stock.history) || !stock.history.length) return [];
    const last = stock.history[stock.history.length - 1];
    const lastClose = safeNum(last && last.c);
    if (
      cachedSeriesStockId === stock.id &&
      cachedSeriesLen === stock.history.length &&
      cachedSeriesLastClose === lastClose &&
      cachedSeries.length === stock.history.length
    ) {
      return cachedSeries;
    }
    cachedSeries = computeTechSeries(stock.history);
    cachedSeriesStockId = stock.id;
    cachedSeriesLen = stock.history.length;
    cachedSeriesLastClose = lastClose;
    return cachedSeries;
  }

  /**
   * 在 K 線圖副圖切換列新增「日KD」與「MACD」兩顆按鈕
   */
  function ensureSubButtons() {
    const instBtn = document.getElementById('ksub-inst');
    if (!instBtn || !instBtn.parentElement) return;
    const wrap = instBtn.parentElement;
    wrap.classList.add('flex-wrap', 'gap-0.5');

    if (!document.getElementById('ksub-kd')) {
      const kdBtn = document.createElement('button');
      kdBtn.id = 'ksub-kd';
      kdBtn.type = 'button';
      kdBtn.textContent = '日KD';
      kdBtn.onclick = function () {
        if (typeof window.setKlineSub === 'function') window.setKlineSub('kd');
      };
      wrap.appendChild(kdBtn);
    }

    if (!document.getElementById('ksub-macd')) {
      const macdBtn = document.createElement('button');
      macdBtn.id = 'ksub-macd';
      macdBtn.type = 'button';
      macdBtn.textContent = 'MACD';
      macdBtn.onclick = function () {
        if (typeof window.setKlineSub === 'function') window.setKlineSub('macd');
      };
      wrap.appendChild(macdBtn);
    }

    updateSubButtonStyles();
  }

  function updateSubButtonStyles() {
    const modes = ['vol', 'inst', 'kd', 'macd'];
    const activeCls = 'px-2.5 sm:px-3 py-1 rounded-lg font-semibold bg-slate-800 text-white transition';
    const idleCls = 'px-2.5 sm:px-3 py-1 rounded-lg font-medium text-slate-400 hover:text-white transition';
    modes.forEach(function (m) {
      const btn = document.getElementById('ksub-' + m);
      if (btn) btn.className = (extSubMode === m) ? activeCls : idleCls;
    });
  }

  /**
   * 覆繪 K 線圖底部副圖為「日KD (9,3,3)」或「MACD (12,26,9)」
   * 完全對齊原 index.html drawKline() 的座標幾何，不動主圖與 X 軸日期
   */
  function renderExtendedSubChart() {
    if (extSubMode !== 'kd' && extSubMode !== 'macd') return;

    const sid = (typeof selectedStockId !== 'undefined') ? selectedStockId : null;
    const stock = (sid && typeof stockMap !== 'undefined' && stockMap) ? stockMap[sid] : null;
    if (!stock || !Array.isArray(stock.history) || !stock.history.length) return;

    const canvas = document.getElementById('klineCanvas');
    if (!canvas || !canvas.parentElement) return;
    const rect = canvas.parentElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const fullSeries = getStockTechSeries(stock);
    const data = fullSeries.slice(-60);
    const count = data.length;
    if (!count) return;

    const dpr = window.devicePixelRatio || 1;
    const ctx = canvas.getContext('2d');
    const W = rect.width;
    const H = rect.height;
    const padL = 10;
    const padR = 54;
    const padT = 18;
    const padB = 22;
    const mainH = (H - padT - padB) * 0.7;
    const subTop = padT + mainH + 14;
    const subH = (H - padT - padB) - mainH - 14;
    const plotW = W - padL - padR;
    const stepX = plotW / count;
    const barW = Math.max(3, stepX * 0.62);

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 乾淨清除副圖區域（保留上方主圖與下方 H-6 的 X 軸日期）
    ctx.fillStyle = '#020617';
    ctx.fillRect(padL - 2, subTop - 4, W - padL + 2, subH + 6);

    // 重繪主副圖分隔線
    ctx.strokeStyle = 'rgba(51,65,85,0.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, subTop - 5);
    ctx.lineTo(W - padR, subTop - 5);
    ctx.stroke();

    if (extSubMode === 'kd') {
      const yKd = function (v) {
        const clamped = Math.max(0, Math.min(100, v));
        return subTop + ((100 - clamped) / 100) * subH;
      };

      // 80 過熱線 / 50 中線 / 20 超跌線
      [
        { v: 80, col: 'rgba(244,63,94,0.45)', dash: [3, 3] },
        { v: 50, col: 'rgba(100,116,139,0.28)', dash: [2, 4] },
        { v: 20, col: 'rgba(16,185,129,0.45)', dash: [3, 3] }
      ].forEach(function (lv) {
        const y = yKd(lv.v);
        ctx.save();
        ctx.setLineDash(lv.dash);
        ctx.strokeStyle = lv.col;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(W - padR, y);
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = '#64748b';
        ctx.font = '10px Inter, sans-serif';
        ctx.fillText(String(lv.v), W - padR + 6, y + 3);
      });

      // D 線 (藍)
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      data.forEach(function (pt, i) {
        const x = padL + i * stepX + stepX / 2;
        const y = yKd(pt.d);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      // K 線 (黃)
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      data.forEach(function (pt, i) {
        const x = padL + i * stepX + stepX / 2;
        const y = yKd(pt.k);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      // 標記黃金交叉（紅點）與死亡交叉（綠點）
      data.forEach(function (pt, i) {
        if (!pt.kdGolden && !pt.kdDeath) return;
        const x = padL + i * stepX + stepX / 2;
        const y = yKd(pt.k);
        ctx.fillStyle = pt.kdGolden ? '#ef4444' : '#22c55e';
        ctx.beginPath();
        ctx.arc(x, y, 2.8, 0, Math.PI * 2);
        ctx.fill();
      });

      const lastPt = data[count - 1];
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '10px Inter, Noto Sans TC, sans-serif';
      ctx.fillText('日KD(9,3,3)  黃K:' + lastPt.k + '  藍D:' + lastPt.d, padL + 4, subTop + 9);
    } else if (extSubMode === 'macd') {
      let maxAbs = 0.01;
      data.forEach(function (pt) {
        maxAbs = Math.max(maxAbs, Math.abs(pt.dif), Math.abs(pt.dem), Math.abs(pt.osc));
      });
      maxAbs *= 1.15;

      const yMacd = function (v) {
        return subTop + ((maxAbs - v) / (2 * maxAbs)) * subH;
      };
      const yZero = yMacd(0);

      // 零軸線與右軸刻度
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(148,163,184,0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padL, yZero);
      ctx.lineTo(W - padR, yZero);
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = '#64748b';
      ctx.font = '10px Inter, sans-serif';
      const dec = maxAbs >= 10 ? 1 : 2;
      ctx.fillText('+' + maxAbs.toFixed(dec), W - padR + 5, subTop + 9);
      ctx.fillText('0', W - padR + 5, yZero + 3);
      ctx.fillText('-' + maxAbs.toFixed(dec), W - padR + 5, subTop + subH - 1);

      // OSC 動能柱狀體（擴大亮色 / 縮腳淡色）
      data.forEach(function (pt, i) {
        const cx = padL + i * stepX + stepX / 2;
        const yVal = yMacd(pt.osc);
        const h = Math.max(1, Math.abs(yVal - yZero));
        const top = pt.osc >= 0 ? yVal : yZero;
        if (pt.osc >= 0) {
          ctx.fillStyle = pt.osc >= pt.prevOsc ? 'rgba(239,68,68,0.82)' : 'rgba(239,68,68,0.38)';
        } else {
          ctx.fillStyle = pt.osc <= pt.prevOsc ? 'rgba(34,197,94,0.82)' : 'rgba(34,197,94,0.38)';
        }
        ctx.fillRect(cx - barW / 2, top, barW, h);
      });

      // DEM 訊號線 (藍)
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      data.forEach(function (pt, i) {
        const x = padL + i * stepX + stepX / 2;
        const y = yMacd(pt.dem);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      // DIF 快線 (黃)
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      data.forEach(function (pt, i) {
        const x = padL + i * stepX + stepX / 2;
        const y = yMacd(pt.dif);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();

      const lastM = data[count - 1];
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '10px Inter, Noto Sans TC, sans-serif';
      ctx.fillText(
        'MACD(12,26,9)  DIF:' + lastM.dif + '  DEM:' + lastM.dem + '  OSC:' + (lastM.osc > 0 ? '+' : '') + lastM.osc,
        padL + 4,
        subTop + 9
      );
    }

    // 補繪副圖上的垂直十字準星線
    const hoverIdx = (typeof klineHoverIdx === 'number') ? klineHoverIdx : -1;
    if (hoverIdx >= 0 && hoverIdx < count) {
      const cx = padL + hoverIdx * stepX + stepX / 2;
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(226,232,240,0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx, subTop - 4);
      ctx.lineTo(cx, subTop + subH);
      ctx.stroke();
    }

    ctx.restore();
  }

  /**
   * 評估「技術面五大燈號嚴選共振」並渲染白話檢核卡片
   */
  function renderResonancePanel() {
    const sid = (typeof selectedStockId !== 'undefined') ? selectedStockId : null;
    const stock = (sid && typeof stockMap !== 'undefined' && stockMap) ? stockMap[sid] : null;
    const klineCanvas = document.getElementById('klineCanvas');
    if (!stock || !klineCanvas) return;

    // 找到 K 線圖外層卡片，將共振面板優雅插在其正上方
    const klineCard = klineCanvas.closest('.glass-card');
    if (!klineCard || !klineCard.parentElement) return;

    let panel = document.getElementById('twTechResonanceCard');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'twTechResonanceCard';
      panel.className = 'glass-card rounded-2xl p-4 sm:p-5 space-y-3.5';
      klineCard.parentElement.insertBefore(panel, klineCard);
    }

    const series = getStockTechSeries(stock);
    const latest = series.length ? series[series.length - 1] : null;
    const prev = series.length >= 2 ? series[series.length - 2] : latest;

    const q = (typeof getDisplayQuote === 'function') ? getDisplayQuote(stock) : { price: safeNum(stock.close), changePct: safeNum(stock.change_pct) };
    const price = safeNum(q.price, safeNum(stock.close));
    const ma5 = safeNum(stock.ma5, price);
    const ma10 = safeNum(stock.ma10, price);
    const ma20 = safeNum(stock.ma20, price);
    const bias20 = safeNum(stock.bias20, ma20 > 0 ? ((price - ma20) / ma20) * 100 : 0);

    const kVal = latest ? latest.k : safeNum(stock.k, 50);
    const dVal = latest ? latest.d : safeNum(stock.d, 50);
    const kdGolden = latest ? latest.kdGolden : false;
    const kdDeath = latest ? latest.kdDeath : false;

    const dif = latest ? latest.dif : 0;
    const dem = latest ? latest.dem : 0;
    const osc = latest ? latest.osc : 0;
    const prevOsc = prev ? prev.osc : 0;
    const rsi14 = latest ? latest.rsi14 : 50;

    const volRatio = safeNum(stock.vol_ratio, 1);
    const fLots = safeNum(stock.foreign_lots, 0);
    const tLots = safeNum(stock.trust_lots, 0);
    const instSum = fLots + tLots;

    // ---- 1. 均線多頭結構 ----
    let c1;
    if (price >= ma5 && ma5 >= ma10 && ma10 >= ma20 && bias20 < 10) {
      c1 = { light: 'GREEN', title: '均線排列', term: '均線排列', val: '多頭排列', note: '站穩 5/10/20MA 且未過度乖離' };
    } else if (price >= ma10 && price >= ma20) {
      c1 = { light: 'GREEN', title: '均線排列', term: '均線排列', val: '站穩月線', note: bias20 >= 10 ? '多頭但月乖離偏大勿追高' : '短中期均線有支撐' };
      if (bias20 >= 10) c1.light = 'YELLOW';
    } else if (price >= ma20 * 0.985) {
      c1 = { light: 'YELLOW', title: '均線排列', term: '均線排列', val: '均線整理', note: '在 10MA～月線間震盪等方向' };
    } else {
      c1 = { light: 'RED', title: '均線排列', term: '均線排列', val: '跌破月線', note: '上方均線形成套牢反壓' };
    }

    // ---- 2. 日 KD (9,3,3) ----
    let c2;
    if (kdGolden && kVal < 75) {
      c2 = { light: 'GREEN', title: '日KD (9,3,3)', term: '日KD', val: 'K' + kVal + ' / D' + dVal, note: '剛出現黃金交叉，短線轉強！' };
    } else if (kVal > dVal && kVal < 80) {
      c2 = { light: 'GREEN', title: '日KD (9,3,3)', term: '日KD', val: 'K' + kVal + ' / D' + dVal, note: 'KD 向上多頭排列且未過熱' };
    } else if (kVal >= 80) {
      c2 = { light: 'YELLOW', title: '日KD (9,3,3)', term: '日KD', val: 'K' + kVal + ' / D' + dVal, note: '高檔過熱區，易震盪別硬追' };
    } else if (kVal <= 25 && kVal >= dVal - 3) {
      c2 = { light: 'YELLOW', title: '日KD (9,3,3)', term: '日KD', val: 'K' + kVal + ' / D' + dVal, note: '低檔超跌區，觀察止跌金叉' };
    } else {
      c2 = { light: 'RED', title: '日KD (9,3,3)', term: '日KD', val: 'K' + kVal + ' / D' + dVal, note: kdDeath ? '剛出現死亡交叉，短線轉弱' : 'K在D下方，短線動能偏弱' };
    }

    // ---- 3. MACD (12,26,9) ----
    let c3;
    const oscTxt = (osc > 0 ? '+' : '') + osc.toFixed(2);
    if (osc > 0 && osc >= prevOsc) {
      c3 = { light: 'GREEN', title: 'MACD 趨勢', term: 'MACD', val: '紅柱 ' + oscTxt, note: dif >= 0 ? '零軸上紅柱擴大，波段強勢' : '翻紅起漲，波段動能轉多' };
    } else if (osc > 0) {
      c3 = { light: 'YELLOW', title: 'MACD 趨勢', term: 'MACD', val: '紅柱 ' + oscTxt, note: '仍偏多但紅柱略縮，留意力道' };
    } else if (osc > prevOsc) {
      c3 = { light: 'YELLOW', title: 'MACD 趨勢', term: 'MACD', val: '綠柱 ' + oscTxt, note: '綠柱縮腳收斂，等翻紅確認' };
    } else {
      c3 = { light: 'RED', title: 'MACD 趨勢', term: 'MACD', val: '綠柱 ' + oscTxt, note: '綠柱擴大，波段空方賣壓重' };
    }

    // ---- 4. 14日 RSI ----
    let c4;
    if (rsi14 >= 52 && rsi14 <= 74) {
      c4 = { light: 'GREEN', title: '14日 RSI', term: 'RSI', val: String(rsi14), note: '買盤穩健主導（健康多頭區）' };
    } else if (rsi14 > 74) {
      c4 = { light: 'YELLOW', title: '14日 RSI', term: 'RSI', val: String(rsi14), note: '短線過熱區，拉回機率提高' };
    } else if (rsi14 >= 45) {
      c4 = { light: 'YELLOW', title: '14日 RSI', term: 'RSI', val: String(rsi14), note: '多空力道拉鋸，尚未表態' };
    } else {
      c4 = { light: 'RED', title: '14日 RSI', term: 'RSI', val: String(rsi14), note: '空方力道偏強，切忌亂接刀' };
    }

    // ---- 5. 量價與法人共振 ----
    let c5;
    const chgPct = safeNum(q.changePct, 0);
    if (fLots > 0 && tLots > 0 && !(chgPct < -2 && volRatio > 1.8)) {
      c5 = { light: 'GREEN', title: '量價法人共振', term: '量價法人共振', val: '量' + volRatio.toFixed(1) + 'x · 土洋合買', note: '外資投信同步進場，籌碼最穩' };
    } else if (instSum > 0 && volRatio >= 0.85 && chgPct >= -1) {
      c5 = { light: 'GREEN', title: '量價法人共振', term: '量價法人共振', val: '量' + volRatio.toFixed(1) + 'x · 法人偏買', note: '法人淨買超且量價結構正常' };
    } else if (chgPct < -2 && volRatio >= 1.6) {
      c5 = { light: 'RED', title: '量價法人共振', term: '量價法人共振', val: '量' + volRatio.toFixed(1) + 'x · 爆量收黑', note: '出量下殺警戒，主力疑出貨' };
    } else if (fLots < 0 && tLots < 0) {
      c5 = { light: 'RED', title: '量價法人共振', term: '量價法人共振', val: '量' + volRatio.toFixed(1) + 'x · 土洋同賣', note: '外資與投信同步站賣方' };
    } else {
      c5 = { light: 'YELLOW', title: '量價法人共振', term: '量價法人共振', val: '量' + volRatio.toFixed(1) + 'x · 籌碼分歧', note: '量縮觀望或土洋對作，再等訊號' };
    }

    const checks = [c1, c2, c3, c4, c5];
    const greenCnt = checks.filter(function (x) { return x.light === 'GREEN'; }).length;
    const redCnt = checks.filter(function (x) { return x.light === 'RED'; }).length;

    // 共振嚴選總評（寧缺勿濫提高勝率）
    let verdictBadge = '';
    let verdictText = '';
    let borderTint = 'border-slate-800';
    if (greenCnt === 5) {
      verdictBadge = '<span class="px-3 py-1 text-xs font-extrabold rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-400/60">🔥 5/5 五燈全亮・高勝率嚴選共振</span>';
      verdictText = '五大技術與籌碼指標全面站在多方且未過熱，屬於「寧缺勿濫」等級的優質結構，可搭配上方買進區間分批佈局並嚴守停損。';
      borderTint = 'border-emerald-500/45';
    } else if (greenCnt === 4 && redCnt === 0) {
      verdictBadge = '<span class="px-3 py-1 text-xs font-extrabold rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/45">🟢 4/5 四燈共振・偏多優質結構</span>';
      verdictText = '主趨勢與多數動能指標同步偏多，沒有紅燈破綻；若現價落在買進區間內，具備良好的風報比。';
      borderTint = 'border-emerald-500/35';
    } else if (greenCnt >= 3 && redCnt <= 1) {
      verdictBadge = '<span class="px-3 py-1 text-xs font-bold rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/40">🟡 ' + greenCnt + '/5 條件尚缺・建議等共振補齊</span>';
      verdictText = '部分指標偏多但尚未形成全面共振，急著進場容易被震盪洗出場；建議掛單埋伏或等剩餘黃燈轉綠再出手。';
      borderTint = 'border-amber-500/35';
    } else {
      verdictBadge = '<span class="px-3 py-1 text-xs font-bold rounded-full bg-rose-500/15 text-rose-300 border border-rose-500/45">🔴 ' + greenCnt + '/5 技術面偏弱・嚴守空手避雷</span>';
      verdictText = '多數技術指標偏空或出現轉弱紅燈，此時出手勝率偏低，請把資金留給 4～5 燈共振的強勢股！';
      borderTint = 'border-rose-500/35';
    }

    const styleMap = {
      GREEN:  { icon: '🟢', box: 'bg-emerald-950/25 border-emerald-500/35', valCls: 'text-emerald-300' },
      YELLOW: { icon: '🟡', box: 'bg-amber-950/20 border-amber-500/30',     valCls: 'text-amber-300' },
      RED:    { icon: '🔴', box: 'bg-rose-950/25 border-rose-500/35',       valCls: 'text-rose-300' }
    };

    const cardsHtml = checks.map(function (c) {
      const st = styleMap[c.light];
      return (
        '<div class="rounded-xl border p-3 flex flex-col justify-between space-y-1.5 ' + st.box + '">' +
          '<div class="flex items-center justify-between gap-1">' +
            '<span class="text-xs font-bold text-slate-200 term-help" data-tech-term="' + c.term + '">' + c.title + '</span>' +
            '<span class="text-sm leading-none">' + st.icon + '</span>' +
          '</div>' +
          '<div class="text-xs sm:text-sm font-extrabold tabular-nums ' + st.valCls + '">' + c.val + '</div>' +
          '<div class="text-[11px] text-slate-400 leading-snug">' + c.note + '</div>' +
        '</div>'
      );
    }).join('');

    panel.className = 'glass-card rounded-2xl p-4 sm:p-5 space-y-3.5 ' + borderTint;
    panel.innerHTML =
      '<div class="flex flex-wrap items-center justify-between gap-2">' +
        '<div>' +
          '<h3 class="text-sm sm:text-base font-bold text-white">🧭 技術面五大燈號・高勝率嚴選共振</h3>' +
          '<p class="text-[11px] text-slate-400">綜合均線、日KD、MACD、RSI 與量價法人交叉驗證（點擊名詞可看白話解釋）</p>' +
        '</div>' +
        verdictBadge +
      '</div>' +
      '<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">' + cardsHtml + '</div>' +
      '<div class="bg-slate-950/85 border border-slate-800 rounded-xl px-3.5 py-2.5 text-xs text-slate-300 leading-relaxed flex flex-wrap items-center justify-between gap-2">' +
        '<span>💡 ' + verdictText + '</span>' +
        '<div class="flex items-center gap-1.5 shrink-0">' +
          '<button type="button" data-quick-sub="kd" class="px-2.5 py-1 text-[11px] font-semibold rounded-lg bg-slate-800 hover:bg-slate-700 text-amber-300 border border-slate-700 transition">看日KD線 ↘</button>' +
          '<button type="button" data-quick-sub="macd" class="px-2.5 py-1 text-[11px] font-semibold rounded-lg bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700 transition">看MACD ↘</button>' +
        '</div>' +
      '</div>';
  }

  /**
   * 擴充 K 線圖滑鼠懸浮框，補上當日 KD / RSI / MACD 數值
   */
  function appendTechToTooltip() {
    const tip = document.getElementById('klineTooltip');
    if (!tip || tip.classList.contains('hidden')) return;
    const hoverIdx = (typeof klineHoverIdx === 'number') ? klineHoverIdx : -1;
    if (hoverIdx < 0) return;

    const sid = (typeof selectedStockId !== 'undefined') ? selectedStockId : null;
    const stock = (sid && typeof stockMap !== 'undefined' && stockMap) ? stockMap[sid] : null;
    if (!stock || !Array.isArray(stock.history) || !stock.history.length) return;

    const slice = getStockTechSeries(stock).slice(-60);
    const pt = slice[hoverIdx];
    if (!pt) return;

    const oldRow = tip.querySelector('.tw-tech-tip-row');
    if (oldRow) oldRow.remove();

    const oscColor = pt.osc >= 0 ? 'text-red-400' : 'text-emerald-400';
    const kdTag = pt.kdGolden
      ? ' <span class="text-red-400 font-bold">★金叉</span>'
      : (pt.kdDeath ? ' <span class="text-emerald-400 font-bold">▼死叉</span>' : '');

    tip.insertAdjacentHTML(
      'beforeend',
      '<div class="tw-tech-tip-row pt-1 mt-1 border-t border-slate-800 tabular-nums text-slate-300">' +
        '<div>KD <span class="text-amber-300">K' + pt.k + '</span>/<span class="text-sky-300">D' + pt.d + '</span>' + kdTag + ' · RSI <span class="text-white">' + pt.rsi14 + '</span></div>' +
        '<div>MACD DIF ' + pt.dif + ' · OSC <span class="' + oscColor + ' font-bold">' + (pt.osc > 0 ? '+' : '') + pt.osc + '</span></div>' +
      '</div>'
    );
  }

  /**
   * 掛鉤原本的單股指令卡與 K 線函式（完全不破壞原有邏輯）
   */
  function hookCoreFunctions() {
    if (typeof window.setKlineSub === 'function') {
      const origSetSub = window.setKlineSub;
      window.setKlineSub = function (mode) {
        extSubMode = mode;
        if (mode === 'vol' || mode === 'inst') {
          origSetSub.call(this, mode);
          updateSubButtonStyles();
        } else {
          updateSubButtonStyles();
          if (typeof window.drawKline === 'function') window.drawKline();
        }
      };
    }

    if (typeof window.drawKline === 'function') {
      const origDraw = window.drawKline;
      window.drawKline = function () {
        origDraw.apply(this, arguments);
        ensureSubButtons();
        renderExtendedSubChart();
      };
    }

    if (typeof window.onKlineHover === 'function') {
      const origHover = window.onKlineHover;
      window.onKlineHover = function () {
        origHover.apply(this, arguments);
        appendTechToTooltip();
      };
    }

    if (typeof window.renderCommandTab === 'function') {
      const origRenderCmd = window.renderCommandTab;
      window.renderCommandTab = function () {
        origRenderCmd.apply(this, arguments);
        ensureSubButtons();
        renderResonancePanel();
        renderExtendedSubChart();
      };
    }
  }

  function bindEvents() {
    document.addEventListener('click', function (e) {
      const termEl = e.target.closest('[data-tech-term]');
      if (termEl) {
        openTechGlossary(termEl.getAttribute('data-tech-term'));
        return;
      }

      const quickBtn = e.target.closest('[data-quick-sub]');
      if (quickBtn) {
        const mode = quickBtn.getAttribute('data-quick-sub');
        if (typeof window.setKlineSub === 'function') window.setKlineSub(mode);
        const canvas = document.getElementById('klineCanvas');
        if (canvas) canvas.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  }

  window.TWTechPanel = {
    compute: computeTechSeries,
    refresh: function () {
      ensureSubButtons();
      renderResonancePanel();
      renderExtendedSubChart();
    }
  };

  // 立即掛鉤，確保比 initApp() 的非同步資料載入更早接上
  hookCoreFunctions();
  bindEvents();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      ensureSubButtons();
      renderResonancePanel();
    });
  } else {
    ensureSubButtons();
    renderResonancePanel();
  }
})();
