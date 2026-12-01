# Round 10 — Coinbase premium mean-reversion

Run: 2026-11-19T07:24:42.804Z  |  Capital: $10000  |  Bonferroni alpha: 0.000549 (91 cumulative tests)  |  Min trades: 30
Costs: 80bps round trip on notional, risk 1% of capital per trade. Spread/slippage NOT modelled.
Pre-registration: ROUND10_PREREG.md (written before any round-10 backtest).

## Scope note

Round 9 recommendation #2: cross-exchange basis mean-reversion. Round 7 tested the Coinbase premium only in the CONTINUATION direction (D1: z>=+2 LONG, z<=-2 SHORT; OOS 202 trades, -$4,651.83). This round reverses the direction and nothing else — same premium series, same z lookback (180 bars), same ATR-stop / 12-bar time-exit runner, same costs — so the two directions are directly comparable.

## Data

- Source: Binance US public klines (api.binance.us, no key), 4h bars; Coinbase public 1h candles (api.exchange.coinbase.com, no key).
- BTC/ETH: 15,672 bars each, 2019-09-23 → 2026-11-18; split at bar 7836 (2023-04-22).
- Coinbase BTC-USD 1h: 62696 candles, 2019-09-23 → 2026-11-18, gaps: 7, bad: 0.
- Coinbase ETH-USD 1h: 62697 candles, 2019-09-23 → 2026-11-18, gaps: 6, bad: 0 (fetched this round, same method as round 7).
- Premium: (Coinbase 1h close - Binance US 4h close) / Binance US 4h close, in bps; z vs trailing 180-bar mean/sd, no look-ahead.
- Reproduction check: D1 continuation re-run verbatim matches round 7 exactly (OOS 202 trades, -$4,651.83) — engine did not drift.

## Out-of-sample results

| Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| H1 | 213 | 34.3% | 31.8% | 2.5 | 6.9 | $-7473.64 | $-8511.27 | 0.5834 | no |
| H2 | 240 | 36.7% | 35.3% | 1.3 | 6.5 | $-6742.48 | $-6505.07 | 0.7597 | no |
| H3 | 81 | 34.6% | 30.4% | 4.2 | 11.1 | $-3421.69 | $-2740.44 | 0.5717 | no |

## In-sample results (transparency only — no selection was based on these)

| Variant | n | Win rate | Control WR | Net P&L | Control P&L |
|---|---|---|---|---|
| H1 | 181 | 34.3% | 31.5% | $-6046.71 | $-6811.87 |
| H2 | 186 | 35.5% | 41.7% | $-4192.87 | $-1871.52 |
| H3 | 49 | 34.7% | 34.0% | $-1046.38 | $-1340.02 |

## Verdict

NO VARIANT PASSED THE GATE. Do not tune parameters until something passes.

Closest miss: H3 — edge 4.2pp vs noise 11.1pp, net $-3421.69 vs control $-2740.44, p=0.5717.
Near-miss(es) by the pre-registered definition: H1.

What this round establishes:
- The Coinbase premium does not lead Binance US price direction in EITHER direction: continuation lost $4,652 (round 7) and mean-reversion fails here too. The cross-venue premium is not a tradeable signal on 4h bars at these parameters.
- Both directions of the same signal failing is the cleanest falsification yet of the premium family: the signal carries no directional information about the next 48h on Binance US.

What is worth a round 11 (only if Dan wants to keep hunting):
1. Order-book imbalance (Binance Vision bookDepth / aggTrades): does short-horizon buy/sell imbalance predict the next 4h bar? Check file sizes before committing — bookDepth daily files are large.
2. Event-driven effects (FOMC/CPI days) — thin; needs an honestly pre-registered event calendar, and the tradeable edge on 4h bars is doubtful.
3. Otherwise, stop hunting: ten rounds and 91 gated tests with 0 passes is strong evidence the app's own directional/relative trading is not where the money is. The honest pivot is the app earning another way (fees, subscriptions, duels) while any trading stays paper-only.
