import json
import math
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests
import urllib3

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
DAILY_FILE = DATA_DIR / "daily_market.json"
PORTFOLIO_FILE = DATA_DIR / "paper_portfolio.json"

FINMIND_URL = "https://api.finmindtrade.com/api/v4/data"
FINMIND_TOKEN = os.getenv("FINMIND_TOKEN", "").strip()

TW_TZ = timezone(timedelta(hours=8))

# --- 影子帳戶固定紀律參數 ---
INITIAL_CAPITAL = 1_000_000.0   # 初始虛擬本金 100 萬
FEE_RATE = 0.001425             # 券商法定手續費率
FEE_DISCOUNT = 0.28             # 預設 2.8 折
MIN_FEE = 20.0                  # 單筆最低手續費 20 元
TAX_RATE_STOCK = 0.003          # 現股證交稅 0.3%
TAX_RATE_ETF = 0.001            # ETF 證交稅 0.1%
SINGLE_POS_PCT = 0.15           # 單筆最大投入佔總資產 15%
MAX_NEW_ORDERS_PER_DAY = 3      # 每日最多排隊買進 3 檔，分散進場時點
MAX_OPEN_GAP_CHASE_PCT = 5.0    # 隔日開盤若高於買進上緣超過 5% 則放棄追高


def tw_now() -> datetime:
    return datetime.now(TW_TZ)


def clean_num(val, digits=2, default=0.0):
    try:
        num = float(val)
        if math.isnan(num) or math.isinf(num):
            return default
        return round(num, digits)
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
    if price <= 0:
        return 0.0
    step = get_tw_tick(price)
    return round(round(price / step) * step, 2)


def calc_fee(amount: float) -> float:
    return round(max(MIN_FEE, amount * FEE_RATE * FEE_DISCOUNT), 0)


def calc_tax(amount: float, stock_id: str) -> float:
    rate = TAX_RATE_ETF if str(stock_id).startswith("00") else TAX_RATE_STOCK
    return round(amount * rate, 0)


def fetch_stock_latest_bar(stock_id: str, target_date: str):
    """若持有股或排隊股已不在今日 daily_market.json 中，自動從 FinMind 補抓真實 OHLC 與 10MA"""
    start_date = (tw_now() - timedelta(days=35)).strftime("%Y-%m-%d")
    params = {
        "dataset": "TaiwanStockPrice",
        "data_id": stock_id,
        "start_date": start_date,
    }
    if FINMIND_TOKEN:
        params["token"] = FINMIND_TOKEN

    for attempt in range(3):
        try:
            resp = requests.get(FINMIND_URL, params=params, timeout=20, verify=False)
            resp.raise_for_status()
            payload = resp.json()
            rows = payload.get("data") or []
            if not rows:
                return None
            rows.sort(key=lambda r: r["date"])
            # 優先取 target_date，若停牌則取最新一筆
            matched = [r for r in rows if r["date"] <= target_date]
            if not matched:
                return None
            latest = matched[-1]
            closes = [float(r["close"]) for r in matched[-10:]]
            ma10 = sum(closes) / len(closes) if closes else float(latest["close"])
            return {
                "date": latest["date"],
                "o": float(latest["open"]),
                "h": float(latest["max"]),
                "l": float(latest["min"]),
                "c": float(latest["close"]),
                "ma10": round(ma10, 2),
                "signal_code": "HOLD",
            }
        except Exception as exc:
            print(f"[WARN] FinMind 補抓 {stock_id} 失敗 (第 {attempt + 1} 次): {exc}")
            time.sleep(1.2)
    return None


def build_market_lookup(daily: dict) -> dict:
    """整理今日 daily_market.json 中所有個股的 OHLC、10MA 與訊號"""
    lookup = {}
    for s in (daily.get("stocks") or []) + (daily.get("dark_horses") or []):
        hist = s.get("history") or []
        latest_bar = hist[-1] if hist else {}
        close_val = float(s.get("close") or latest_bar.get("c") or 0)
        lookup[s["id"]] = {
            "id": s["id"],
            "name": s["name"],
            "date": s.get("date") or latest_bar.get("d") or "",
            "o": float(latest_bar.get("o") or close_val),
            "h": float(latest_bar.get("h") or close_val),
            "l": float(latest_bar.get("l") or close_val),
            "c": close_val,
            "ma10": float(s.get("ma10") or latest_bar.get("ma10") or close_val),
            "signal_code": (s.get("trade_plan") or {}).get("signal_code", "WAIT"),
            "themes": s.get("themes") or [],
            "is_dark_horse": bool(s.get("is_dark_horse", False)),
            "score": int(s.get("score") or 0),
            "trade_plan": s.get("trade_plan") or {},
        }
    return lookup


def get_bar(stock_id: str, target_date: str, lookup: dict):
    if stock_id in lookup:
        return lookup[stock_id]
    print(f"  -> [補抓] {stock_id} 不在今日主清單，連線 FinMind 取得最新股價...")
    return fetch_stock_latest_bar(stock_id, target_date)


def init_portfolio(market_date: str, benchmark_price: float) -> dict:
    return {
        "version": "1.0",
        "started_at": market_date,
        "last_processed_date": "",
        "updated_at": tw_now().strftime("%Y-%m-%d %H:%M:%S"),
        "config": {
            "initial_capital": INITIAL_CAPITAL,
            "fee_discount": FEE_DISCOUNT,
            "single_pos_pct": SINGLE_POS_PCT,
            "max_new_orders_per_day": MAX_NEW_ORDERS_PER_DAY,
            "benchmark_id": "0050",
            "benchmark_start_price": benchmark_price,
        },
        "cash": INITIAL_CAPITAL,
        "holdings": [],
        "pending_orders": [],
        "closed_trades": [],
        "daily_logs": [],
        "equity_curve": [],
        "metrics": {},
    }


def compute_metrics(portfolio: dict) -> dict:
    initial = float(portfolio["config"]["initial_capital"])
    cash = float(portfolio["cash"])
    holdings = portfolio["holdings"]
    closed = portfolio["closed_trades"]
    curve = portfolio["equity_curve"]

    market_value = sum(h["shares"] * h["last_price"] for h in holdings)
    total_equity = cash + market_value
    total_pnl = total_equity - initial
    total_return_pct = (total_pnl / initial * 100.0) if initial > 0 else 0.0

    # 計算最大回撤 (MDD)
    peak = initial
    max_dd = 0.0
    for pt in curve:
        eq = float(pt["total_equity"])
        if eq > peak:
            peak = eq
        dd = ((eq - peak) / peak * 100.0) if peak > 0 else 0.0
        if dd < max_dd:
            max_dd = dd

    # 計算勝率、賺賠比、獲利因子
    total_closed = len(closed)
    wins = [t for t in closed if t["net_pnl"] > 0]
    losses = [t for t in closed if t["net_pnl"] <= 0]
    win_rate = (len(wins) / total_closed * 100.0) if total_closed > 0 else 0.0

    gross_profit = sum(t["net_pnl"] for t in wins)
    gross_loss = abs(sum(t["net_pnl"] for t in losses))
    profit_factor = (gross_profit / gross_loss) if gross_loss > 0 else (99.0 if gross_profit > 0 else 0.0)

    avg_win_pct = (sum(t["return_pct"] for t in wins) / len(wins)) if wins else 0.0
    avg_loss_pct = (sum(t["return_pct"] for t in losses) / len(losses)) if losses else 0.0
    payoff_ratio = (avg_win_pct / abs(avg_loss_pct)) if avg_loss_pct < 0 else (avg_win_pct if avg_win_pct > 0 else 0.0)

    total_fees_tax = sum(t.get("fees_and_tax", 0.0) for t in closed) + sum(
        h.get("buy_fee", 0.0) for h in holdings
    )

    latest_bench_ret = float(curve[-1]["benchmark_return_pct"]) if curve else 0.0
    alpha_pct = total_return_pct - latest_bench_ret

    # 依題材／黑馬歸因統計勝率
    theme_map = {}
    for t in closed:
        tags = t.get("themes") or ["其他"]
        primary = "全市場海選黑馬" if t.get("is_dark_horse") else tags[0]
        if primary not in theme_map:
            theme_map[primary] = {"theme": primary, "trades": 0, "wins": 0, "net_pnl": 0.0}
        theme_map[primary]["trades"] += 1
        if t["net_pnl"] > 0:
            theme_map[primary]["wins"] += 1
        theme_map[primary]["net_pnl"] += t["net_pnl"]

    theme_stats = []
    for item in theme_map.values():
        item["win_rate_pct"] = clean_num(item["wins"] / item["trades"] * 100.0, 1)
        item["net_pnl"] = clean_num(item["net_pnl"], 0)
        theme_stats.append(item)
    theme_stats.sort(key=lambda x: x["net_pnl"], reverse=True)

    return {
        "total_equity": clean_num(total_equity, 0),
        "cash": clean_num(cash, 0),
        "market_value": clean_num(market_value, 0),
        "position_pct": clean_num((market_value / total_equity * 100.0) if total_equity > 0 else 0.0, 1),
        "total_pnl": clean_num(total_pnl, 0),
        "total_return_pct": clean_num(total_return_pct, 2),
        "benchmark_return_pct": clean_num(latest_bench_ret, 2),
        "alpha_pct": clean_num(alpha_pct, 2),
        "max_drawdown_pct": clean_num(max_dd, 2),
        "total_closed_trades": total_closed,
        "win_count": len(wins),
        "loss_count": len(losses),
        "win_rate_pct": clean_num(win_rate, 1),
        "avg_win_pct": clean_num(avg_win_pct, 2),
        "avg_loss_pct": clean_num(avg_loss_pct, 2),
        "payoff_ratio": clean_num(payoff_ratio, 2),
        "profit_factor": clean_num(profit_factor, 2),
        "total_fees_and_tax": clean_num(total_fees_tax, 0),
        "theme_stats": theme_stats,
    }


def main():
    if not DAILY_FILE.exists():
        print("[ERROR] 找不到 data/daily_market.json，請先執行 fetch_daily_data.py")
        return

    daily = json.loads(DAILY_FILE.read_text(encoding="utf-8"))
    market = daily.get("market") or {}
    market_date = str(market.get("date") or "")
    if not market_date:
        print("[ERROR] daily_market.json 缺少大盤日期")
        return

    lookup = build_market_lookup(daily)
    bench_bar = get_bar("0050", market_date, lookup)
    bench_close = float(bench_bar["c"]) if bench_bar and bench_bar["c"] > 0 else 0.0

    # 讀取或初始化雲端影子帳戶
    if PORTFOLIO_FILE.exists():
        portfolio = json.loads(PORTFOLIO_FILE.read_text(encoding="utf-8"))
    else:
        print(f"[INIT] 建立全新 100 萬雲端模擬影子帳戶（基準日：{market_date}，0050={bench_close}）")
        portfolio = init_portfolio(market_date, bench_close)

    # 防呆：同一交易日絕不重複結算下單
    if portfolio.get("last_processed_date") == market_date:
        print(f"[INFO] 影子帳戶已完成 {market_date} 結算，略過重複執行。")
        return

    if portfolio["config"].get("benchmark_start_price", 0) <= 0 and bench_close > 0:
        portfolio["config"]["benchmark_start_price"] = bench_close

    today_actions = []

    # =================================================================
    # Step 1：巡檢既有庫存（依序檢查：停損 -> 第一停利賣一半 -> 破10MA/轉空）
    # =================================================================
    remaining_holdings = []
    for h in portfolio["holdings"]:
        sid = h["id"]
        bar = get_bar(sid, market_date, lookup)
        if not bar or bar["c"] <= 0:
            remaining_holdings.append(h)
            continue

        o, hi, lo, c, ma10 = bar["o"], bar["h"], bar["l"], bar["c"], bar["ma10"]
        sig = bar.get("signal_code", "HOLD")

        # 動態上調移動停利線（只升不降的 10MA 追蹤保護）
        h["trailing_stop"] = round_tw_tick(ma10)
        h["last_price"] = c
        h["last_date"] = market_date

        sold_all = False

        # 規則 A：盤中觸及絕對停損價 -> 無條件全清
        if lo <= h["stop_loss"]:
            raw_exit = min(o, h["stop_loss"])
            exit_price = round_tw_tick(max(0.01, raw_exit - get_tw_tick(raw_exit)))
            gross = exit_price * h["shares"]
            sell_fee = calc_fee(gross)
            sell_tax = calc_tax(gross, sid)
            buy_cost = h["entry_price"] * h["shares"] + h["buy_fee"]
            net_proceeds = gross - sell_fee - sell_tax
            net_pnl = net_proceeds - buy_cost
            ret_pct = (net_pnl / buy_cost * 100.0) if buy_cost > 0 else 0.0

            portfolio["cash"] += net_proceeds
            reason = "保本停損出場" if h.get("tp1_hit") else "觸及絕對停損線出場"
            portfolio["closed_trades"].append(
                {
                    "id": sid,
                    "name": h["name"],
                    "themes": h.get("themes", []),
                    "is_dark_horse": h.get("is_dark_horse", False),
                    "entry_date": h["entry_date"],
                    "exit_date": market_date,
                    "entry_price": h["entry_price"],
                    "exit_price": exit_price,
                    "shares": h["shares"],
                    "net_pnl": clean_num(net_pnl, 0),
                    "return_pct": clean_num(ret_pct, 2),
                    "fees_and_tax": clean_num(h["buy_fee"] + sell_fee + sell_tax, 0),
                    "reason": reason,
                }
            )
            today_actions.append(
                f"🔴 賣出 {sid} {h['name']} {h['shares']}股 @ {exit_price}（{reason}，損益 {net_pnl:+.0f} 元 / {ret_pct:+.1f}%）"
            )
            sold_all = True

        # 規則 B：尚未部分停利且盤中觸及第一停利價 -> 先賣一半鎖利，剩餘改保本
        elif (not h.get("tp1_hit")) and hi >= h["take_profit_1"]:
            raw_exit = max(o, h["take_profit_1"])
            exit_price = round_tw_tick(raw_exit)
            sell_shares = int((h["shares"] // 2) // 100) * 100
            if sell_shares < 100 or h["shares"] <= 100:
                sell_shares = h["shares"]

            keep_shares = h["shares"] - sell_shares
            prop_buy_fee = round(h["buy_fee"] * (sell_shares / h["shares"]), 0)
            gross = exit_price * sell_shares
            sell_fee = calc_fee(gross)
            sell_tax = calc_tax(gross, sid)
            buy_cost = h["entry_price"] * sell_shares + prop_buy_fee
            net_proceeds = gross - sell_fee - sell_tax
            net_pnl = net_proceeds - buy_cost
            ret_pct = (net_pnl / buy_cost * 100.0) if buy_cost > 0 else 0.0

            portfolio["cash"] += net_proceeds
            reason = "達第一停利價（先賣一半鎖利）" if keep_shares > 0 else "達第一停利價（全數獲利了結）"
            portfolio["closed_trades"].append(
                {
                    "id": sid,
                    "name": h["name"],
                    "themes": h.get("themes", []),
                    "is_dark_horse": h.get("is_dark_horse", False),
                    "entry_date": h["entry_date"],
                    "exit_date": market_date,
                    "entry_price": h["entry_price"],
                    "exit_price": exit_price,
                    "shares": sell_shares,
                    "net_pnl": clean_num(net_pnl, 0),
                    "return_pct": clean_num(ret_pct, 2),
                    "fees_and_tax": clean_num(prop_buy_fee + sell_fee + sell_tax, 0),
                    "reason": reason,
                }
            )
            today_actions.append(
                f"🎯 停利 {sid} {h['name']} {sell_shares}股 @ {exit_price}（{reason}，損益 {net_pnl:+.0f} 元 / {ret_pct:+.1f}%）"
            )

            if keep_shares > 0:
                h["shares"] = keep_shares
                h["buy_fee"] = max(0.0, h["buy_fee"] - prop_buy_fee)
                h["tp1_hit"] = True
                # 剩餘部位將停損拉高至買進價之上保本
                h["stop_loss"] = max(h["stop_loss"], round_tw_tick(h["entry_price"] * 1.005))
            else:
                sold_all = True

        # 規則 C：收盤跌破 10MA 或系統轉 AVOID -> 全數移動停利／停損出場
        if (not sold_all) and (c < ma10 or sig == "AVOID"):
            exit_price = round_tw_tick(max(0.01, c - get_tw_tick(c)))
            gross = exit_price * h["shares"]
            sell_fee = calc_fee(gross)
            sell_tax = calc_tax(gross, sid)
            buy_cost = h["entry_price"] * h["shares"] + h["buy_fee"]
            net_proceeds = gross - sell_fee - sell_tax
            net_pnl = net_proceeds - buy_cost
            ret_pct = (net_pnl / buy_cost * 100.0) if buy_cost > 0 else 0.0

            portfolio["cash"] += net_proceeds
            reason = "收盤跌破10MA移動停利" if c < ma10 else "系統訊號轉弱（賣出/避開）"
            portfolio["closed_trades"].append(
                {
                    "id": sid,
                    "name": h["name"],
                    "themes": h.get("themes", []),
                    "is_dark_horse": h.get("is_dark_horse", False),
                    "entry_date": h["entry_date"],
                    "exit_date": market_date,
                    "entry_price": h["entry_price"],
                    "exit_price": exit_price,
                    "shares": h["shares"],
                    "net_pnl": clean_num(net_pnl, 0),
                    "return_pct": clean_num(ret_pct, 2),
                    "fees_and_tax": clean_num(h["buy_fee"] + sell_fee + sell_tax, 0),
                    "reason": reason,
                }
            )
            today_actions.append(
                f"🟡 出場 {sid} {h['name']} {h['shares']}股 @ {exit_price}（{reason}，損益 {net_pnl:+.0f} 元 / {ret_pct:+.1f}%）"
            )
            sold_all = True

        if not sold_all:
            h["unrealized_pnl"] = clean_num(
                (c - h["entry_price"]) * h["shares"] - h["buy_fee"], 0
            )
            h["unrealized_pct"] = clean_num(
                ((c - h["entry_price"]) / h["entry_price"] * 100.0) if h["entry_price"] > 0 else 0.0,
                2,
            )
            remaining_holdings.append(h)

    portfolio["holdings"] = remaining_holdings

    # =================================================================
    # Step 2：執行昨日鎖定的排隊買單（以今日真實開盤價＋1檔滑價模擬成交）
    # =================================================================
    pos_cap_ratio = float(market.get("position_cap") or 50) / 100.0
    held_ids = {h["id"] for h in portfolio["holdings"]}

    for order in portfolio.get("pending_orders", []):
        sid = order["id"]
        if sid in held_ids:
            continue

        bar = get_bar(sid, market_date, lookup)
        if not bar or bar["o"] <= 0:
            today_actions.append(f"⏭️ 略過 {sid} {order['name']}（今日無開盤報價）")
            continue

        cur_mv = sum(h["shares"] * h["last_price"] for h in portfolio["holdings"])
        cur_eq = portfolio["cash"] + cur_mv
        max_mv = cur_eq * pos_cap_ratio
        room = max_mv - cur_mv

        if room < cur_eq * 0.05 or portfolio["cash"] < 20_000:
            today_actions.append(
                f"⏭️ 略過 {sid} {order['name']}（已達大盤水位上限 {int(pos_cap_ratio * 100)}% 或現金不足）"
            )
            continue

        open_price = bar["o"]
        entry_high = float(order.get("entry_high") or open_price)
        if entry_high > 0 and open_price > entry_high * (1.0 + MAX_OPEN_GAP_CHASE_PCT / 100.0):
            today_actions.append(
                f"⏭️ 放棄追高 {sid} {order['name']}（開盤 {open_price} 超過建議上緣 {entry_high} 逾 {MAX_OPEN_GAP_CHASE_PCT}%）"
            )
            continue

        fill_price = round_tw_tick(open_price + get_tw_tick(open_price))
        budget = min(cur_eq * SINGLE_POS_PCT, portfolio["cash"] * 0.99, room)

        # 以 100 股（0.1 張）為單位配置，確保高價權值股也能照紀律參與
        shares = int((budget / (fill_price * 1.001)) // 100) * 100
        if shares < 100:
            today_actions.append(f"⏭️ 略過 {sid} {order['name']}（單筆預算不足 100 股）")
            continue

        gross_cost = fill_price * shares
        buy_fee = calc_fee(gross_cost)
        total_cost = gross_cost + buy_fee
        if total_cost > portfolio["cash"]:
            shares -= 100
            if shares < 100:
                continue
            gross_cost = fill_price * shares
            buy_fee = calc_fee(gross_cost)
            total_cost = gross_cost + buy_fee

        portfolio["cash"] -= total_cost

        # 確認停損與停利價對實際開盤成交價保持合理距離
        sl = float(order.get("stop_loss") or round_tw_tick(fill_price * 0.94))
        if sl >= fill_price * 0.975:
            sl = round_tw_tick(fill_price * 0.94)
        tp1 = float(order.get("take_profit_1") or round_tw_tick(fill_price * 1.12))
        if tp1 <= fill_price * 1.06:
            tp1 = round_tw_tick(fill_price * 1.12)

        close_now = bar["c"]
        new_holding = {
            "id": sid,
            "name": order["name"],
            "themes": order.get("themes", []),
            "is_dark_horse": bool(order.get("is_dark_horse", False)),
            "signal_date": order.get("signal_date", ""),
            "entry_date": market_date,
            "entry_price": fill_price,
            "shares": shares,
            "buy_fee": buy_fee,
            "stop_loss": sl,
            "take_profit_1": tp1,
            "trailing_stop": round_tw_tick(bar["ma10"]),
            "tp1_hit": False,
            "last_price": close_now,
            "last_date": market_date,
            "unrealized_pnl": clean_num((close_now - fill_price) * shares - buy_fee, 0),
            "unrealized_pct": clean_num(((close_now - fill_price) / fill_price * 100.0), 2),
        }
        portfolio["holdings"].append(new_holding)
        held_ids.add(sid)
        today_actions.append(
            f"🟢 買進 {sid} {order['name']} {shares}股（{shares / 1000:.1f}張）@ 開盤 {fill_price}（停損 {sl} / 停利 {tp1}）"
        )

    # =================================================================
    # Step 3：鎖定今日盤後最新 BUY 訊號 -> 放入明日開盤排隊單 (pending_orders)
    # =================================================================
    buy_candidates = [
        item for item in lookup.values()
        if item["id"] != "0050"
        and item["id"] not in held_ids
        and item["signal_code"] == "BUY"
    ]
    buy_candidates.sort(key=lambda x: x["score"], reverse=True)

    next_pending = []
    for cand in buy_candidates[:MAX_NEW_ORDERS_PER_DAY]:
        tp = cand.get("trade_plan") or {}
        next_pending.append(
            {
                "id": cand["id"],
                "name": cand["name"],
                "themes": cand.get("themes", []),
                "is_dark_horse": cand.get("is_dark_horse", False),
                "signal_date": market_date,
                "score": cand["score"],
                "ref_close": cand["c"],
                "entry_low": tp.get("entry_low", cand["c"]),
                "entry_high": tp.get("entry_high", cand["c"]),
                "stop_loss": tp.get("stop_loss", round_tw_tick(cand["c"] * 0.94)),
                "take_profit_1": tp.get("take_profit_1", round_tw_tick(cand["c"] * 1.12)),
            }
        )

    portfolio["pending_orders"] = next_pending
    if next_pending:
        names = "、".join(f"{p['id']}{p['name']}" for p in next_pending)
        today_actions.append(f"📌 鎖定明日開盤排隊買單：{names}")
    else:
        today_actions.append("📌 今日盤後無符合紀律的新增買點，維持空手/既有持股觀望。")

    # =================================================================
    # Step 4：更新每日淨值曲線（對比 0050）與績效體檢表
    # =================================================================
    market_value = sum(h["shares"] * h["last_price"] for h in portfolio["holdings"])
    total_equity = portfolio["cash"] + market_value
    initial = float(portfolio["config"]["initial_capital"])
    ret_pct = (total_equity - initial) / initial * 100.0

    bench_start = float(portfolio["config"].get("benchmark_start_price") or bench_close or 1.0)
    bench_ret_pct = ((bench_close - bench_start) / bench_start * 100.0) if (bench_close > 0 and bench_start > 0) else 0.0

    portfolio["equity_curve"].append(
        {
            "date": market_date,
            "total_equity": clean_num(total_equity, 0),
            "cash": clean_num(portfolio["cash"], 0),
            "market_value": clean_num(market_value, 0),
            "return_pct": clean_num(ret_pct, 2),
            "benchmark_price": clean_num(bench_close, 2),
            "benchmark_return_pct": clean_num(bench_ret_pct, 2),
            "holdings_count": len(portfolio["holdings"]),
        }
    )
    portfolio["equity_curve"] = portfolio["equity_curve"][-250:]

    portfolio["daily_logs"].insert(
        0,
        {
            "date": market_date,
            "market_light": market.get("light", "YELLOW"),
            "actions": today_actions,
        },
    )
    portfolio["daily_logs"] = portfolio["daily_logs"][:60]

    portfolio["last_processed_date"] = market_date
    portfolio["updated_at"] = tw_now().strftime("%Y-%m-%d %H:%M:%S")
    portfolio["metrics"] = compute_metrics(portfolio)

    PORTFOLIO_FILE.write_text(
        json.dumps(portfolio, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(f"[DONE] 雲端影子帳戶已更新 ({market_date})：總資產 {portfolio['metrics']['total_equity']:,.0f} 元")
    for act in today_actions:
        print("  ", act)


if __name__ == "__main__":
    main()
