/**
 * ============================================================================
 * 台股 AI 紀律決策戰情室 — 全台股中文與代碼即時聯想搜尋外掛 (stock_search.js)
 * ----------------------------------------------------------------------------
 * 功能說明：
 * 1. 零侵入式外掛：完全不更動原有 index.html 結構與 GAS 盤中報價設定。
 * 2. 全台股名錄同步：內建百檔熱門台股與 ETF 離線備援，並在背景自動向
 *    FinMind Open API (TaiwanStockInfo) 同步全台灣 2,000+ 檔上市櫃普通股
 *    與 ETF（自動過濾權證，並於瀏覽器快取 7 天）。
 * 3. 中文＋代碼聯想下拉選單：支援注音輸入法防誤觸 (IME)、鍵盤上下鍵選取、
 *    滑鼠與手機觸控點選，並顯示「上市／上櫃」與所屬產業標籤。
 * 4. 即時診斷自動補名：查詢清單以外的冷門股時，自動把「台股 xxxx」修正為
 *    真實中文股名與正確市場別 (tse/otc)，讓盤中即時報價也能正確對接。
 * ============================================================================
 */
(function () {
  'use strict';

  // 快取鍵值與有效期限（7 天）
  const CACHE_KEY = 'tw_quant_full_catalog_v1';
  const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

  // 內建熱門台股與 ETF 離線備援名錄（格式：代號|股名|市場別|產業）
  const BUILTIN_ROWS = [
    '2330|台積電|tse|半導體業', '2317|鴻海|tse|其他電子業', '2454|聯發科|tse|半導體業',
    '2303|聯電|tse|半導體業', '2308|台達電|tse|電子零組件業', '2382|廣達|tse|電腦及週邊設備業',
    '3231|緯創|tse|電腦及週邊設備業', '6669|緯穎|tse|電腦及週邊設備業', '2356|英業達|tse|電腦及週邊設備業',
    '2357|華碩|tse|電腦及週邊設備業', '2353|宏碁|tse|電腦及週邊設備業', '2376|技嘉|tse|電腦及週邊設備業',
    '2377|微星|tse|電腦及週邊設備業', '3017|奇鋐|tse|電腦及週邊設備業', '3324|雙鴻|otc|電子零組件業',
    '3653|健策|tse|電子零組件業', '2421|建準|tse|電子零組件業', '2383|台光電|tse|電子零組件業',
    '2368|金像電|tse|電子零組件業', '3037|欣興|tse|電子零組件業', '3189|景碩|tse|半導體業',
    '8046|南電|tse|電子零組件業', '2059|川湖|tse|電子零組件業', '8210|勤誠|tse|電腦及週邊設備業',
    '3711|日月光投控|tse|半導體業', '3034|聯詠|tse|半導體業', '2379|瑞昱|tse|半導體業',
    '3661|世芯-KY|tse|半導體業', '3443|創意|tse|半導體業', '3529|力旺|otc|半導體業',
    '3131|弘塑|otc|其他電子業', '3583|辛耘|tse|其他電子業', '6187|萬潤|otc|其他電子業',
    '8299|群聯|otc|半導體業', '2408|南亞科|tse|半導體業', '2344|華邦電|tse|半導體業',
    '6770|力積電|tse|半導體業', '2337|旺宏|tse|半導體業', '3008|大立光|tse|光電業',
    '3406|玉晶光|tse|光電業', '2345|智邦|tse|通信網路業', '5388|中磊|tse|通信網路業',
    '6285|啟碁|tse|通信網路業', '3363|上詮|otc|通信網路業', '4979|華星光|otc|通信網路業',
    '3450|聯鈞|tse|半導體業', '6442|光聖|tse|通信網路業', '3163|波若威|otc|通信網路業',
    '2359|所羅門|tse|其他電子業', '2049|上銀|tse|電機機械', '1519|華城|tse|電機機械',
    '1513|中興電|tse|電機機械', '1503|士電|tse|電機機械', '1514|亞力|tse|電機機械',
    '1504|東元|tse|電機機械', '1605|華新|tse|電器電纜', '2603|長榮|tse|航運業',
    '2609|陽明|tse|航運業', '2615|萬海|tse|航運業', '2618|長榮航|tse|航運業',
    '2610|華航|tse|航運業', '2634|漢翔|tse|航運業', '8033|雷虎|tse|其他',
    '2881|富邦金|tse|金融保險業', '2882|國泰金|tse|金融保險業', '2891|中信金|tse|金融保險業',
    '2886|兆豐金|tse|金融保險業', '2884|玉山金|tse|金融保險業', '2885|元大金|tse|金融保險業',
    '2892|第一金|tse|金融保險業', '2880|華南金|tse|金融保險業', '5880|合庫金|tse|金融保險業',
    '2883|凱基金|tse|金融保險業', '2887|台新金|tse|金融保險業', '2890|永豐金|tse|金融保險業',
    '2801|彰銀|tse|金融保險業', '2412|中華電|tse|通信網路業', '3045|台灣大|tse|通信網路業',
    '4904|遠傳|tse|通信網路業', '1216|統一|tse|食品工業', '2912|統一超|tse|貿易百貨',
    '5903|全家|otc|貿易百貨', '5904|寶雅|otc|貿易百貨', '9939|宏全|tse|其他',
    '1101|台泥|tse|水泥工業', '1102|亞泥|tse|水泥工業', '2002|中鋼|tse|鋼鐵工業',
    '1301|台塑|tse|塑膠工業', '1303|南亞|tse|塑膠工業', '1326|台化|tse|塑膠工業',
    '6505|台塑化|tse|油電燃氣業', '2207|和泰車|tse|汽車工業', '9910|豐泰|tse|運動休閒',
    '0050|元大台灣50|tse|ETF', '0056|元大高股息|tse|ETF', '00878|國泰永續高股息|tse|ETF',
    '00919|群益台灣精選高息|tse|ETF', '00929|復華台灣科技優息|tse|ETF', '00713|元大台灣高息低波|tse|ETF',
    '006208|富邦台50|tse|ETF', '00940|元大台灣價值高息|tse|ETF', '00881|國泰台灣5G+|tse|ETF',
    '00922|國泰台灣領袖50|tse|ETF', '00923|群益台ESG低碳50|tse|ETF', '00850|元大臺灣ESG永續|tse|ETF'
  ];

  // 全台股名錄儲存表：Map<stockId, { id, name, market, industry }>
  const catalog = new Map();
  let activeIdx = -1;
  let currentMatches = [];
  let isComposing = false;
  let dropdownEl = null;

  /**
   * HTML 跳脫工具，避免特殊字元破壞版面
   */
  function escHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /**
   * 載入內建熱門股名錄
   */
  function loadBuiltinCatalog() {
    BUILTIN_ROWS.forEach(function (line) {
      const parts = line.split('|');
      if (parts.length >= 3) {
        catalog.set(parts[0], {
          id: parts[0],
          name: parts[1],
          market: parts[2] === 'otc' ? 'otc' : 'tse',
          industry: parts[3] || ''
        });
      }
    });
  }

  /**
   * 將目前戰情室已載入的 stockMap 同步併入名錄
   */
  function syncFromStockMap() {
    try {
      if (typeof stockMap === 'undefined' || !stockMap) return;
      Object.values(stockMap).forEach(function (s) {
        if (!s || !s.id || !s.name) return;
        if (s.name === '台股 ' + s.id) return;
        const prev = catalog.get(s.id);
        catalog.set(s.id, {
          id: String(s.id),
          name: String(s.name),
          market: s.market_type === 'otc' ? 'otc' : (prev ? prev.market : 'tse'),
          industry: (s.themes && s.themes[0]) ? s.themes[0] : (prev ? prev.industry : '')
        });
      });
    } catch (err) {
      console.warn('[stock_search] syncFromStockMap 略過:', err);
    }
  }

  /**
   * 讀取瀏覽器快取，若過期則背景向 FinMind 同步全台灣上市櫃名錄
   */
  async function loadFullFinMindCatalog() {
    try {
      const cachedRaw = localStorage.getItem(CACHE_KEY);
      if (cachedRaw) {
        const cached = JSON.parse(cachedRaw);
        if (cached && Array.isArray(cached.items) && (Date.now() - cached.ts < CACHE_TTL_MS) && cached.items.length > 500) {
          cached.items.forEach(function (it) {
            catalog.set(it[0], { id: it[0], name: it[1], market: it[2], industry: it[3] || '' });
          });
          syncFromStockMap();
          return;
        }
      }
    } catch (err) {
      console.warn('[stock_search] 讀取快取失敗:', err);
    }

    try {
      const token = (typeof cfg !== 'undefined' && cfg && cfg.finmindToken) ? cfg.finmindToken.trim() : '';
      const url = 'https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInfo' +
        (token ? '&token=' + encodeURIComponent(token) : '');
      const res = await fetch(url);
      if (!res.ok) return;
      const json = await res.json();
      if (!json || json.status !== 200 || !Array.isArray(json.data)) return;

      const compact = [];
      const seen = new Set();
      // 僅保留一般 4 碼上市櫃普通股 (1000~9999) 與 00 開頭純數字 ETF，自動排除數萬檔權證
      const validIdRe = /^(00\d{2,4}|[1-9]\d{3})$/;

      json.data.forEach(function (row) {
        const id = String(row.stock_id || '').trim();
        const name = String(row.stock_name || '').trim();
        const rawType = String(row.type || '').toLowerCase();
        const ind = String(row.industry_category || '').trim();

        if (!id || !name || seen.has(id)) return;
        if (rawType !== 'twse' && rawType !== 'tpex') return;
        if (!validIdRe.test(id)) return;
        if (ind.indexOf('權證') !== -1 || ind === 'Index' || ind === '大盤') return;

        seen.add(id);
        const market = rawType === 'tpex' ? 'otc' : 'tse';
        catalog.set(id, { id: id, name: name, market: market, industry: ind });
        compact.push([id, name, market, ind]);
      });

      syncFromStockMap();
      if (compact.length > 500) {
        try {
          localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), items: compact }));
        } catch (storageErr) {
          console.warn('[stock_search] 快取寫入略過:', storageErr);
        }
      }
    } catch (err) {
      console.warn('[stock_search] 背景同步 FinMind 名錄略過（使用內建名錄）:', err);
    }
  }

  /**
   * 依關鍵字搜尋（同時比對股票代碼與中文名稱），並依關聯度排序
   */
  function searchCatalog(rawQuery, limit) {
    syncFromStockMap();
    const q = String(rawQuery || '').trim().toLowerCase();
    if (!q) return [];

    const maxItems = limit || 12;
    const scored = [];
    const trackedMap = (typeof stockMap !== 'undefined' && stockMap) ? stockMap : {};

    catalog.forEach(function (item) {
      const idL = item.id.toLowerCase();
      const nameL = item.name.toLowerCase();
      let rank = 0;

      if (idL === q || nameL === q) rank = 100;
      else if (idL.startsWith(q) || nameL.startsWith(q)) rank = 80;
      else if (idL.indexOf(q) !== -1 || nameL.indexOf(q) !== -1) rank = 50;

      if (rank > 0) {
        // 已在戰情室追蹤或黑馬清單中的標的略為優先
        if (trackedMap[item.id]) rank += 8;
        scored.push({ item: item, rank: rank });
      }
    });

    scored.sort(function (a, b) {
      if (b.rank !== a.rank) return b.rank - a.rank;
      return a.item.id.localeCompare(b.item.id);
    });

    return scored.slice(0, maxItems).map(function (x) { return x.item; });
  }

  /**
   * 定位並顯示懸浮下拉選單（掛載於 body，避免被頂部容器 overflow-hidden 裁切）
   */
  function positionDropdown(inputEl) {
    if (!dropdownEl || !inputEl) return;
    const rect = inputEl.getBoundingClientRect();
    const width = Math.max(rect.width + 88, 250);
    const maxLeft = Math.max(8, window.innerWidth - width - 8);
    dropdownEl.style.top = (rect.bottom + 6) + 'px';
    dropdownEl.style.left = Math.min(rect.left, maxLeft) + 'px';
    dropdownEl.style.width = Math.min(width, window.innerWidth - 16) + 'px';
  }

  function hideDropdown() {
    if (!dropdownEl) return;
    dropdownEl.classList.add('hidden');
    activeIdx = -1;
    currentMatches = [];
  }

  function renderDropdown(inputEl, matches) {
    if (!dropdownEl) return;
    currentMatches = matches;
    activeIdx = matches.length > 0 ? 0 : -1;

    if (!matches.length) {
      hideDropdown();
      return;
    }

    positionDropdown(inputEl);
    const trackedMap = (typeof stockMap !== 'undefined' && stockMap) ? stockMap : {};

    dropdownEl.innerHTML = matches.map(function (it, idx) {
      const isTracked = !!trackedMap[it.id];
      const mktLabel = it.market === 'otc' ? '上櫃' : '上市';
      const mktCls = it.market === 'otc'
        ? 'bg-purple-500/20 text-purple-300 border-purple-500/40'
        : 'bg-sky-500/20 text-sky-300 border-sky-500/40';
      const activeCls = idx === activeIdx ? 'bg-slate-800/95' : 'hover:bg-slate-800/75';

      return (
        '<button type="button" data-idx="' + idx + '" class="w-full px-3 py-2 text-left flex items-center justify-between gap-2 border-b border-slate-800/70 last:border-b-0 transition ' + activeCls + '">' +
          '<div class="flex items-center gap-2 min-w-0">' +
            '<span class="font-mono font-bold text-xs text-amber-300 shrink-0">' + escHtml(it.id) + '</span>' +
            '<span class="font-semibold text-xs sm:text-sm text-white truncate">' + escHtml(it.name) + '</span>' +
            (isTracked ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 shrink-0">戰情室</span>' : '') +
          '</div>' +
          '<div class="flex items-center gap-1.5 shrink-0">' +
            (it.industry ? '<span class="hidden sm:inline text-[10px] text-slate-400 max-w-[90px] truncate">' + escHtml(it.industry) + '</span>' : '') +
            '<span class="text-[10px] px-1.5 py-0.5 rounded border ' + mktCls + '">' + mktLabel + '</span>' +
          '</div>' +
        '</button>'
      );
    }).join('');

    dropdownEl.classList.remove('hidden');
  }

  /**
   * 選取某一筆聯想結果並立刻執行診斷
   */
  function selectMatch(inputEl, item) {
    if (!item) return;
    inputEl.value = item.id;
    hideDropdown();
    if (typeof window.handleUniversalSearch === 'function') {
      window.handleUniversalSearch();
    }
  }

  /**
   * 查詢冷門股完成後，自動把「台股 xxxx」修正為真實中文股名與市場別
   */
  function enrichStockAfterSearch(code) {
    try {
      if (typeof stockMap === 'undefined' || !stockMap || !stockMap[code]) return;
      const meta = catalog.get(code);
      if (!meta) return;

      const s = stockMap[code];
      let updated = false;

      if (!s.name || s.name === '台股 ' + code) {
        s.name = meta.name;
        updated = true;
      }
      if (meta.market && s.market_type !== meta.market) {
        s.market_type = meta.market;
        updated = true;
      }
      if (meta.industry && Array.isArray(s.themes) && s.themes[0] === '即時查詢個股') {
        s.themes = [meta.industry];
        updated = true;
      }

      if (updated) {
        if (typeof populateStockDropdown === 'function') populateStockDropdown();
        if (typeof renderCommandTab === 'function') renderCommandTab();
      }
    } catch (err) {
      console.warn('[stock_search] 補齊中文股名時略過:', err);
    }
  }

  /**
   * 啟動外掛並綁定原本搜尋框
   */
  function initPlugin() {
    const inputEl = document.getElementById('universalSearchInput');
    if (!inputEl) return;

    // 1. 載入離線備援並背景同步全台股名錄
    loadBuiltinCatalog();
    syncFromStockMap();
    loadFullFinMindCatalog();

    // 2. 更新提示字，並接管 Enter 鍵（避免與原 HTML 的 inline onkeydown 重複觸發）
    inputEl.placeholder = '輸入中文或代號 (如 台積電, 2303)';
    inputEl.setAttribute('autocomplete', 'off');
    inputEl.removeAttribute('onkeydown');

    // 3. 建立懸浮下拉選單元素
    dropdownEl = document.createElement('div');
    dropdownEl.id = 'twStockSearchDropdown';
    dropdownEl.className = 'hidden fixed z-[9999] max-h-72 overflow-y-auto rounded-xl bg-slate-900/98 border border-slate-700 shadow-2xl backdrop-blur-md';
    document.body.appendChild(dropdownEl);

    // 4. 包裝原本的 handleUniversalSearch，支援直接打中文按查詢或 Enter
    const origHandleSearch = window.handleUniversalSearch;
    if (typeof origHandleSearch === 'function') {
      window.handleUniversalSearch = async function () {
        const raw = (inputEl.value || '').trim();
        if (!raw) return;

        // 若輸入不是純代碼，自動轉成最符合的台股代號
        if (!/^\d{4,6}$/.test(raw)) {
          // 支援「2330 台積電」格式先取前半段
          const firstToken = raw.split(/\s+/)[0];
          if (/^\d{4,6}$/.test(firstToken)) {
            inputEl.value = firstToken;
          } else {
            const hits = searchCatalog(raw, 5);
            if (hits.length > 0) {
              inputEl.value = hits[0].id;
            } else {
              hideDropdown();
              if (typeof showToast === 'function') {
                showToast('找不到符合「' + escHtml(raw) + '」的台股，請確認股名或改輸入 4 碼代號', 'warn');
              }
              return;
            }
          }
        }

        const resolvedCode = inputEl.value.trim().toUpperCase();
        hideDropdown();

        try {
          await origHandleSearch();
        } finally {
          enrichStockAfterSearch(resolvedCode);
        }
      };
    }

    // 5. 綁定輸入、中文組字 (IME) 與鍵盤選單事件
    inputEl.addEventListener('compositionstart', function () { isComposing = true; });
    inputEl.addEventListener('compositionend', function () {
      isComposing = false;
      renderDropdown(inputEl, searchCatalog(inputEl.value, 12));
    });

    inputEl.addEventListener('input', function () {
      if (isComposing) return;
      renderDropdown(inputEl, searchCatalog(inputEl.value, 12));
    });

    inputEl.addEventListener('focus', function () {
      if (inputEl.value.trim()) {
        renderDropdown(inputEl, searchCatalog(inputEl.value, 12));
      }
    });

    inputEl.addEventListener('keydown', function (e) {
      if (isComposing || e.isComposing) return;

      if (e.key === 'ArrowDown' && currentMatches.length > 0) {
        e.preventDefault();
        activeIdx = (activeIdx + 1) % currentMatches.length;
        renderDropdown(inputEl, currentMatches);
      } else if (e.key === 'ArrowUp' && currentMatches.length > 0) {
        e.preventDefault();
        activeIdx = (activeIdx - 1 + currentMatches.length) % currentMatches.length;
        renderDropdown(inputEl, currentMatches);
      } else if (e.key === 'Escape') {
        hideDropdown();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (currentMatches.length > 0 && activeIdx >= 0 && !dropdownEl.classList.contains('hidden')) {
          selectMatch(inputEl, currentMatches[activeIdx]);
        } else if (typeof window.handleUniversalSearch === 'function') {
          window.handleUniversalSearch();
        }
      }
    });

    // 6. 滑鼠與手機點擊下拉項目（使用 mousedown 避免先觸發 blur）
    dropdownEl.addEventListener('mousedown', function (e) {
      const btn = e.target.closest('button[data-idx]');
      if (!btn) return;
      e.preventDefault();
      const idx = parseInt(btn.getAttribute('data-idx'), 10);
      if (currentMatches[idx]) selectMatch(inputEl, currentMatches[idx]);
    });

    // 點擊空白處收合選單
    document.addEventListener('click', function (e) {
      if (e.target !== inputEl && dropdownEl && !dropdownEl.contains(e.target)) {
        hideDropdown();
      }
    });

    window.addEventListener('resize', function () {
      if (dropdownEl && !dropdownEl.classList.contains('hidden')) positionDropdown(inputEl);
    });
    window.addEventListener('scroll', function () {
      if (dropdownEl && !dropdownEl.classList.contains('hidden')) positionDropdown(inputEl);
    }, true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initPlugin);
  } else {
    initPlugin();
  }
})();
