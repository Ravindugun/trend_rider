# Trend Rider — Automated Crypto Trend-Following Bot

Trend Rider is a full-stack trading bot and dashboard connected to the **Bybit V5 API** (USDT linear perpetuals, UNIFIED account). It defaults to the **DEMO** environment (`api-demo.bybit.com`) and keeps all API keys and HMAC-SHA256 signing strictly on the Node.js/Express backend.

## Environment Variables

Configure these variables in your environment (never commit real secrets, never prefix with `VITE_`):

| Variable | Default | Description |
| --- | --- | --- |
| `BYBIT_API_KEY` | *(empty)* | Your Bybit V5 API key (Demo or Mainnet depending on `BYBIT_ENV`). |
| `BYBIT_API_SECRET` | *(empty)* | Your Bybit V5 API secret. |
| `BYBIT_ENV` | `"demo"` | `"demo"` or `"mainnet"`. Switching to mainnet inside the UI requires typing `I UNDERSTAND THE RISK`. |
| `TELEGRAM_BOT_TOKEN` | *(empty)* | Optional Telegram Bot token for notifications and remote commands (server-only, never logged or shown in UI). |
| `TELEGRAM_CHAT_ID` | *(empty)* | Optional allowlisted Telegram chat ID. Messages from any other chat ID are silently ignored. |

- Public market data (klines, tickers, instruments-info, server time) is always fetched from `https://api.bybit.com`.
- Private calls use `https://api-demo.bybit.com` / `wss://stream-demo.bybit.com/v5/private` in **demo** mode, and `https://api.bybit.com` / `wss://stream.bybit.com/v5/private` in **mainnet** mode.

## How to Run

```bash
npm install
npm run dev
```

Run the pure core unit tests (indicators, strategy rules, rounding, risk guards, backtester):

```bash
npx --yes tsx --test server/core/core.test.ts
```

Build for production:

```bash
npm run build
```

## Key Assumptions

1. **Closed Candles Only**: Candle `closed` status is determined strictly by `timestamp + timeframeMs <= Date.now()`. Forming candles are ignored for all signals, exits, and trailing stops.
2. **Zero Lookahead**: Donchian entry and exit bands compare against strictly prior candles (`[i - N, i - 1]`). Daily EMA regime alignment uses only the last daily candle that closed at or before the entry candle's close.
3. **Worst-Case Intra-Candle Backtest Stops**: In historical simulations, stop-loss and trailing stop checks use the candle's high/low before evaluating end-of-bar channel exits, and entries pay `0.055%` fees plus `0.05%` slippage per side.
4. **Conservative Rounding**: Order quantities are floored to Bybit's `qtyStep` so trades never exceed your risk budget or leverage cap; protective stops are rounded conservatively to `tickSize`.
5. **State Persistence**: Bot settings, decision logs, tracked trailing stops, cooldown counters, and daily baseline balances persist in `./data/state.json` on the server.
6. **Live vs Unconfigured Mode**: When `BYBIT_API_KEY` / `BYBIT_API_SECRET` are not set, public market data, charting, signals, and historical backtesting remain fully usable while private trading controls stay safely locked.
