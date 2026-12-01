# Round 3 — Lever 3: longer horizons (daily + weekly bars)

Run: 2026-11-19T03:32:59.505Z  |  Capital: $10000  |  Risk: 1% per trade
Costs: 80bps round trip  |  Bonferroni alpha: 0.00417 (12 tests)  |  Global alpha (sensitivity): 0.00156  |  Min trades: 30
Split: 2023-04-22 (daily: first daily bar on/after the date; weekly: weekly bar nearest the date)
Pre-registration: ROUND3_PREREG.md (Lever 3 section, written before any result was seen). No variant added, removed, or re-parameterised.

## Data and resampling

- Source: cached Binance US public klines (api.binance.us, no key), 4h bars, data/market-data/binance-us_{BTC,ETH}USDT_4h.json.
- bitcoin 4h: 15672 bars, 2019-09-23 -> 2026-11-18, 5 gaps (3x 12h + 2x 8h, exchange-wide, identical in both symbols).
- bitcoin daily: 2614 bars, 2019-09-23 -> 2026-11-18 (days seen 2614; dropped 0: none).
- bitcoin weekly: 373 bars, 2019-09-23 -> 2026-11-10 (final partial group of 6 bars dropped, < 21).
- ethereum 4h: 15672 bars, 2019-09-23 -> 2026-11-18, 5 gaps (3x 12h + 2x 8h, exchange-wide, identical in both symbols).
- ethereum daily: 2614 bars, 2019-09-23 -> 2026-11-18 (days seen 2614; dropped 0: none).
- ethereum weekly: 373 bars, 2019-09-23 -> 2026-11-10 (final partial group of 6 bars dropped, < 21).
- Cached resampled bars: data/market-data/binance-us_{BTC,ETH}USDT_1d.json, binance-us_{BTC,ETH}USDT_1w.json.

## Resampling verification (all checks passed — script exits 1 otherwise)

- Daily: every kept day's open/high/low/close re-derived from its source 4h bars and compared bar-by-bar (open = first 4h open, high = max 4h high, low = min 4h low, close = last 4h close); timestamps are UTC midnights, exactly 1 day apart, strictly monotonic; OHLC invariants hold on every bar.
- Daily close check is the no-look-ahead check: a day's close is the last 4h close of that same day, never a later bar's price.
- Weekly: every bar re-derived from its exact 42-bar group (open/high/low/close, timestamp = first 4h bar); bars 168h apart, or 172h/176h where an 8h/12h source gap falls inside the group (5 such bars); count = floor(15672/42) = 373; leftover 6 bars (< 21) dropped.
- Correction to round 2's gap note: the 5 source gaps are 3x 12h + 2x 8h (not 5x 12h). Affected days retain 4–5 bars, so all are kept (>= 3 bars). In fact NO day was dropped at all: every calendar day from 2019-09-23 to 2026-11-18 has >= 3 bars (first day 4 bars, last day 4 bars: 00:00/04:00/08:00/12:00).

## Method

- Engine: scripts/backtest-engine.js (backtestDirections) with ValidatedTrend.buildSignals entries — the same engine parity-checked against ValidatedTrend.backtest (smoke test, synthetic data).
- Control: bar-matched coin-flip, seeded (mulberry32/hashSeed from regime-strategy-lab.js), same entry bars, random direction, identical SL/TP, sizing and costs.
- Smoke tests (synthetic daily bars): uptrend and downtrend both produce trades with positive gross P&L; engine parity vs ValidatedTrend.backtest; causality by truncation (drift 0); cost accounting net = gross - 80bps x notional on every fill. All passed.
- Gate (OOS): edge > 2x noise band, p < 0.00417, P&L edge > 0, n >= 30. Weekly variants with n < 30 fail the gate regardless of win rate (stated in advance in the prereg).

## Pre-registered variants (fixed before any result was seen)
- H1 (daily): daily 10/30 + RSI + regime, SL 1.0x, TP 2x, hold 24 — {}
- H2 (daily): daily SL 1.5x, TP 2x, hold 48, regime on — {"stopAtrMult":1.5,"maxHoldBars":48}
- H3 (daily): daily SL 2.0x, TP 2x, hold 96, regime on — {"stopAtrMult":2,"maxHoldBars":96}
- W1 (weekly): weekly 10/30 + RSI + regime, SL 1.0x, TP 2x, hold 12 — {"maxHoldBars":12}
- W2 (weekly): weekly SL 1.5x, TP 2x, hold 24, regime on — {"stopAtrMult":1.5,"maxHoldBars":24}
- W3 (weekly): weekly SL 2.0x, TP 2x, hold 48, regime on — {"stopAtrMult":2,"maxHoldBars":48}

## Out-of-sample results

| Dataset | Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | PF | MaxDD | p | Pass | Global α |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| bitcoin daily | H1 | 12 | 16.7% | 16.7% | 0.0 | 28.9 | $-914.15 | $-1031.37 | 0.28 | 10.0% | 1.0000 | no | — |
| bitcoin daily | H2 | 12 | 25.0% | 50.0% | -25.0 | 28.9 | $-509.43 | +$390.57 | 0.52 | 6.4% | 0.2059 | no | — |
| bitcoin daily | H3 | 10 | 40.0% | 44.4% | -4.4 | 31.6 | +$70.55 | +$188.83 | 1.10 | 5.7% | 0.8447 | no | — |
| bitcoin weekly | W1 | 0 | 0.0% | 0.0% | 0.0 | Infinity | +$0.00 | +$0.00 | 0.00 | 0.0% | 1.0000 | no | — |
| bitcoin weekly | W2 | 0 | 0.0% | 0.0% | 0.0 | Infinity | +$0.00 | +$0.00 | 0.00 | 0.0% | 1.0000 | no | — |
| bitcoin weekly | W3 | 0 | 0.0% | 0.0% | 0.0 | Infinity | +$0.00 | +$0.00 | 0.00 | 0.0% | 1.0000 | no | — |
| ethereum daily | H1 | 16 | 37.5% | 50.0% | -12.5 | 25.0 | $-153.14 | +$446.86 | 0.87 | 5.1% | 0.4760 | no | — |
| ethereum daily | H2 | 16 | 37.5% | 56.3% | -18.8 | 25.0 | $-35.43 | +$864.57 | 0.97 | 4.2% | 0.2879 | no | — |
| ethereum daily | H3 | 16 | 37.5% | 42.9% | -5.4 | 25.0 | +$23.43 | +$240.79 | 1.02 | 3.9% | 0.7651 | no | — |
| ethereum weekly | W1 | 0 | 0.0% | 0.0% | 0.0 | Infinity | +$0.00 | +$0.00 | 0.00 | 0.0% | 1.0000 | no | — |
| ethereum weekly | W2 | 0 | 0.0% | 0.0% | 0.0 | Infinity | +$0.00 | +$0.00 | 0.00 | 0.0% | 1.0000 | no | — |
| ethereum weekly | W3 | 0 | 0.0% | 0.0% | 0.0 | Infinity | +$0.00 | +$0.00 | 0.00 | 0.0% | 1.0000 | no | — |

## In-sample results (transparency only — no selection was based on these)

| Dataset | Variant | n | Win rate | Control WR | Net P&L | Control P&L |
|---|---|---|---|---|---|---|
| bitcoin daily | H1 | 9 | 33.3% | 11.1% | $-192.50 | $-792.50 |
| bitcoin daily | H2 | 9 | 44.4% | 44.4% | +$289.73 | +$81.26 |
| bitcoin daily | H3 | 8 | 62.5% | 62.5% | +$689.12 | +$616.24 |
| bitcoin weekly | W1 | 0 | 0.0% | 0.0% | +$0.00 | +$0.00 |
| bitcoin weekly | W2 | 0 | 0.0% | 0.0% | +$0.00 | +$0.00 |
| bitcoin weekly | W3 | 0 | 0.0% | 0.0% | +$0.00 | +$0.00 |
| ethereum daily | H1 | 5 | 60.0% | 80.0% | +$304.40 | +$604.40 |
| ethereum daily | H2 | 5 | 60.0% | 20.0% | +$336.27 | $-263.73 |
| ethereum daily | H3 | 5 | 40.0% | 60.0% | +$52.20 | +$352.20 |
| ethereum weekly | W1 | 0 | 0.0% | 0.0% | +$0.00 | +$0.00 |
| ethereum weekly | W2 | 0 | 0.0% | 0.0% | +$0.00 | +$0.00 |
| ethereum weekly | W3 | 0 | 0.0% | 0.0% | +$0.00 | +$0.00 |

## Per-regime OOS breakdown

### bitcoin daily — H1

- BULL: n=9, WR 11.1%, net $-844.34 — fewer than 30 trades, do not trust
- BEAR: n=3, WR 33.3%, net $-69.81 — fewer than 30 trades, do not trust

### bitcoin daily — H2

- BULL: n=9, WR 22.2%, net $-462.89 — fewer than 30 trades, do not trust
- BEAR: n=3, WR 33.3%, net $-46.54 — fewer than 30 trades, do not trust

### bitcoin daily — H3

- BULL: n=7, WR 42.9%, net +$105.45 — fewer than 30 trades, do not trust
- BEAR: n=3, WR 33.3%, net $-34.91 — fewer than 30 trades, do not trust

### bitcoin weekly — W1

- (no trades)

### bitcoin weekly — W2

- (no trades)

### bitcoin weekly — W3

- (no trades)

### ethereum daily — H1

- BEAR: n=5, WR 40.0%, net $-5.41 — fewer than 30 trades, do not trust
- BULL: n=11, WR 36.4%, net $-147.72 — fewer than 30 trades, do not trust

### ethereum daily — H2

- BEAR: n=5, WR 40.0%, net +$29.72 — fewer than 30 trades, do not trust
- BULL: n=11, WR 36.4%, net $-65.15 — fewer than 30 trades, do not trust

### ethereum daily — H3

- BEAR: n=5, WR 40.0%, net +$47.29 — fewer than 30 trades, do not trust
- BULL: n=11, WR 36.4%, net $-23.86 — fewer than 30 trades, do not trust

### ethereum weekly — W1

- (no trades)

### ethereum weekly — W2

- (no trades)

### ethereum weekly — W3

- (no trades)

## Verdict

NO VARIANT PASSED THE GATE. Do not tune parameters until something passes.

What this means: longer horizons did not rescue the directional trend edge. Daily variants reached only n = 10–16 OOS (below the 30-trade minimum) and did not beat the coin-flip control by more than the noise band with p < 0.00417; weekly variants were additionally sample-starved (n < 30 OOS), exactly as the prereg warned. The binding constraint remains the edge itself, not the horizon or the sample size on daily bars.

Why the weekly variants produced ZERO trades (diagnostic, not a variant — no re-parameterisation was run): the preregistered regime gate uses ValidatedTrend's HIGH_VOL rule (ATR% > 5), calibrated on 4h bars. On weekly bars the median ATR% is 11% (BTC) / 14.7% (ETH), so 354 of 373 weekly bars are labelled HIGH_VOL and the gate blocks every signal — 0 signals with the regime filter on, vs only 11 crossover signals in 7 years even with the filter off. The weekly test as preregistered is therefore uninformative about weekly trend itself: the filter, not the signal, produced the zero. That is a finding about the preregistered parameterisation, not a licence to re-run it unfiltered — any unfiltered weekly test would need its own pre-registration.

Why daily n is so small: only 22 (BTC) / 21 (ETH) regime-gated signals in 7 years, and one-position-at-a-time with holds of up to 96 days means a single trade can occupy a quarter — so OOS yields just 10–16 trades per variant.
