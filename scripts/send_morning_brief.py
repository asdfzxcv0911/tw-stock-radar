"""
===============================================================================
台股 AI 紀律決策戰情室 — 每日 08:15 Telegram 盤前早報推播腳本
-------------------------------------------------------------------------------
功能說明：
1. 自動抓取昨晚美股關鍵指標收盤：費城半導體 (SOX)、台積電 ADR (TSM)、
   那斯達克 (IXIC)、標普 500 (S&P500)、道瓊工業 (DJI)。
2. 自動向台灣期交所 (TAIFEX MIS) 抓取「台指期夜盤」收盤點數與漲跌點。
3. 綜合算出今日 09:00 台股開盤風向等級與白話防追高／避接刀紀律對策。
4. 自動讀取雲端影子帳戶 (data/paper_portfolio.json)，提醒今日 09:00 開盤
   將自動執行的排隊買單、跳空 >5% 放棄追高價，以及既有持倉的停損／停利價。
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
    """自動推算 GitHub Pages 戰情室網址"""
    if DASHBOARD_URL:
        return DASHBOARD_URL
    repo = os.getenv("GITHUB_REPOSITORY", "").strip()
    if "/" in repo:
        owner, name = repo.split("/", 1)
        return f"https://{owner}.github.io/{name}/"
    return ""


def load_json(path: Path, default=None):
    """安全讀取本地 JSON 檔案"""
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"[WARN] 讀取 {path.name} 失敗：{exc}")
        return default


def fmt_sign(val, digits=2, suffix="") -> str:
    """格式化帶正負號數值"""
    try:
        n = float(val)
        return f"{'+' if n > 0 else ''}{n:.{digits}f}{suffix}"
    except (TypeError, ValueError):
        return f"0{suffix}"


def dir_icon(val) -> str:
    """台股紅漲綠跌視覺燈號"""
    try:
        n = float(val)
        if n > 0:
            return "🔴"
        if n < 0:
            return "🟢"
    except (TypeError, ValueError):
        pass
    return "⚪"


def fetch_yahoo_index(symbol: str, label: str):
    """向 Yahoo Finance 抓取單一美股指數或 ADR 最新收盤與漲跌幅"""
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?range=5d&interval=1d"
    try:
        resp = requests.get(url, headers=HEADERS, timeout=15)
        if resp.status_code != 200:
            print(f"[WARN] Yahoo Finance {symbol} HTTP {resp.status_code}")
            return None
        data = resp.json()
        result = (data.get("chart") or {}).get("result") or []
        if not result:
            return None

        meta = result[0].get("meta") or {}
        quotes = ((result[0].get("indicators") or {}).get("quote") or [{}])[0]
        closes = [c for c in (quotes.get("close") or []) if isinstance(c, (int, float))]

        price = float(meta.get("regularMarketPrice") or (closes[-1] if closes else 0))
        prev_close = float(closes[-2]) if len(closes) >= 2 else float(meta.get("previousClose") or 0)
        if price <= 0 or prev_close <= 0:
            return None

        chg = round(price - prev_close, 2)
        pct = round((chg / prev_close) * 100, 2)
        return {
            "symbol": symbol,
            "label": label,
            "price": round(price, 2),
            "change": chg,
            "change_pct": pct,
        }
    except Exception as exc:
        print(f"[WARN] 抓取 {symbol} 失敗：{exc}")
        return None


def fetch_taifex_night():
    """向台灣期交所 (TAIFEX MIS) 抓取台指期夜盤（失敗時自動退回日盤）"""
    sessions = [
        ("1", "台指期夜盤"),
        ("0", "台指期日盤"),
    ]
    url = "https://mis.taifex.com.tw/futures/api/getQuoteList"

    for market_type, label in sessions:
        payload = {
            "MarketType": market_type,
            "SymbolType": "F",
            "KindID": "1",
            "CID": "TXF",
            "ExpireMonth": "",
            "RowSize": "全部",
            "PageNo": "",
            "SortColumn": "",
            "AscDesc": "A",
        }
        try:
            resp = requests.post(url, json=payload, headers=HEADERS, timeout=15)
            if resp.status_code != 200:
                continue
            data = resp.json()
            qlist = ((data.get("RtData") or {}).get("QuoteList")) or []
            for row in qlist:
                sym = str(row.get("SymbolID") or "")
                # 篩選近月台指期主合約（排除價差單與現貨）
                if sym.startswith("TXF") and "/" not in sym and "-S" not in sym:
                    last_p = float(row.get("CLastPrice") or 0)
                    ref_p = float(row.get("CRefPrice") or 0)
                    if last_p > 1000 and ref_p > 1000:
                        diff = round(last_p - ref_p)
                        pct = round((diff / ref_p) * 100, 2)
                        return {
                            "session": label,
                            "contract": sym,
                            "price": int(round(last_p)),
                            "change": int(diff),
                            "change_pct": pct,
                            "time": str(row.get("CTime") or ""),
                        }
        except Exception as exc:
            print(f"[WARN] 抓取 {label} 失敗：{exc}")

    return None


def evaluate_opening_advice(us_list: list, taifex: dict):
    """綜合美股與台指期夜盤，產出今日開盤風向等級與操作紀律"""
    by_sym = {x["symbol"]: x["change_pct"] for x in us_list if x}
    w_sum = 0.0
    s_sum = 0.0

    if taifex:
        s_sum += float(taifex["change_pct"]) * 0.40
        w_sum += 0.40
    if "TSM" in by_sym:
        s_sum += float(by_sym["TSM"]) * 0.25
        w_sum += 0.25
    if "^SOX" in by_sym:
        s_sum += float(by_sym["^SOX"]) * 0.20
        w_sum += 0.20
    if "^IXIC" in by_sym:
        s_sum += float(by_sym["^IXIC"]) * 0.10
        w_sum += 0.10
    if "^GSPC" in by_sym:
        s_sum += float(by_sym["^GSPC"]) * 0.05
        w_sum += 0.05

    comp = (s_sum / w_sum) if w_sum > 0 else 0.0
    tx_pts = int(taifex["change"]) if taifex else 0

    if comp >= 1.4 or tx_pts >= 220:
        return (
            "🚀 強勢跳空開高預警",
            "今日台股大幅開高機率高！切忌 09:00 開盤市價硬追（容易買在早盤高點），"
            "請耐心等早盤獲利賣壓拉回「買進區間」再承接。",
        )
    if comp >= 0.45 or tx_pts >= 80:
        return (
            "🌤️ 國際盤偏暖・溫和偏多",
            "美股與夜盤氣氛偏多，有利強勢股續攻；可依戰情室「🟢 符合買點」與買進區間照紀律操作。",
        )
    if comp <= -1.4 or tx_pts <= -220:
        return (
            "🚨 開低重挫避險警報",
            "昨晚國際盤重挫，早盤恐有恐慌性賣壓！09:00～09:15 開盤前 15 分鐘先觀望絕不接刀，"
            "手上有持股務必嚴守絕對停損價。",
        )
    if comp <= -0.45 or tx_pts <= -80:
        return (
            "🌧️ 國際盤偏弱・開低震盪",
            "早盤容易開低回測均線支撐；空手者勿急著抄底，觀察盤中是否縮量止跌再依訊號出手。",
        )
    return (
        "⚖️ 國際盤平穩・個股各自表現",
        "美股與夜盤波動溫和，今日回歸台股題材與法人籌碼輪動，聚焦 4～5 燈共振強勢股。",
    )


def build_morning_html(us_list: list, taifex: dict, daily: dict, portfolio: dict) -> str:
    """組裝 Telegram 08:15 盤前早報 HTML 訊息"""
    now_tw = datetime.now(TW_TZ)
    weekday_zh = ["一", "二", "三", "四", "五", "六", "日"][now_tw.weekday()]
    date_header = f"{now_tw.strftime('%Y-%m-%d')}（週{weekday_zh}）"

    rating, advice = evaluate_opening_advice(us_list, taifex)

    lines = [
        f"☀️ <b>台股 AI 盤前早報｜{html.escape(date_header)}</b>",
        "━━━━━━━━━━━━━━━━━━",
    ]

    # 1. 台指期夜盤
    if taifex:
        icon = dir_icon(taifex["change"])
        lines.append(
            f"🌙 <b>{html.escape(taifex['session'])}</b>（{html.escape(taifex['contract'])}）："
            f"{icon} <b>{taifex['price']:,}</b> "
            f"({fmt_sign(taifex['change'], 0, '點')} / {fmt_sign(taifex['change_pct'], 2, '%')})"
        )
    else:
        lines.append("🌙 <b>台指期夜盤</b>：目前無即時回傳（改以美股費半與台積電ADR為準）")

    # 2. 美股關鍵指數收盤
    lines.append("")
    lines.append("🌏 <b>昨晚美股關鍵指標收盤</b>")
    if us_list:
        for item in us_list:
            icon = dir_icon(item["change_pct"])
            lines.append(
                f"  {icon} <b>{html.escape(item['label'])}</b>：{item['price']:,.2f} "
                f"({fmt_sign(item['change_pct'], 2, '%')})"
            )
    else:
        lines.append("  • 暫時無法取得美股報價，請開啟戰情室手動更新。")

    # 3. 今日開盤風向與操作對策
    lines.append("")
    lines.append(f"🧭 <b>今日開盤風向：{html.escape(rating)}</b>")
    lines.append(f"  💡 {html.escape(advice)}")

    # 4. 前一日大盤水位提醒
    if daily and daily.get("market"):
        m = daily["market"]
        light_map = {
            "GREEN": "🟢 多頭環境",
            "YELLOW": "🟡 區間震盪",
            "RED": "🔴 空頭警戒",
        }
        m_light = light_map.get(m.get("light"), "🟡 中性")
        lines.append(
            f"  🚦 大盤水位：{m_light}｜建議總持股上限 <b>{int(m.get('position_cap', 50))}%</b>"
        )

    # 5. 雲端影子帳戶今日 09:00 排隊買單與既有持倉防守線
    if portfolio:
        pending = portfolio.get("pending_orders") or []
        holdings = portfolio.get("holdings") or []

        if pending:
            lines.append("")
            lines.append(f"📌 <b>今日 09:00 雲端排隊買單（{len(pending)} 檔）</b>")
            for p in pending[:5]:
                dh = " ⭐黑馬" if p.get("is_dark_horse") else ""
                e_hi = float(p.get("entry_high") or p.get("ref_close") or 0)
                max_open = round(e_hi * 1.05, 1) if e_hi > 0 else 0
                lines.append(
                    f"  • <b>{html.escape(str(p.get('id')))} {html.escape(str(p.get('name')))}</b>{dh}｜"
                    f"買區 <code>{p.get('entry_low')}~{p.get('entry_high')}</code>｜"
                    f"停損 <code>{p.get('stop_loss')}</code>"
                )
                if max_open > 0:
                    lines.append(f"     ↳ 若開盤跳空超過 <code>{max_open}</code> 元，系統將自動放棄追高")

        if holdings:
            lines.append("")
            lines.append(f"🛡️ <b>目前持倉防守價提醒（{len(holdings)} 檔）</b>")
            for h in holdings[:6]:
                lines.append(
                    f"  • <b>{html.escape(str(h.get('id')))} {html.escape(str(h.get('name')))}</b>｜"
                    f"停損 <code>{h.get('stop_loss')}</code>｜"
                    f"第一停利 <code>{h.get('take_profit_1')}</code>｜"
                    f"10MA <code>{h.get('trailing_stop')}</code>"
                )

    # 6. 戰情室連結
    dash_url = infer_dashboard_url()
    lines.append("")
    lines.append("━━━━━━━━━━━━━━━━━━")
    if dash_url:
        lines.append(f'🔗 <a href="{html.escape(dash_url)}">開啟戰情室（09:00 點「📡 盤中即時」盯盤）</a>')
    lines.append("<i>⚠️ 本早報由系統自動產出，僅供開盤前紀律參考，不構成投資建議。</i>")

    return "\n".join(lines)


def send_telegram_message(text: str) -> bool:
    """發送 Telegram HTML 訊息（含自動重試機制）"""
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
                print("[DONE] Telegram 08:15 盤前早報推播成功！")
                return True
            print(f"[WARN] Telegram API 錯誤 (第 {attempt} 次): {data}")
        except Exception as exc:
            print(f"[WARN] Telegram 連線失敗 (第 {attempt} 次): {exc}")
        time.sleep(2 * attempt)

    return False


def main():
    if not BOT_TOKEN or not CHAT_ID:
        print("[SKIP] 尚未設定 TELEGRAM_BOT_TOKEN 或 TELEGRAM_CHAT_ID，略過盤前早報推播。")
        return

    us_targets = [
        ("^SOX", "費城半導體"),
        ("TSM", "台積電ADR"),
        ("^IXIC", "那斯達克"),
        ("^GSPC", "標普500"),
        ("^DJI", "道瓊工業"),
    ]
    us_list = []
    for sym, label in us_targets:
        item = fetch_yahoo_index(sym, label)
        if item:
            us_list.append(item)

    taifex = fetch_taifex_night()
    daily = load_json(DAILY_FILE)
    portfolio = load_json(PORTFOLIO_FILE)

    msg = build_morning_html(us_list, taifex, daily, portfolio)
    ok = send_telegram_message(msg)
    if not ok:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
