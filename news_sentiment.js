/**
 * ============================================================================
 * 台股 AI 紀律決策戰情室 — 個股即時新聞＋AI 利多／利空判讀外掛 (news_sentiment.js)
 * ----------------------------------------------------------------------------
 * 功能說明：
 * 1. 零侵入式設計：完全不動原本 index.html 與其他外掛，自動掛載於「分頁 3：
 *    單股買賣指令卡」之防雷掃描儀 (#twRiskShieldCard) 正下方。
 * 2. 雙新聞來源自動備援（內建 30 分鐘瀏覽器快取）：
 *    - 主力：透過 GAS 轉接站 (action=stock_news) 抓取 Google News 台灣即時財經新聞
 *    - 備援：自動向 FinMind (TaiwanStockNews) 補抓台股個股新聞（免更新 GAS 也能先用）
 * 3. 混合式 AI 利多／利空判讀引擎：
 *    - 內建台股財經語意加權詞庫（含反轉片語防誤判，例如「利空出盡」「由虧轉盈」）
 *    - 自動交叉比對「新聞情緒 vs. 今日股價量價」：主動揪出「⚠️ 利多不漲（見光死）」
 *      與「👀 利空不跌（有人低接）」兩大實戰關鍵背離！
 *    - 支援一鍵「🤖 AI 深度統整」（已填 Gemini API Key 呼叫真 AI，未填則用進階規則統整）
 * ============================================================================
 */
(function () {
  'use strict';

  const CACHE_KEY = 'tw_quant_news_sentiment_cache_v1';
  const COLLAPSE_KEY = 'tw_quant_news_sentiment_collapsed_v1';
  const CACHE_TTL_MS = 30 * 60 * 1000; // 新聞快取 30 分鐘
  const MAX_CACHE_STOCKS = 40;

  // 小白名詞白話辭典擴充
  const NEWS_GLOSSARY = {
    '利多出盡': '【利多出盡（見光死）】公司明明公布超好的消息（例如營收創高、接到大單），但當天股價卻「開高走低」或「爆量收黑」。這代表主力早在新聞曝光前就先買好了，趁散戶看到新聞衝進去買的時候順勢倒貨！看到這種背離千萬別追高。',
    '利空不跌': '【利空不跌（測底成功）】公司出現壞消息，照理說應該大跌，但股價卻撐住甚至收紅、法人還在買。代表市場早就提前反應完壞消息了，籌碼落到有實力的大戶手上，往往是轉強前兆。'
  };

  // 反轉保護片語（優先判讀，避免把「由虧轉盈」「利空出盡」誤判為利空）
  const REVERSAL_PHRASES = [
    { re: /利空出盡|不畏利空|無視利空|擺脫陰霾|走出谷底|營運落底|谷底反彈|谷底翻揚/g, score: 2, tag: '利空出盡' },
    { re: /由虧轉盈|轉虧為盈|虧損收斂|止跌回穩|止跌反彈/g, score: 2, tag: '轉虧為盈/止跌' },
    { re: /利多出盡|利多不漲|見光死|漲多拉回|獲利了結賣壓/g, score: -2, tag: '利多出盡警戒' },
    { re: /不如預期|低於預期|未達預期|遜於預期/g, score: -2, tag: '低於預期' }
  ];

  // 台股財經利多關鍵字詞庫（依強度分級）
  const BULL_RULES = [
    { score: 3, words: ['創歷史新高', '創同期新高', '營收創高', '營收創新高', '獲利創高', 'EPS創高', '大賺', '倍增', '翻倍', '激增', '暴增', '狂飆', '飆漲停', '亮燈漲停', '鎖漲停', '奪大單', '搶下大單', '接單爆滿', '訂單滿手', '滿載', '法說報喜', '財報報喜', '上調財測', '上修財測', '調升目標價', '外資喊買', '外資大買', '投信大買', '秒填息', '庫藏股', '轉盈', '打入輝達', 'AI大單'] },
    { score: 2, words: ['年增', '月增', '雙增', '三率三升', '毛利率攀升', '獲利看增', '業績看旺', '展望樂觀', '看旺', '強勁', '創新高', '新高', '擴產', '漲價', '缺貨', '供不應求', '受惠', '大單', '突破', '強漲', '勁揚', '大漲', '走強', '優於預期', '超乎預期', '買超', '加碼', '力挺', '點火', '領攻', '配息新高', '高殖利率'] },
    { score: 1, words: ['成長', '走揚', '翻紅', '回溫', '增溫', '樂觀', '正面', '看俏', '看好', '穩健', '擴張', '續強', '站上', '支撐', '填息', '買氣', '活絡', '助攻', '發威', '衝高'] }
  ];

  // 台股財經利空關鍵字詞庫（依強度分級）
  const BEAR_RULES = [
    { score: -3, words: ['暴雷', '腰斬', '虧損擴大', '大虧', '由盈轉虧', '重摔', '重挫', '暴跌', '崩跌', '跌停', '亮綠燈', '砍單', '掉單', '下修財測', '下調財測', '降評', '調降目標價', '外資大賣', '外資狂賣', '倒貨', '停工', '火災', '爆炸', '違約', '掏空', '重罰', '起訴', '制裁', '禁令', '高關稅', '關稅重擊', '下市', '處置股', '關禁閉'] },
    { score: -2, words: ['衰退', '年減', '月減', '雙減', '大減', '萎縮', '虧損', '毛利率下滑', '獲利下滑', '疲弱', '承壓', '賣壓', '急殺', '下殺', '破底', '創新低', '跌破', '跳水', '出貨', '土洋同賣', '賣超', '調節', '套牢', '增資稀釋', '營收失色', '示警', '警訊', '保守看待', '展望保守', '庫存過高'] },
    { score: -1, words: ['震盪', '拉回', '修正', '走弱', '翻黑', '收黑', '觀望', '雜音', '壓力', '隱憂', '變數', '放緩', '降溫', '熄火', '疲軟', '小跌', '走跌', '疑慮'] }
  ];

  let newsCache = {};  // { [stockId]: { ts, source, items } }
  let inFlight = {};   // { [stockId]: Promise }
  let aiDeepMap = {};  // { [stockId]: { loading, html } }
  let isCollapsed = false;

  try {
    isCollapsed = localStorage.getItem(COLLAPSE_KEY) === '1';
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') newsCache = parsed;
    }
  } catch (e) {}

  function saveCache() {
    try {
      const keys = Object.keys(newsCache);
      if (keys.length > MAX_CACHE_STOCKS) {
        keys
          .sort(function (a, b) { return (newsCache[a].ts || 0) - (newsCache[b].ts || 0); })
          .slice(0, keys.length - MAX_CACHE_STOCKS)
          .forEach(function (k) { delete newsCache[k]; });
      }
      localStorage.setItem(CACHE_KEY, JSON.stringify(newsCache));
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

  function safeUrl(u) {
    const s = String(u || '').trim();
    return /^https?:\/\//i.test(s) ? s : '#';
  }

  function getGasEndpoint() {
    try {
      if (typeof getGasUrl === 'function') return (getGasUrl() || '').trim();
    } catch (e) {}
    return '';
  }

  function getFinMindToken() {
    try {
      if (typeof cfg !== 'undefined' && cfg && cfg.finmindToken) return String(cfg.finmindToken).trim();
    } catch (e) {}
    return '';
  }

  function getGeminiKey() {
    try {
      if (typeof cfg !== 'undefined' && cfg && cfg.geminiKey) return String(cfg.geminiKey).trim();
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

  function isFresh(entry) {
    return !!(entry && entry.ts && (Date.now() - entry.ts < CACHE_TTL_MS) && Array.isArray(entry.items));
  }

  /**
   * 格式化相對時間（例如：3小時前、2天前）
   */
  function fmtRelTime(ts, pubDate) {
    if (ts && Number.isFinite(ts) && ts > 0) {
      const diffMin = Math.floor((Date.now() - ts) / 60000);
      if (diffMin < 1) return '剛剛';
      if (diffMin < 60) return diffMin + '分鐘前';
      const diffHr = Math.floor(diffMin / 60);
      if (diffHr < 24) return diffHr + '小時前';
      const diffDay = Math.floor(diffHr / 24);
      if (diffDay <= 30) return diffDay + '天前';
      return new Date(ts).toISOString().slice(0, 10);
    }
    if (pubDate) return String(pubDate).slice(0, 10);
    return '近期';
  }

  /**
   * 單則新聞標題利多／利空語意分析
   */
  function analyzeHeadline(title) {
    let text = String(title || '');
    let score = 0;
    const hitBull = [];
    const hitBear = [];

    // 1. 先偵測反轉保護片語並移除，避免重複扣分或加分
    REVERSAL_PHRASES.forEach(function (rule) {
      const m = text.match(rule.re);
      if (m && m.length) {
        score += rule.score;
        if (rule.score > 0) hitBull.push(rule.tag);
        else hitBear.push(rule.tag);
        text = text.replace(rule.re, ' ');
      }
    });

    // 2. 掃描利多詞庫
    BULL_RULES.forEach(function (grp) {
      grp.words.forEach(function (w) {
        if (text.indexOf(w) !== -1) {
          score += grp.score;
          if (hitBull.length < 3) hitBull.push(w);
        }
      });
    });

    // 3. 掃描利空詞庫
    BEAR_RULES.forEach(function (grp) {
      grp.words.forEach(function (w) {
        if (text.indexOf(w) !== -1) {
          score += grp.score;
          if (hitBear.length < 3) hitBear.push(w);
        }
      });
    });

    let label = 'NEUTRAL';
    if (score >= 2) label = 'BULL';
    else if (score <= -2) label = 'BEAR';

    return {
      score: score,
      label: label,
      hitBull: hitBull,
      hitBear: hitBear
    };
  }

  /**
   * 綜合整批新聞情緒 + 交叉比對今日價量（偵測利多不漲／利空不跌）
   */
  function summarizeNewsPack(stock, items) {
    const analyzed = (items || []).map(function (it) {
      return Object.assign({}, it, { sentiment: analyzeHeadline(it.title) });
    });

    let bullCnt = 0;
    let bearCnt = 0;
    let neuCnt = 0;
    let weightedSum = 0;

    analyzed.forEach(function (it, idx) {
      // 越新的新聞權重略高（前 3 則權重 1.3 倍）
      const w = idx < 3 ? 1.3 : 1.0;
      weightedSum += it.sentiment.score * w;
      if (it.sentiment.label === 'BULL') bullCnt++;
      else if (it.sentiment.label === 'BEAR') bearCnt++;
      else neuCnt++;
    });

    const total = analyzed.length;
    const avgScore = total > 0 ? (weightedSum / total) : 0;

    let overall = {
      code: 'NEUTRAL',
      badge: '⚖️ 消息面中性・多空平穩',
      badgeCls: 'bg-slate-800 text-slate-200 border-slate-600',
      borderCls: 'border-slate-700/80',
      shortText: '近期新聞多為例行資訊或多空消息參半，股價主要依技術面與法人籌碼定勝負。'
    };

    if (total === 0) {
      overall = {
        code: 'NONE',
        badge: '📭 近期無重大焦點新聞',
        badgeCls: 'bg-slate-800 text-slate-400 border-slate-700',
        borderCls: 'border-slate-800',
        shortText: '近兩週無明顯媒體焦點新聞，屬於安靜走籌碼與技術面的標的。'
      };
    } else if (avgScore >= 1.6 || (bullCnt >= 3 && bearCnt === 0)) {
      overall = {
        code: 'STRONG_BULL',
        badge: '🔥 媒體明顯偏利多 (' + bullCnt + '利多/' + bearCnt + '利空)',
        badgeCls: 'bg-red-500/20 text-red-300 border-red-500/55',
        borderCls: 'border-red-500/40',
        shortText: '近期新聞普遍報喜（營收成長、訂單或法人看好為主），市場氣氛熱絡偏多。'
      };
    } else if (avgScore >= 0.45) {
      overall = {
        code: 'MILD_BULL',
        badge: '🌤️ 消息面溫和偏多 (' + bullCnt + '利多/' + bearCnt + '利空)',
        badgeCls: 'bg-amber-500/20 text-amber-200 border-amber-500/45',
        borderCls: 'border-amber-500/35',
        shortText: '正面消息略多於負面，具備題材與基本面支撐，搭配技術面多頭時勝率更佳。'
      };
    } else if (avgScore <= -1.6 || (bearCnt >= 3 && bullCnt === 0)) {
      overall = {
        code: 'STRONG_BEAR',
        badge: '🚨 重大利空警戒 (' + bearCnt + '利空/' + bullCnt + '利多)',
        badgeCls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/55',
        borderCls: 'border-emerald-500/45',
        shortText: '近期負面或衰退相關新聞偏多！空手者切忌急著搶反彈，持股務必守緊絕對停損價。'
      };
    } else if (avgScore <= -0.45) {
      overall = {
        code: 'MILD_BEAR',
        badge: '🌧️ 消息面偏空留意 (' + bearCnt + '利空/' + bullCnt + '利多)',
        badgeCls: 'bg-sky-500/15 text-sky-300 border-sky-500/45',
        borderCls: 'border-sky-500/35',
        shortText: '近期有部分負面雜音或獲利調節消息，進場前請先確認未跌破關鍵均線與防雷盾。'
      };
    }

    // 關鍵實戰交叉比對：新聞情緒 vs. 股價真實反應（揪出利多出盡／利空不跌）
    let divergence = null;
    if (stock && total > 0) {
      const q = (typeof getDisplayQuote === 'function')
        ? getDisplayQuote(stock)
        : { price: safeNum(stock.close), changePct: safeNum(stock.change_pct) };
      const chgPct = safeNum(q.changePct, 0);
      const price = safeNum(q.price, safeNum(stock.close));
      const ma10 = safeNum(stock.ma10, 0);
      const volRatio = safeNum(stock.vol_ratio, 1);
      const instNet = safeNum(stock.foreign_lots, 0) + safeNum(stock.trust_lots, 0);

      if ((overall.code === 'STRONG_BULL' || overall.code === 'MILD_BULL') &&
          ((chgPct <= -1.5 && volRatio >= 1.3) || (ma10 > 0 && price < ma10 && chgPct < 0))) {
        divergence = {
          type: 'SELL_NEWS',
          term: '利多出盡',
          cls: 'bg-rose-950/55 border-rose-500/50 text-rose-200',
          text: '⚠️ <strong>小心「<span class="term-help" data-news-term="利多出盡">利多出盡</span>（見光死）」警訊！</strong>新聞面明明偏多，但股價卻逆勢下跌（' + (chgPct > 0 ? '+' : '') + chgPct.toFixed(2) + '%），代表大戶可能趁好消息偷出貨，切忌只看利多新聞就衝進去追高！'
        };
      } else if ((overall.code === 'STRONG_BEAR' || overall.code === 'MILD_BEAR') &&
          chgPct >= 1.0 && instNet > 0) {
        divergence = {
          type: 'BUY_FEAR',
          term: '利空不跌',
          cls: 'bg-amber-950/45 border-amber-500/45 text-amber-200',
          text: '👀 <strong>偵測到「<span class="term-help" data-news-term="利空不跌">利空不跌</span>」現象！</strong>雖然新聞偏空，但今日股價反而逆勢收紅（+' + chgPct.toFixed(2) + '%）且外資／投信呈現淨買超，代表壞消息可能已提前反映，可列入觀察名單等站穩 10MA。'
        };
      } else if ((overall.code === 'STRONG_BULL' || overall.code === 'MILD_BULL') && chgPct > 0 && instNet > 0) {
        divergence = {
          type: 'SYNC_BULL',
          term: '',
          cls: 'bg-emerald-950/35 border-emerald-500/40 text-emerald-200',
          text: '✅ <strong>消息面與價量籌碼「正向共振」</strong>：利多新聞搭配股價收紅與法人買超，屬於真材實料的資金認同；操作上只需守好「買進區間」避免追高即可。'
        };
      }
    }

    return {
      analyzed: analyzed,
      bullCnt: bullCnt,
      bearCnt: bearCnt,
      neuCnt: neuCnt,
      total: total,
      overall: overall,
      divergence: divergence
    };
  }

  /**
   * 抓取個股新聞：優先透過 GAS 抓 Google News Taiwan RSS，失敗自動切換 FinMind TaiwanStockNews
   */
  async function fetchStockNews(stock, forceRefresh) {
    if (!stock || !stock.id) return null;
    const sid = String(stock.id).trim().toUpperCase();
    const sname = (stock.name && stock.name !== '台股 ' + sid) ? String(stock.name).trim() : '';

    if (!forceRefresh && isFresh(newsCache[sid])) {
      return newsCache[sid];
    }
    if (inFlight[sid]) return inFlight[sid];

    const task = (async function () {
      let items = [];
      let sourceLabel = '';

      // 1. 優先向 GAS V3/V4 抓 Google News 台灣即時新聞
      const gasUrl = getGasEndpoint();
      if (gasUrl) {
        try {
          const sep = gasUrl.indexOf('?') !== -1 ? '&' : '?';
          const url = gasUrl + sep + 'action=stock_news&id=' + encodeURIComponent(sid) +
            '&name=' + encodeURIComponent(sname) + '&t=' + Date.now();
          const res = await fetch(url);
          if (res.ok) {
            const json = await res.json();
            if (json && json.ok && json.feature === 'stock_news' && Array.isArray(json.items) && json.items.length > 0) {
              items = json.items;
              sourceLabel = 'Google News 台灣即時';
            }
          }
        } catch (e) {}
      }

      // 2. 備援：向 FinMind TaiwanStockNews 抓取近期台股新聞
      if (!items.length) {
        try {
          const startDt = new Date();
          startDt.setDate(startDt.getDate() - 21);
          const startStr = startDt.toISOString().slice(0, 10);
          const tok = getFinMindToken();
          const fmUrl = 'https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockNews&data_id=' +
            encodeURIComponent(sid) + '&start_date=' + startStr +
            (tok ? '&token=' + encodeURIComponent(tok) : '');
          const res = await fetch(fmUrl);
          if (res.ok) {
            const json = await res.json();
            if (json && json.status === 200 && Array.isArray(json.data) && json.data.length > 0) {
              const seen = {};
              items = json.data
                .slice()
                .reverse()
                .filter(function (r) {
                  const t = String(r.title || '').trim();
                  if (!t || seen[t]) return false;
                  seen[t] = true;
                  return true;
                })
                .slice(0, 10)
                .map(function (r) {
                  const dt = new Date(String(r.date || '').replace(' ', 'T') + '+08:00');
                  return {
                    title: String(r.title || '').trim(),
                    link: String(r.link || '').trim(),
                    source: String(r.source || 'FinMind 財經新聞').trim(),
                    pubDate: String(r.date || ''),
                    ts: isNaN(dt.getTime()) ? 0 : dt.getTime()
                  };
                });
              sourceLabel = 'FinMind 台灣財經新聞';
            }
          }
        } catch (e) {}
      }

      const record = {
        ts: Date.now(),
        source: sourceLabel || '暫無新聞回傳',
        items: items
      };
      if (items.length > 0) {
        newsCache[sid] = record;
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
   * 內建進階規則白話新聞總結（免 Gemini Key 也能立刻給出清楚操作判讀）
   */
  function buildOfflineDeepSummary(stock, pack) {
    const bullNews = pack.analyzed.filter(function (x) { return x.sentiment.label === 'BULL'; });
    const bearNews = pack.analyzed.filter(function (x) { return x.sentiment.label === 'BEAR'; });
    const tp = stock.trade_plan || {};

    const bullLine = bullNews.length
      ? ('<li><strong>🔥 主要利多焦點（' + bullNews.length + ' 則）：</strong>' +
          bullNews.slice(0, 2).map(function (n) { return '「' + escHtml(n.title) + '」'; }).join('、') + '。</li>')
      : '<li><strong>🔥 主要利多焦點：</strong>近期尚未出現重大爆發性利多標題。</li>';

    const bearLine = bearNews.length
      ? ('<li><strong>⚠️ 主要利空／風險焦點（' + bearNews.length + ' 則）：</strong>' +
          bearNews.slice(0, 2).map(function (n) { return '「' + escHtml(n.title) + '」'; }).join('、') + '。</li>')
      : '<li><strong>⚠️ 主要利空／風險焦點：</strong>近兩週未見明顯財報暴雷、掉單或重大利空報導。</li>';

    const actionTip = (pack.overall.code === 'STRONG_BEAR' || pack.overall.code === 'MILD_BEAR')
      ? '消息面偏空時，千萬不要因為看到股價變便宜就去接刀；已持有者嚴守絕對停損價 <strong>' + (tp.stop_loss || '--') + ' 元</strong>。'
      : '消息面可當加分輔助，但下單依然必須以「買進區間 <strong>' + (tp.entry_low || '--') + '～' + (tp.entry_high || '--') + ' 元</strong>」與「絕對停損 <strong>' + (tp.stop_loss || '--') + ' 元</strong>」為準，避免看到利多新聞就追高！';

    return (
      '<div class="space-y-1.5">' +
        '<div class="font-bold text-indigo-300">🤖 AI 新聞白話統整（內建台股財經語意引擎）</div>' +
        '<ul class="list-disc pl-4 space-y-1 text-slate-200">' +
          bullLine +
          bearLine +
          '<li><strong>🎯 給小白的實戰建議：</strong>' + actionTip + '</li>' +
        '</ul>' +
        '<div class="text-[10px] text-slate-400">💡 若在右上角 ⚙️ 填入免費 Gemini API Key，點此按鈕將自動升級為 Gemini 真 AI 深度拆解新聞真偽。</div>' +
      '</div>'
    );
  }

  /**
   * 點擊「🤖 AI 深度統整新聞」按鈕：有 Gemini Key 呼叫 Gemini，否則使用內建統整
   */
  async function runAiNewsDigest(stock) {
    if (!stock) return;
    const cached = newsCache[stock.id];
    const items = (cached && Array.isArray(cached.items)) ? cached.items : [];
    const pack = summarizeNewsPack(stock, items);

    if (!items.length) {
      aiDeepMap[stock.id] = {
        loading: false,
        html: '<div class="text-slate-400">目前無近期新聞可供 AI 判讀，建議更新 GAS 轉接站後按「🔄 重抓新聞」。</div>'
      };
      renderNewsCard(stock, false);
      return;
    }

    const key = getGeminiKey();
    if (!key) {
      aiDeepMap[stock.id] = { loading: false, html: buildOfflineDeepSummary(stock, pack) };
      renderNewsCard(stock, false);
      return;
    }

    aiDeepMap[stock.id] = {
      loading: true,
      html: '<div class="text-indigo-300 animate-pulse">🤖 Gemini AI 正在逐則閱讀這 ' + items.length + ' 篇新聞並比對股價籌碼，請稍候...</div>'
    };
    renderNewsCard(stock, false);

    const q = (typeof getDisplayQuote === 'function')
      ? getDisplayQuote(stock)
      : { price: safeNum(stock.close), changePct: safeNum(stock.change_pct) };
    const headlinesText = items.slice(0, 10).map(function (it, i) {
      return (i + 1) + '. [' + it.source + ' / ' + fmtRelTime(it.ts, it.pubDate) + '] ' + it.title;
    }).join('\n');

    const prompt =
      '你是一位專門保護台灣股市新手的專業財經分析師（繁體中文、極度白話、約 220 字內、條列清楚）。\n' +
      '標的：' + stock.id + ' ' + stock.name + '，現價 ' + q.price + '（漲跌 ' + (q.changePct > 0 ? '+' : '') + q.changePct + '%），' +
      '外資 ' + stock.foreign_lots + ' 張、投信 ' + stock.trust_lots + ' 張、評分 ' + stock.score + '/100。\n' +
      '以下是最新抓到的新聞標題：\n' + headlinesText + '\n\n' +
      '請幫我做 3 點白話判讀：\n' +
      '1. **整體新聞定調**（實質利多／題材炒作／實質利空／中性）\n' +
      '2. **有沒有「利多出盡（見光死）」或「利空不跌」的陷阱？**（對照今日股價與法人動向）\n' +
      '3. **給新手的一句話操作提醒**（強調風險控管，不保證獲利）。';

    try {
      const res = await fetch(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=' + encodeURIComponent(key),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
        }
      );
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();
      const txt = json && json.candidates && json.candidates[0] &&
        json.candidates[0].content && json.candidates[0].content.parts &&
        json.candidates[0].content.parts[0] && json.candidates[0].content.parts[0].text;
      if (!txt) throw new Error('AI 未回傳內容');

      const formatted = escHtml(txt)
        .replace(/\*\*(.*?)\*\*/g, '<strong class="text-amber-200">$1</strong>')
        .replace(/\n/g, '<br>');
      aiDeepMap[stock.id] = {
        loading: false,
        html: '<div class="font-bold text-indigo-300 mb-1.5">✨ Gemini AI 深度新聞判讀報告</div><div class="text-slate-200 leading-relaxed">' + formatted + '</div>'
      };
    } catch (err) {
      aiDeepMap[stock.id] = {
        loading: false,
        html: '<div class="text-amber-300 text-[11px] mb-1.5">⚠️ Gemini 連線暫時受限（' + escHtml(err.message) + '），改由內建語意引擎統整：</div>' + buildOfflineDeepSummary(stock, pack)
      };
    }

    const cur = getActiveStock();
    if (cur && cur.id === stock.id) renderNewsCard(cur, false);
  }

  /**
   * 掛載卡片於單股指令卡（防雷掃描儀正下方）
   */
  function ensureCardContainer() {
    const anchor = document.getElementById('twRiskShieldCard') ||
      document.getElementById('twPositionSizerCard') ||
      document.getElementById('cmdHeroCard');
    if (!anchor || !anchor.parentElement) return null;

    let card = document.getElementById('twNewsSentimentCard');
    if (!card) {
      card = document.createElement('div');
      card.id = 'twNewsSentimentCard';
      card.className = 'glass-card rounded-2xl p-4 sm:p-5 space-y-3.5';
      anchor.parentElement.insertBefore(card, anchor.nextSibling);
    }
    return card;
  }

  function renderNewsCard(stock, isLoading) {
    const card = ensureCardContainer();
    if (!card || !stock) return;

    const cached = newsCache[stock.id] || null;
    const items = (cached && Array.isArray(cached.items)) ? cached.items : [];
    const pack = summarizeNewsPack(stock, items);
    const aiState = aiDeepMap[stock.id] || null;

    const srcPill = isLoading
      ? '<span class="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-300 border border-sky-500/35 animate-pulse">⏳ 搜尋最新新聞中...</span>'
      : (cached && cached.source
        ? '<span class="text-[10px] px-2 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700">' + escHtml(cached.source) + '</span>'
        : '');

    const total = Math.max(1, pack.total);
    const bullPct = Math.round((pack.bullCnt / total) * 100);
    const neuPct = Math.round((pack.neuCnt / total) * 100);
    const bearPct = Math.max(0, 100 - bullPct - neuPct);

    const listHtml = isLoading && !items.length
      ? '<div class="space-y-2">' +
          [1, 2, 3].map(function () {
            return '<div class="h-11 rounded-xl bg-slate-950/80 border border-slate-800 animate-pulse"></div>';
          }).join('') +
        '</div>'
      : (pack.analyzed.length
        ? '<div class="space-y-2 max-h-80 overflow-y-auto pr-1">' +
            pack.analyzed.map(function (it) {
              const s = it.sentiment;
              let tagHtml = '<span class="px-2 py-0.5 text-[10px] font-bold rounded-md bg-slate-800 text-slate-300 border border-slate-700 shrink-0">⚖️ 中性</span>';
              if (s.label === 'BULL') {
                tagHtml = '<span class="px-2 py-0.5 text-[10px] font-bold rounded-md bg-red-500/20 text-red-300 border border-red-500/45 shrink-0">📈 利多</span>';
              } else if (s.label === 'BEAR') {
                tagHtml = '<span class="px-2 py-0.5 text-[10px] font-bold rounded-md bg-emerald-500/20 text-emerald-300 border border-emerald-500/45 shrink-0">📉 利空</span>';
              }

              const kwHints = [];
              if (s.hitBull.length) kwHints.push('<span class="text-red-300/90">+' + escHtml(s.hitBull.join('、')) + '</span>');
              if (s.hitBear.length) kwHints.push('<span class="text-emerald-300/90">-' + escHtml(s.hitBear.join('、')) + '</span>');

              return (
                '<a href="' + escHtml(safeUrl(it.link)) + '" target="_blank" rel="noopener noreferrer" ' +
                  'class="block bg-slate-950/90 hover:bg-slate-900 border border-slate-800 hover:border-sky-500/55 rounded-xl px-3.5 py-2.5 transition group">' +
                  '<div class="flex items-start justify-between gap-2.5">' +
                    '<div class="flex items-start gap-2 min-w-0">' +
                      tagHtml +
                      '<div class="min-w-0">' +
                        '<div class="text-xs sm:text-sm font-semibold text-slate-100 group-hover:text-sky-300 transition leading-snug">' + escHtml(it.title) + '</div>' +
                        '<div class="flex flex-wrap items-center gap-2 text-[10px] text-slate-400 mt-1">' +
                          '<span>' + escHtml(it.source) + '</span>' +
                          '<span>·</span>' +
                          '<span class="tabular-nums">' + escHtml(fmtRelTime(it.ts, it.pubDate)) + '</span>' +
                          (kwHints.length ? '<span>·</span><span>關鍵詞：' + kwHints.join(' / ') + '</span>' : '') +
                        '</div>' +
                      '</div>' +
                    '</div>' +
                    '<span class="text-slate-500 group-hover:text-sky-300 text-xs shrink-0">↗</span>' +
                  '</div>' +
                '</a>'
              );
            }).join('') +
          '</div>'
        : '<div class="bg-slate-950/85 border border-slate-800 rounded-xl p-4 text-center text-xs text-slate-400 space-y-1">' +
            '<div>📭 暫時未查到「' + escHtml(stock.id + ' ' + stock.name) + '」的近期新聞</div>' +
            '<div class="text-[11px] text-slate-500">升級 GAS 轉接站補上 Google News 接口後，可即時抓到全台灣最新新聞報導。</div>' +
          '</div>');

    card.className = 'glass-card rounded-2xl p-4 sm:p-5 space-y-3.5 ' + pack.overall.borderCls;
    card.innerHTML =
      '<div class="flex flex-wrap items-center justify-between gap-2">' +
        '<div class="flex flex-wrap items-center gap-2">' +
          '<h3 class="text-sm sm:text-base font-extrabold text-white">📰 個股即時新聞・AI 利多／利空判讀</h3>' +
          '<span class="text-[11px] font-bold px-2.5 py-0.5 rounded-full border ' + pack.overall.badgeCls + '">' + escHtml(pack.overall.badge) + '</span>' +
          srcPill +
        '</div>' +
        '<div class="flex flex-wrap items-center gap-1.5 text-xs">' +
          '<button type="button" data-news-ai="' + escHtml(stock.id) + '" class="px-2.5 py-1 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold transition">🤖 AI 深度統整</button>' +
          '<button type="button" data-news-reload="' + escHtml(stock.id) + '" title="重新搜尋最新新聞" class="px-2.5 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition">🔄 重抓新聞</button>' +
          '<button type="button" data-news-collapse="1" class="px-2.5 py-1 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold transition">' +
            (isCollapsed ? '展開 ▾' : '收合 ▴') +
          '</button>' +
        '</div>' +
      '</div>' +
      (isCollapsed ? '' : (
        // 情緒佔比條
        (pack.total > 0
          ? '<div class="space-y-1.5">' +
              '<div class="flex items-center justify-between text-[11px] tabular-nums">' +
                '<span class="text-red-300 font-semibold">📈 利多 ' + pack.bullCnt + ' 則 (' + bullPct + '%)</span>' +
                '<span class="text-slate-400">⚖️ 中性 ' + pack.neuCnt + ' 則</span>' +
                '<span class="text-emerald-300 font-semibold">📉 利空 ' + pack.bearCnt + ' 則 (' + bearPct + '%)</span>' +
              '</div>' +
              '<div class="w-full h-2 rounded-full bg-slate-800 overflow-hidden flex">' +
                '<div class="h-full bg-red-500 transition-all" style="width:' + bullPct + '%"></div>' +
                '<div class="h-full bg-slate-600 transition-all" style="width:' + neuPct + '%"></div>' +
                '<div class="h-full bg-emerald-500 transition-all" style="width:' + bearPct + '%"></div>' +
              '</div>' +
            '</div>'
          : '') +
        // 價量 vs 新聞交叉檢核警報（抓見光死／利空不跌）
        (pack.divergence
          ? '<div class="rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed ' + pack.divergence.cls + '">' + pack.divergence.text + '</div>'
          : '<div class="bg-slate-950/80 border border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-300">💬 ' + escHtml(pack.overall.shortText) + '</div>') +
        // AI 深度統整輸出區
        (aiState
          ? '<div class="bg-indigo-950/35 border border-indigo-500/40 rounded-xl p-3.5 text-xs leading-relaxed">' + aiState.html + '</div>'
          : '') +
        // 新聞列表
        listHtml
      ));
  }

  async function loadCurrentStockNews(forceRefresh) {
    const stock = getActiveStock();
    if (!stock) return;

    const needFetch = forceRefresh || !isFresh(newsCache[stock.id]);
    renderNewsCard(stock, needFetch);

    if (needFetch) {
      await fetchStockNews(stock, forceRefresh);
      const cur = getActiveStock();
      if (cur && cur.id === stock.id) {
        renderNewsCard(cur, false);
      }
    }
  }

  function bindEvents() {
    document.addEventListener('click', function (e) {
      const termEl = e.target.closest('[data-news-term]');
      if (termEl && typeof showGlossary === 'function') {
        const k = termEl.getAttribute('data-news-term');
        showGlossary(k, NEWS_GLOSSARY[k] || '');
        return;
      }

      if (e.target.closest('[data-news-collapse]')) {
        isCollapsed = !isCollapsed;
        try { localStorage.setItem(COLLAPSE_KEY, isCollapsed ? '1' : '0'); } catch (err) {}
        const s = getActiveStock();
        if (s) renderNewsCard(s, false);
        return;
      }

      if (e.target.closest('[data-news-reload]')) {
        loadCurrentStockNews(true);
        return;
      }

      if (e.target.closest('[data-news-ai]')) {
        const s = getActiveStock();
        if (s) runAiNewsDigest(s);
      }
    });
  }

  function hookCommandTab() {
    if (typeof window.renderCommandTab === 'function') {
      const origCmd = window.renderCommandTab;
      window.renderCommandTab = function () {
        origCmd.apply(this, arguments);
        loadCurrentStockNews(false);
      };
    }
  }

  window.TWNewsSentiment = {
    reload: function () { return loadCurrentStockNews(true); },
    analyzeTitle: analyzeHeadline
  };

  hookCommandTab();
  bindEvents();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      if (typeof currentTab !== 'undefined' && currentTab === 'command') {
        loadCurrentStockNews(false);
      }
    });
  } else if (typeof currentTab !== 'undefined' && currentTab === 'command') {
    loadCurrentStockNews(false);
  }
})();
