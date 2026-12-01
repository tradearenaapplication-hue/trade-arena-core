# Round 13 — Calendar effects (day-of-week / turn-of-month)

Run: 2026-11-19T09:50:00Z  |  Capital: $10000  |  Bonferroni alpha: 0.0005 (100 cumulative tests)  |  Min trades: 30
Costs: 20bps round trip on notional, evidenced (Binance VIP-0 spot 0.10% per side, binance.com/en/fee/schedule, Nov 2026 — round 7). Fixed $1,000 notional per trade. Spread/slippage NOT modelled.
Pre-registration: ROUND13_PREREG.md (written before any round-13 backtest).

## Scope note

Rounds 1–12: 97 gated tests, 0 passes. Round 12 recommended calendar
effects as the last named untested scope. This round tests it on the
cached daily bars: turn-of-month (Ariel 1987) on BTC and ETH, and the
Friday effect (crypto day-of-week literature: Monday weakest, Friday
among strongest) on BTC. Round 7's weekend seasonality (LONG Friday
20:00 → Monday 00:00 UTC) is NOT re-tested. CPI-release days are the
same event-driven family as round 12 and were not tested.

## Data

- Source: cached Binance US daily klines (resampled from the 4h file),
  BTCUSDT and ETHUSDT, 2,614 bars each, 2019-09-23 → 2026-11-18.
  Verified this round: bar counts match the file headers, first/last
  dates match, days are consecutive calendar days (2,614 = span + 1),
  0 dropped days. Candle keys: open/high/low/close/timestamp.
- Split: chronological 50/50 at bar 1307 = 2023-04-22 (same split date
  as rounds 2–7). A trade is in-sample if its ENTRY date is before
  2023-04-22, out-of-sample if on/after.
- Entry/exit at daily-bar closes. Direction LONG always. No
  overlapping trades within a variant.
- Control: coin-flip direction at the same entry bars, same hold/costs.
  Seeded mulberry32 (seeds 31/32/33), reproducible.

## Out-of-sample results

| Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| K1 BTC turn-of-month | 43 | 58.1% | 44.2% | +14.0 | 15.2 | $+73.79 | $-185.65 | 0.1955 | no |
| K2 ETH turn-of-month | 43 | 51.2% | 46.5% | +4.7 | 15.2 | $-285.39 | $+2.66 | 0.6661 | no |
| K3 BTC Friday effect | 186 | 46.8% | 45.2% | +1.6 | 7.3 | $-141.19 | $-881.74 | 0.7550 | no |

## In-sample results (transparency only — no selection was based on these)

| Variant | n | Win rate | Control WR | Net P&L | Control P&L | p |
|---|---|---|---|---|---|---|
| K1 | 43 | 46.5% | 55.8% | $+92.13 | $-94.58 | 0.3882 |
| K2 | 43 | 53.5% | 46.5% | $+1,282.46 | $-91.48 | 0.5176 |
| K3 | 187 | 48.1% | 47.6% | $-101.00 | $-1,073.71 | 0.9176 |

## Verdict

NO VARIANT PASSED THE GATE. Thirteen rounds, 100 gated tests, 0 passes.

Closest miss: K1 (BTC turn-of-month) — edge +14.0pp vs 15.2pp noise,
net +$73.79 vs control −$185.65, p=0.20. It is NOT a near-miss by the
pre-registered definition: the edge (+14.0pp) is larger than half the
noise band (7.6pp), and p=0.20 is not <0.05. It is also contradicted by
its own in-sample (46.5% WR, below its control's 55.8%) — the OOS 58.1%
win rate on 43 trades is consistent with chance. K2's in-sample looks
strong (+$1,282) and its OOS collapses (−$285) — the classic
in-sample/out-of-sample reversal.

Near-miss by the pre-registered definition: K3 (BTC Friday effect) —
edge +1.6pp, within half the noise band (3.7pp), with a positive P&L
edge (+$740.55 vs control), p=0.7550. It is a weak one in the same
pattern as rounds 9–11: the variant itself still LOST money (−$141.19
on 186 trades) and the +1.6pp edge on 186 trades is indistinguishable
from a coin flip. Dan is messaged once, plainly, per the hunt rules.

What this round establishes:
- Calendar effects carry no tradeable edge on daily crypto bars. The
  monthly turn-of-month rule (K1/K2) has a positive OOS win-rate edge
  on both coins but neither clears noise, and the two coins disagree in
  sign on P&L (BTC +$74, ETH −$285). The weekly Friday rule (K3) is
  flat: 46.8% vs 45.2% control over 186 trades.
- Weekend seasonality (round 7), turn-of-month and day-of-week are now
  all tested and all dead. The calendar family is exhausted.
- The control itself lost $882 on K3's 186 random-direction Friday
  trades — a reminder that on 20bps costs, random trading bleeds; the
  variants only look "better than control" because they lost less.

What is worth a round 14 (only if Dan wants to keep hunting):
1. Options skew — the one named scope never honestly attempted: round 7
   found Deribit's public API has no usable historical skew series.
   A round 14 would first have to BUILD a free historical skew series
   (e.g. Deribit option-chain snapshots pulled daily going forward, or
   a third-party free archive) before any test is possible. If no free
   series exists, this scope is untestable, not untested.
2. On-chain flows — same problem: needs a paid source (Glassnode) or a
   free archive of exchange flows; no free route was found in rounds
   1–13.
3. Otherwise, stop hunting: thirteen rounds and 100 gated tests with
   0 passes is strong evidence the app's own directional trading is not
   where the money is. The honest pivot is the app earning another way
   (fees, subscriptions, duels) while any trading stays paper-only.
   Per the hunt rules, if round 14 finds neither a free options-skew
   series nor a free on-chain flow series, the fresh scopes are
   exhausted and Dan is messaged once that the hunt has run out of new
   ideas.
