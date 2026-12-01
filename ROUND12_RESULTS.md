# Round 12 — FOMC decision-day drift (event-driven)

Run: 2026-11-19T08:20:00Z  |  Capital: $10000  |  Bonferroni alpha: 0.000515 (97 cumulative tests)  |  Min trades: 30
Costs: 20bps round trip on notional, evidenced (Binance VIP-0 spot 0.10% per side, binance.com/en/fee/schedule, Nov 2026 — round 7). Fixed $1,000 notional per trade. Spread/slippage NOT modelled.
Pre-registration: ROUND12_PREREG.md (written before any round-12 backtest).

## Scope note

Rounds 1–11: 94 gated tests, 0 passes. Round 11 recommended event-driven
effects as the #1 next scope — the last genuinely untested family with
feasible free data. This round tests it with a public, pre-registered
FOMC decision calendar (65 dates, 2019–2026) against the cached 7y 4h
bars: long at the close of the 4h bar containing the 14:00 ET
announcement, hold 1 or 6 bars. Hypothesis: post-decision relief drift
pushes crypto up over the next day.

## Data

- Source: cached Binance US 4h klines, BTCUSDT and ETHUSDT, 15,672 bars
  each, 2019-09-23T08:00 → 2026-11-18T12:00 UTC. Verified this round:
  bar counts, first/last timestamps and closes match the file headers.
  5 missing 4h steps in each series (gaps) — none falls on an event
  entry or exit bar (all 58 in-range events produced a trade).
- Event calendar: 65 FOMC decision dates (second day of each scheduled
  meeting + the two unscheduled March 2020 rate decisions), from the
  Federal Reserve fomccalendars.htm (2021–2026) and the Fed's 2020
  schedule press release / published meeting table (2019–2020). The
  cancelled 17–18 Mar 2020 meeting and the Mar 19/23/31 2020 facility
  announcements were excluded by the pre-registered rule (no rate
  decision). 7 dates fall outside the data range (6 in 2019 before the
  first bar, 9 Dec 2026 after the last bar) and were skipped by the
  script, as the prereg anticipated.
- Split: in-sample = decision dates before 2023-01-01 (27 events);
  out-of-sample = on/after 2023-01-01 (31 events). Every variant has
  n=31 OOS, clearing the n>=30 gate.
- Entry: close of the 16:00–20:00 UTC bar on decision day (the bar
  containing the 14:00 ET announcement in both EST and EDT). Exit:
  close of entry bar + H. Direction LONG always. No overlapping trades
  (decisions are >=4 weeks apart, holds <=24h).
- Control: coin-flip direction at the same entry bars, same hold/costs.
  Seeded mulberry32 (seeds 21/22/23), reproducible.

## Out-of-sample results

| Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| E1 BTC 24h | 31 | 48.4% | 45.2% | +3.2 | 18.0 | $-34.88 | $+40.71 | 0.7991 | no |
| E2 ETH 24h | 31 | 48.4% | 64.5% | -16.1 | 18.0 | $-4.71 | $+223.61 | 0.2003 | no |
| E3 BTC 4h | 31 | 61.3% | 45.2% | +16.1 | 18.0 | $+75.49 | $-30.05 | 0.2031 | no |

## In-sample results (transparency only — no selection was based on these)

| Variant | n | Win rate | Control WR | Net P&L | Control P&L | p |
|---|---|---|---|---|---|---|
| E1 | 27 | 33.3% | 51.9% | $-205.81 | $+90.48 | 0.1688 |
| E2 | 27 | 44.4% | 51.9% | $-100.17 | $+31.12 | 0.5860 |
| E3 | 27 | 44.4% | 51.9% | $-4.62 | $-59.80 | 0.5860 |

## Verdict

NO VARIANT PASSED THE GATE. Do not tune parameters until something passes.

Closest miss: E3 (BTC 4h hold) — edge +16.1pp vs 18.0pp noise, net
+$75.49 vs control -$30.05, p=0.20. It is NOT a near-miss by the
pre-registered definition: the edge (+16.1pp) is larger than half the
noise band (9.0pp), and p=0.20 is not <0.05. It is also contradicted by
its own in-sample (44.4% WR, -$4.62) — the OOS 61.3% win rate is
consistent with chance on 31 trades. Dan is not messaged for this round.

What this round establishes:
- FOMC decision days carry no tradeable post-announcement drift on 4h
  bars: the 24h hold is flat to negative on both coins (E1 +3.2pp edge,
  E2 -16.1pp), and the 4h hold's apparent edge is noise (p=0.20,
  in-sample disagrees).
- The ETH control beat the variant by $228 — a reminder that on 31
  trades the coin-flip control itself swings hundreds of dollars; the
  gate's noise band (18.0pp) is the honest scale of that swing.
- Event-driven effects are now tested in their cleanest form (FOMC
  decisions, pre-registered public calendar). CPI-release days remain
  untested in principle, but they are the same family on the same bars
  and would face the same n≈30–40 limit — a thin variant, not a new
  scope.

What is worth a round 13 (only if Dan wants to keep hunting):
1. Calendar effects (day-of-week / turn-of-month on the cached daily
   bars) — the last named untested scope, and thin: weekend seasonality
   already failed decisively in round 7.
2. Otherwise, stop hunting: twelve rounds and 97 gated tests with
   0 passes is strong evidence the app's own directional trading is not
   where the money is. The honest pivot is the app earning another way
   (fees, subscriptions, duels) while any trading stays paper-only.
