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

        if close < 15.0 or vol_lots < 800:
            continue
        if not (0.8 <= chg <= 9.4):
            continue
        if tot_inst < 150 and (f_lots < 150 and t_lots < 80):
            continue

        inst_amt_billion = (tot_inst * 1000.0 * close) / 1e8
        inst_vol_ratio = (tot_inst / vol_lots) if vol_lots > 0 else 0.0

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

    raw_stop = min(ma10 * 0.985, close - 1.8 * atr)
    max_loss_floor = close * 0.925
    min_loss_ceil = close * 0.96
    stop_loss = round_tw_tick(max(max_loss_floor, min(raw_stop, min_loss_ceil)))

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
            f"強勢上攻但高於月線 {clean_num(bias20, 1)}%，已持有者沿 10MA（{round_tw_tick(ma10)} 元）續抱；"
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

    if stop_loss >= entry_low:
        stop_loss = round_tw_tick(entry_low * 0.94)

    ref_entry = (entry_low + entry_high) / 2.0
    risk = max(ref_entry - stop_loss, close * 0.03)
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
    if df.empty or len(df) < 20:
        return {
            "date": tw_now().strftime("%Y-%m-%d"),
            "close": 0,
            "change": 0,
            "change_pct": 0,
            "volume_billion": 0,
            "ma20": 0,
            "ma60": 0,
            "light": "YELLOW",
            "position_cap": 50,
            "summary": "大盤資料暫時無法取得，建議維持中性倉位觀察。",
        }

    df = df.sort_values("date").reset_index(drop=True)
    df["ma20"] = df["close"].rolling(20).mean()
    df["ma60"] = df["close"].rolling(60).mean()
    latest = df.iloc[-1]
    prev = df.iloc[-2]

    close = float(latest["close"])
    change = close - float(prev["close"])
    change_pct = (change / float(prev["close"])) * 100 if prev["close"] else 0
    vol_billion = float(latest.get("Trading_money", 0)) / 1e8
    ma20 = clean_num(latest["ma20"], 2, close)
    ma60 = clean_num(latest["ma60"], 2, close)

    if close >= ma20 and close >= ma60:
        light = "GREEN"
        position_cap = 80
        summary = "大盤站穩月線與季線之上，屬於多頭環境，可積極佈局強勢題材股（建議總持股上限 80%）。"
    elif close >= ma60:
        light = "YELLOW"
        position_cap = 50
        summary = "大盤位於季線之上但跌破月線，短線震盪整理，建議嚴選籌碼集中股、勿追高（建議總持股上限 50%）。"
    else:
        light = "RED"
        position_cap = 20
        summary = "大盤跌破季線轉弱，系統性風險偏高，建議嚴守停損並保留現金（建議總持股上限 20%）。"

    return {
        "date": str(latest["date"]),
        "close": clean_num(close),
        "change": clean_num(change),
        "change_pct": clean_num(change_pct),
        "volume_billion": clean_num(vol_billion, 1),
        "ma20": ma20,
        "ma60": ma60,
        "light": light,
        "position_cap": position_cap,
        "summary": summary,
    }


def analyze_stock(
    stock_id: str,
    name: str,
    themes: list,
    start_date: str,
    market_type: str = "tse",
    is_dark_horse: bool = False,
    dark_horse_reason: str = "",
):
    price_df = fetch_finmind("TaiwanStockPrice", stock_id, start_date)
    time.sleep(0.2)
    inst_df = fetch_finmind("TaiwanStockInstitutionalInvestorsBuySell", stock_id, start_date)
    time.sleep(0.2)

    if price_df.empty or len(price_df) < 25:
        print(f"[SKIP] {stock_id} {name}: 價量資料不足")
        return None

    df = price_df.sort_values("date").reset_index(drop=True)
    for col in ["open", "max", "min", "close", "Trading_Volume", "Trading_money"]:
        df[col] = pd.to_numeric(df[col], errors="coerce").fillna(0.0)

    if not inst_df.empty:
        inst_df["net"] = pd.to_numeric(inst_df["buy"], errors="coerce").fillna(0) - pd.to_numeric(
            inst_df["sell"], errors="coerce"
        ).fillna(0)
        grouped = inst_df.groupby(["date", "name"])["net"].sum().unstack(fill_value=0).reset_index()

        def get_col(g, keys):
            total = pd.Series(0.0, index=g.index)
            for k in keys:
                if k in g.columns:
                    total += g[k]
            return total / 1000.0

        grouped["foreign_lots"] = get_col(grouped, ["Foreign_Investor", "Foreign_Dealer_Self"])
        grouped["trust_lots"] = get_col(grouped, ["Investment_Trust"])
        grouped["dealer_lots"] = get_col(grouped, ["Dealer_self", "Dealer_Hedging"])
        df = df.merge(
            grouped[["date", "foreign_lots", "trust_lots", "dealer_lots"]],
            on="date",
            how="left",
        )
        for col in ["foreign_lots", "trust_lots", "dealer_lots"]:
            df[col] = df[col].fillna(0.0)
    else:
        for col in ["foreign_lots", "trust_lots", "dealer_lots"]:
            df[col] = 0.0

    df["total_inst_lots"] = df["foreign_lots"] + df["trust_lots"] + df["dealer_lots"]

    df["ma5"] = df["close"].rolling(5).mean()
    df["ma10"] = df["close"].rolling(10).mean()
    df["ma20"] = df["close"].rolling(20).mean()
    df["ma60"] = df["close"].rolling(60).mean()
    df["vol_lots"] = df["Trading_Volume"] / 1000.0
    df["vol_ma5"] = df["vol_lots"].rolling(5).mean()
    df["atr14"] = compute_atr(df, 14)
    df = compute_kd(df, 9)

    latest = df.iloc[-1]
    prev = df.iloc[-2]
    recent_20 = df.iloc[-21:-1] if len(df) >= 21 else df.iloc[:-1]
    prev_20_high = float(recent_20["max"].max()) if not recent_20.empty else float(latest["max"])
    prev_20_low = float(recent_20["min"].min()) if not recent_20.empty else float(latest["min"])

    close = float(latest["close"])
    prev_close = float(prev["close"])
    change = close - prev_close
    change_pct = (change / prev_close * 100) if prev_close else 0.0
    vol_ratio = (float(latest["vol_lots"]) / float(latest["vol_ma5"])) if latest["vol_ma5"] > 0 else 1.0
    ma5 = clean_num(latest["ma5"], 2, close)
    ma10 = clean_num(latest["ma10"], 2, close)
    ma20 = clean_num(latest["ma20"], 2, close)
    ma60 = clean_num(latest["ma60"], 2, close)
    atr14 = clean_num(latest["atr14"], 2, close * 0.025)
    bias20 = ((close - ma20) / ma20 * 100) if ma20 else 0.0

    foreign_lots = clean_num(latest["foreign_lots"], 0)
    trust_lots = clean_num(latest["trust_lots"], 0)
    dealer_lots = clean_num(latest["dealer_lots"], 0)
    total_inst_lots = clean_num(latest["total_inst_lots"], 0)
    inst_net_amount_billion = clean_num((total_inst_lots * 1000 * close) / 1e8, 3)
    turnover_billion = clean_num(float(latest["Trading_money"]) / 1e8, 3)

    foreign_streak = calc_streak(df["foreign_lots"])
    trust_streak = calc_streak(df["trust_lots"])

    score = 50
    tags = []
    buy_reasons = []
    risk_warnings = []

    if is_dark_horse:
        tags.append({"label": "全市場海選黑馬", "type": "bull"})

    if close > ma5 > ma10 > ma20:
        score += 12
        tags.append({"label": "多頭排列", "type": "bull"})
        buy_reasons.append("短中期均線呈多頭排列，趨勢偏多。")
    elif close > ma10 and prev_close <= clean_num(prev["ma10"], 2, prev_close):
        score += 8
        tags.append({"label": "站上10MA轉強", "type": "bull"})
        buy_reasons.append("今日重新站回 10 日線之上，短線止穩轉強。")
    elif close < ma10 and prev_close >= clean_num(prev["ma10"], 2, prev_close):
        score -= 12
        tags.append({"label": "跌破10MA轉弱", "type": "bear"})
        risk_warnings.append("今日跌破 10 日線防守位，短線動能轉弱。")
    elif close < ma20:
        score -= 10
        tags.append({"label": "月線之下偏弱", "type": "bear"})
        risk_warnings.append("股價位於月線（20MA）之下，上方套牢壓力較重。")

    if close > prev_20_high:
        score += 10
        tags.append({"label": "突破近20日新高", "type": "bull"})
        buy_reasons.append(f"收盤價突破近 20 日前高 {round_tw_tick(prev_20_high)} 元，打開波段空間。")

    if vol_ratio >= 1.5 and change_pct > 0:
        score += 8
        tags.append({"label": "出量攻擊", "type": "bull"})
        buy_reasons.append(f"成交量放大至 5 日均量的 {clean_num(vol_ratio, 1)} 倍且收紅，資金進駐明顯。")
    elif vol_ratio >= 1.8 and change_pct < -1.5:
        score -= 12
        tags.append({"label": "爆量收黑", "type": "bear"})
        risk_warnings.append("高檔爆量收黑 K，須提防主力逢高倒貨。")
    elif vol_ratio <= 0.7:
        tags.append({"label": "量縮整理", "type": "neutral"})

    k_now, d_now = float(latest["k"]), float(latest["d"])
    k_prev, d_prev = float(prev["k"]), float(prev["d"])
    if k_prev <= d_prev and k_now > d_now and k_now < 80:
        score += 8
        tags.append({"label": "日KD黃金交叉", "type": "bull"})
        buy_reasons.append(f"日 KD 剛出現黃金交叉（K={clean_num(k_now, 1)}），短線動能翻多。")
    elif k_prev >= d_prev and k_now < d_now:
        score -= 8
        tags.append({"label": "日KD死亡交叉", "type": "bear"})
        risk_warnings.append("日 KD 出現死亡交叉，短線易回檔整理。")

    if foreign_lots > 0 and trust_lots > 0:
        score += 12
        tags.append({"label": "土洋合買", "type": "bull"})
        buy_reasons.append(f"外資（+{int(foreign_lots)}張）與投信（+{int(trust_lots)}張）同步買超。")
    elif foreign_streak >= 3:
        score += 8
        tags.append({"label": f"外資連買{foreign_streak}天", "type": "bull"})
        buy_reasons.append(f"外資連續 {foreign_streak} 個交易日站在買方。")
    elif trust_streak >= 3:
        score += 9
        tags.append({"label": f"投信連買{trust_streak}天", "type": "bull"})
        buy_reasons.append(f"投信連續 {trust_streak} 天穩定佈局。")

    if foreign_lots < 0 and trust_lots < 0:
        score -= 12
        tags.append({"label": "土洋同賣", "type": "bear"})
        risk_warnings.append("外資與投信同步調節，籌碼面偏空。")
    elif foreign_streak <= -3:
        score -= 7
        tags.append({"label": f"外資連賣{abs(foreign_streak)}天", "type": "bear"})
        risk_warnings.append(f"外資已連續 {abs(foreign_streak)} 天賣超。")

    if bias20 >= 12:
        score -= 10
        tags.append({"label": "乖離過熱勿追高", "type": "bear"})
        risk_warnings.append(f"目前高於月線 {clean_num(bias20, 1)}%，短線追高風險大，建議等拉回 5MA/10MA。")

    score = max(0, min(100, int(round(score))))
    trade_plan = build_trade_plan(
        close=close,
        ma5=ma5,
        ma10=ma10,
        ma20=ma20,
        prev_20_high=prev_20_high,
        prev_20_low=prev_20_low,
        atr14=atr14,
        bias20=bias20,
        score=score,
    )

    if trade_plan["signal_code"] == "BUY":
        light = "GREEN"
    elif trade_plan["signal_code"] in ("WAIT", "HOLD"):
        light = "YELLOW"
    else:
        light = "RED"

    hist_df = df.tail(60)
    history = [
        {
            "d": str(r["date"]),
            "o": clean_num(r["open"]),
            "h": clean_num(r["max"]),
            "l": clean_num(r["min"]),
            "c": clean_num(r["close"]),
            "v": int(round(r["vol_lots"])),
            "ma5": clean_num(r["ma5"], 2, None),
            "ma10": clean_num(r["ma10"], 2, None),
            "ma20": clean_num(r["ma20"], 2, None),
            "inst": int(round(r["total_inst_lots"])),
        }
        for _, r in hist_df.iterrows()
    ]

    return {
        "id": stock_id,
        "name": name,
        "market_type": market_type,
        "themes": themes,
        "is_dark_horse": is_dark_horse,
        "dark_horse_reason": dark_horse_reason,
        "date": str(latest["date"]),
        "close": clean_num(close),
        "change": clean_num(change),
        "change_pct": clean_num(change_pct),
        "vol_lots": int(round(latest["vol_lots"])),
        "vol_ratio": clean_num(vol_ratio, 2),
        "turnover_billion": turnover_billion,
        "ma5": ma5,
        "ma10": ma10,
        "ma20": ma20,
        "ma60": ma60,
        "atr14": atr14,
        "bias20": clean_num(bias20, 2),
        "k": clean_num(k_now, 1),
        "d": clean_num(d_now, 1),
        "foreign_lots": int(foreign_lots),
        "trust_lots": int(trust_lots),
        "dealer_lots": int(dealer_lots),
        "total_inst_lots": int(total_inst_lots),
        "inst_net_amount_billion": inst_net_amount_billion,
        "foreign_streak": foreign_streak,
        "trust_streak": trust_streak,
        "score": score,
        "light": light,
        "action": trade_plan["signal_label"],
        "trade_plan": trade_plan,
        "tags": tags,
        "buy_reasons": buy_reasons or ["目前無強烈多方加分條件，建議持續追蹤籌碼變化。"],
        "risk_warnings": risk_warnings or ["暫無重大破線或爆量出貨警訊。"],
        "key_levels": {
            "breakout": round_tw_tick(max(prev_20_high, ma10)),
            "support": round_tw_tick(ma20 if close >= ma20 else prev_20_low),
            "stop_loss": trade_plan["stop_loss"],
        },
        "history": history,
    }


def compute_theme_flows(themes_config: dict, stock_map: dict, market_vol_billion: float) -> list:
    flows = []
    for theme_name, members in themes_config.items():
        if theme_name == "大盤基準ETF":
            continue
        valid = [stock_map[m["id"]] for m in members if m["id"] in stock_map]
        if not valid:
            continue

        net_inst_billion = sum(s["inst_net_amount_billion"] for s in valid)
        turnover_billion = sum(s["turnover_billion"] for s in valid)
        avg_change_pct = sum(s["change_pct"] for s in valid) / len(valid)
        up_and_buy = sum(1 for s in valid if s["change_pct"] > 0 and s["total_inst_lots"] > 0)
        diffusion_pct = (up_and_buy / len(valid)) * 100
        market_share_pct = (turnover_billion / market_vol_billion * 100) if market_vol_billion > 0 else 0

        flows.append(
            {
                "theme": theme_name,
                "stock_count": len(valid),
                "net_inst_billion": clean_num(net_inst_billion, 2),
                "turnover_billion": clean_num(turnover_billion, 2),
                "market_share_pct": clean_num(market_share_pct, 2),
                "avg_change_pct": clean_num(avg_change_pct, 2),
                "diffusion_pct": clean_num(diffusion_pct, 1),
                "top_stock": max(valid, key=lambda x: x["score"])["name"],
                "members": [s["id"] for s in valid],
            }
        )

    flows.sort(key=lambda x: x["net_inst_billion"], reverse=True)
    return flows


def update_signal_log(market_date: str, all_analyzed: list):
    """鎖定每日明確 BUY 訊號與紀律價位，作為未來 30~60 日勝率驗證依據"""
    log_path = DATA_DIR / "signal_log.json"
    logs = []
    if log_path.exists():
        try:
            logs = json.loads(log_path.read_text(encoding="utf-8"))
        except Exception:
            logs = []

    if any(entry.get("date") == market_date for entry in logs):
        print(f"[INFO] {market_date} 已存在於 signal_log.json，略過重複寫入。")
        return

    buy_candidates = [
        s for s in all_analyzed
        if s["id"] != "0050" and s.get("trade_plan", {}).get("signal_code") == "BUY"
    ]
    buy_candidates.sort(key=lambda x: x["score"], reverse=True)

    top_picks = [
        {
            "id": s["id"],
            "name": s["name"],
            "is_dark_horse": s.get("is_dark_horse", False),
            "close": s["close"],
            "score": s["score"],
            "light": s["light"],
            "entry_low": s["trade_plan"]["entry_low"],
            "entry_high": s["trade_plan"]["entry_high"],
            "stop_loss": s["trade_plan"]["stop_loss"],
            "take_profit_1": s["trade_plan"]["take_profit_1"],
            "themes": s["themes"],
        }
        for s in buy_candidates[:8]
    ]

    logs.append(
        {
            "date": market_date,
            "recorded_at": tw_now().strftime("%Y-%m-%d %H:%M:%S+08:00"),
            "picks": top_picks,
        }
    )
    logs = logs[-180:]
    log_path.write_text(json.dumps(logs, ensure_ascii=False, indent=2), encoding="utf-8")


def main():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    themes_config = json.loads(THEMES_FILE.read_text(encoding="utf-8"))
    start_date = (tw_now() - timedelta(days=130)).strftime("%Y-%m-%d")

    print(f"[START] V2 盤後引擎啟動，資料起點：{start_date}")
    market = analyze_market(start_date)

    unique_stocks = {}
    for theme_name, members in themes_config.items():
        for item in members:
            sid = item["id"]
            if sid not in unique_stocks:
                unique_stocks[sid] = {"name": item["name"], "themes": []}
            if theme_name not in unique_stocks[sid]["themes"]:
                unique_stocks[sid]["themes"].append(theme_name)

    market_type_map, screener_meta, dark_horse_candidates = scan_full_market_dark_horses(
        exclude_ids=set(unique_stocks.keys())
    )

    stock_map = {}
    for sid, info in unique_stocks.items():
        print(f"  -> [題材股] 分析 {sid} {info['name']} ...")
        result = analyze_stock(
            stock_id=sid,
            name=info["name"],
            themes=info["themes"],
            start_date=start_date,
            market_type=market_type_map.get(sid, "tse"),
            is_dark_horse=False,
        )
        if result:
            stock_map[sid] = result

    dark_horses = []
    for cand in dark_horse_candidates:
        sid = cand["id"]
        print(f"  -> [海選黑馬] 分析 {sid} {cand['name']} ({cand['dark_horse_reason']}) ...")
        result = analyze_stock(
            stock_id=sid,
            name=cand["name"],
            themes=["全市場海選黑馬"],
            start_date=start_date,
            market_type=cand["market_type"],
            is_dark_horse=True,
            dark_horse_reason=cand["dark_horse_reason"],
        )
        if result:
            dark_horses.append(result)

    stocks_list = sorted(stock_map.values(), key=lambda x: x["score"], reverse=True)
    dark_horses.sort(key=lambda x: x["score"], reverse=True)
    theme_flows = compute_theme_flows(themes_config, stock_map, market["volume_billion"])

    output = {
        "version": "2.0",
        "updated_at": tw_now().strftime("%Y-%m-%d %H:%M:%S"),
        "market": market,
        "screener_meta": screener_meta,
        "theme_flows": theme_flows,
        "stocks": stocks_list,
        "dark_horses": dark_horses,
    }

    out_path = DATA_DIR / "daily_market.json"
    out_path.write_text(
        json.dumps(output, ensure_ascii=False, indent=2, allow_nan=False),
        encoding="utf-8",
    )
    print(
        f"[DONE] V2 輸出完成：{out_path} "
        f"（題材股 {len(stocks_list)} 檔 ＋ 全市場海選黑馬 {len(dark_horses)} 檔）"
    )

    if market.get("date") and (stocks_list or dark_horses):
        update_signal_log(market["date"], stocks_list + dark_horses)


if __name__ == "__main__":
    main()
