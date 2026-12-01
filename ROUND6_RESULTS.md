# Round 6 — structurally different edges

Run: 2026-11-19T05:54:11.034Z  |  Capital: $10000  |  Bonferroni alpha: 0.00833 (6 tests)  |  Min trades: 30
Costs: 80bps round trip (directional), 80bps per leg (pairs).
Pre-registration: ROUND6_PREREG.md (written before any round-6 backtest and before the new coin data was fetched).

## Data

- Source: Binance US public klines (api.binance.us, no key), 4h bars.
- BTC/ETH: 15,672 bars each, 2019-09-23 → 2026-11-18; split at bar 7836 (2023-04-22).
- Family A universe (12 coins, first bar <= 2021-06-30): BTCUSDT, ETHUSDT, SOLUSDT, ADAUSDT, LTCUSDT, DOGEUSDT, UNIUSDT, ATOMUSDT, BCHUSDT, ETCUSDT, XLMUSDT, FILUSDT.
- Family A common window: 2021-06-18 -> 2026-11-18 (11871 bars); rebalances: 278, split at rebalance 139.
- Dropped for missing bars inside the common window: XRPUSDT.
- Short-side borrow/funding costs NOT modelled for A2 (disclosed limitation).
- ADF (5% crit −2.86, 1% −3.43): B1 first rolling window t=-2.16; B2 IS window t=-1.84.

## Out-of-sample results

### Family A — cross-sectional momentum (control = 200 random portfolios)

| Variant | IS P&L | OOS P&L | Random mean | Random SD | Edge vs mean | 2×SD | p (perm) | OOS pos-trades | Pass |
|---|---|---|---|---|---|---|---|---|---|
| A1 | +$1614.23 | $-9642.95 | $-4686.69 | +$2259.34 | $-4956.26 | +$4518.67 | 0.9602 | 417 | no |
| A2 | $-1136.00 | $-7970.65 | $-1382.41 | +$1302.99 | $-6588.24 | +$2605.98 | 0.9950 | 834 | no |

Reference OOS: equal-weight universe buy-and-hold $-6475.86; BTC buy-and-hold $-335.75. Reference IS: EW B&H +$1734.86; BTC B&H +$9121.54.

### Family B — cointegration pairs BTC/ETH (control = bar-matched coin-flip)

| Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| B1 | 88 | 20.5% | 27.3% | -6.8 | 10.7 | $-1336.45 | $-588.51 | 0.2887 | no |
| B2 | 381 | 3.7% | 5.0% | -1.3 | 5.1 | $-1238.04 | $-1143.17 | 0.3735 | no |

### Family C — volatility-expansion breakout (control = bar-matched coin-flip)

| Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| C1-BTC | 36 | 36.1% | 42.1% | -6.0 | 16.7 | +$259.51 | $-619.80 | 0.5975 | no |
| C2-ETH | 42 | 35.7% | 34.9% | 0.8 | 15.4 | $-507.18 | $-1596.10 | 0.9361 | no |

## In-sample results (transparency only — no selection was based on these)

| Variant | n | Win rate | Control WR | Net P&L | Control P&L |
|---|---|---|---|---|---|
| B1 | 59 | 18.6% | 32.2% | $-1282.93 | $-750.67 |
| B2 | 2 | 100.0% | 0.0% | +$215.70 | $-227.40 |
| C1-BTC | 36 | 47.2% | 43.6% | +$1190.79 | +$625.74 |
| C2-ETH | 40 | 52.5% | 39.6% | +$468.67 | $-1092.02 |
| A1 | 417 pos-trades | — | — | +$1614.23 | — |
| A2 | 834 pos-trades | — | — | $-1136.00 | — |

## Verdict

NO VARIANT PASSED THE GATE. Do not tune parameters until something passes.

What this round establishes:
- Cross-sectional momentum across 12 majors does not beat random coin-picking after 80bps rebalance costs (A1/A2).
- Cointegration pairs with an estimated hedge ratio and half-life exits do not beat a coin flip either (B1/B2) — that is now three failed formulations of the BTC/ETH pair idea (ratio trend, fixed-z fade, cointegration with half-life timing).
- Volatility-expansion breakouts with time exits do not beat a coin flip (C1/C2).

What is worth a round 7 (only if Dan wants to keep hunting):
1. Cheaper execution as the primary lever: re-run the closest round-6 miss at 20bps round trip with evidence for the cost (maker rebates / a specific venue's fee schedule). Costs, not signals, have been the binding constraint in every round.
2. A genuinely different data source rather than a new indicator on the same bars: on-chain flows, options skew/term structure, or order-book imbalance — none of these have been tested yet, and all need a new (free) data feed first.
3. Dip-buying mean-reversion with a volatility filter (buy sharp sell-offs only when realised vol is falling) — the one mean-reversion shape not yet tested, and the shape the best public 'AI' vaults appear to run. Pre-register it the same way; expect it to fail like the others.
4. Otherwise, stop hunting: six rounds and 70+ gated tests with 0 passes is strong evidence the app's own directional/relative trading is not where the money is. The honest pivot is the app earning another way (fees, subscriptions, duels) while any trading stays paper-only.
