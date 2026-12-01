# Round 11 — Taker-flow imbalance (order-book imbalance proxy)

Run: 2026-11-19T07:50:29Z  |  Capital: $10000  |  Bonferroni alpha: 0.000532 (94 cumulative tests)  |  Min trades: 30
Costs: 20bps round trip on notional, evidenced (Binance VIP-0 spot 0.10% per side, binance.com/en/fee/schedule, Nov 2026 — round 7). Fixed $1,000 notional per trade. Spread/slippage NOT modelled.
Pre-registration: ROUND11_PREREG.md (written before any round-11 backtest).

## Scope note

Rounds 9 and 10 recommended order-book imbalance as the #1 next scope.
True depth snapshots (Binance Vision bookDepth) are GB-scale per day and
not feasible inside a 30-minute round, so this round tests the executable
proxy the same free data supports: taker-flow imbalance — the share of
aggressive (taker) buy volume in each 1h bar, from Binance Vision
aggTrades cached for round 5. Hypothesis: when taker buying dominates
the flow, the next bar drifts up; when taker selling dominates, it
drifts down.

## Data

- Source: Binance Vision aggTrades, spot BTCUSDT and SOLUSDT,
  2026-10-01 → 2026-10-28, cached in data/market-data/mm/ (28 daily
  zips per symbol, downloaded for round 5). No new data fetched.
- Verification (script output, before results): BTC 22,536,706 trades,
  0 bad lines, 672 hourly bars, 2026-10-01T00:00 → 2026-10-28T23:00 UTC,
  0 gaps. SOL 4,293,530 trades, 0 bad lines, 672 bars, same range,
  0 gaps.
- Parser bug caught by the data check, fixed before any result was
  produced: Binance Vision writes booleans as Python-style `True` /
  `False`; the first parse compared against lowercase `true`, so every
  trade counted as a taker buy and zero signals fired. Fixed to `True`
  and re-run from scratch — no result from the broken run was used.
- Split: in-sample bars closing before 2026-10-15 00:00 UTC;
  out-of-sample bars closing on/after 2026-10-15 00:00 UTC (14 days each).
- Signal: z of hourly taker buy-share vs trailing W-bar mean/sd, no
  look-ahead. Entry at open of bar i+1, exit at close of bar i+1
  (1-bar hold). Direction: z >= +Z LONG, z <= -Z SHORT.
- Win = net P&L after costs > $0. Note: at a 1h hold, 20bps of costs is
  large next to a typical 1h move, so absolute win rates are low for
  both the variants and their coin-flip controls (~16–35%); the gate
  compares variant vs control, so the comparison stays fair.

## Out-of-sample results

| Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| I1 BTC W6 Z1.5 | 102 | 19.6% | 22.5% | -2.9 | 9.9 | $-208.80 | $-198.79 | 0.6066 | no |
| I2 SOL W6 Z1.5 | 99 | 35.4% | 31.3% | +4.0 | 10.1 | $-143.03 | $-231.39 | 0.5465 | no |
| I3 BTC W24 Z1.0 | 133 | 15.8% | 22.6% | -6.8 | 8.7 | $-304.47 | $-239.68 | 0.1610 | no |

## In-sample results (transparency only — no selection was based on these)

| Variant | n | Win rate | Control WR | Net P&L | Control P&L |
|---|---|---|---|---|---|
| I1 | 95 | 18.9% | 16.8% | $-203.79 | $-168.44 |
| I2 | 91 | 23.1% | 20.9% | $-251.57 | $-249.20 |
| I3 | 97 | 22.7% | 18.6% | $-201.23 | $-159.28 |

## Verdict

NO VARIANT PASSED THE GATE. Do not tune parameters until something passes.

Closest miss: I2 (SOL) — edge +4.0pp vs 10.1pp noise, net $-143.03 vs
control $-231.39, p=0.5465.
Near-miss(es) by the pre-registered definition: I2 — edge within half
the noise band (4.0 < 5.05) AND positive P&L edge (+$88.36 vs control).
It still lost money outright, and p=0.55 is nowhere near significance;
this is a weak near-miss of the same kind as rounds 9 and 10, and Dan
is messaged plainly on that basis.

What this round establishes:
- Taker-flow imbalance does not predict the next 1h bar on BTC: both
  BTC variants have negative win-rate edges (I1 -2.9pp, I3 -6.8pp). If
  anything the sign leans reversal, not continuation, but neither is
  distinguishable from noise.
- SOL shows the only positive edge (+4.0pp) and it is small, loses
  money, and is consistent with chance (p=0.55).
- The microstructure family is now tested at the only horizon the free
  data supports (1h, 28 days). True order-book depth imbalance remains
  untested only because the data is GB-scale per day — it would need a
  dedicated download, not a 30-minute round.

What is worth a round 12 (only if Dan wants to keep hunting):
1. Event-driven effects (FOMC/CPI days) on the cached 7y 4h bars —
   the last genuinely untested scope with feasible free data. Needs an
   honestly pre-registered public event calendar; the tradeable edge on
   4h bars is doubtful.
2. Calendar effects beyond weekend seasonality (day-of-week) — thin,
   and weekend seasonality already failed decisively in round 7.
3. Otherwise, stop hunting: eleven rounds and 94 gated tests with
   0 passes is strong evidence the app's own directional/relative
   trading is not where the money is. The honest pivot is the app
   earning another way (fees, subscriptions, duels) while any trading
   stays paper-only.
