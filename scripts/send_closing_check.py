name: Daily Closing Discipline Check (13:10 CST)

on:
  schedule:
    - cron: '10 5 * * 1-5'
  workflow_dispatch:

jobs:
  send-closing-check:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4

      - name: Set up Python
        uses: actions/setup-python@v5
        with:
          python-version: '3.11'

      - name: Install requests
        run: pip install requests

      - name: Send 13:10 Closing Discipline Alert
        env:
          TELEGRAM_BOT_TOKEN: ${{ secrets.TELEGRAM_BOT_TOKEN }}
          TELEGRAM_CHAT_ID: ${{ secrets.TELEGRAM_CHAT_ID }}
          GAS_PROXY_URL: ${{ secrets.GAS_PROXY_URL }}
        run: python scripts/send_closing_check.py
