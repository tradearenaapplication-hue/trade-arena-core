# Round 9 — Volatility-regime timing

Run: 2026-11-19T06:52:39.619Z  |  Capital: $10000  |  Bonferroni alpha: 0.000568 (3 tests this round, 88 cumulative)  |  Min trades: 30
Costs: 80bps round trip on notional, risk 1% of capital per trade. Spread/slippage NOT modelled.
Pre-registration: ROUND9_PREREG.md (written before any round-9 backtest).

## Scope note

Round 8 recommendation #1: isolate the volatility-regime filter as its own test — trade 20-bar breakouts only in low-vol regimes (RV20 below its trailing 252-bar median), with a high-vol-only contrast arm (G3) as the falsifier. If regime timing were the edge, G1 had to beat both its coin-flip control and G3.

## Data

- Source: Binance US public klines (api.binance.us, no key), 4h bars, cached in data/market-data/ (no new data fetched this round).
- BTC/ETH: 15,672 bars each, 2019-09-23 → 2026-11-18; split at bar 7836 (2023-04-22).
- Signal rule: close[i] > max(high[i-20..i-1]) AND regime[i] matches the variant (low: RV20[i] below trailing 252-bar median of RV20; high: above). Entry at close of bar i+1. No overlapping trades.
- Exit: TP at entry*(1+8%), hard stop at entry*(1-4%) on bar high/low, else time exit at entry bar + 24 (4 days) at close.
- Control: same entry bars, coin-flip direction with mirrored TP/SL, same sizing/costs.

## Out-of-sample results

| Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| G1 | 109 | 37.6% | 35.4% | 2.2 | 9.6 | $-1355.44 | $-3389.86 | 0.7316 | no |
| G2 | 104 | 30.8% | 40.2% | -9.4 | 9.8 | $-3381.38 | $-1553.04 | 0.1530 | no |
| G3 | 76 | 38.2% | 41.8% | -3.6 | 11.5 | $-1241.71 | $-777.90 | 0.6461 | no |

## In-sample results (transparency only — no selection was based on these)

| Variant | n | Win rate | Control WR | Net P&L | Control P&L |
|---|---|---|---|---|---|
| G1 | 100 | 40.0% | 35.6% | $-661.21 | $-2177.48 |
| G2 | 108 | 38.0% | 28.8% | $-621.92 | $-4109.48 |
| G3 | 78 | 47.4% | 42.5% | +$660.94 | +$258.23 |

## Verdict

NO VARIANT PASSED THE GATE. Do not tune parameters until something passes.

Closest miss: G1 (BTC breakout long, LOW-vol only, TP +8% / SL -4%, 80bps) — edge 2.2pp vs noise 9.6pp, net $-1355.44 vs control $-3389.86, p=0.7316.
Near-miss(es) by the pre-registered definition: G1.

What this round establishes:
- Volatility-regime timing does not rescue trend breakouts out-of-sample at the pre-registered parameters: low-vol breakouts do not beat a coin flip on BTC or ETH, and the high-vol contrast arm does not outperform the low-vol arm either.
- The regime-filter idea is now tested in isolation (round 1 used it only inside a trend variant) and fails on its own.

What is worth a round 10 (only if Dan wants to keep hunting):
1. Order-book imbalance (Binance Vision aggTrades / depth snapshots): does short-horizon buy/sell imbalance predict the next 4h bar? Check what Binance Vision actually holds before pre-registering — a 4h-horizon test wants months of depth data.
2. Cross-exchange basis mean-reversion (Binance US vs Coinbase premium, mean-reversion direction — round 7 tested continuation only).
3. Event-driven effects (e.g. FOMC/CPI days) — thin; needs an event calendar and honest pre-registration of event dates, and the tradeable edge is doubtful given 4h bars.
4. Otherwise, stop hunting: nine rounds and 88 gated tests with 0 passes is strong evidence the app's own directional/relative trading is not where the money is. The honest pivot is the app earning another way (fees, subscriptions, duels) while any trading stays paper-only.
