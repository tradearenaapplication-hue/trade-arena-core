# Round 4 Results — Trade Arena strategy hunt

**Date:** 2026-11-19
**Pre-registration:** `ROUND4_PREREG.md` (written before any test was run; updated 2026-11-19 for Jobs 4–5 and for the two gate/control refinements noted below — both documented in the prereg *before* this results file was written)
**Scripts:** `scripts/validate-round4.js`, `scripts/round4-engine.js`, `scripts/validate-polymarket-flb.js`, `scripts/check-polymarket-calibration.js`, `scripts/fetch-round4-data.js`
**Data:** `data/market-data/` (see §2)
**Machine-readable results:** `data/market-data/round4-results.json`, `data/market-data/polymarket-flb-results.json`

## Verdict

**0 of 34 variants passed the lab gate. No strategy is implemented. The worker stays off.**

| Job | Variants | Passed |
|---|---|---|
| 1. Weekly bars (done properly) | 6 | 0 |
| 2. YouTube shortlist, coded exactly as taught | 19 | 0 |
| 3. Meme coins (testable variants) | 3 | 0 |
| 4. Prediction markets | 2 | 0 |
| 5. Weather | 0 (untestable — see §7) | — |
| **Total** | **34** | **0** |

The closest thing to a signal in the whole round is a negative one: Dual Thrust wins *less* often than random directions at the same bars (9 of 10 variants), and weekly meme-momentum rotation loses $18,310 against BTC out-of-sample. Nothing here makes money after 80bps costs.

## 1. The lab gate

Pre-registered in `ROUND4_PREREG.md` before any test was run. A variant passes only if, **out-of-sample**:

- edge (strategy win rate − control win rate) > **2× the noise band**, AND
- p < **global Bonferroni alpha = 0.05 / 34 = 0.0014706**, AND
- P&L edge (strategy net − control net) > 0, AND
- **n ≥ 30** OOS trades, AND
- **the strategy's own net P&L > 0** (absolute-profitability condition — see below).

Other rules: chronological split at **2023-04-22**; bar-matched coin-flip control, seeded RNG; **80bps round-trip costs** on every completed position, final open positions liquidated at the last bar's close with full 80bps; entry at bar i+1's close, exits from i+2; stop-hit-first on a bar touching both; one position at a time. Capital $10,000. No strategy module is implemented unless a variant passes, and a passer still needs fresh-window verification + 14 days paper validation.

### Gate refinement — absolute profitability (added 2026-11-19, before this results file was written)

The random-side control can be structurally loss-making, so beating it is not sufficient evidence of profit. Two cases found while running Round 4:

- **Prediction markets:** buying a 2¢ longshot costs ~25–30¢ in spread per $1 staked, so the control loses >$1 per trade on average.
- **Always-in flip strategies:** a control that draws a random direction at every *signal* bar flips far more often than the strategy (which only flips when the signal changes direction), paying many times the strategy's costs.

In both cases a money-losing strategy can "beat" the control by a wide, significant margin. The goal is profitable trades; a variant that loses money outright cannot pass even if its edge-vs-control statistics look strong. Both the letter-of-the-gate numbers and the refined verdict are reported, so the reasoning is checkable.

### Control-bug fix — flip strategies (found during the first core run, fixed before this results file was written)

The first run of the Dual Thrust family produced a suspicious result: **all 10 variants "passed" the letter of the gate while losing money** (nets −$956 to −$22,939). Investigation showed the control was wrong, not the strategy. The control drew a random direction at **every signal bar** — but the Dual Thrust signal is a *level* (the price sits above the Upper band on nearly every bar of a trend), so the strategy only flips when the signal *changes direction*. The control flipped at ~50% of signal bars, making **2,924 trades vs the strategy's 357** (DT-B1) and paying ~8× the costs (control net −$234,021.59 — almost entirely costs: 2,924 × $80 = $233,920). That is not a bar-matched control.

**Fix:** the control's entry bars are now the **strategy's flip bars** (the bars where it actually changed position), and the control re-enters at every flip bar (rebalance mode) even when the random direction equals its current position, so its trade count and costs match the strategy's exactly and only the direction is random. Applied to DT and W-M for consistency. The W-M control was already close (its rebalance bars *are* its entry bars): W-M1's control net moved from $9,753.82 to $5,561.11 and its edge from −5.3pp to +0.9pp — still a fail (n=29).

With the fixed control the Dual Thrust "passes" vanish: 9 of 10 variants have a **negative** win-rate edge (the strategy wins less often than random directions at the same bars), and all 10 lose money.

### M3 bug fix (found during the first core run, fixed before this results file was written)

M3 traded **0 weeks**. Root cause: the cached BTC 1w timestamps do not align with the meme weekly bars. Investigation showed the cached 1w file is **42-bar chunks of the 4h series, chunked by count from the first bar** — its timestamps are mostly Tuesdays and drift by 4h per missing 4h bar (first bar 2019-09-23T08:00, bar 42 2020-07-14T00:00, later bars at 04:00/08:00/16:00) — so it is *not* calendar weeks and cannot be aligned with anything. Fix: M3 derives the BTC weekly from the BTC 4h with the same Monday-anchored resampler used for the memes (same underlying data, only the bucketing differs). The weekly cross-check was also fixed: it now validates the resampler directly (every derived weekly bar is a Monday 00:00 UTC; open/close match the first/last 4h bar of that calendar week by an independent scan — 374 bars, 0 bad anchors, 0 mismatches) instead of comparing 0 overlapping weeks and passing vacuously. The W-C/W-M tests still use the cached 1w file as pre-registered (its bars are still ~7-day bars in sequence, so those tests are valid as "approximately weekly" bars — noted as a data caveat, not a result-changer).

## 2. Data and methods

**Source:** Binance US public API (Binance global is geo-blocked from this VM). All files pass OHLC invariants and monotonic timestamps.

| File | Bars | Range | Gaps |
|---|---|---|---|
| BTCUSDT 1h | 62,678 | 2019-09-23 → 2026-11-19 | 8 |
| ETHUSDT 1h | 62,678 | 2019-09-23 → 2026-11-19 | 8 |
| BTCUSDT 4h (cached) | 15,672 | 2019-09-23 → 2026-11-18 | 5 |
| ETHUSDT 4h (cached) | 15,672 | 2019-09-23 → 2026-11-18 | 5 |
| BTC/ETH 1d (cached) | 2,614 each | 2019-09-23 → 2026-11-18 | 0 |
| BTC/ETH 1w (cached) | 373 each | 2019-09-23 → 2026-11-10 | 5 |
| SOLUSDT 4h | 13,512 | 2020-09-18 → 2026-11-19 | 3 |
| DOGEUSDT 4h | 15,485 | 2019-10-25 → 2026-11-19 | 5 |
| SHIBUSDT 4h | 11,341 | 2021-09-15 → 2026-11-19 | 2 |
| PEPEUSDT 4h | 4,281 | 2024-12-05 → 2026-11-19 | 1 |
| WIFUSDT 4h | 4,245 | 2024-12-11 → 2026-11-19 | 1 |
| BONKUSDT 4h | 4,413 | 2024-11-13 → 2026-11-19 | 1 |
| FLOKIUSDT 4h | 7,813 | 2023-04-25 → 2026-11-19 | — |
| TRUMPUSDT 4h | 3,987 | 2025-01-23 → 2026-11-19 | — |

Derived series: 2h from 1h pairs, 6h from groups of 6, daily from 1h (BTC 2,615 bars, SOL 2,254), weekly from 4h (Monday-anchored). PEPE/WIF/BONK list on Binance US only from late 2024, so they contribute OOS-only trades (noted, not hidden). FLOKI and TRUMP were fetched but not used by any pre-registered variant.

**Cross-checks:** BTC daily from 1h vs cached 1d — 2,613 days, 0 mismatches. ETH daily from 1h vs cached 1d — 2,613 days, 1 mismatch, open-only on 2019-12-29 (derived open 128.49 vs cached 127.95; high/low/close agree — a Binance 1h-vs-4h feed quirk on one historical open, not a resampling error). BTC daily from 4h vs cached 1d — 2,613 days, 0 mismatches (validates the 4h→daily resampler used for SOL/memes). BTC weekly from 4h vs independent 4h scan — 374 bars, 0 mismatches.

**Splits (2023-04-22):** 4h bar 7,834; 1h 31,315; 2h 15,661; 6h 5,224; 1d 1,307; 1w bar 187 (2023-04-25, nearest to 2023-04-22). Meme daily splits: DOGE 1,275; SHIB 584; PEPE/WIF/BONK 0 (all OOS).

**Engines:** `scripts/round4-engine.js` — flexible engine (`backtestFlex`: risk-based 1% on ATR stop / full notional sizing; ATR stop, fixed % stop/target, signal exit, time exit) plus `backtestFlip` (flip / rebalance modes), indicators (standard EMA, Wilder RSI/ATR via `validated-trend.js`, Supertrend per TradingView standard using the previous bar's final band for flips, Wilder-style RMI on close−close[10], Range Filter exactly as DonovanWall), resampling (floor by interval, Monday-anchored weekly), `verifyCandles`. Signal exits execute at the close of the bar *after* the exit-signal bar (same one-bar lag as entries); a stop/target touched on that bar still counts first. Control rule: same entry bars; long+short variants random direction per bar; long-only variants random include (p=0.5) per bar, direction long; flip/rebalance variants random target at each strategy flip/rebalance bar; same sizing/costs/exits; seeded RNG (mulberry32/hashSeed).

**Smoke tests** (`scripts/test-round4-engine.js`): all 10 passed — synthetic up/down trends produce trades with positive gross P&L; cost accounting net = gross − 80bps × notional on every fill (211 trades checked); causality by truncation drift 0 (107 vs 107 trades); time exit lands exactly on entry + maxHoldBars (entryBar 21 → exitBar 26, TIME); **PARITY exact: the flexible engine reproduces `backtestDirections` — 211 trades, net −$11,597.55 both, max trade diff $0.0000**; Range Filter on a monotone rise is non-decreasing with no sell signal; Supertrend flips up on a step series (first buy at bar 60); RMI rising >80 / falling <20; EMA of a constant equals the constant. Two initial failures were fixed during the session: the time-exit test used entry bar 11 before ATR(14) is defined (moved to bar 20 — the engine correctly refuses to size without an ATR, same as the shared engine), and Supertrend now uses the previous bar's final band for flips (TradingView standard) and counts the first established trend (0→±1) as a flip.

**BO-P data note:** BO-P uses the 1h-derived daily for BTC/ETH (not the cached 1d), because the cached 1d's final bar (2026-11-18) is partial — the cached 1d/4h were fetched before 2026-11-18 completed, so only 4 of its 6 four-hour bars exist. The 1h-derived daily is complete and matches the cached file on all 2,613 other days.

## 3. Job 1 — Weekly bars, done properly

The Round 3 longer-horizons test was uninformative, not negative: it produced **zero trades** because the regime gate labels a bar HIGH_VOL when ATR% > 5 (calibrated on 4h bars) while weekly ATR% runs ~11% (BTC) / 14.7% (ETH), so 354 of 373 weekly bars were HIGH_VOL and the gate blocked every signal. This job closes that unknown: W-C1/W-C2 run the weekly 10/30 crossover with the regime filter **removed**, and W-M1..W-M4 are weekly time-series momentum (rebalance every 4 weeks, momentum = close[i]/close[i−12]−1, full notional, entry i+1 close, time exit entry+4 weekly bars, no stop/target).

**Out-of-sample results ($10,000 capital, 80bps):**

| ID | Variant | OOS n | WR | Ctrl WR | Edge | Noise | Net | Ctrl net | p | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| W-C1 | BTC weekly 10/30 cross, no regime filter | 6 | 50.0% | 16.7% | +33.3pp | 54.4pp | +$252 | −$348 | 0.22 | **FAIL** — n<30 |
| W-C2 | ETH weekly 10/30 cross, no regime filter | 8 | 37.5% | 50.0% | −12.5pp | 49.6pp | +$47 | +$347 | 0.61 | **FAIL** — n<30 |
| W-M1 | BTC weekly momentum, long-only, 4wk hold | 29 | 48.3% | 47.4% | +0.9pp | 29.5pp | +$6,082 | +$5,561 | 0.95 | **FAIL** — n<30, edge ≈ 0 |
| W-M2 | ETH weekly momentum, long-only, 4wk hold | 24 | 37.5% | 66.7% | −29.2pp | 38.9pp | −$918 | +$7,237 | 0.13 | **FAIL** — n<30, edge negative |
| W-M3 | BTC weekly momentum, long+short, 4wk hold | 46 | 39.1% | 41.3% | −2.2pp | 20.4pp | +$619 | −$4,810 | 0.83 | **FAIL** — no edge |
| W-M4 | ETH weekly momentum, long+short, 4wk hold | 46 | 37.0% | 52.2% | −15.2pp | 20.7pp | −$8,651 | +$9,614 | 0.14 | **FAIL** — edge negative |

**What this closes:** the weekly crossover produces only **11 signals in 7 years** even with the filter removed (W-C1/W-C2) — the "longer horizons" lever was never going to reach n≥30 in this dataset, and the diagnostic is now closed rather than open. Weekly momentum has plenty of trades (46 OOS for the long+short variants) but no edge: W-M3's +$619 net is a coin flip against a control that lost $4,810, and W-M4's −$8,651 loses to a control that made $9,614. In-sample was no better (W-M2 IS net +$27,456 with a 61.5% win rate vs a control at 81.8% — even the in-sample "win" is a control win). Weekly bars do not rescue the trend idea.

## 4. Job 2 — YouTube shortlist, coded exactly as taught

Source: `YOUTUBE_STRATEGY_SHORTLIST.md`. Each candidate was coded exactly as the video/blog teaches, with differences from the published test stated in advance in the prereg. All five shortlist families were tested (19 variants).

### 4.1 Dual Thrust (perproom, 2026-11-18) — BTC/ETH 1h, always-in flip

Range = max(HH−LC, HC−LL) over 4 days; Upper = today's open + 0.5×Range; Lower = today's open − 0.5×Range; long on 1h close above Upper, short on close below Lower, exit = opposite signal (flip), no stop/target, always in, 1×, full notional. Published: BTC 1h **+73.2% over 3 years**, +30.1% last 12 months vs holding BTC −29.8%, max drawdown −28.4%; ETH −33.4% / −16.7%; SOL +14.4% / +7.7% but 9 parameter combos ranged −56% to +1,190% (unstable). All 9 BTC combos made money last 12 months (+9.5% to +63.6%), 8 of 9 over 3 years.

**Differences from the published test, stated in advance:** the published Pine enters at the signal bar's own close; the lab enters at the next bar's close. Published fee 0.05%/side (10bps round trip); the lab uses 80bps.

**Out-of-sample results (fixed control — see §1):**

| ID | Variant | OOS n | WR | Ctrl WR | Edge | Noise | Net | Ctrl net | p | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| DT-B1 | BTC 3d, K 0.4 | 357 | 27.2% | 39.2% | −12.0pp | 7.0pp | −$22,939 | −$15,772 | 6.3e-4 | **FAIL** — edge negative, loses money |
| DT-B2 | BTC 3d, K 0.5 | 268 | 30.6% | 42.2% | −11.6pp | 8.3pp | −$9,459 | −$18,804 | 5.4e-3 | **FAIL** |
| DT-B3 | BTC 3d, K 0.6 | 202 | 32.2% | 43.6% | −11.4pp | 9.7pp | −$6,952 | −$7,996 | 1.8e-2 | **FAIL** |
| DT-B4 | BTC 4d, K 0.4 | 286 | 29.4% | 42.3% | −12.9pp | 8.0pp | −$16,406 | −$31,454 | 1.3e-3 | **FAIL** |
| DT-B5 | BTC 4d, K 0.5 | 206 | 33.5% | 41.3% | −7.8pp | 9.5pp | −$4,005 | −$29,661 | 1.0e-1 | **FAIL** |
| DT-B6 | BTC 4d, K 0.6 | 156 | 33.3% | 41.0% | −7.7pp | 10.9pp | −$4,401 | −$26,772 | 1.6e-1 | **FAIL** |
| DT-B7 | BTC 5d, K 0.4 | 236 | 30.1% | 36.9% | −6.8pp | 8.7pp | −$6,478 | −$26,397 | 1.2e-1 | **FAIL** |
| DT-B8 | BTC 5d, K 0.5 | 166 | 32.5% | 31.9% | +0.6pp | 10.3pp | −$3,013 | −$26,833 | 9.1e-1 | **FAIL** — edge ≈ 0, loses money |
| DT-B9 | BTC 5d, K 0.6 | 118 | 35.6% | 46.6% | −11.0pp | 12.8pp | −$956 | +$1,458 | 8.5e-2 | **FAIL** |
| DT-E1 | ETH 4d, K 0.5 | 226 | 30.5% | 44.2% | −13.7pp | 9.1pp | −$14,493 | −$18,269 | 2.6e-3 | **FAIL** |

**Why the win rate is below the control:** a trend-following flip strategy wins rarely but big. At the same flip bars, a random direction wins *more often* — because when the strategy's direction loses, the opposite direction often wins (the trade reversed). The strategy's wins are larger, but not large enough: every variant loses money outright. DT-B1 is the worst (net −$22,939, profit factor 0.66) and DT-B9 the least bad (net −$956, profit factor 0.97) — but "least bad" is still a loss.

**In-sample vs out-of-sample:** all 10 variants were profitable in-sample (nets +$1,890 to +$35,358; DT-B1 IS n=321, WR 32.1%, net +$9,110) and all 10 lose out-of-sample. The strategy worked in 2019–2023 and broke in 2023–2026. That is the classic signature of a regime-dependent edge, not a durable one.

**Reconciling with the published +73%:** at the published 10bps costs, DT-B1 would be roughly breakeven (+~$2,051 on $10,000 over 3.6y OOS: −$22,939 + 0.007 × 357 × $10,000), not +73%. The remaining gap is the entry lag (next bar's close vs the signal bar's close — one hour of slippage on every flip) and the different window (published 3 years vs the lab's OOS 2023-04 → 2026-11). Even at institutional costs the strategy is, at best, breakeven in this window — and at the 80bps the gate requires, it loses between 10% and 229% of capital. The published result does not survive honest replication.

### 4.2 TradeSmart Supertrend (2h, long-only)

Entry needs Supertrend buy (ATR 20, hl2, multiplier 1.2) AND RMI above its EMA (RMI length 10, momentum 10, EMA on RMI 10). Exit: Range Filter sell (sampling 175, range multiplier 4, source close), implemented exactly as DonovanWall. Pyramiding **off** (the video pyramids up to 100 re-entries; not tested — the shortlist states pyramiding is how accounts blow up in chop). No stop, full notional.

| ID | Variant | OOS n | WR | Ctrl WR | Edge | Noise | Net | Ctrl net | p | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| TS-B1 | BTC 2h | 135 | 28.9% | 33.3% | −4.4pp | 12.8pp | −$3,061 | −$331 | 0.49 | **FAIL** |
| TS-E1 | ETH 2h | 136 | 29.4% | 29.1% | +0.3pp | 12.9pp | −$3,738 | −$3,835 | 0.96 | **FAIL** |

Both lose money; neither beats the control. TS-E1's +0.3pp edge is indistinguishable from zero (p=0.96).

### 4.3 QuantTactics RSI momentum (4h and 6h, long-only)

Long only, price above EMA(200). Signal A: RSI(14, Wilder) crosses above its 9-period EMA while that EMA is already above 50. Signal B (50-retest): max RSI over last 10 bars >56 AND current RSI in [44,55] AND RSI-EMA >50, firing only on the bar RSI first enters the zone from above. Exit: EMA(20) crosses below EMA(50). Stop: 1.5× ATR(14) below entry. 1% risk sizing. BTC+ETH, 4h cached + 6h derived.

| ID | Variant | OOS n | WR | Ctrl WR | Edge | Noise | Net | Ctrl net | p | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| QT-B4 | BTC 4h | 72 | 19.4% | 20.0% | −0.6pp | 13.9pp | +$3,847 | +$4,920 | 0.94 | **FAIL** — no edge; the control makes more |
| QT-E4 | ETH 4h | 76 | 15.8% | 17.7% | −2.0pp | 12.8pp | +$5,052 | +$5,065 | 0.76 | **FAIL** |
| QT-B6 | BTC 6h | 43 | 18.6% | 17.5% | +1.1pp | 16.9pp | +$5,200 | +$1,323 | 0.90 | **FAIL** — edge is noise |
| QT-E6 | ETH 6h | 52 | 17.3% | 18.2% | −0.9pp | 15.6pp | +$2,909 | +$3,637 | 0.91 | **FAIL** |

Win rates are very low (16–19%) but the few wins are large (profit factors 1.49–2.16) — that is the shape of a momentum strategy. The problem is the control does the same thing: the positive nets are a bull-market effect (long-only strategies make money when the market rises), not an edge. QT-B4's control makes $4,920 vs the strategy's $3,847. Nothing here distinguishes the signal from chance.

### 4.4 Donchian / Keel (4h)

Buy when close is the highest close of the last 20 bars, short when the lowest close of the last 20; close long on the lowest close of the last 10, close short on the highest close of the last 10. No stop, full notional. Single-coin long-only and long+short for BTC and ETH, plus pooled BTC+ETH long-only and long+short (a 2-coin approximation of Keel's 10-coin portfolio — stated as weaker in the prereg).

| ID | Variant | OOS n | WR | Ctrl WR | Edge | Noise | Net | Ctrl net | p | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| DO-B-LO | BTC long-only | 187 | 29.4% | 29.6% | −0.2pp | 10.0pp | −$5,376 | −$4,420 | 0.97 | **FAIL** |
| DO-B-LS | BTC long+short | 351 | 26.2% | 23.6% | +2.6pp | 6.3pp | −$20,629 | −$20,189 | 0.42 | **FAIL** |
| DO-E-LO | ETH long-only | 190 | 23.7% | 22.2% | +1.5pp | 9.1pp | −$14,913 | −$11,441 | 0.75 | **FAIL** |
| DO-E-LS | ETH long+short | 347 | 25.4% | 27.1% | −1.7pp | 6.5pp | −$24,024 | −$23,255 | 0.60 | **FAIL** |
| DO-P-LO | BTC+ETH pooled, long-only | 377 | 26.5% | 26.0% | +0.6pp | 6.7pp | −$20,289 | −$13,897 | 0.87 | **FAIL** |
| DO-P-LS | BTC+ETH pooled, long+short | 698 | 25.8% | 25.2% | +0.6pp | 4.5pp | −$44,653 | −$44,229 | 0.78 | **FAIL** |

Every variant loses money, and the pooled long+short version (n=698, the largest sample in the round) loses the most in absolute terms (−$44,653 on $10,000 capital — the account would be wiped several times over; the net is a paper figure on a fixed $10,000 notional per trade, not a compounding balance). The edges are all within noise. Donchian breakout is the canonical trend-following rule, and on 4h crypto it is a coin flip that pays 80bps per round trip.

### 4.5 BTC 20-bar breakout, pooled (daily, long-only)

Buy on close above the highest HIGH of the prior 20 bars, exit on close below the lowest LOW of the prior 20. Pooled across BTC+ETH+SOL daily so it can reach n≥30 (a single-coin version has only 24 trades in 5.5y).

| ID | Variant | OOS n | WR | Ctrl WR | Edge | Noise | Net | Ctrl net | p | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| BO-P | BTC+ETH+SOL daily, pooled | 43 | 41.9% | 44.4% | −2.6pp | 22.4pp | +$45,064 | +$46,774 | 0.82 | **FAIL** — no edge |

The large positive net is a bull-market effect, not a strategy: daily breakout longs in 2023–2026 make money because the market went up. The control — random entries at the same bars — makes **more** (+$46,774 vs +$45,064). There is no edge here, only beta.

## 5. Job 3 — Meme coins

Dan asked: "What about meme coins? Is there any strategies there?" Five claimed approaches were researched; three were testable through the gate on real exchange data. Two were not — and an untestable strategy is a fail, not a maybe.

### 5.1 Research verdicts (before testing)

**(a) New-listing / bonding-curve sniping — UNTESTABLE, evidence says losing for outsiders: FAIL.**
Pump.fun launches 45,000+ tokens/day; ~1.5% graduate, ~0.3% reach $1M, ~0.05% reach $10M; 98%+ lose value within 24h. Q3 2026: 3.05M launched, only 24 reached $10M (vs 207 in Q4 2024). Of 24.4M tokens ever issued, 312 still hold above $100k (0.0013%). Bonding-curve round trip is ~2.5% in fees. ~8% of active Pump.fun traders are profitable over 30 days. A practitioner who spent 2 years building a Solana memecoin bot found momentum sniping "unprofitable by a lot, structurally", and a graduation-chasing backtest said +46% but live paper trading said −12%. A UCL study of 6,000 Pump.fun coins found outperformers are disproportionately creators/snipers. There is no bonding-curve historical data source and no Solana execution path in Trade Arena. Not tested — no honest data exists to test it on.

**(b) Momentum on established memes (DOGE, SHIB, PEPE, WIF, BONK) — TESTABLE. Tested as M1.**
**(c) Social-sentiment driven entries — UNTESTABLE: FAIL.** No sentiment dataset is available to backtest on. The evidence that exists is damning: shilled coins' median price change was +6% one minute after posting, −48% after one hour, −74% after one day (Sparsity). By the time a retail trader sees the shill, the move is over.
**(d) Mean-reversion after hype spikes — TESTABLE. Tested as M2.**
**(e) Holding a basket of top memes vs BTC — TESTABLE. Tested as M3.**

### 5.2 Testable variants — out-of-sample results ($10,000 capital, 80bps)

| ID | Variant | OOS n | WR | Ctrl WR | Edge | Noise | Net | Ctrl net | p | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| M1 | Meme trend: SMA(20) cross + 14d ret>0, ATR stop, 1% risk, pooled 5 memes, daily | 129 | 29.5% | 30.6% | −1.1pp | 13.5pp | +$4,083 | −$389 | 0.87 | **FAIL** — no edge |
| M2 | Meme fade: 7d ret ≤ −25%, exit 7d or −10%/+10%, full notional, pooled 5 memes, daily | 35 | 60.0% | 57.1% | +2.9pp | 27.2pp | +$6,029 | +$3,875 | 0.83 | **FAIL** — edge is noise (n=35) |
| M3 | Weekly meme momentum rotation vs BTC (pick best prior-4-week return each week, hold 1 week, P&L vs BTC) | 186 weeks | 33.3% | 33.3% | 0.0pp | 9.8pp | −$18,310 | +$631 | 1.0 | **FAIL** — loses outright |

**M1:** trend-following on memes is the same coin flip as trend-following on BTC/ETH (29.5% vs 30.6% control). The +$4,083 net is a bull-market artefact, and the control loses only $389 — there is no edge to find.

**M2:** fading hype spikes has the highest win rate in the round (60.0%) but the control wins 57.1% — the edge is +2.9pp against a 27.2pp noise band with only n=35. Fading a −25% week is a coin flip that happens to have landed heads a few more times than tails. Not an edge.

**M3:** the most informative failure in the round. Rotating into the meme with the best prior-4-week return loses **$18,310** against BTC over 186 OOS weeks, while picking a random meme each week makes $631. The win rate is identical (33.3% vs 33.3%, p=1.0) — momentum rotation does not pick winners more often than chance, and when it picks wrong it picks *badly* (the best 4-week performer is the one most likely to mean-revert). In-sample M3 was positive (+$5,032 on 80 weeks), out-of-sample it is deeply negative — the same in-sample/out-of-sample reversal as Dual Thrust. 266 weeks traded in total (80 IS + 186 OOS); weeks with fewer than 2 eligible memes were skipped.

**Meme conclusion:** the only meme approaches with any honest data behind them (trend, fade, rotation) are all coin flips after costs. The approaches that *claim* to work (sniping new listings, following social sentiment) cannot be tested honestly and the evidence says they lose for outsiders. There is no meme strategy for Trade Arena.

## 6. Job 4 — Prediction markets

### 6.1 Access: the decisive finding, independent of any edge

**Australia is CLOSE-ONLY on Polymarket** on both website and API (Polymarket's own geographic-restrictions documentation, re-checked by multiple third-party guides Oct–Nov 2026): existing positions can be closed, **no new positions can be opened**. VPN evasion breaks the terms of service and risks restricted accounts with funds stuck. **Kalshi explicitly excludes Australia** — its Member Agreement (20 Sep 2026) lists Australia among 55 restricted jurisdictions; perps are US-residents-only. Kalshi taker fee: round up(0.07 × contracts × price × (1 − price)), up to $1.75 per 100 contracts at 50¢.

**Consequence: even if a prediction-market variant passed, Dan could not trade it from Australia without violating platform terms.** No account was created, no deposit made, no VPN used.

### 6.2 What was not tested, and why

- **Market-making / providing liquidity:** needs full order-book snapshots + latency; not available in bulk — PolyTest's archive is proprietary; spreads ~1.2¢ round-trip; professional competition. Not testable honestly.
- **Polymarket-vs-Kalshi arbitrage:** Kalshi excludes Australia; Polymarket is close-only for Australia — dead for Dan.
- **Poll/model mispricing:** no proprietary model; published calibration studies show prices are well calibrated — 0.9pp average gap on Polymarket — the market *is* the model.

### 6.3 Published favourite-longshot bias evidence (found before testing)

The bias is real as *calibration* but three independent studies converge on "does not pay after costs":

- **PolyTest** (17,002 real order-book trades, Up/Down markets): buying favourites at 97¢+ wins 97.7% but returns **−0.69%/trade**; 90–97¢ returns **−2.56%/trade**; spread ~1.2¢ round-trip.
- **Polyrama** (44,827 resolved markets, $18.4B volume): 95%+ favourites resolved YES 98.6% vs 98.6% implied — perfectly calibrated; longshots ≤5% overpriced (1.0% implied, 0.6% actual).
- **edgeormyth** (993 bets, 80–97¢ favourites, 7 days before end, Nov 2022–Sep 2026): +2.80¢ per $1 before costs (t=2.97), **+1.77¢ after 2026 fees + spread (t=1.90 — below their 2.0 bar, indistinguishable from luck)**.

### 6.4 Data-source amendment (before any test)

The Gamma-API sampling plan could not be executed: the CLOB prices-history endpoint was tested and returns **only the last 100 trades, ignoring startTs/endTs**, so a price 7 days before close cannot be fetched for old markets (verified on two markets 2026-11-19); the data-api v2 trades endpoint has no time filter either (before/after params ignored in testing). The Gamma search/tag parameters also do not filter (they return unfiltered markets).

The test instead ran on the **PredictDesks market-level dataset** (CC BY 4.0, Oct 2026, https://predictdesks.com/research/prediction-market-accuracy-2026.csv): one row per resolved market with $100,000+ volume, with the outcome's price recorded 30d/7d/1d/12h/4h before its reference time and whether it resolved Yes. Universe: Polymarket rows only, market_type Standard (Ladder excluded — PredictDesks shows they behave differently, overconfident), volume ≥ $100,000 (the CSV's own threshold). Entry uses the dataset's `price_7d`.

- **PM-F1:** buy the favourite (price 0.80–0.97, either side). $1 stake; costs: shares = 1/price, spread 0.5¢/share, taker fee rate 0.05 × price × (1−price) per share; sensitivities: gross (no fee/spread) and time-varying fee (0 before 2026-01-01, 0.05 from 2026-01-01). Control: same rows, seeded random side. Split: IS < 2025-01-01, OOS ≥ 2025-01-01.
- **PM-F2:** fade extreme longshots (YES ≤ 5¢, buy NO). Same cost model and split.

Universe: 73,712 rows total; Polymarket 70,407; Standard 60,888; with price_7d 29,575; IS 2,174 rows; OOS 27,401 rows.

### 6.5 Results

| ID | Variant | OOS n | WR | Ctrl WR | Edge | Noise | Net | Ctrl net | P&L edge | Verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| PM-F1 | Buy favourite 80–97¢, 7d out | 5,806 | 85.9% | 49.8% | +36.14pp | 1.73pp | **−$302.94** | +$636.42 | −$939.36 | **FAIL** — loses money even before costs (gross net −$239.95; time-varying-fee net −$292.13) |
| PM-F2 | Fade extreme longshots (YES ≤5¢, buy NO), 7d out | 8,986 | 98.6% | 50.0% | +48.64pp | 1.30pp | **−$81.83** | −$12,348.53 | +$12,266.69 | **FAIL under the refined gate** — "passes" the letter of the gate only because the control loses catastrophically; gross net −$31.76; time-varying-fee net −$79.75 |

**PM-F1:** the favourite wins 85.9% of the time and still loses money. The prices are calibrated — an 89¢ favourite wins ~89% of the time, which is exactly what it should do, and after paying the spread and the fee there is nothing left. In-sample was the same story (n=600, WR 89.0%, net −$16.88).

**PM-F2:** the textbook case for the absolute-profitability refinement. The strategy wins 98.6% of the time and "beats" the control by +48.64pp with p≈0 and a P&L edge of +$12,266.69 — because the control, buying random sides, buys 2¢ longshots half the time and pays ~25–30¢ in spread per $1 staked, losing $1.37 per trade. Beating that control proves only that the strategy avoids the worst side, not that it makes money. The strategy itself **loses $81.83** out-of-sample (and $6.68 in-sample), under every cost model including gross. It is a fail.

**Calibration check** (`scripts/check-polymarket-calibration.js`) validated the pipeline against PredictDesks' published 1-day table (same structure; counts differ because the CSV is the $100k+ subset vs their $5k+ universe) and showed at the 7-day horizon the cheap side (3–20¢) is slightly underpriced in this $100k+ subset (win ~14.1% at ~10.5¢ avg) — likely a high-volume conditioning artifact, **not** a claimed edge. A "buy longshots" variant is **not** pre-registered and would need its own clean test on the full $5k+ universe (flagged as a Round 5 question, not a finding).

**Prediction-market conclusion:** the favourite-longshot bias is real but does not pay after costs, and Dan could not trade it from Australia anyway. No prediction-market strategy for Trade Arena.

## 7. Job 5 — Weather: no testable variant, verdict by research

Polymarket weather markets exist (temperature brackets, rainfall — PredictDesks' 358k-market study includes temperature brackets as "ladder markets" and finds them **overconfident**: outcomes priced under 10¢ won 1.6× as often as implied, favourites at 80–90¢ won only 76%). But:

- (a) Dan cannot open positions on Polymarket from Australia (close-only — see §6.1);
- (b) the Gamma API's search/tag parameters do not filter, so a bounded weather-only sample cannot be assembled honestly;
- (c) the mispricing mechanism is the same one tested in PM-F1/PM-F2.

CME weather futures (HDD/CDD): $20 per index point; a typical monthly contract carries ~$14,000 notional (e.g. Dallas August CDD ~691 × $20); margin roughly $1k–$10k per contract; 18 cities; volume thin (~1,000 contracts/day H1 2026, open interest ~73,000; some contracts 100–500 open interest). Counterparties are energy companies and utilities hedging real exposure, pricing off professional forecast models (ECMWF/GFS) plus climatology. Retail access exists via futures brokers (e.g. Interactive Brokers, ~$10k minimum for futures) but the trader would be betting against professionals with better forecasts and a real hedging motive. **No free bulk historical futures price data is available** (CME DataMine is paid), so no honest backtest can be built. Sportsbook weather bets: niche props, tiny limits, no data feed.

**Verdict: weather is a punt with a margin for a retail trader, not a strategy for Trade Arena. NOT TESTED — reported as untestable, with reasons.**

## 8. What remains unknown (Round 5 questions, not findings)

1. **The cheap-side (3–20¢) underpricing at the 7-day horizon** in the $100k+ PredictDesks subset (win ~14.1% at ~10.5¢ avg). Likely a high-volume conditioning artifact. Needs its own clean, pre-registered test on the full $5k+ universe — and is moot for Dan anyway (Australia is close-only on Polymarket).
2. **Weekly bars, done on clean calendar weeks** (the W-C/W-M tests used the cached 1w file, which is 42-bar chunks, not calendar weeks). The difference is small (drifting boundaries of hours to a day) and the weekly results were nowhere near passing, so this is a tidiness item, not a live lead.
3. **Lower costs.** At the published 10bps, Dual Thrust DT-B1 is roughly breakeven (+~$2k on $10k over 3.6y OOS), not +73%. The 80bps gate is the honest retail cost for Trade Arena; a cheaper-execution path (20bps) was already tested in Round 3 and also failed. Costs are not the binding constraint — the signal is.
4. **The in-sample/out-of-sample reversal** (Dual Thrust and M3 both profitable in-sample, losing out-of-sample) is consistent with a regime change in 2023–2026, but no regime variable has been identified that would let a strategy *know* when to switch. That is a research question, not a strategy.

## 9. Bottom line

Four rounds, 34 variants in this round alone (and 0 of 32 in Round 3, 0 of 7 in Round 2, 0 in Round 1): **directional trend, momentum, breakout, mean-reversion, funding carry, arbitrage, meme rotation, and prediction-market favourite-longshot bias all fail the same gate.** The binding constraint is the edge, not the data, the timeframe, the coin, or the costs. The honest next step is not another parameter sweep — it is either (a) a structurally different edge (a proprietary signal, a market-making / inventory edge, or an execution edge that is genuinely cheaper), or (b) accepting that Trade Arena's own trading is not the way it makes money, and the app's value has to come from somewhere else (the arena/duel model, subscriptions, or a different product). That is a decision for Dan, not a lab result.

## 10. Files and reproducibility

- Pre-registration: `ROUND4_PREREG.md` (34 tests, global alpha 0.0014706)
- This file: `ROUND4_RESULTS.md`
- Core validation: `scripts/validate-round4.js` → `data/market-data/round4-results.json` (generated 2026-11-19T04:32:16Z)
- Flexible engine + smoke tests: `scripts/round4-engine.js`, `scripts/test-round4-engine.js` (10/10 pass, including exact parity with `backtestDirections`)
- Data fetch: `scripts/fetch-round4-data.js` → `data/market-data/binance-us_*`
- Prediction markets: `scripts/validate-polymarket-flb.js` → `data/market-data/polymarket-flb-results.json` (generated 2026-11-19T04:13:43Z); data `data/market-data/polymarket-accuracy-2026.csv` (73,712 rows, PredictDesks, CC BY 4.0); calibration check `scripts/check-polymarket-calibration.js`
- Earlier rounds: `ROUND3_RESULTS.md`, `ROUND3_PREREG.md`, `VALIDATED_TREND_LONG_HISTORY_PREREG.md`, `VALIDATED_TREND_RESULTS.md`
- Shortlist: `YOUTUBE_STRATEGY_SHORTLIST.md`

No strategy module was implemented. No trades were made. No real money was touched. No account was created, no deposit made, no VPN used, no one contacted.
