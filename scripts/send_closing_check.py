"""
===============================================================================
台股 AI 紀律決策戰情室 — 每日 13:10 尾盤紀律檢查推播腳本
-------------------------------------------------------------------------------
功能說明：
1. 每週一至週五 13:10（收盤前 20 分鐘）自動執行，幫上班族做最後 1 分鐘紀律確認。
2. 直接向證交所／櫃買中心即時介面 (TWSE/TPEx MIS) 抓取最新 13:10 成交價。
3. 自動檢查三大重點並發送精簡 Telegram 提醒：
   - 💼 你的個人真實持股（若已設定 GAS_PROXY_URL Secret）：逐檔檢查是否快收破
     停損價、跌破 10MA、或已達第一停利價（可先賣一半鎖利）。
   - 🤖 雲端影子帳戶持倉：提醒是否有持股觸及出場線。
   - 🟢 尾盤買點確認：從前一日「符合買點」中，篩出 13:10 仍穩穩落在買進區間
     （未大幅跳空追高、也未跌破停損）的優質候選股。
===============================================================================
"""

import html
import json
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
DAILY_FILE = DATA_DIR / "daily_market.json"
PORTFOLIO_FILE = DATA_DIR / "paper_portfolio.json"

BOT_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
CHAT_ID = os.getenv("TELEGRAM_CHAT_ID", "").strip()
GAS_PROXY_URL = os.getenv("GAS_PROXY_URL", "").strip()
DASHBOARD_URL = os.getenv("DASHBOARD_URL", "").strip()

TW_TZ = timezone(timedelta(hours=8))
TELEGRAM_MAX_LEN = 4000

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    )
}


def infer_dashboard_url() -> str:
    if DASHBOARD_URL:
        return DASHBOARD_URL
    repo = os.getenv("GITHUB_REPOSITORY", "").strip()
    if "/" in repo:
        owner, name = repo.split("/", 1)
        return f"https://{owner}.github.io/{name}/"
    return ""


def load_json(path: Path, default=None):
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"[WARN] 讀取 {path.name} 失敗：{exc}")
        return default


def safe_float(val, default=0.0) -> float:
    try:
        n = float(val)
        return n if n == n else default
    except (TypeError, ValueError):
        return default


def fmt_sign(val, digits=2, suffix="") -> str:
    n = safe_float(val, 0.0)
    return f"{'+' if n > 0 else ''}{n:.{digits}f}{suffix}"


def fetch_real_holdings_from_gas() -> list:
    """從 GAS 轉接站 V3 讀取使用者雲端真實持股（未設定 Secret 時回傳空陣列）"""
    if not GAS_PROXY_URL:
        return []
    try:
        sep = "&" if "?" in GAS_PROXY_URL else "?"
        url = f"{GAS_PROXY_URL}{sep}action=holdings_get&t={int(time.time())}"
        resp = requests.get(url, headers=HEADERS, timeout=20)
        if resp.status_code != 200:
            print(f"[WARN] GAS holdings_get HTTP {resp.status_code}")
            return []
        data = resp.json()
        if data.get("ok") and data.get("feature") == "holdings" and isinstance(data.get("items"), list):
            return data["items"]
    except Exception as exc:
        print(f"[WARN] 讀取雲端真實持股失敗：{exc}")
    return []


def parse_first_book(book_str: str) -> float:
    if not book_str or book_str == "-":
        return 0.0
    for part in str(book_str).split("_"):
        n = safe_float(part, 0.0)
        if n > 0:
            return n
    return 0.0


def fetch_twse_live_quotes(symbols: list) -> dict:
    """向證交所／櫃買中心 MIS 批次抓取盤中 13:10 即時報價"""
    quotes = {}
    unique_syms = sorted(set(s for s in symbols if s))
    if not unique_syms:
        return quotes

    for i in range(0, len(unique_syms), 45):
        chunk = unique_syms[i : i + 45]
        ex_ch = "|".join(chunk)
        url = f"https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch={ex_ch}&json=1&delay=0&_={int(time.time() * 1000)}"
        try:
            resp = requests.get(url, headers=HEADERS, timeout=15)
            if resp.status_code != 200:
                continue
            data = resp.json()
            for row in data.get("msgArray") or []:
                sid = str(row.get("c") or "").strip()
                if not sid:
                    continue
                prev_close = safe_float(row.get("y"), 0.0)
                price = (
                    safe_float(row.get("z"), 0.0)
                    or parse_first_book(row.get("b"))
                    or parse_first_book(row.get("a"))
                    or prev_close
                )
                if price <= 0:
                    continue
                chg = round(price - prev_close, 2) if prev_close > 0 else 0.0
                pct = round((chg / prev_close) * 100, 2) if prev_close > 0 else 0.0
                quotes[sid] = {
                    "price": round(price, 2),
                    "prev_close": prev_close,
                    "change": chg,
                    "change_pct": pct,
                    "time": str(row.get("t") or ""),
                }
        except Exception as exc:
            print(f"[WARN] 抓取盤中即時報價失敗：{exc}")
        time.sleep(0.4)

    return quotes


def build_closing_check_html(
    real_holdings: list,
    daily: dict,
    portfolio: dict,
    live_quotes: dict,
) -> str:
    now_tw = datetime.now(TW_TZ)
    weekday_zh = ["一", "二", "三", "四", "五", "六", "日"][now_tw.weekday()]
    date_header = f"{now_tw.strftime('%Y-%m-%d')}（週{weekday_zh}）{now_tw.strftime('%H:%M')}"

    # 建立 stockMap 方便查 ma10 與 trade_plan
    stock_map = {}
    if daily:
        for s in (daily.get("stocks") or []) + (daily.get("dark_horses") or []):
            sid = str(s.get("id") or "")
            if sid:
                stock_map[sid] = s

    lines = [
        f"⏰ <b>台股 13:10 尾盤紀律檢查｜{html.escape(date_header)}</b>",
        "━━━━━━━━━━━━━━━━━━",
        "<i>距離 13:30 收盤剩約 20 分鐘，確認是否觸及停損／停利或站穩買點：</i>",
    ]

    # 1. 我的個人真實持股檢查
    lines.append("")
    if real_holdings:
        lines.append(f"💼 <b>我的真實持股尾盤診斷（共 {len(real_holdings)} 檔）</b>")
        for h in real_holdings:
            sid = str(h.get("id") or "")
            name = str(h.get("name") or sid)
            avg_cost = safe_float(h.get("avgCost"), 0.0)
            sl = safe_float(h.get("stopLoss"), 0.0)
            tp1 = safe_float(h.get("tp1"), 0.0)
            s_ref = stock_map.get(sid) or {}
            ma10 = safe_float(s_ref.get("ma10"), 0.0)

            q = live_quotes.get(sid)
            cur_p = q["price"] if q else safe_float(s_ref.get("close"), avg_cost)
            day_pct = q["change_pct"] if q else 0.0
            pnl_pct = ((cur_p - avg_cost) / avg_cost * 100) if avg_cost > 0 else 0.0

            if sl > 0 and cur_p <= sl:
                verdict = f"🚨 <b>已跌破停損 ({sl})，尾盤請執行停損！</b>"
            elif tp1 > 0 and cur_p >= tp1:
                verdict = f"🎯 <b>已達第一停利 ({tp1})，建議尾盤賣一半鎖利！</b>"
            elif ma10 > 0 and cur_p < ma10 and pnl_pct > 0:
                verdict = f"⚠️ 獲利中但破 10MA ({ma10})，留意減碼停利"
            elif sl > 0 and cur_p <= sl * 1.02:
                verdict = f"⚠️ 逼近停損線 ({sl})，緊盯最後 20 分鐘"
            else:
                verdict = "✅ 守穩停損之上，紀律續抱"

            lines.append(
                f"  • <b>{html.escape(sid)} {html.escape(name)}</b>｜"
                f"現 <b>{cur_p}</b> ({fmt_sign(day_pct, 1, '%')})｜"
                f"帳面 {fmt_sign(pnl_pct, 1, '%')}"
            )
            lines.append(f"     ↳ {verdict}")
    else:
        lines.append("💼 <b>我的真實持股</b>：尚未登錄（或尚未於 GitHub Secrets 設定 <code>GAS_PROXY_URL</code>）")

    # 2. 雲端影子帳戶持倉警報
    shadow_holds = (portfolio or {}).get("holdings") or []
    if shadow_holds:
        alerts = []
        for h in shadow_holds:
            sid = str(h.get("id") or "")
            name = str(h.get("name") or sid)
            q = live_quotes.get(sid)
            if not q:
                continue
            cur_p = q["price"]
            sl = safe_float(h.get("stop_loss"), 0.0)
            tp1 = safe_float(h.get("take_profit_1"), 0.0)
            if sl > 0 and cur_p <= sl:
                alerts.append(f"🚨 {sid} {name} 現 {cur_p} ≤ 停損 {sl}")
            elif not h.get("tp1_hit") and tp1 > 0 and cur_p >= tp1:
                alerts.append(f"🎯 {sid} {name} 現 {cur_p} ≥ 第一停利 {tp1}")

        lines.append("")
        lines.append(f"🤖 <b>雲端影子帳戶（持倉 {len(shadow_holds)} 檔）</b>")
        if alerts:
            for a in alerts[:5]:
                lines.append(f"  • {html.escape(a)}")
        else:
            lines.append("  • 全部持倉皆守在停損線之上，無異常警報。")

    # 3. 尾盤買點確認（昨日符合買點，且 13:10 現價穩穩落在買進區間內）
    buy_candidates = []
    for s in stock_map.values():
        sid = str(s.get("id") or "")
        if not sid or sid == "0050":
            continue
        tp = s.get("trade_plan") or {}
        if tp.get("signal_code") != "BUY":
            continue
        q = live_quotes.get(sid)
        if not q:
            continue
        cur_p = q["price"]
        e_lo = safe_float(tp.get("entry_low"), 0.0)
        e_hi = safe_float(tp.get("entry_high"), 0.0)
        sl = safe_float(tp.get("stop_loss"), 0.0)
        if e_lo > 0 and e_hi > 0 and (e_lo * 0.99 <= cur_p <= e_hi * 1.015) and cur_p > sl:
            buy_candidates.append((safe_float(s.get("score"), 0), s, q))

    buy_candidates.sort(key=lambda x: x[0], reverse=True)
    lines.append("")
    lines.append(f"🟢 <b>尾盤穩站買進區間（未追高、可考慮收盤前試單）</b>")
    if buy_candidates:
        for _, s, q in buy_candidates[:5]:
            tp = s.get("trade_plan") or {}
            dh = " ⭐黑馬" if s.get("is_dark_horse") else ""
            lines.append(
                f"  • <b>{html.escape(str(s['id']))} {html.escape(str(s['name']))}</b>{dh}｜"
                f"現 <b>{q['price']}</b> ({fmt_sign(q['change_pct'], 1, '%')})｜"
                f"買區 <code>{tp.get('entry_low')}~{tp.get('entry_high')}</code>｜"
                f"損 <code>{tp.get('stop_loss')}</code>"
            )
    else:
        lines.append("  • 今日無符合買點標的落在理想區間內（可能已漲遠或轉弱），不勉強出手。")

    dash_url = infer_dashboard_url()
    lines.append("")
    lines.append("━━━━━━━━━━━━━━━━━━")
    if dash_url:
        lines.append(f'🔗 <a href="{html.escape(dash_url)}">開啟戰情室確認即時報價與防雷燈號</a>')
    lines.append("<i>⚠️ 13:10 尾盤提醒僅供紀律執行參考，請依部位計算機嚴守停損。</i>")

    return "\n".join(lines)


def send_telegram_message(text: str) -> bool:
    url = f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage"
    if len(text) > TELEGRAM_MAX_LEN:
        text = text[: TELEGRAM_MAX_LEN - 30] + "\n...(內容過長已截斷)"

    payload = {
        "chat_id": CHAT_ID,
        "text": text,
        "parse_mode": "HTML",
        "disable_web_page_preview": True,
    }
    for attempt in range(1, 4):
        try:
            resp = requests.post(url, json=payload, timeout=20)
            data = resp.json()
            if resp.status_code == 200 and data.get("ok"):
                print("[DONE] Telegram 13:10 尾盤紀律檢查推播成功！")
                return True
            print(f"[WARN] Telegram API 錯誤 (第 {attempt} 次): {data}")
        except Exception as exc:
            print(f"[WARN] Telegram 連線失敗 (第 {attempt} 次): {exc}")
        time.sleep(2 * attempt)
    return False


def main():
    if not BOT_TOKEN or not CHAT_ID:
        print("[SKIP] 尚未設定 TELEGRAM_BOT_TOKEN 或 TELEGRAM_CHAT_ID，略過本次尾盤檢查。")
        return

    daily = load_json(DAILY_FILE) or {}
    portfolio = load_json(PORTFOLIO_FILE) or {}
    real_holdings = fetch_real_holdings_from_gas()

    # 彙整需要抓盤中即時報價的標的清單
    symbols = []
    for h in real_holdings:
        sid = str(h.get("id") or "").strip()
        if sid:
            mkt = "otc" if str(h.get("market") or "").lower() == "otc" else "tse"
            symbols.append(f"{mkt}_{sid}.tw")
            # 同時補查另一市場以防使用者手動輸入時市場別不確定
            other = "tse" if mkt == "otc" else "otc"
            symbols.append(f"{other}_{sid}.tw")

    for h in portfolio.get("holdings") or []:
        sid = str(h.get("id") or "").strip()
        if sid:
            symbols.append(f"tse_{sid}.tw")
            symbols.append(f"otc_{sid}.tw")

    for s in (daily.get("stocks") or []) + (daily.get("dark_horses") or []):
        sid = str(s.get("id") or "").strip()
        tp = s.get("trade_plan") or {}
        if sid and sid != "0050" and tp.get("signal_code") == "BUY":
            mkt = "otc" if s.get("market_type") == "otc" else "tse"
            symbols.append(f"{mkt}_{sid}.tw")

    live_quotes = fetch_twse_live_quotes(symbols)
    msg = build_closing_check_html(real_holdings, daily, portfolio, live_quotes)
    ok = send_telegram_message(msg)
    if not ok:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
