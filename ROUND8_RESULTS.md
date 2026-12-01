# Round 8 — Dip-buying mean-reversion with a volatility filter

Run: 2026-11-19T06:22:17.301Z  |  Capital: $10000  |  Bonferroni alpha: 0.000588 (3 tests this round, 85 cumulative)  |  Min trades: 30
Costs: 80bps round trip on notional, risk 1% of capital per trade. Spread/slippage NOT modelled.
Pre-registration: ROUND8_PREREG.md (written before any round-8 backtest).

## Scope note

Round 7's first recommendation — re-test the Dex Gate 1 strategy — was NOT possible: a repo-wide search for its exact rules ("gate 1", "142 trades", "+A$118.56", "profit factor 1.94") finds only ROUND7_RESULTS.md itself. The Tactyl chat holds a summary, not rules. Reconstructing rules from a summary would be inventing a strategy and calling it Dex's, so it was skipped, not faked. This round instead tested round 7 recommendation #2: dip-buying with a volatility filter (buy sharp sell-offs only when realised vol is falling) — the one mean-reversion shape not yet tested, and the shape the best public "AI" vaults appear to run (FuturAI Labs: buy dips, sell rebounds, long-only).

## Data

- Source: Binance US public klines (api.binance.us, no key), 4h bars, cached in data/market-data/ (no new data fetched this round).
- BTC/ETH: 15,672 bars each, 2019-09-23 → 2026-11-18; split at bar 7836 (2023-04-22).
- Signal rule: close[i] <= max(high[i-20..i-1]) * (1 - D) AND RV20[i] < RV20[i-20] (20-bar realised vol of log returns falling vs 20 bars ago). Entry at close of bar i+1. No overlapping trades.
- Exit: TP at entry*(1+T), hard stop at entry*(1-S) on bar high/low, else time exit at entry bar + 12 (48h) at close.
- Control: same entry bars, coin-flip direction with mirrored TP/SL, same sizing/costs.

## Out-of-sample results

| Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| F1 | 105 | 37.1% | 31.1% | 6.1 | 9.8 | $-3561.62 | $-5538.84 | 0.3556 | no |
| F2 | 214 | 34.1% | 40.7% | -6.6 | 6.8 | $-8852.88 | $-2824.94 | 0.1648 | no |
| F3 | 21 | 42.9% | 28.6% | 14.3 | 21.8 | +$251.06 | $-701.95 | 0.3340 | no |

## In-sample results (transparency only — no selection was based on these)

| Variant | n | Win rate | Control WR | Net P&L | Control P&L |
|---|---|---|---|---|---|
| F1 | 278 | 34.2% | 26.6% | $-11656.69 | $-16821.97 |
| F2 | 382 | 39.8% | 34.4% | $-9212.36 | $-15100.40 |
| F3 | 99 | 31.3% | 34.4% | $-3665.35 | $-3083.10 |

## Verdict

NO VARIANT PASSED THE GATE. Do not tune parameters until something passes.

Closest miss: F3 (BTC dip 8% / TP +6% / SL -3%, vol falling, 80bps) — edge 14.3pp vs noise 21.8pp, net +$251.06 vs control $-701.95, p=0.3340.
No near-miss by the pre-registered definition (edge within half the noise band AND positive P&L edge, or p<0.05 uncorrected).

What this round establishes:
- Dip-buying with a falling-vol filter does not beat a coin flip out-of-sample at the pre-registered parameters, on either BTC or ETH, at either dip depth.
- The mean-reversion family is now exhausted in every shape tested: spread (round 2), plain dip/RSI (rounds 1–4), and vol-filtered dip-buying (this round).

What is worth a round 9 (only if Dan wants to keep hunting):
1. Volatility-regime timing: trade trend only in low-vol regimes / stand aside in high-vol regimes — the regime-filter shape not yet isolated as its own test (round 1 used a regime filter inside a trend variant, not as the variable).
2. Order-book imbalance (Binance Vision aggTrades / depth snapshots): does short-horizon buy/sell imbalance predict the next 4h bar? Needs new data; 28 days was enough for market making (round 5), but a 4h-horizon test wants months of depth data — check what Binance Vision actually holds before pre-registering.
3. Cross-exchange basis (Binance US vs Coinbase premium, mean-reversion direction this time — round 7 tested continuation only).
4. Otherwise, stop hunting: eight rounds and 85 gated tests with 0 passes is strong evidence the app's own directional/relative trading is not where the money is. The honest pivot is the app earning another way (fees, subscriptions, duels) while any trading stays paper-only.
