import json
import math
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pandas as pd
import requests
import urllib3

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

FINMIND_URL = "https://api.finmindtrade.com/api/v4/data"
FINMIND_TOKEN = os.getenv("FINMIND_TOKEN", "").strip()

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
THEMES_FILE = ROOT_DIR / "themes.json"

TW_TZ = timezone(timedelta(hours=8))
HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
}

# 全市場黑馬海選上限（控制 FinMind 免費額度，15 檔約耗時 15 秒）
DARK_HORSE_TOP_N = 15


def tw_now() -> datetime:
    return datetime.now(TW_TZ)


def clean_num(val, digits=2, default=0.0):
    if val is None or (isinstance(val, float) and (math.isnan(val) or math.isinf(val))):
        return default
    try:
        num = float(val)
        if math.isnan(num) or math.isinf(num):
            return default
        return round(num, digits)
    except (TypeError, ValueError):
        return default


def parse_num(val, default=0.0) -> float:
    if val is None:
        return default
    s = str(val).strip().replace(",", "").replace("+", "").replace("X", "")
    if not s or s in ("-", "--", "---", "N/A", "除息", "除權"):
        return default
    try:
        return float(s)
    except ValueError:
        return default


def round_tw_tick(price: float) -> float:
    """依台股真實升降單位（跳動檔位）四捨五入，確保可直接掛單"""
    if price is None or price <= 0 or math.isnan(price):
        return 0.0
    if price < 10:
        step = 0.01
    elif price < 50:
        step = 0.05
    elif price < 100:
        step = 0.1
    elif price < 500:
        step = 0.5
    elif price < 1000:
        step = 1.0
    else:
        step = 5.0
    return round(round(price / step) * step, 2)


def is_common_stock(code: str) -> bool:
    """只篩選 4 碼台股普通股，排除 ETF (00xx)、權證與特別股"""
    code = str(code).strip()
    return len(code) == 4 and code.isdigit() and not code.startswith("00")


def safe_get_json(url: str, params=None, timeout=20):
    for attempt in range(3):
        try:
            resp = requests.get(
                url,
                params=params,
                headers=HEADERS,
                timeout=timeout,
                verify=False,
            )
            resp.raise_for_status()
            return resp.json()
        except Exception as exc:
            print(f"[WARN] GET {url} attempt {attempt + 1} failed: {exc}")
            time.sleep(1.2 * (attempt + 1))
    return None


def fetch_finmind(dataset: str, data_id: str, start_date: str) -> pd.DataFrame:
    params = {
        "dataset": dataset,
        "data_id": data_id,
        "start_date": start_date,
    }
    if FINMIND_TOKEN:
        params["token"] = FINMIND_TOKEN

    payload = safe_get_json(FINMIND_URL, params=params, timeout=20)
    if payload and payload.get("status") == 200 and payload.get("data"):
        return pd.DataFrame(payload["data"])
    return pd.DataFrame()


# =====================================================================
# 1. 全市場 1,800+ 檔上市櫃盤後掃描（證交所 TWSE + 櫃買中心 TPEx）
# =====================================================================

def fetch_twse_all_quotes() -> dict:
    """抓取全市場上市個股當日價量"""
    data = safe_get_json("https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL")
    result = {}
    if not isinstance(data, list):
        return result

    for row in data:
        code = str(row.get("Code", "")).strip()
        if not code:
            continue
        close = parse_num(row.get("ClosingPrice"))
        change = parse_num(row.get("Change"))
        prev_close = close - change
        change_pct = (change / prev_close * 100) if prev_close > 0 else 0.0
        vol_lots = parse_num(row.get("TradeVolume")) / 1000.0
        turnover_billion = parse_num(row.get("TradeValue")) / 1e8

        result[code] = {
            "id": code,
            "name": str(row.get("Name", "")).strip(),
            "market_type": "tse",
            "close": close,
            "change": change,
            "change_pct": change_pct,
            "vol_lots": vol_lots,
            "turnover_billion": turnover_billion,
            "foreign_lots": 0.0,
            "trust_lots": 0.0,
            "total_inst_lots": 0.0,
        }
    return result


def fetch_twse_inst_latest() -> tuple:
    """回溯近 7 日抓取最新一筆上市三大法人買賣超總表 (T86)"""
    today = tw_now()
    for offset in range(8):
        dt = today - timedelta(days=offset)
        date_str = dt.strftime("%Y%m%d")
        url = f"https://www.twse.com.tw/rwd/zh/fund/T86?response=json&selectType=ALLBUT0999&date={date_str}"
        payload = safe_get_json(url, timeout=20)
        if not payload or payload.get("stat") != "OK" or not payload.get("data"):
            continue

        fields = payload.get("fields", [])
        rows = payload.get("data", [])

        def find_idx(keywords, exclude=None):
            for i, f in enumerate(fields):
                if all(k in f for k in keywords) and (not exclude or exclude not in f):
                    return i
            return -1

        idx_code = find_idx(["證券代號"])
        idx_f1 = find_idx(["外陸資買賣超"])
        idx_f2 = find_idx(["外資自營商買賣超"])
        idx_trust = find_idx(["投信買賣超"])
        idx_total = find_idx(["三大法人買賣超"])

        if idx_code < 0 or idx_total < 0:
            continue

        inst_map = {}
        for r in rows:
            code = str(r[idx_code]).strip()
            f_lots = (
                (parse_num(r[idx_f1]) if idx_f1 >= 0 else 0.0)
                + (parse_num(r[idx_f2]) if idx_f2 >= 0 else 0.0)
            ) / 1000.0
            t_lots = (parse_num(r[idx_trust]) if idx_trust >= 0 else 0.0) / 1000.0
            tot_lots = parse_num(r[idx_total]) / 1000.0
            inst_map[code] = {
                "foreign_lots": f_lots,
                "trust_lots": t_lots,
                "total_inst_lots": tot_lots,
            }
        print(f"[INFO] 成功取得上市三大法人總表 ({date_str}，共 {len(inst_map)} 檔)")
        return date_str, inst_map

    print("[WARN] 無法取得上市三大法人總表，將略過上市法人海選加權")
    return "", {}


def fetch_tpex_all_quotes() -> dict:
    """抓取全市場上櫃個股當日價量"""
    data = safe_get_json("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes")
    result = {}
    if not isinstance(data, list):
        return result

    for row in data:
        code = str(row.get("SecuritiesCompanyCode", "")).strip()
        if not code:
            continue
        close = parse_num(row.get("Close"))
        change = parse_num(row.get("Change"))
        prev_close = close - change
        change_pct = (change / prev_close * 100) if prev_close > 0 else 0.0
        vol_lots = parse_num(row.get("TradingShares")) / 1000.0
        turnover_billion = parse_num(row.get("TransactionAmount")) / 1e8

        result[code] = {
            "id": code,
            "name": str(row.get("CompanyName", "")).strip(),
            "market_type": "otc",
            "close": close,
            "change": change,
            "change_pct": change_pct,
            "vol_lots": vol_lots,
            "turnover_billion": turnover_billion,
            "foreign_lots": 0.0,
            "trust_lots": 0.0,
            "total_inst_lots": 0.0,
        }
    return result


def fetch_tpex_inst_latest() -> dict:
    """回溯近 7 日抓取最新一筆上櫃三大法人買賣超總表"""
    today = tw_now()
    for offset in range(8):
        dt = today - timedelta(days=offset)
        date_slash = dt.strftime("%Y/%m/%d")
        url = (
            f"https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade"
            f"?type=Daily&sect=EW&date={date_slash}&response=json"
        )
        payload = safe_get_json(url, timeout=20)
        if not payload or str(payload.get("stat", "")).lower() != "ok":
            continue

        tables = payload.get("tables", [])
        if not tables or not tables[0].get("data"):
            continue

        fields = tables[0].get("fields", [])
        rows = tables[0].get("data", [])

        def find_idx(keywords):
            for i, f in enumerate(fields):
                if all(k in str(f) for k in keywords):
                    return i
            return -1

        idx_code = 0
        idx_f = find_idx(["外資及陸資", "淨"])
        if idx_f < 0:
            idx_f = find_idx(["外資", "買賣超"])
        idx_t = find_idx(["投信", "淨"])
        if idx_t < 0:
            idx_t = find_idx(["投信", "買賣超"])
        idx_tot = find_idx(["三大法人", "淨"])
        if idx_tot < 0:
            idx_tot = find_idx(["三大法人", "買賣超"])

        if idx_tot < 0:
            continue

        inst_map = {}
        for r in rows:
            if len(r) <= idx_tot:
                continue
            code = str(r[idx_code]).strip()
            inst_map[code] = {
                "foreign_lots": (parse_num(r[idx_f]) if idx_f >= 0 else 0.0) / 1000.0,
                "trust_lots": (parse_num(r[idx_t]) if idx_t >= 0 else 0.0) / 1000.0,
                "total_inst_lots": parse_num(r[idx_tot]) / 1000.0,
            }
        print(f"[INFO] 成功取得上櫃三大法人總表 ({date_slash}，共 {len(inst_map)} 檔)")
        return inst_map

    print("[WARN] 無法取得上櫃三大法人總表，將略過上櫃法人海選加權")
    return {}


def scan_full_market_dark_horses(exclude_ids: set):
    """掃描全市場上市櫃個股，回傳 (market_type_map, screener_meta, dark_horse_candidates)"""
    print("[SCAN] 開始掃描全台灣上市櫃市場...")
    twse_quotes = fetch_twse_all_quotes()
    tpex_quotes = fetch_tpex_all_quotes()
    scan_date, twse_inst = fetch_twse_inst_latest()
    tpex_inst = fetch_tpex_inst_latest()

    all_stocks = {}
    market_type_map = {}

    for code, item in twse_quotes.items():
        market_type_map[code] = "tse"
        if code in twse_inst:
            item.update(twse_inst[code])
        all_stocks[code] = item

    for code, item in tpex_quotes.items():
        market_type_map[code] = "otc"
        if code in tpex_inst:
            item.update(tpex_inst[code])
        all_stocks[code] = item

    candidates = []
    for code, s in all_stocks.items():
        if not is_common_stock(code):
            continue
        if code in exclude_ids:
            continue

        close = s["close"]
        vol_lots = s["vol_lots"]
        chg = s["change_pct"]
        tot_inst = s["total_inst_lots"]
        f_lots = s["foreign_lots"]
        t_lots = s["trust_lots"]

        # 嚴格初篩：剔除低價股、殭屍量、漲停鎖死買不到、或法人沒買的股票
        if close < 15.0 or vol_lots < 800:
            continue
        if not (0.8 <= chg <= 9.4):
            continue
        if tot_inst < 150 and (f_lots < 150 and t_lots < 80):
            continue

        inst_amt_billion = (tot_inst * 1000.0 * close) / 1e8
        inst_vol_ratio = (tot_inst / vol_lots) if vol_lots > 0 else 0.0

        # 海選初評分數：重視真金白銀（億元）、土洋合買與籌碼佔比
        pre_score = (
            min(inst_amt_billion * 12.0, 45.0)
            + min(inst_vol_ratio * 100.0, 25.0)
            + min(chg * 2.5, 20.0)
            + (15.0 if (f_lots > 50 and t_lots > 30) else 0.0)
        )

        reasons = []
        if f_lots > 50 and t_lots > 30:
            reasons.append("土洋合買")
        elif t_lots >= 100:
            reasons.append(f"投信急買+{int(t_lots)}張")
        elif f_lots >= 300:
            reasons.append(f"外資大買+{int(f_lots)}張")
        if inst_amt_billion >= 0.5:
            reasons.append(f"法人砸{clean_num(inst_amt_billion, 2)}億")
        if chg >= 3.0:
            reasons.append(f"帶量強漲+{clean_num(chg, 1)}%")

        candidates.append(
            {
                "id": code,
                "name": s["name"],
                "market_type": s["market_type"],
                "pre_score": round(pre_score, 2),
                "dark_horse_reason": "、".join(reasons) or "法人買超且量價轉強",
            }
        )

    candidates.sort(key=lambda x: x["pre_score"], reverse=True)
    top_candidates = candidates[:DARK_HORSE_TOP_N]

    screener_meta = {
        "scan_date": scan_date or tw_now().strftime("%Y%m%d"),
        "twse_count": len(twse_quotes),
        "tpex_count": len(tpex_quotes),
        "total_scanned": len(all_stocks),
        "qualified_count": len(candidates),
        "dark_horse_count": len(top_candidates),
    }
    print(
        f"[SCAN] 完成！共掃描 {screener_meta['total_scanned']} 檔"
        f"（上市 {screener_meta['twse_count']} / 上櫃 {screener_meta['tpex_count']}），"
        f"符合初篩 {len(candidates)} 檔，精選 Top {len(top_candidates)} 檔深度體檢。"
    )
    return market_type_map, screener_meta, top_candidates


# =====================================================================
# 2. 指標計算、紀律買賣指令卡 (trade_plan) 與個股深度分析
# =====================================================================

def compute_kd(df: pd.DataFrame, period: int = 9):
    low_min = df["min"].rolling(period, min_periods=1).min()
    high_max = df["max"].rolling(period, min_periods=1).max()
    denom = (high_max - low_min).replace(0, np.nan)
    rsv = ((df["close"] - low_min) / denom * 100).fillna(50.0)

    k_vals, d_vals = [], []
    k_prev, d_prev = 50.0, 50.0
    for val in rsv:
        k_cur = (2 / 3) * k_prev + (1 / 3) * float(val)
        d_cur = (2 / 3) * d_prev + (1 / 3) * k_cur
        k_vals.append(k_cur)
        d_vals.append(d_cur)
        k_prev, d_prev = k_cur, d_cur

    df["k"] = k_vals
    df["d"] = d_vals
    return df


def compute_atr(df: pd.DataFrame, period: int = 14) -> pd.Series:
    prev_close = df["close"].shift(1)
    tr1 = df["max"] - df["min"]
    tr2 = (df["max"] - prev_close).abs()
    tr3 = (df["min"] - prev_close).abs()
    tr = pd.concat([tr1, tr2, tr3], axis=1).max(axis=1)
    return tr.rolling(period, min_periods=1).mean()


def calc_streak(series: pd.Series) -> int:
    vals = series.tolist()
    if not vals or vals[-1] == 0:
        return 0
    direction = 1 if vals[-1] > 0 else -1
    streak = 0
    for v in reversed(vals):
        if (direction == 1 and v > 0) or (direction == -1 and v < 0):
            streak += 1
        else:
            break
    return streak * direction


def build_trade_plan(
    close: float,
    ma5: float,
    ma10: float,
    ma20: float,
    prev_20_high: float,
    prev_20_low: float,
    atr14: float,
    bias20: float,
    score: int,
) -> dict:
    """產出小白一看就懂的四級買賣指令與 4 個可直接掛單的台股價位"""
    atr = atr14 if atr14 > 0 else close * 0.025

    # 計算防守停損價（結合 10MA/20MA 與 2倍ATR，鎖死單筆風險在 -4% ~ -7.5%）
    raw_stop = min(ma10 * 0.985, close - 1.8 * atr)
    max_loss_floor = close * 0.925
    min_loss_ceil = close * 0.96
    stop_loss = round_tw_tick(max(max_loss_floor, min(raw_stop, min_loss_ceil)))

    # 依狀態決定「明確動作」與「建議買進區間」
    if score >= 70 and close >= ma10 and close >= ma20 and bias20 < 9.5:
        signal_code = "BUY"
        signal_label = "符合買點（可分批進場）"
        entry_low = round_tw_tick(max(ma10, close - 0.5 * atr))
        entry_high = round_tw_tick(close + 0.3 * atr)
        summary = (
            f"籌碼與多頭結構同步到位且未過熱，建議於 {entry_low}～{entry_high} 元分批進場，"
            f"收盤跌破 {stop_loss} 元嚴格停損。"
        )
    elif score >= 62 and close >= ma10 and bias20 >= 9.5:
        signal_code = "HOLD"
        signal_label = "持股續抱（空手勿追高）"
        entry_low = round_tw_tick(ma10)
        entry_high = round_tw_tick(ma5)
        summary = (
            f"強勢上攻但高於月線 {clean_num(bias20,1)}%，已持有者沿 10MA（{round_tw_tick(ma10)} 元）續抱；"
            f"空手者勿追高，拉回 {entry_low}～{entry_high} 元再觀察。"
        )
    elif score >= 52 and close >= ma20 * 0.98:
        signal_code = "WAIT"
        signal_label = "掛單埋伏（等關鍵價再買）"
        if close < prev_20_high * 0.98:
            entry_low = round_tw_tick(min(ma10, close * 0.985))
            entry_high = round_tw_tick(max(ma10 * 1.01, close * 0.995))
            summary = (
                f"趨勢尚可但欠缺臨門一腳，建議等拉回 {entry_low}～{entry_high} 元支撐，"
                f"或帶量突破前高 {round_tw_tick(prev_20_high)} 元再出手。"
            )
        else:
            entry_low = round_tw_tick(prev_20_high)
            entry_high = round_tw_tick(prev_20_high * 1.015)
            summary = (
                f"逼近前高壓力區，不預判突破；確認帶量站穩 {entry_low} 元以上再順勢切入。"
            )
    else:
        signal_code = "AVOID"
        signal_label = "賣出／避開（轉弱警戒）"
        entry_low = round_tw_tick(prev_20_low)
        entry_high = round_tw_tick(ma20)
        summary = (
            f"目前籌碼或均線偏弱，空手者直接避開；若已有持股，收盤無法站回 "
            f"{round_tw_tick(ma10)} 元建議減碼或依紀律停損。"
        )

    if entry_low > entry_high:
        entry_low, entry_high = entry_high, entry_low

    # 確保停損價嚴格低於買進下緣
    if stop_loss >= entry_low:
        stop_loss = round_tw_tick(entry_low * 0.94)

    ref_entry = (entry_low + entry_high) / 2.0
    risk = max(ref_entry - stop_loss, close * 0.03)
    # 第一停利價：至少滿足 1:2 風報比，確保小賠大賺
    take_profit_1 = round_tw_tick(max(ref_entry + risk * 2.0, prev_20_high * 1.06))
    trailing_stop = round_tw_tick(ma10)
    rr_ratio = clean_num((take_profit_1 - ref_entry) / risk, 2) if risk > 0 else 2.0
    stop_loss_pct = clean_num((stop_loss - ref_entry) / ref_entry * 100, 1) if ref_entry > 0 else -5.0
    tp1_pct = clean_num((take_profit_1 - ref_entry) / ref_entry * 100, 1) if ref_entry > 0 else 10.0

    return {
        "signal_code": signal_code,
        "signal_label": signal_label,
        "entry_low": entry_low,
        "entry_high": entry_high,
        "stop_loss": stop_loss,
        "stop_loss_pct": stop_loss_pct,
        "take_profit_1": take_profit_1,
        "tp1_pct": tp1_pct,
        "trailing_stop": trailing_stop,
        "rr_ratio": rr_ratio,
        "summary": summary,
    }


def analyze_market(start_date: str) -> dict:
    df = fetch_finmind("TaiwanStockPrice", "TAIEX", start_date)
    if df.empty or len(df)
