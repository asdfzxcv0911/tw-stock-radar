import json
import math
import os
import time
from datetime import datetime, timedelta
from pathlib import Path

import numpy as np
import pandas as pd
import requests

FINMIND_URL = "https://api.finmindtrade.com/api/v4/data"
FINMIND_TOKEN = os.getenv("FINMIND_TOKEN", "").strip()
ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
THEMES_FILE = ROOT_DIR / "themes.json"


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


def fetch_finmind(dataset: str, data_id: str, start_date: str) -> pd.DataFrame:
    params = {
        "dataset": dataset,
        "data_id": data_id,
        "start_date": start_date,
    }
    if FINMIND_TOKEN:
        params["token"] = FINMIND_TOKEN

    for attempt in range(3):
        try:
            resp = requests.get(FINMIND_URL, params=params, timeout=20)
            resp.raise_for_status()
            payload = resp.json()
            if payload.get("status") == 200 and payload.get("data"):
                return pd.DataFrame(payload["data"])
            return pd.DataFrame()
        except Exception as exc:
            print(f"[WARN] {dataset} {data_id} attempt {attempt + 1} failed: {exc}")
            time.sleep(1.5 * (attempt + 1))
    return pd.DataFrame()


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


def calc_streak(series: pd.Series) -> int:
    """計算最新連續買超(正數)或連續賣超(負數)天數"""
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


def analyze_market(start_date: str) -> dict:
    df = fetch_finmind("TaiwanStockPrice", "TAIEX", start_date)
    if df.empty or len(df) < 20:
        return {
            "date": datetime.now().strftime("%Y-%m-%d"),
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


def analyze_stock(stock_id: str, name: str, themes: list, start_date: str):
    price_df = fetch_finmind("TaiwanStockPrice", stock_id, start_date)
    time.sleep(0.25)
    inst_df = fetch_finmind("TaiwanStockInstitutionalInvestorsBuySell", stock_id, start_date)
    time.sleep(0.25)

    if price_df.empty or len(price_df) < 25:
        print(f"[SKIP] {stock_id} {name}: 價量資料不足")
        return None

    df = price_df.sort_values("date").reset_index(drop=True)
    for col in ["open", "max", "min", "close", "Trading_Volume", "Trading_money"]:
        df[col] = pd.to_numeric(df[col], errors="coerce").fillna(0.0)

    # 整理三大法人每日淨買賣超（股數 -> 張數）
    inst_pivot = pd.DataFrame({"date": df["date"]})
    for col in ["foreign_lots", "trust_lots", "dealer_lots"]:
        inst_pivot[col] = 0.0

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
            return total / 1000.0  # 轉成「張」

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

    # 計算技術指標
    df["ma5"] = df["close"].rolling(5).mean()
    df["ma10"] = df["close"].rolling(10).mean()
    df["ma20"] = df["close"].rolling(20).mean()
    df["ma60"] = df["close"].rolling(60).mean()
    df["vol_lots"] = df["Trading_Volume"] / 1000.0
    df["vol_ma5"] = df["vol_lots"].rolling(5).mean()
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
    bias20 = ((close - ma20) / ma20 * 100) if ma20 else 0.0

    foreign_lots = clean_num(latest["foreign_lots"], 0)
    trust_lots = clean_num(latest["trust_lots"], 0)
    dealer_lots = clean_num(latest["dealer_lots"], 0)
    total_inst_lots = clean_num(latest["total_inst_lots"], 0)
    inst_net_amount_billion = clean_num((total_inst_lots * 1000 * close) / 1e8, 3)
    turnover_billion = clean_num(float(latest["Trading_money"]) / 1e8, 3)

    foreign_streak = calc_streak(df["foreign_lots"])
    trust_streak = calc_streak(df["trust_lots"])

    # --- 事件偵測與量化評分（基準 50 分） ---
    score = 50
    tags = []
    buy_reasons = []
    risk_warnings = []

    # 1. 均線結構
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

    # 2. 突破與量能
    if close > prev_20_high:
        score += 10
        tags.append({"label": "突破近20日新高", "type": "bull"})
        buy_reasons.append(f"收盤價突破近 20 日前高 {clean_num(prev_20_high)} 元，打開波段空間。")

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

    # 3. KD 指標
    k_now, d_now = float(latest["k"]), float(latest["d"])
    k_prev, d_prev = float(prev["k"]), float(prev["d"])
    if k_prev <= d_prev and k_now > d_now and k_now < 80:
        score += 8
        tags.append({"label": "日KD黃金交叉", "type": "bull"})
        buy_reasons.append(f"日 KD 剛出現黃金交叉（K={clean_num(k_now,1)}），短線動能翻多。")
    elif k_prev >= d_prev and k_now < d_now:
        score -= 8
        tags.append({"label": "日KD死亡交叉", "type": "bear"})
        risk_warnings.append("日 KD 出現死亡交叉，短線易回檔整理。")

    # 4. 三大法人籌碼
    if foreign_lots > 0 and trust_lots > 0:
        score += 12
        tags.append({"label": "土洋合買", "type": "bull"})
        buy_reasons.append(f"外資（+{int(foreign_lots)}張）與投信（+{int(trust_lots)}張）今日同步買超。")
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

    # 5. 追高過熱防呆
    if bias20 >= 12:
        score -= 10
        tags.append({"label": "乖離過熱勿追高", "type": "bear"})
        risk_warnings.append(f"目前高於月線 {clean_num(bias20,1)}%，短線追高風險大，建議等拉回 5MA/10MA。")

    score = max(0, min(100, int(round(score))))
    if score >= 70:
        light = "GREEN"
        action = "偏多觀察／可分批試單"
    elif score >= 45:
        light = "YELLOW"
        action = "中性觀望／等待關鍵訊號"
    else:
        light = "RED"
        action = "偏空警戒／暫不進場或檢視停損"

    # 具體參考價位（給小白明確數字）
    stop_loss = clean_num(min(ma10 * 0.985, close * 0.93))
    entry_breakout = clean_num(max(prev_20_high, ma10))
    support_zone = clean_num(ma20 if close >= ma20 else prev_20_low)

    # 保留近 60 日 K 線供前端繪圖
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
        "themes": themes,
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
        "action": action,
        "tags": tags,
        "buy_reasons": buy_reasons or ["目前無強烈多方加分條件，建議持續追蹤籌碼變化。"],
        "risk_warnings": risk_warnings or ["暫無重大破線或爆量出貨警訊。"],
        "key_levels": {
            "breakout": entry_breakout,
            "support": support_zone,
            "stop_loss": stop_loss,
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


def update_signal_log(market_date: str, stocks: list):
    """鎖定每日高分推薦清單，供第 3 步做客觀精準度與模擬報酬驗證"""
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

    top_picks = [
        {
            "id": s["id"],
            "name": s["name"],
            "close": s["close"],
            "score": s["score"],
            "light": s["light"],
            "stop_loss": s["key_levels"]["stop_loss"],
            "themes": s["themes"],
        }
        for s in sorted(stocks, key=lambda x: x["score"], reverse=True)
        if s["score"] >= 70 and s["id"] != "0050"
    ][:5]

    logs.append(
        {
            "date": market_date,
            "recorded_at": datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ"),
            "picks": top_picks,
        }
    )
    # 最多保留近 180 個交易日
    logs = logs[-180:]
    log_path.write_text(json.dumps(logs, ensure_ascii=False, indent=2), encoding="utf-8")


def main():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    themes_config = json.loads(THEMES_FILE.read_text(encoding="utf-8"))
    start_date = (datetime.now() - timedelta(days=130)).strftime("%Y-%m-%d")

    print(f"[START] 抓取區間起點：{start_date}")
    market = analyze_market(start_date)

    # 建立不重複個股對照表
    unique_stocks = {}
    for theme_name, members in themes_config.items():
        for item in members:
            sid = item["id"]
            if sid not in unique_stocks:
                unique_stocks[sid] = {"name": item["name"], "themes": []}
            if theme_name not in unique_stocks[sid]["themes"]:
                unique_stocks[sid]["themes"].append(theme_name)

    stock_map = {}
    for sid, info in unique_stocks.items():
        print(f"  -> 抓取 {sid} {info['name']} ...")
        result = analyze_stock(sid, info["name"], info["themes"], start_date)
        if result:
            stock_map[sid] = result

    stocks_list = sorted(stock_map.values(), key=lambda x: x["score"], reverse=True)
    theme_flows = compute_theme_flows(themes_config, stock_map, market["volume_billion"])

    output = {
        "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "market": market,
        "theme_flows": theme_flows,
        "stocks": stocks_list,
    }

    out_path = DATA_DIR / "daily_market.json"
    out_path.write_text(
        json.dumps(output, ensure_ascii=False, indent=2, allow_nan=False),
        encoding="utf-8",
    )
    print(f"[DONE] 已輸出 {out_path}（共 {len(stocks_list)} 檔個股）")

    if market.get("date") and stocks_list:
        update_signal_log(market["date"], stocks_list)


if __name__ == "__main__":
    main()
