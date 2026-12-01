# Round 15 — Step-9 re-run of the closest miss (K1 turn-of-month)

Run: 2026-11-19T09:50:00Z  |  Capital: $10000  |  Bonferroni alpha: 0.000476 (105 cumulative tests)  |  Min trades: 30
Costs: R1 20bps ($2.00/trade), R2 15bps ($1.50/trade) — see evidence below. Fixed $1,000 notional per trade. Spread/slippage NOT modelled.
Pre-registration: ROUND15_PREREG.md (written before any round-15 backtest).

## Scope note

Rounds 1–14: 103 gated tests, 0 passes. The only named scope never tested
at all was options skew, and this round CLOSED it before any backtest:

- Round 7 already found Deribit's public API has no usable historical
  skew series ("only current chains are public").
- Re-checked this round: Deribit
  `public/get_last_trades_by_instrument_and_time` for BTC-27DEC24-100000-C
  over 2024-12-27 00:00–01:00 UTC returned zero trades, and
  `public/get_last_trades_by_currency_and_time` (BTC options, a 10-minute
  window on the same expiry day) also returned zero trades. The API does
  not serve historical options trades for expired instruments.
- HuggingFace dataset search for "deribit options" and "deribit" returned
  zero datasets (2026-11-19). No free third-party archive was found.
- Deribit's DVOL index history is a volatility-LEVEL series, not skew,
  and vol-level timing was already tested in round 9 — not a skew test.
- No free historical 25-delta risk-reversal series is retrievable. Options
  skew is UNTESTABLE with free data in this hunt's format — not merely
  untested.

With no genuinely untested scope remaining, hunt step 9 applies: re-run
the SINGLE closest miss with a different evidenced cost / data window.
Closest miss: K1 (round 13, BTC turn-of-month) — p=0.1955, edge +14.0pp
vs noise 15.2pp (ratio 0.92), P&L edge +$259.44, n=43 OOS. Runner-up E3
(round 12): p=0.2031, ratio 0.89, P&L edge +$105.54, n=31. C1 was already
re-run in round 7 (p=0.70). K1's exact rule is re-used unchanged: LONG at
the close of the last calendar day of the month, exit at the close of the
3rd calendar day of the next month, BTC, $1,000 notional.

- R1 changes the DATA WINDOW: split moved to 2022-01-01 (IS < 2022-01-01,
  OOS >= 2022-01-01), cost stays 20bps. NOTE: this OOS window contains
  round 13's OOS window as a subset — a robustness check on a longer
  window including the 2022 bear market, not fully independent data.
- R2 changes the COST: same split as round 13 (IS < 2023-04-22, OOS >=
  2023-04-22), cost 15bps round trip ($1.50/trade). Evidence in writing:
  Binance VIP-0 (Regular) spot fee 0.100% per side, and paying fees in
  BNB gives a 25% discount → 0.075% per side → 15bps round trip
  (Binance fee schedule, binance.com/en/fee/schedule, Nov 2026; verified
  this round via multiple sources quoting the official table). R2 uses
  the SAME control seed as round 13's K1 (seed 31), so its control is
  identical to K1's and the ONLY difference from K1 is the $0.50/trade
  cost saving.

## Data

- Source: cached Binance US daily klines, BTCUSDT, 2,614 bars,
  2019-09-23 → 2026-11-18. Verified this round: bar count, first/last
  dates and consecutive calendar days match the file header; 0 dropped
  days. No trades skipped (Nov 2026 month-end is outside the data, so
  R1 has 58 OOS entries, Jan 2022–Oct 2026).
- Control: coin-flip direction at the same entry bars, same hold/costs.
  Seeded mulberry32 (R1 seed 51, R2 seed 31), reproducible.

## Out-of-sample results

| Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| R1 BTC turn-of-month, OOS from 2022 | 58 | 51.7% | 46.6% | +5.2 | 13.1 | $-163.67 | $-33.09 | 0.5774 | no |
| R2 BTC turn-of-month, 15bps | 43 | 58.1% | 46.5% | +11.6 | 15.2 | $+95.29 | $-164.15 | 0.2804 | no |

## In-sample results (transparency only — no selection was based on these)

| Variant | n | Win rate | Control WR | Net P&L | Control P&L | p |
|---|---|---|---|---|---|---|
| R1 | 28 | 53.6% | 50.0% | $+329.60 | $+4.48 | 0.7891 |
| R2 | 43 | 46.5% | 55.8% | $+113.63 | $-73.08 | 0.3882 |

## Verdict

NO VARIANT PASSED THE GATE. Do not tune parameters until something passes.

Closest miss: neither variant is a near-miss by the pre-registered
definition.
- R1: the win-rate edge (+5.2pp) sits within half the noise band
  (6.6pp) but the P&L edge is NEGATIVE (−$130.58 vs the control) — the
  variant lost more than random. p=0.58. The round-13 OOS edge (58.1% WR)
  shrinks to 51.7% once the window extends back through the 2022 bear
  market: the turn-of-month edge does not survive a longer window.
- R2: the cheaper cost adds exactly $21.50 (43 trades × $0.50) to both
  the variant (+$73.79 → +$95.29) and the control (−$185.65 → −$164.15),
  so the P&L edge is unchanged (+$259.44) and the win rate is unchanged
  (58.1%, 25/43). The edge (+11.6pp) is larger than half the noise band
  (7.6pp) and p=0.28 is not <0.05 — NOT a near-miss. Cheaper execution
  does not rescue the rule; it only makes a losing rule lose slightly
  less. (Control WR moved 44.2% → 46.5% because one control trade's
  gross P&L sat between $1.50 and $2.00 — a cost-band flip, not engine
  drift; P&L deltas reconcile exactly.)

What this round establishes:
- The closest miss in fourteen rounds does not survive its re-run. On a
  longer window it is a coin flip that loses money (R1); at the cheapest
  evidenced execution it is still a coin flip that barely breaks even
  (R2, +$95 on 43 trades over 3.6 years, p=0.28).
- Options skew is closed as a scope: no free historical series exists
  (Deribit API re-check + HuggingFace search, both empty, confirming
  round 7). It is untestable, not untested — and it was the last named
  scope.

## EXHAUSTION (hunt step 9)

This round WAS the step-9 re-run of the single closest miss, and it
failed. No genuinely untested scope remains, and the re-run has now been
done. The hunt's fresh scopes are EXHAUSTED: fifteen rounds, 105 gated
tests, 0 passes. Dan is messaged once that the hunt has run out of new
ideas, and the edge-hunt-stop file is created so no further rounds spin
on an exhausted hunt. The honest conclusion stands from round 14: the
app's own directional trading is not where the money is. The pivot is
the app earning another way (fees, subscriptions, duels) while any
trading stays paper-only.
