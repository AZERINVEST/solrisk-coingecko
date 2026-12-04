# 🛡️ SolRisk Terminal — Solana Long-Tail Pool & Execution Risk Terminal

**Superteam × CoinGecko Long Tail Hackathon — Trading & Financial Markets Track**  
Built completely from scratch (Dec 4, 2026) to answer the track's core question: ***"Are the numbers right, and is the risk handled?"***

🔗 **Live Production App:** https://solrisk-coingecko.onrender.com/ *(Note: hosted on Render Free Tier — first load after idle may take ~30–50s to wake up)*  
> Data by **[CoinGecko API](https://www.coingecko.com/en/api)**

---

## 🎯 The Problem
On Solana, traders and LPs lose capital on long-tail tokens not just from bad entries, but from **hidden pool and execution risks**:
- Spoofed / thin liquidity pools causing 5–15% real price impact on a `$1,000` order;
- Extreme realized volatility and drawdowns hidden behind a 24h snapshot;
- Concentrated top-10 holder distributions and wash-volume anomalies;
- Oversized positions relative to pool depth and account risk budgets.

**SolRisk Terminal** computes transparent, reproducible execution & risk math across every top Solana DEX pool (Raydium, Orca, Meteora, PumpSwap) and enforces hard **`SAFE_TO_EXECUTE` / `CAUTION_REDUCE_SIZE` / `BLOCKED_HIGH_RISK`** guardrails before capital moves.

---

## 🦎 How CoinGecko API is Used
All API calls run server-side in [`src/coingecko-client.mjs`](src/coingecko-client.mjs) (keeping `COINGECKO_API_KEY` strictly in `.env`, never exposed to the browser):
1. **Onchain Megafilter (Exclusive Analyst/Pro endpoint):** `GET /onchain/pools/megafilter?networks=solana&sort=h24_volume_usd_desc&reserve_in_usd_min=25000` — powers the live Solana pool scanner.
2. **Token Metadata & Holder Security:** `GET /onchain/networks/solana/tokens/{mint}` & `/info` — pulls price, FDV, total reserve, GT score, holder count, and top-10 holder concentration.
3. **Multi-Pool Comparison & Spoof Filtering:** `GET /onchain/networks/solana/tokens/{mint}/pools` — filters spoofed-reserve/low-volume traps and ranks venues by real 24h trading volume.
4. **48h Hourly OHLCV Candles:** `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?aggregate=1&limit=48&token=base|quote` — drives the interactive SVG price/volume chart, annualized realized volatility ($\sigma_{\text{ann}}$), and max drawdown.
5. **Recent Pool Trades:** `GET /onchain/networks/solana/pools/{pool}/trades` — computes recent buy/sell order flow imbalance.

---

## ◎ How Solana is Used
1. **Network-Native Onchain Analysis (`network = solana`):** Every scanned pool, mint, OHLCV feed, and trade stream is live Solana mainnet DEX data.
2. **Live Solana Wallet Integration (`src/server.mjs`):** Users connect Phantom/Solflare (or inspect any Solana public address) to fetch live **SOL + SPL USDC** balances via Solana Mainnet JSON-RPC (`getBalance` + `getTokenAccountsByOwner`), automatically populating account size for risk-budgeted position sizing.
3. **Live Jupiter Quote Cross-Check:** Calls Jupiter Swap API (`lite-api.jup.ag/swap/v1/quote`) for the exact USDC order size and output mint, letting traders compare real aggregated routing impact against single-pool constant-product AMM math.

---

## 📐 Transparent Risk & Execution Math (`src/risk-engine.mjs`)
- **Annualized Realized Volatility:** $\sigma_{\text{ann}} = \text{std}(\ln(C_t / C_{t-1})) \cdot \sqrt{8760} \cdot 100$
- **Constant-Product AMM Price Impact (Conservative Upper Bound):** For one-sided reserve $R = \text{Reserve}_{\text{USD}} / 2$ and order size $Q$: $\text{Impact} = \frac{Q}{R + Q} \cdot 100\% + 0.30\%$ assumed fee (CLMM pools can charge `0.01%–0.05%`, cross-checked against live Jupiter Quote).
- **Aggregate Liquidity Normalization:** Token-wide `FDV / Liquidity` and `24h Vol / Liquidity` use aggregate multi-pool liquidity (`totalReserveUsd`) rather than a single pool, avoiding false wash-volume flags on multi-venue blue chips like SOL.
- **Composite Risk Score (`0–100`):** Weighted penalties for thin liquidity (`<$50k`), high slippage (`>=3%`), high FDV/Total Liquidity (`>25x`), high/extreme 48h volatility (`>150%` / `>250%`), top-10 holder concentration (`>=50%`, with canonical infrastructure/DEX-vault assets like wSOL/USDC/cbBTC flagged as informational), and wash-volume ratios (`>25x`).
- **Fixed-Risk Position Sizer & Jupiter Guardrail:** Caps position size by both volatility-implied $2\sigma$ stop-loss risk budget and $1\%$ of best-pool liquidity (forces `$0` / `BLOCKED_HIGH_RISK` and disables the Jupiter execution button when score `>= 70`).

---

## 🚀 Quickstart

```bash
git clone https://github.com/AZERINVEST/solrisk-coingecko.git
cd solrisk-coingecko
npm install

cp .env.example .env
# Add your COINGECKO_API_KEY to .env (never commit .env!)

npm run build
npm test
npm start
# Open http://localhost:3080
```

---

## 📸 Screenshots

### 1. Live Solana Pool Scanner, Interactive 48h OHLCV Chart & Multi-Pool Slippage
![SolRisk Terminal Dashboard](screenshots/01-solrisk-dashboard.jpg)

### 2. Transparent Quantitative Risk Breakdown (Syntax-Highlighted Audit JSON)
![Risk Audit JSON](screenshots/02-risk-audit-json.png)

### 3. Exportable Decision Log (`+ Log Decision` / `Export JSON`)
![Decision Log](screenshots/03-decision-log.png)
