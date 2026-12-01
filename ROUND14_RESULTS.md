# Round 14 — On-chain exchange flows (CoinMetrics)

Run: 2026-11-19T09:20:00Z  |  Capital: $10000  |  Bonferroni alpha: 0.000485 (103 cumulative tests)  |  Min trades: 30
Costs: 20bps round trip on notional, evidenced (Binance VIP-0 spot 0.10% per side, binance.com/en/fee/schedule, Nov 2026 — round 7). Fixed $1,000 notional per trade. Spread/slippage NOT modelled.
Pre-registration: ROUND14_PREREG.md (written before any round-14 backtest).

## Scope note

Rounds 1–13: 100 gated tests, 0 passes. Round 13 exhausted the last
named scope (calendar effects). The goal guide listed only options
skew and on-chain flows as nominally untested, "both need a free
historical data series that hasn't been found yet". This round checked
that claim for on-chain flows: the CoinMetrics Community API (free, no
key) serves daily exchange inflow/outflow in native units for BTC and
ETH back to 2019-01-01. That claim is now falsified for flows — the
series exists, it is free, and this round tested it. Options skew
remains the one genuinely untested scope, and only because
reconstructing a historical 25-delta risk-reversal series needs a
Deribit options-trade download, not a 30-minute job.

Hypothesis: coins flowing ONTO exchanges are positioned to sell
(selling pressure → price down next day); coins flowing OFF exchanges
are being accumulated (price up next day). Trade: z-score the day's
netflow against its trailing 30 days; |z| >= threshold at the close,
short on inflow extremes, long on outflow extremes, hold one day.

## Data

- Price: cached Binance US daily klines, BTCUSDT and ETHUSDT, 2,614
  bars each, 2019-09-23 → 2026-11-18. Verified this round: bar counts
  and first/last dates match the file headers; 2,614 consecutive
  calendar days, no dropped days.
- Flows: CoinMetrics Community API, FlowInExNtv / FlowOutExNtv,
  daily, BTC and ETH, 2019-01-01 → 2026-11-18, fetched this round and
  cached to data/market-data/coinmetrics_flows_btc_eth.json. Verified:
  2,879 rows per asset, zero missing days in the tradeable range.
  BTC netflow mean −113.4 coins/day; ETH netflow mean −4,842.9/day
  (net outflow on average over the full window).
- Signal: netflow_t = inflow − outflow; z_t against trailing 30 days
  including day t (sample std, ddof=1). No lookahead: day t's flow is
  complete at day t's close, which is the entry. First signal day
  2019-10-23 (30-day warm-up).
- Split: in-sample = entry dates before 2023-04-22 (bar 1307, same as
  rounds 2–7 and 13); out-of-sample = on/after 2023-04-22.
- Control: coin-flip direction at the same entry days, same hold/costs.
  Seeded mulberry32 (seeds 41/42/43), reproducible.

## Out-of-sample results

| Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| N1 BTC \|z\|>=1.5 | 150 | 40.7% | 42.7% | -2.0 | 8.2 | $-317.73 | $-804.35 | 0.7253 | no |
| N2 ETH \|z\|>=1.5 | 173 | 41.0% | 42.2% | -1.2 | 7.6 | $-377.47 | $-173.10 | 0.8273 | no |
| N3 BTC \|z\|>=1.0 | 316 | 42.4% | 39.6% | +2.8 | 5.6 | $-845.47 | $-1,371.15 | 0.4666 | no |

## In-sample results (transparency only — no selection was based on these)

| Variant | n | Win rate | Control WR | Net P&L | Control P&L | p |
|---|---|---|---|---|---|---|
| N1 | 143 | 44.8% | 45.5% | $-557.40 | $-210.23 | 0.9054 |
| N2 | 159 | 43.4% | 59.1% | $-1,578.06 | $+2,356.11 | 0.0050 |
| N3 | 291 | 45.7% | 41.2% | $-798.50 | $-1,975.83 | 0.2770 |

## Verdict

NO VARIANT PASSED THE GATE. Do not tune parameters until something passes.

Closest miss: N1 (BTC |z|>=1.5) — edge −2.0pp, within half the noise
band (4.1pp), with a positive P&L edge (+$486.62 vs the control).
That IS a near-miss by the pre-registered definition, so Dan is
messaged — plainly: it is the same weak pattern as rounds 9–11 and 13.
The variant still LOST money (−$317.73 on 150 trades) and its win rate
was BELOW the coin flip (40.7% vs 42.7%); the "edge" is only that its
wins were bigger than its losses, and p=0.73 says it is consistent
with chance. Its in-sample agrees it is nothing (44.8% WR, −$557).
N3 had a positive win-rate edge (+2.8pp) but it sits just outside
half its noise band (2.8pp) and it lost $845 — not a near-miss.

What this round establishes:
- Exchange-flow extremes do not predict the next day's return: both
  coins are at or below the coin flip on win rate, and all three
  variants lose money out-of-sample. The flow signal is dead in its
  cleanest daily form, at both a tight (|z|>=1.5) and a loose (|z|>=1.0)
  threshold.
- The in-sample for ETH (N2) is a warning about the control on this
  many trades: the coin-flip control made +$2,356 while the variant
  lost $1,578 — on 159 trades the control itself swings thousands.
- On-chain flows are now tested and exhausted in this form. The only
  scope never tested at all is options skew, which needs a Deribit
  historical options download. Everything else named in the hunt is
  now tested: trend, RSI/SMA, funding carry, breakouts, YouTube
  strategies, meme rotation, prediction markets, market making,
  momentum rotation, cointegration pairs, vol-expansion breakout,
  arbitrage, copy-trading feasibility, order-book imbalance, cross-
  exchange basis, vol-regime timing, event-driven (FOMC), calendar
  effects, and now on-chain flows.

What is worth a round 15 (only if Dan wants to keep hunting):
1. Options skew — the last genuinely untested scope. Needs a real data
   job first (Deribit historical options trades / implied-vol surface);
   if no free series is retrievable, that scope is closed too.
2. Otherwise, stop hunting: fourteen rounds and 103 gated tests with
   0 passes is strong evidence the app's own directional trading is not
   where the money is. The honest pivot is the app earning another way
   (fees, subscriptions, duels) while any trading stays paper-only.
