"""
===============================================================================
台股 AI 紀律決策戰情室 — 過去 1 年歷史回測驗證引擎 (scripts/backtest_1y.py)
-------------------------------------------------------------------------------
核心目的：
用過去 1 年真實台股歷史價量與三大法人籌碼，進行「絕無未來函數」的雙策略公平對決，
客觀驗證加入「KD / MACD / RSI 五燈共振嚴選」後，是否真的能提高勝率、降低回撤並打敗 0050！

對決三方：
  1. 策略 A（原版戰情室規則）：量化總分 >= 70 + 站上 10MA/20MA + 月乖離 < 9.5%
  2. 策略 B（五燈共振嚴選版）：策略 A 基礎上，強制疊加「日KD多頭且未過熱(<80)」+
     「MACD 紅柱多頭」+「14日 RSI 位於健康多頭區(50~76)」+「過濾爆量收黑出貨」
  3. 大盤基準（0050 元大台灣50 買進持有 Buy & Hold）

真實交易紀律模擬（與雲端影子帳戶完全一致）：
  - 訊號於 T 日盤後產生 → 鎖定至 T+1 日「真實開盤價」買進（若跳空超過買區上緣 5% 自動放棄追高）
  - 完整扣除台股真實交易成本：買賣手續費 0.1425% × 2.8折（最低 20 元）+ 證交稅 0.3%（ETF 0.1%）+ 1 檔滑價
  - 大盤水位風控：依 TAIEX 是否站上 20MA / 60MA 動態控管總持股上限（80% / 50% / 20%）
  - 嚴格出場紀律：盤中觸及停損價立即停損、達第一停利先賣一半並移停損至保本、跌破 10MA 移動停利
===============================================================================
"""

import json
import math
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
THEMES_FILE = ROOT_DIR / "themes.json"
DAILY_FILE = DATA_DIR / "daily_market.json"
OUTPUT_FILE = DATA_DIR / "backtest_report.json"

FINMIND_TOKEN = os.getenv("FINMIND_TOKEN", "").strip()
BACKTEST_DAYS = int(os.getenv("BACKTEST_DAYS", "365"))
MAX_STOCKS = int(os.getenv("BACKTEST_MAX_STOCKS", "22"))

TW_TZ = timezone(timedelta(hours=8))
HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    )
}

# 預設核心代表股池（涵蓋半導體、AI伺服器、散熱、重電、航運、網通、金融等）
FALLBACK_UNIVERSE = [
    ("2330", "台積電"), ("2317", "鴻海"), ("2454", "聯發科"), ("2303", "聯電"),
    ("2382", "廣達"), ("3231", "緯創"), ("3017", "奇鋐"), ("3324", "雙鴻"),
    ("2368", "金像電"), ("2383", "台光電"), ("3037", "欣興"), ("2308", "台達電"),
    ("3711", "日月光投控"), ("5388", "中磊"), ("2345", "智邦"), ("1519", "華城"),
    ("1513", "中興電"), ("2603", "長榮"), ("2618", "長榮航"), ("2881", "富邦金"),
]


# =============================================================================
# 1. 基礎數值與台股檔位／費用工具
# =============================================================================
def safe_float(v, default=0.0) -> float:
    try:
        n = float(v)
        return n if math.isfinite(n) else default
    except (TypeError, ValueError):
        return default


def get_tw_tick(price: float) -> float:
    if price < 10:
        return 0.01
    if price < 50:
        return 0.05
    if price < 100:
        return 0.1
    if price < 500:
        return 0.5
    if price < 1000:
        return 1.0
    return 5.0


def round_tw_tick(price: float) -> float:
    if price <= 0 or not math.isfinite(price):
        return 0.0
    step = get_tw_tick(price)
    return round(round(price / step) * step, 2)


def apply_slippage(price: float, side: str, ticks: int = 1) -> float:
    tick = get_tw_tick(price)
    if side == "BUY":
        return round_tw_tick(price + tick * ticks)
    return round_tw_tick(max(tick, price - tick * ticks))


def calc_broker_fee(amount: float, fee_discount: float = 0.28) -> int:
    if amount <= 0:
        return 0
    return max(20, int(math.floor(amount * 0.001425 * fee_discount)))


def calc_sec_tax(amount: float, stock_id: str) -> int:
    if amount <= 0:
        return 0
    rate = 0.001 if str(stock_id).startswith("00") else 0.003
    return int(math.floor(amount * rate))


# =============================================================================
# 2. 建立回測股票池 & 抓取 FinMind 過去 1 年 (+ 預熱 90 天) 歷史資料
# =============================================================================
def build_universe() -> list:
    """從 themes.json 與 daily_market.json 彙整最具代表性的核心股票池"""
    seen = {}

    if THEMES_FILE.exists():
        try:
            themes_data = json.loads(THEMES_FILE.read_text(encoding="utf-8"))
            if isinstance(themes_data, dict):
                for _tname, items in themes_data.items():
                    if not isinstance(items, list):
                        continue
                    for it in items:
                        if isinstance(it, dict):
                            sid = str(it.get("id") or it.get("code") or "").strip()
                            name = str(it.get("name") or sid).strip()
                        else:
                            sid = str(it).strip()
                            name = sid
                        if sid and sid != "0050" and sid not in seen and sid.isdigit() and len(sid) == 4:
                            seen[sid] = name
        except Exception as exc:
            print(f"[WARN] 讀取 themes.json 失敗：{exc}")

    if DAILY_FILE.exists():
        try:
            daily = json.loads(DAILY_FILE.read_text(encoding="utf-8"))
            for s in (daily.get("stocks") or []):
                sid = str(s.get("id") or "").strip()
                name = str(s.get("name") or sid).strip()
                if sid and sid != "0050" and sid.isdigit() and len(sid) == 4:
                    seen[sid] = name
        except Exception as exc:
            print(f"[WARN] 讀取 daily_market.json 失敗：{exc}")

    for sid, name in FALLBACK_UNIVERSE:
        if sid not in seen:
            seen[sid] = name

    # 若未提供 FinMind Token，節制標的數量以防超過免費公開每小時額度
    cap = MAX_STOCKS if FINMIND_TOKEN else min(MAX_STOCKS, 18)
    result = [(sid, name) for sid, name in list(seen.items())[:cap]]
    return result


def fetch_finmind(dataset: str, data_id: str, start_date: str) -> list:
    """呼叫 FinMind Open API v4（內建重試與節流）"""
    url = "https://api.finmindtrade.com/api/v4/data"
    params = {
        "dataset": dataset,
        "data_id": data_id,
        "start_date": start_date,
    }
    if FINMIND_TOKEN:
        params["token"] = FINMIND_TOKEN

    for attempt in range(1, 3):
        try:
            resp = requests.get(url, params=params, headers=HEADERS, timeout=25)
            if resp.status_code == 200:
                payload = resp.json()
                if payload.get("status") == 200 and isinstance(payload.get("data"), list):
                    return payload["data"]
                msg = str(payload.get("msg") or "")
                print(f"[WARN] FinMind {dataset}/{data_id}: {msg}")
                if "limit" in msg.lower():
                    return []
            else:
                print(f"[WARN] FinMind HTTP {resp.status_code} ({dataset}/{data_id})")
        except Exception as exc:
            print(f"[WARN] FinMind 連線錯誤 ({dataset}/{data_id}, 第{attempt}次): {exc}")
        time.sleep(1.0 * attempt)
    return []


# =============================================================================
# 3. 全指標預計算（MA / ATR / KD / MACD / RSI / 法人籌碼 / 原版與嚴選訊號）
# =============================================================================
def compute_stock_daily_features(sid: str, name: str, price_rows: list, inst_rows: list) -> dict:
    """為單檔股票建立 date -> 完整技術與籌碼特徵對照表"""
    if len(price_rows) < 70:
        return {}

    price_rows = sorted(price_rows, key=lambda r: str(r.get("date") or ""))

    # 整理三大法人買賣超（張數）
    inst_map = {}
    for r in inst_rows or []:
        d = str(r.get("date") or "")
        if not d:
            continue
        if d not in inst_map:
            inst_map[d] = {"f": 0, "t": 0, "d": 0}
        net_lots = int(round((safe_float(r.get("buy")) - safe_float(r.get("sell"))) / 1000.0))
        inv_name = str(r.get("name") or "")
        if "Foreign" in inv_name:
            inst_map[d]["f"] += net_lots
        elif "Investment_Trust" in inv_name:
            inst_map[d]["t"] += net_lots
        elif "Dealer" in inv_name:
            inst_map[d]["d"] += net_lots

    closes = [safe_float(r.get("close")) for r in price_rows]
    highs = [safe_float(r.get("max"), closes[i]) for i, r in enumerate(price_rows)]
    lows = [safe_float(r.get("min"), closes[i]) for i, r in enumerate(price_rows)]
    opens = [safe_float(r.get("open"), closes[i]) for i, r in enumerate(price_rows)]
    vols = [int(round(safe_float(r.get("Trading_Volume")) / 1000.0)) for r in price_rows]

    n = len(price_rows)
    prev_k, prev_d = 50.0, 50.0
    ema12, ema26 = closes[0], closes[0]
    dem = 0.0
    prev_osc = 0.0
    avg_gain, avg_loss = 0.0, 0.0
    init_g_sum, init_l_sum = 0.0, 0.0
    trs = []
    f_streak = 0

    features = {}

    for i in range(n):
        d_str = str(price_rows[i].get("date") or "")
        o, h, l, c, v = opens[i], highs[i], lows[i], closes[i], vols[i]
        if c <= 0:
            continue

        prev_c = closes[i - 1] if i > 0 and closes[i - 1] > 0 else o
        chg_pct = ((c - prev_c) / prev_c * 100.0) if prev_c > 0 else 0.0

        # 真實波幅 ATR14
        tr = max(h - l, abs(h - prev_c), abs(l - prev_c)) if i > 0 else (h - l)
        trs.append(tr)
        atr14 = sum(trs[max(0, i - 13) : i + 1]) / min(14, len(trs))
        if atr14 <= 0:
            atr14 = c * 0.025

        # 移動平均線
        ma5 = sum(closes[i - 4 : i + 1]) / 5.0 if i >= 4 else c
        ma10 = sum(closes[i - 9 : i + 1]) / 10.0 if i >= 9 else c
        ma20 = sum(closes[i - 19 : i + 1]) / 20.0 if i >= 19 else c
        ma60 = sum(closes[i - 59 : i + 1]) / 60.0 if i >= 59 else ma20

        # 5日均量與量比
        vol5 = sum(vols[max(0, i - 4) : i + 1]) / min(5, i + 1)
        vol_ratio = (v / vol5) if vol5 > 0 else 1.0

        # 近 20 日前高 / 前低（不含今日以判斷突破）
        prev20_h = max(highs[max(0, i - 20) : i]) if i > 0 else h
        prev20_l = min(lows[max(0, i - 20) : i]) if i > 0 else l

        # 日 KD (9, 3, 3)
        hi9 = max(highs[max(0, i - 8) : i + 1])
        lo9 = min(lows[max(0, i - 8) : i + 1])
        rsv = ((c - lo9) / (hi9 - lo9) * 100.0) if hi9 > lo9 else 50.0
        k_val = (2.0 / 3.0) * prev_k + (1.0 / 3.0) * rsv
        d_val = (2.0 / 3.0) * prev_d + (1.0 / 3.0) * k_val
        kd_golden = i > 0 and prev_k <= prev_d and k_val > d_val

        # MACD (12, 26, 9)
        if i > 0:
            ema12 = c * (2.0 / 13.0) + ema12 * (11.0 / 13.0)
            ema26 = c * (2.0 / 27.0) + ema26 * (25.0 / 27.0)
        dif = ema12 - ema26
        dem = dif if i == 0 else (dif * (2.0 / 10.0) + dem * (8.0 / 10.0))
        osc = dif - dem

        # 14日 RSI (Wilder)
        rsi14 = 50.0
        if i > 0:
            diff = c - prev_c
            gain = diff if diff > 0 else 0.0
            loss = -diff if diff < 0 else 0.0
            if i <= 14:
                init_g_sum += gain
                init_l_sum += loss
                g_avg = init_g_sum / i
                l_avg = init_l_sum / i
                if i == 14:
                    avg_gain, avg_loss = g_avg, l_avg
                rsi14 = (g_avg / (g_avg + l_avg) * 100.0) if (g_avg + l_avg) > 0 else 50.0
            else:
                avg_gain = (avg_gain * 13.0 + gain) / 14.0
                avg_loss = (avg_loss * 13.0 + loss) / 14.0
                rsi14 = (avg_gain / (avg_gain + avg_loss) * 100.0) if (avg_gain + avg_loss) > 0 else 50.0

        bias20 = ((c - ma20) / ma20 * 100.0) if ma20 > 0 else 0.0

        # 法人籌碼與連續買超天數
        inst = inst_map.get(d_str, {"f": 0, "t": 0, "d": 0})
        f_lots, t_lots, d_lots = inst["f"], inst["t"], inst["d"]
        if f_lots > 0:
            f_streak = f_streak + 1 if f_streak > 0 else 1
        elif f_lots < 0:
            f_streak = f_streak - 1 if f_streak < 0 else -1
        else:
            f_streak = 0

        # ---- 還原原版戰情室量化評分 (0~100) ----
        score = 50
        if c > ma5 and ma5 > ma10 and ma10 > ma20:
            score += 12
        elif c >= ma10 and c >= ma20:
            score += 6
        elif c < ma10:
            score -= 12

        if c > prev20_h:
            score += 10
        if vol_ratio >= 1.5 and chg_pct > 0:
            score += 8
        elif chg_pct > 0 and vol_ratio >= 1.1:
            score += 3
        elif chg_pct <= -2.0 and vol_ratio >= 1.6:
            score -= 10

        if f_lots > 0 and t_lots > 0:
            score += 12
        elif (f_lots + t_lots) > 0:
            score += 6
        elif f_lots < 0 and t_lots < 0:
            score -= 12

        if f_streak >= 3:
            score += 5
        if kd_golden and k_val < 70:
            score += 5
        if bias20 >= 12.0:
            score -= 10
        score = max(0, min(100, score))

        # 計算四個紀律價位（與前端 ensureTradePlan 邏輯一致）
        raw_stop = min(ma10 * 0.985, c - 1.8 * atr14)
        stop_loss = round_tw_tick(max(c * 0.925, min(raw_stop, c * 0.96)))
        entry_low = round_tw_tick(max(ma10, c - 0.5 * atr14))
        entry_high = round_tw_tick(c + 0.3 * atr14)
        if entry_low > entry_high:
            entry_low, entry_high = entry_high, entry_low
        if stop_loss >= entry_low:
            stop_loss = round_tw_tick(entry_low * 0.94)

        ref_entry = (entry_low + entry_high) / 2.0
        risk = max(ref_entry - stop_loss, c * 0.03)
        tp1 = round_tw_tick(max(ref_entry + risk * 2.0, prev20_h * 1.06))

        # ---- 策略 A（原版買點條件）----
        buy_a = (
            i >= 60
            and v >= 500
            and score >= 70
            and c >= ma10
            and c >= ma20
            and bias20 < 9.5
        )

        # ---- 策略 B（五燈共振嚴選版：計算 5 個技術／籌碼綠燈與紅燈）----
        # 1. 均線結構
        g1 = (c >= ma5 >= ma10 >= ma20 and bias20 < 10.0) or (c >= ma10 and c >= ma20 and bias20 < 10.0)
        r1 = c < ma20 * 0.985
        # 2. 日 KD (9,3,3)
        g2 = (k_val > d_val and k_val < 80.0)
        r2 = (k_val <= d_val and k_val > 25.0)
        # 3. MACD 趨勢
        g3 = (osc > 0 and osc >= prev_osc)
        r3 = (osc < 0 and osc < prev_osc)
        # 4. 14日 RSI
        g4 = (52.0 <= rsi14 <= 74.0)
        r4 = (rsi14 < 45.0)
        # 5. 量價法人共振（過濾爆量收黑）
        big_dump = (chg_pct <= -2.0 and vol_ratio >= 1.6)
        g5 = ((f_lots > 0 and t_lots > 0) or ((f_lots + t_lots) > 0 and vol_ratio >= 0.85 and chg_pct >= -1.0)) and not big_dump
        r5 = big_dump or (f_lots < 0 and t_lots < 0)

        green_lights = int(g1) + int(g2) + int(g3) + int(g4) + int(g5)
        red_lights = int(r1) + int(r2) + int(r3) + int(r4) + int(r5)

        buy_b = buy_a and (green_lights >= 4) and (red_lights == 0)

        features[d_str] = {
            "id": sid,
            "name": name,
            "date": d_str,
            "open": round(o, 2),
            "high": round(h, 2),
            "low": round(l, 2),
            "close": round(c, 2),
            "vol": v,
            "chg_pct": round(chg_pct, 2),
            "ma10": round(ma10, 2),
            "ma20": round(ma20, 2),
            "ma60": round(ma60, 2),
            "score": score,
            "green_lights": green_lights,
            "entry_low": entry_low,
            "entry_high": entry_high,
            "stop_loss": stop_loss,
            "tp1": tp1,
            "buy_a": buy_a,
            "buy_b": buy_b,
        }

        prev_k, prev_d, prev_osc = k_val, d_val, osc

    return features


def build_market_regime_map(taiex_rows: list) -> dict:
    """依加權指數 20MA / 60MA 建立每日大盤持股上限對照表 (80% / 50% / 20%)"""
    rows = sorted(taiex_rows, key=lambda r: str(r.get("date") or ""))
    closes = [safe_float(r.get("close")) for r in rows]
    regime = {}
    for i, r in enumerate(rows):
        d = str(r.get("date") or "")
        c = closes[i]
        if c <= 0:
            continue
        ma20 = sum(closes[max(0, i - 19) : i + 1]) / min(20, i + 1)
        ma60 = sum(closes[max(0, i - 59) : i + 1]) / min(60, i + 1)
        if c >= ma20 and c >= ma60:
            light, cap = "GREEN", 0.80
        elif c >= ma60:
            light, cap = "YELLOW", 0.50
        else:
            light, cap = "RED", 0.20
        regime[d] = {"close": c, "ma20": ma20, "ma60": ma60, "light": light, "cap": cap}
    return regime


# =============================================================================
# 4. 逐日無前瞻偏誤組合回測模擬器
# =============================================================================
def run_portfolio_simulation(
    strategy_key: str,
    dates: list,
    stock_features: dict,
    market_regime: dict,
    bench_prices: dict,
) -> dict:
    initial_capital = 1_000_000.0
    cash = initial_capital
    holdings = []       # 持倉清單
    pending_orders = [] # 昨日盤後鎖定之今日開盤排隊買單
    closed_trades = []
    equity_curve = []
    total_fees_and_tax = 0.0

    bench_start = None
    for d in dates:
        if d in bench_prices and bench_prices[d] > 0:
            bench_start = bench_prices[d]
            break

    peak_equity = initial_capital
    max_drawdown_pct = 0.0

    for day_idx, d in enumerate(dates):
        reg = market_regime.get(d, {"light": "YELLOW", "cap": 0.50})
        pos_cap_ratio = reg["cap"]

        # ------------------------------------------------------------------
        # Step 1: 執行昨日排隊買單（使用今日「真實開盤價」+ 1檔滑價）
        # ------------------------------------------------------------------
        if pending_orders:
            cur_mv = sum(
                (stock_features.get(h["id"], {}).get(d, {}).get("open") or h["last_price"]) * h["shares"]
                for h in holdings
            )
            est_equity = cash + cur_mv
            max_mv_allowed = est_equity * pos_cap_ratio
            held_ids = {h["id"] for h in holdings}

            for order in pending_orders:
                sid = order["id"]
                if sid in held_ids:
                    continue
                bar = stock_features.get(sid, {}).get(d)
                if not bar or bar["open"] <= 0:
                    continue

                open_p = bar["open"]
                # 紀律：跳空超過買進區間上緣 5% 自動放棄追高
                if order["entry_high"] > 0 and open_p > order["entry_high"] * 1.05:
                    continue
                # 若開盤直接低於停損價也不硬接
                if open_p <= order["stop_loss"]:
                    continue

                exec_p = apply_slippage(open_p, "BUY", 1)
                if exec_p <= 0:
                    continue

                room = max_mv_allowed - cur_mv
                budget = min(est_equity * 0.15, room, cash * 0.96)
                if budget < exec_p * 100:
                    continue

                # 支援 100 股單位進場（與雲端影子帳戶一致，方便高價股精準配置）
                shares = int(budget // (exec_p * 1.002) // 100) * 100
                if shares < 100:
                    continue

                gross = exec_p * shares
                fee = calc_broker_fee(gross)
                if gross + fee > cash:
                    continue

                cash -= (gross + fee)
                total_fees_and_tax += fee
                cur_mv += gross
                held_ids.add(sid)

                holdings.append({
                    "id": sid,
                    "name": order["name"],
                    "entry_date": d,
                    "entry_day_idx": day_idx,
                    "entry_price": exec_p,
                    "shares": shares,
                    "buy_fee": fee,
                    "stop_loss": order["stop_loss"],
                    "tp1": order["tp1"],
                    "tp1_hit": False,
                    "last_price": exec_p,
                })
            pending_orders = []

        # ------------------------------------------------------------------
        # Step 2: 盤中／收盤檢查所有持倉之停損、第一停利賣半、10MA 移動停利
        # ------------------------------------------------------------------
        next_holdings = []
        for h in holdings:
            sid = h["id"]
            bar = stock_features.get(sid, {}).get(d)
            if not bar:
                next_holdings.append(h)
                continue

            o, hi, lo, cl, ma10 = bar["open"], bar["high"], bar["low"], bar["close"], bar["ma10"]
            h["last_price"] = cl
            held_days = day_idx - h["entry_day_idx"]

            # 2A. 觸及絕對停損（盤中低點跌破即刻停損，買進當日也檢查保命）
            if lo <= h["stop_loss"]:
                raw_exit = min(o, h["stop_loss"]) if o <= h["stop_loss"] else h["stop_loss"]
                exit_p = apply_slippage(raw_exit, "SELL", 1)
                gross = exit_p * h["shares"]
                s_fee = calc_broker_fee(gross)
                s_tax = calc_sec_tax(gross, sid)
                net_proceeds = gross - s_fee - s_tax
                cost_basis = h["entry_price"] * h["shares"] + h["buy_fee"]
                net_pnl = net_proceeds - cost_basis
                ret_pct = (net_pnl / cost_basis * 100.0) if cost_basis > 0 else 0.0

                cash += net_proceeds
                total_fees_and_tax += (s_fee + s_tax)
                closed_trades.append({
                    "id": sid, "name": h["name"],
                    "entry_date": h["entry_date"], "exit_date": d,
                    "hold_days": max(1, held_days),
                    "shares": h["shares"],
                    "entry_price": h["entry_price"], "exit_price": exit_p,
                    "net_pnl": round(net_pnl), "return_pct": round(ret_pct, 2),
                    "reason": "保本停損出場" if h["tp1_hit"] else "觸及絕對停損",
                })
                continue

            # 2B. 達第一停利價（先賣一半放口袋，並把剩餘停損移到成本價保本）
            if not h["tp1_hit"] and hi >= h["tp1"] and h["shares"] >= 200:
                sell_shares = (h["shares"] // 200) * 100
                if sell_shares >= 100:
                    raw_tp = max(o, h["tp1"]) if o >= h["tp1"] else h["tp1"]
                    exit_p = apply_slippage(raw_tp, "SELL", 1)
                    gross = exit_p * sell_shares
                    s_fee = calc_broker_fee(gross)
                    s_tax = calc_sec_tax(gross, sid)
                    prop_buy_fee = round(h["buy_fee"] * (sell_shares / h["shares"]))
                    net_proceeds = gross - s_fee - s_tax
                    cost_basis = h["entry_price"] * sell_shares + prop_buy_fee
                    net_pnl = net_proceeds - cost_basis
                    ret_pct = (net_pnl / cost_basis * 100.0) if cost_basis > 0 else 0.0

                    cash += net_proceeds
                    total_fees_and_tax += (s_fee + s_tax)
                    closed_trades.append({
                        "id": sid, "name": h["name"],
                        "entry_date": h["entry_date"], "exit_date": d,
                        "hold_days": max(1, held_days),
                        "shares": sell_shares,
                        "entry_price": h["entry_price"], "exit_price": exit_p,
                        "net_pnl": round(net_pnl), "return_pct": round(ret_pct, 2),
                        "reason": "達第一停利賣一半鎖利",
                    })
                    h["shares"] -= sell_shares
                    h["buy_fee"] = max(0, h["buy_fee"] - prop_buy_fee)
                    h["tp1_hit"] = True
                    h["stop_loss"] = round_tw_tick(max(h["stop_loss"], h["entry_price"] * 1.005))

            # 2C. 收盤跌破 10MA 移動停利（持有至少 2 天後啟動，避免進場隔天微小雜訊洗出）
            if held_days >= 2 and ma10 > 0 and cl < ma10 and (h["tp1_hit"] or cl > h["entry_price"] * 1.015 or held_days >= 5):
                exit_p = apply_slippage(cl, "SELL", 1)
                gross = exit_p * h["shares"]
                s_fee = calc_broker_fee(gross)
                s_tax = calc_sec_tax(gross, sid)
                net_proceeds = gross - s_fee - s_tax
                cost_basis = h["entry_price"] * h["shares"] + h["buy_fee"]
                net_pnl = net_proceeds - cost_basis
                ret_pct = (net_pnl / cost_basis * 100.0) if cost_basis > 0 else 0.0

                cash += net_proceeds
                total_fees_and_tax += (s_fee + s_tax)
                closed_trades.append({
                    "id": sid, "name": h["name"],
                    "entry_date": h["entry_date"], "exit_date": d,
                    "hold_days": max(1, held_days),
                    "shares": h["shares"],
                    "entry_price": h["entry_price"], "exit_price": exit_p,
                    "net_pnl": round(net_pnl), "return_pct": round(ret_pct, 2),
                    "reason": "收盤跌破10MA移動停利",
                })
                continue

            next_holdings.append(h)

        holdings = next_holdings

        # ------------------------------------------------------------------
        # Step 3: 盤後選股 → 鎖定明日開盤排隊買單（最多 3 檔）
        # ------------------------------------------------------------------
        held_ids = {h["id"] for h in holdings}
        candidates = []
        flag_field = "buy_b" if strategy_key == "B" else "buy_a"

        for sid, feat_map in stock_features.items():
            if sid in held_ids:
                continue
            bar = feat_map.get(d)
            if not bar or not bar.get(flag_field):
                continue
            candidates.append(bar)

        candidates.sort(key=lambda x: (x["score"], x["green_lights"]), reverse=True)
        pending_orders = candidates[:3]

        # ------------------------------------------------------------------
        # Step 4: 每日結算總淨值與 MDD
        # ------------------------------------------------------------------
        mv = sum(h["last_price"] * h["shares"] for h in holdings)
        total_eq = cash + mv
        if total_eq > peak_equity:
            peak_equity = total_eq
        dd = ((total_eq - peak_equity) / peak_equity * 100.0) if peak_equity > 0 else 0.0
        if dd < max_drawdown_pct:
            max_drawdown_pct = dd

        ret_pct = ((total_eq - initial_capital) / initial_capital) * 100.0
        b_price = bench_prices.get(d)
        b_ret = ((b_price - bench_start) / bench_start * 100.0) if (b_price and bench_start) else 0.0

        equity_curve.append({
            "date": d,
            "total_equity": round(total_eq),
            "return_pct": round(ret_pct, 2),
            "benchmark_return_pct": round(b_ret, 2),
            "holdings_count": len(holdings),
        })

    # 彙總統計指標
    final_eq = equity_curve[-1]["total_equity"] if equity_curve else initial_capital
    total_ret = ((final_eq - initial_capital) / initial_capital) * 100.0
    bench_final_ret = equity_curve[-1]["benchmark_return_pct"] if equity_curve else 0.0

    wins = [t for t in closed_trades if t["net_pnl"] > 0]
    losses = [t for t in closed_trades if t["net_pnl"] <= 0]
    n_trades = len(closed_trades)
    win_rate = (len(wins) / n_trades * 100.0) if n_trades > 0 else 0.0
    avg_win = (sum(t["return_pct"] for t in wins) / len(wins)) if wins else 0.0
    avg_loss = (sum(t["return_pct"] for t in losses) / len(losses)) if losses else 0.0
    payoff = (avg_win / abs(avg_loss)) if avg_loss < 0 else (9.99 if avg_win > 0 else 0.0)

    sum_win_amt = sum(t["net_pnl"] for t in wins)
    sum_loss_amt = abs(sum(t["net_pnl"] for t in losses))
    profit_factor = (sum_win_amt / sum_loss_amt) if sum_loss_amt > 0 else (9.99 if sum_win_amt > 0 else 0.0)
    avg_hold = (sum(t["hold_days"] for t in closed_trades) / n_trades) if n_trades > 0 else 0.0
    expectancy = (win_rate / 100.0) * avg_win + (1.0 - win_rate / 100.0) * avg_loss

    return {
        "metrics": {
            "initial_capital": int(initial_capital),
            "final_equity": int(round(final_eq)),
            "total_pnl": int(round(final_eq - initial_capital)),
            "total_return_pct": round(total_ret, 2),
            "alpha_vs_0050_pct": round(total_ret - bench_final_ret, 2),
            "max_drawdown_pct": round(max_drawdown_pct, 2),
            "total_trades": n_trades,
            "win_count": len(wins),
            "loss_count": len(losses),
            "win_rate_pct": round(win_rate, 1),
            "avg_win_pct": round(avg_win, 2),
            "avg_loss_pct": round(avg_loss, 2),
            "payoff_ratio": round(payoff, 2),
            "profit_factor": round(profit_factor, 2),
            "expectancy_pct": round(expectancy, 2),
            "avg_hold_days": round(avg_hold, 1),
            "total_fees_and_tax": int(round(total_fees_and_tax)),
            "open_holdings_end": len(holdings),
        },
        "equity_curve": equity_curve,
        "recent_trades": list(reversed(closed_trades[-25:])),
    }


def calc_benchmark_mdd(dates: list, bench_prices: dict) -> float:
    peak = 0.0
    mdd = 0.0
    for d in dates:
        p = bench_prices.get(d, 0.0)
        if p <= 0:
            continue
        if p > peak:
            peak = p
        dd = (p - peak) / peak * 100.0
        if dd < mdd:
            mdd = dd
    return round(mdd, 2)


def build_verdict(res_a: dict, res_b: dict, bench_ret: float) -> str:
    ma, mb = res_a["metrics"], res_b["metrics"]
    wr_diff = mb["win_rate_pct"] - ma["win_rate_pct"]
    ret_diff = mb["total_return_pct"] - ma["total_return_pct"]
    mdd_diff = mb["max_drawdown_pct"] - ma["max_drawdown_pct"]  # 較接近 0 (大於0) 代表回撤更小

    parts = []
    if mb["total_return_pct"] > ma["total_return_pct"] and mb["max_drawdown_pct"] >= ma["max_drawdown_pct"]:
        parts.append(
            f"🏆 嚴選「五燈共振版 (策略B)」全面勝出！報酬率 ({mb['total_return_pct']:+.2f}%) 高於原版 ({ma['total_return_pct']:+.2f}%)，"
            f"且最大回撤 ({mb['max_drawdown_pct']:.2f}%) 比原版 ({ma['max_drawdown_pct']:.2f}%) 更穩健，出手次數精簡為 {mb['total_trades']} 筆，真正做到「寧缺勿濫」。"
        )
    elif mb["win_rate_pct"] > ma["win_rate_pct"] and mdd_diff > 0:
        parts.append(
            f"🛡️ 嚴選「五燈共振版 (策略B)」風險控管明顯更佳！勝率提升 {wr_diff:+.1f}%（達 {mb['win_rate_pct']:.1f}%）、"
            f"最大回撤縮小至 {mb['max_drawdown_pct']:.2f}%；若偏好高勝率與低震盪，建議優先嚴守 4～5 燈共振再出手。"
        )
    elif ret_diff < -3.0:
        parts.append(
            f"⚖️ 原版策略 (策略A) 累計報酬 ({ma['total_return_pct']:+.2f}%) 領先嚴選版 ({mb['total_return_pct']:+.2f}%)，"
            f"主因嚴選版過濾掉較多起漲初段機會（僅交易 {mb['total_trades']} 筆 vs 原版 {ma['total_trades']} 筆）；"
            f"實戰上可用「原版篩選＋防雷盾過濾」，並把 5 燈共振當成加碼依據。"
        )
    else:
        parts.append(
            f"📊 兩套策略表現接近（原版 {ma['total_return_pct']:+.2f}% vs 嚴選版 {mb['total_return_pct']:+.2f}%），"
            f"嚴選版以較少出手次數 ({mb['total_trades']} 筆) 維持勝率 {mb['win_rate_pct']:.1f}% 與賺賠比 {mb['payoff_ratio']:.2f}x。"
        )

    best_ret = max(ma["total_return_pct"], mb["total_return_pct"])
    if best_ret > bench_ret:
        parts.append(f"過去 1 年最佳策略成功打敗 0050 大盤基準 ({bench_ret:+.2f}%)，創造 {best_ret - bench_ret:+.2f}% 超額報酬 (Alpha)！")
    else:
        parts.append(f"過去 1 年 0050 基準漲幅達 {bench_ret:+.2f}%（權值股強勢年），個股波段策略須持續搭配大盤／櫃買防拉積盤與防雷盾來拉高超額報酬。")

    return " ".join(parts)


def main():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    now_tw = datetime.now(TW_TZ)
    # 多抓 110 天預熱期，確保回測起點當天就有完整的 60MA / MACD / RSI
    fetch_start = (now_tw - timedelta(days=BACKTEST_DAYS + 110)).strftime("%Y-%m-%d")
    bt_start_cutoff = (now_tw - timedelta(days=BACKTEST_DAYS)).strftime("%Y-%m-%d")

    print(f"[INFO] 啟動過去 1 年歷史回測（抓取起日 {fetch_start}，正式回測起日 {bt_start_cutoff}）")

    # 1. 抓取加權指數 TAIEX 與 0050 基準
    taiex_rows = fetch_finmind("TaiwanStockPrice", "TAIEX", fetch_start)
    b0050_rows = fetch_finmind("TaiwanStockPrice", "0050", fetch_start)

    if len(taiex_rows) < 60 or len(b0050_rows) < 60:
        raise RuntimeError("無法取得足夠的 TAIEX 或 0050 歷史資料，請確認 FinMind 連線與額度。")

    market_regime = build_market_regime_map(taiex_rows)
    bench_prices = {
        str(r["date"]): safe_float(r.get("close"))
        for r in b0050_rows
        if safe_float(r.get("close")) > 0
    }

    all_dates = sorted(d for d in market_regime.keys() if d >= bt_start_cutoff and d in bench_prices)
    if len(all_dates) < 30:
        raise RuntimeError(f"有效共同交易日數不足（僅 {len(all_dates)} 天）。")

    # 2. 抓取核心代表股池之 1 年價量與三大法人
    universe = build_universe()
    stock_features = {}
    tested_stocks = []
    delay = 0.25 if FINMIND_TOKEN else 0.55

    for idx, (sid, name) in enumerate(universe, 1):
        print(f"  [{idx}/{len(universe)}] 抓取 {sid} {name} 近 1 年價量與法人...")
        p_rows = fetch_finmind("TaiwanStockPrice", sid, fetch_start)
        time.sleep(delay)
        i_rows = fetch_finmind("TaiwanStockInstitutionalInvestorsBuySell", sid, fetch_start)
        time.sleep(delay)

        feats = compute_stock_daily_features(sid, name, p_rows, i_rows)
        if feats:
            stock_features[sid] = feats
            tested_stocks.append({"id": sid, "name": name})

    if len(stock_features) < 5:
        raise RuntimeError("成功抓取的回測個股數不足 5 檔，請設定 FINMIND_TOKEN 後重試。")

    print(f"[INFO] 共成功載入 {len(stock_features)} 檔個股、{len(all_dates)} 個交易日，開始執行雙策略模擬...")

    # 3. 執行雙策略公平對決
    res_a = run_portfolio_simulation("A", all_dates, stock_features, market_regime, bench_prices)
    res_b = run_portfolio_simulation("B", all_dates, stock_features, market_regime, bench_prices)

    b_start_p = bench_prices[all_dates[0]]
    b_end_p = bench_prices[all_dates[-1]]
    b_ret = round((b_end_p - b_start_p) / b_start_p * 100.0, 2)
    b_mdd = calc_benchmark_mdd(all_dates, bench_prices)

    report = {
        "version": "1.0",
        "generated_at": now_tw.strftime("%Y-%m-%d %H:%M:%S"),
        "period_start": all_dates[0],
        "period_end": all_dates[-1],
        "trading_days": len(all_dates),
        "stock_count": len(tested_stocks),
        "tested_stocks": tested_stocks,
        "rules_summary": "初始 100 萬｜隔日真實開盤價買進｜跳空>5%放棄追高｜2.8折手續費＋0.3%稅＋1檔滑價｜大盤月季線持股上限(80%/50%/20%)｜ATR停損＋TP1賣一半保本＋10MA移動停利",
        "benchmark_0050": {
            "start_price": round(b_start_p, 2),
            "end_price": round(b_end_p, 2),
            "total_return_pct": b_ret,
            "max_drawdown_pct": b_mdd,
        },
        "strategy_a": {
            "name": "策略 A：原版戰情室規則",
            "desc": "量化評分 ≥ 70 ＋ 站穩 10MA/20MA ＋ 月乖離 < 9.5%",
            **res_a,
        },
        "strategy_b": {
            "name": "策略 B：五燈共振嚴選版",
            "desc": "策略 A 基礎上，強制過濾 4～5 燈全亮（KD多頭<80＋MACD紅柱＋RSI健康＋無爆量出貨）",
            **res_b,
        },
        "verdict": build_verdict(res_a, res_b, b_ret),
    }

    OUTPUT_FILE.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[DONE] 過去 1 年回測報告已寫入 {OUTPUT_FILE}")
    print(f"  • 0050 大盤基準：{b_ret:+.2f}% (MDD {b_mdd:.2f}%)")
    print(f"  • 策略 A (原版)：{res_a['metrics']['total_return_pct']:+.2f}% | 勝率 {res_a['metrics']['win_rate_pct']}% | MDD {res_a['metrics']['max_drawdown_pct']}%")
    print(f"  • 策略 B (嚴選)：{res_b['metrics']['total_return_pct']:+.2f}% | 勝率 {res_b['metrics']['win_rate_pct']}% | MDD {res_b['metrics']['max_drawdown_pct']}%")


if __name__ == "__main__":
    main()
