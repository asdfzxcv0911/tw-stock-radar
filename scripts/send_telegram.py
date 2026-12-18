import html
import json
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

# 專案路徑設定
ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
DAILY_FILE = DATA_DIR / "daily_market.json"
PORTFOLIO_FILE = DATA_DIR / "paper_portfolio.json"

# 從環境變數（GitHub Secrets）讀取敏感金鑰，確保公開專案安全
BOT_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
CHAT_ID = os.getenv("TELEGRAM_CHAT_ID", "").strip()
DASHBOARD_URL = os.getenv("DASHBOARD_URL", "").strip()

TW_TZ = timezone(timedelta(hours=8))
TELEGRAM_MAX_LEN = 4000


def infer_dashboard_url() -> str:
    """若未手動設定 DASHBOARD_URL，自動依 GitHub Actions 環境變數推算 GitHub Pages 網址"""
    if DASHBOARD_URL:
        return DASHBOARD_URL
    repo = os.getenv("GITHUB_REPOSITORY", "").strip()
    if "/" in repo:
        owner, name = repo.split("/", 1)
        return f"https://{owner}.github.io/{name}/"
    return ""


def load_json(path: Path, default=None):
    """安全讀取 JSON 檔案"""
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


def fmt_money(val) -> str:
    """格式化新台幣金額"""
    try:
        n = round(float(val))
        return f"{'-NT$' if n < 0 else 'NT$'}{abs(n):,}"
    except (TypeError, ValueError):
        return "NT$0"


def build_report_html(daily: dict, portfolio: dict) -> str:
    """組裝清晰易讀的 Telegram HTML 盤後戰報"""
    market = daily.get("market") or {}
    screener = daily.get("screener_meta") or {}
    theme_flows = daily.get("theme_flows") or []
    stocks = daily.get("stocks") or []
    dark_horses = daily.get("dark_horses") or []

    market_date = str(market.get("date") or datetime.now(TW_TZ).strftime("%Y-%m-%d"))
    light_map = {
        "GREEN": "🟢 多頭環境（可積極佈局）",
        "YELLOW": "🟡 區間震盪（嚴選勿追高）",
        "RED": "🔴 空頭警戒（保守防禦）",
    }
    light_text = light_map.get(market.get("light"), "🟡 中性觀望")

    lines = []
    # 1. 標題與大盤水位
    lines.append(f"📊 <b>台股 AI 紀律盤後戰報｜{html.escape(market_date)}</b>")
    lines.append("━━━━━━━━━━━━━━━━━━")
    lines.append(f"🚦 <b>大盤狀態</b>：{light_text}")
    lines.append(
        f"📈 加權指數：<b>{float(market.get('close', 0)):,.2f}</b> "
        f"({fmt_sign(market.get('change', 0), 2)} / {fmt_sign(market.get('change_pct', 0), 2, '%')})"
    )
    lines.append(
        f"💰 大盤成交量：{float(market.get('volume_billion', 0)):,.1f} 億｜"
        f"建議持股上限：<b>{int(market.get('position_cap', 50))}%</b>"
    )
    if screener.get("total_scanned"):
        lines.append(
            f"🔭 全市場掃描：{int(screener['total_scanned']):,} 檔"
            f" → 海選黑馬 <b>{len(dark_horses)}</b> 檔"
        )

    # 2. 資金流入前 3 大題材
    if theme_flows:
        lines.append("")
        lines.append("🔥 <b>今日法人資金流向前 3 大題材</b>")
        for idx, tf in enumerate(theme_flows[:3], 1):
            t_name = html.escape(str(tf.get("theme", "")))
            net_b = fmt_sign(tf.get("net_inst_billion", 0), 2, "億")
            avg_chg = fmt_sign(tf.get("avg_change_pct", 0), 2, "%")
            top_s = html.escape(str(tf.get("top_stock", "-")))
            lines.append(f"  {idx}. <b>{t_name}</b>：{net_b}｜均漲 {avg_chg}｜領頭 {top_s}")

    # 3. 今日明確買點 (合併題材股與海選黑馬，去重並排除 0050)
    merged = {}
    for s in stocks + dark_horses:
        sid = str(s.get("id", ""))
        if sid and sid != "0050":
            merged[sid] = s

    buy_list = [
        s for s in merged.values()
        if (s.get("trade_plan") or {}).get("signal_code") == "BUY"
    ]
    buy_list.sort(key=lambda x: float(x.get("score", 0)), reverse=True)

    lines.append("")
    lines.append(f"🟢 <b>今日符合買點指令（共 {len(buy_list)} 檔，列前 5 強）</b>")
    if not buy_list:
        lines.append("  • 今日無同時滿足籌碼與紀律的理想買點，建議耐心等待。")
    else:
        for s in buy_list[:5]:
            tp = s.get("trade_plan") or {}
            dh_tag = " ⭐黑馬" if s.get("is_dark_horse") else ""
            name_esc = html.escape(f"{s['id']} {s['name']}")
            lines.append(
                f"  • <b>{name_esc}</b>{dh_tag}｜收 {s.get('close')} "
                f"({fmt_sign(s.get('change_pct', 0), 2, '%')})｜{s.get('score')}分"
            )
            lines.append(
                f"     買進 <code>{tp.get('entry_low')}~{tp.get('entry_high')}</code>｜"
                f"停損 <code>{tp.get('stop_loss')}</code>｜"
                f"停利 <code>{tp.get('take_profit_1')}</code> (1:{tp.get('rr_ratio')})"
            )

    # 4. 雲端全自動影子帳戶快報
    if portfolio:
        m = portfolio.get("metrics") or {}
        holdings = portfolio.get("holdings") or []
        pending = portfolio.get("pending_orders") or []
        logs = portfolio.get("daily_logs") or []

        lines.append("")
        lines.append("🤖 <b>雲端影子帳戶績效快報</b>")
        lines.append(
            f"  • 總資產：<b>{fmt_money(m.get('total_equity', 1000000))}</b> "
            f"({fmt_sign(m.get('total_return_pct', 0), 2, '%')}｜"
            f"vs 0050 {fmt_sign(m.get('alpha_pct', 0), 2, '%')})"
        )
        lines.append(
            f"  • 目前持倉：{len(holdings)} 檔｜"
            f"已平倉勝率：{float(m.get('win_rate_pct', 0)):.1f}% "
            f"({int(m.get('win_count', 0))}勝/{int(m.get('loss_count', 0))}敗)"
        )

        # 列出今日自動操盤異動
        if logs and str(logs[0].get("date")) == market_date:
            actions = logs[0].get("actions") or []
            if actions:
                lines.append("  • 今日自動執行：")
                for act in actions[:5]:
                    lines.append(f"     {html.escape(str(act))}")

        if pending:
            p_names = "、".join(html.escape(f"{p['id']}{p['name']}") for p in pending)
            lines.append(f"  • 明日開盤排隊單：<b>{p_names}</b>")

    # 5. 戰情室直達連結
    dash_url = infer_dashboard_url()
    lines.append("")
    lines.append("━━━━━━━━━━━━━━━━━━")
    if dash_url:
        lines.append(f'🔗 <a href="{html.escape(dash_url)}">點此開啟完整戰情室（看K線與即時報價）</a>')
    lines.append("<i>⚠️ 本戰報為量化紀律自動產出，僅供研究驗證，不構成投資建議。</i>")

    return "\n".join(lines)


def send_telegram_message(text: str) -> bool:
    """呼叫 Telegram Bot API 發送 HTML 訊息（含自動重試機制）"""
    url = f"https://api.telegram.org/bot{BOT_TOKEN}/sendMessage"
    # 防呆截斷，避免超過 Telegram 4096 字元上限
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
                print("[DONE] Telegram 盤後戰報推播成功！")
                return True
            print(f"[WARN] Telegram API 回傳錯誤 (第 {attempt} 次): {data}")
        except Exception as exc:
            print(f"[WARN] Telegram 連線失敗 (第 {attempt} 次): {exc}")
        time.sleep(2 * attempt)

    return False


def main():
    # 若使用者尚未填入 Secrets，友善提示並正常結束，避免影響資料更新排程
    if not BOT_TOKEN or not CHAT_ID:
        print("[SKIP] 尚未設定 TELEGRAM_BOT_TOKEN 或 TELEGRAM_CHAT_ID，略過本次推播。")
        return

    daily = load_json(DAILY_FILE)
    if not daily:
        print("[ERROR] 找不到 data/daily_market.json，無法產生戰報。")
        return

    portfolio = load_json(PORTFOLIO_FILE)
    msg = build_report_html(daily, portfolio)
    ok = send_telegram_message(msg)
    if not ok:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
