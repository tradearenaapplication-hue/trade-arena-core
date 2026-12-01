# Round 3 — Lever 2 (cheap execution) + Lever 4 (Donchian breakout) results

Run: 2026-11-19T03:31:49.822Z  |  Capital: $10000  |  Risk: 1% per trade
Lever 2: 13 tests, alpha = 0.05/13 = 0.00385, costs 20bps round trip (directional), 40bps (spread).
Lever 4: 2 tests, alpha = 0.05/2 = 0.02500, costs 80bps round trip.
Global family-wise alpha (sensitivity, 32 round-3 tests): 0.05/32 = 0.00156.  |  Min trades: 30

## Method

- Pre-registration: ROUND3_PREREG.md (written before any result was seen). No variant added, removed, or re-parameterised. No tuning.
- Data: Binance US public klines (api.binance.us, no key), 4h bars, cached at data/market-data/binance-us_BTCUSDT_4h.json and binance-us_ETHUSDT_4h.json.
- bitcoin 4h: 15672 bars, 2019-09-23 -> 2026-11-18.
- ethereum 4h: 15672 bars, 2019-09-23 -> 2026-11-18.
- Verified: 5 gaps of 12h each (exchange-wide, identical in both symbols), 0 BTC/ETH timestamp mismatches.
- Split: chronological 50/50 at bar 7836 (2023-04-22). IS 2019-09 -> 2023-04-22, OOS 2023-04-22 -> 2026-11. Same split as round 2.
- Engine: scripts/backtest-engine.js `backtestDirections` for BOTH strategy and control in both levers (ValidatedTrend.backtest hardcodes 80bps, so it was not used for the strategy side here). Engine parity vs the module was verified on synthetic data (identical trades/net).
- Control: bar-matched coin-flip, same entry bars, random direction, identical SL/TP, sizing and costs, seeded exactly as in round 2 (mulberry32/hashSeed, one draw per signal bar in range order).
- Gate (OOS): edge > 2x noise band, p < per-lever alpha, P&L edge > 0, n >= 30.
- Lever 2 variants are verbatim round-2 variants D1-D6 x BTC/ETH + S1 spread; only the cost changed (80bps -> 20bps directional, 160bps -> 40bps spread).
- Lever 4 signals: 20-bar Donchian channel on high/low excluding the current bar; LONG on close above the 20-bar high, SHORT on close below the 20-bar low; entry at next bar close; SL 1.5x ATR(14), TP 2x stop, max hold 48 bars, no regime filter, 1% risk, 80bps, one position at a time.
- Smoke tests passed: Donchian uptrend produces long breakouts, downtrend produces short breakouts, Donchian backtest trades on synthetic uptrend, Donchian channel + signals are truncation-causal (drift 0), engine parity vs module, 20bps cost accounting on every fill.

## Lever 2 — Out-of-sample results (20bps directional, 40bps spread)

| Dataset | Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | P&L edge | PF | MaxDD | p | Pass | Survives global alpha |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| bitcoin 4h | D1 | 105 | 31.4% | 33.7% | -2.2 | 9.8 | $-2474.30 | $-1444.01 | $-1030.29 | 0.69 | 28.8% | 0.7314 | no | n/a |
| bitcoin 4h | D2 | 102 | 40.2% | 38.4% | 1.8 | 9.9 | +$313.50 | $-86.76 | +$400.26 | 1.05 | 11.4% | 0.7926 | no | n/a |
| bitcoin 4h | D3 | 89 | 42.7% | 34.1% | 8.6 | 10.6 | +$1328.96 | $-950.44 | +$2279.40 | 1.24 | 12.6% | 0.2338 | no | n/a |
| bitcoin 4h | D4 | 206 | 34.5% | 36.5% | -2.0 | 7.0 | $-2302.24 | $-1098.26 | $-1203.98 | 0.85 | 34.9% | 0.6717 | no | n/a |
| bitcoin 4h | D5 | 307 | 34.9% | 34.0% | 0.9 | 5.7 | $-3807.86 | $-5452.69 | +$1644.83 | 0.83 | 44.9% | 0.8231 | no | n/a |
| bitcoin 4h | D6 | 239 | 37.2% | 39.3% | -2.0 | 6.5 | $-765.47 | +$646.54 | $-1412.00 | 0.95 | 21.1% | 0.6505 | no | n/a |
| ethereum 4h | D1 | 108 | 35.2% | 32.7% | 2.5 | 9.6 | $-666.93 | $-1418.81 | +$751.88 | 0.91 | 16.7% | 0.7016 | no | n/a |
| ethereum 4h | D2 | 101 | 33.7% | 36.8% | -3.2 | 10.0 | $-910.47 | +$61.36 | $-971.83 | 0.87 | 17.1% | 0.6415 | no | n/a |
| ethereum 4h | D3 | 93 | 43.0% | 37.8% | 5.2 | 10.4 | +$1849.16 | +$624.17 | +$1224.98 | 1.33 | 6.6% | 0.4708 | no | n/a |
| ethereum 4h | D4 | 208 | 33.7% | 30.9% | 2.8 | 6.9 | $-1871.50 | $-3693.31 | +$1821.82 | 0.87 | 23.8% | 0.5555 | no | n/a |
| ethereum 4h | D5 | 298 | 31.9% | 30.1% | 1.7 | 5.8 | $-5367.29 | $-6386.75 | +$1019.46 | 0.76 | 66.1% | 0.6512 | no | n/a |
| ethereum 4h | D6 | 225 | 33.3% | 32.4% | 0.9 | 6.7 | $-2253.17 | $-3117.95 | +$864.78 | 0.86 | 27.7% | 0.8361 | no | n/a |
| BTC/ETH spread 4h | S1 | 150 | 30.0% | 33.8% | -3.8 | 8.2 | $-4734.59 | $-4487.15 | $-247.45 | 0.53 | 52.9% | 0.4869 | no | n/a |

## Lever 4 — Out-of-sample results (80bps)

| Dataset | Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | P&L edge | PF | MaxDD | p | Pass | Survives global alpha |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| bitcoin 4h | B1 | 309 | 35.9% | 35.5% | 0.4 | 5.7 | $-11827.67 | $-11999.74 | +$172.07 | 0.58 | 123.6% | 0.9094 | no | n/a |
| ethereum 4h | B2 | 319 | 32.6% | 32.8% | -0.2 | 5.6 | $-11692.29 | $-11576.14 | $-116.15 | 0.59 | 121.6% | 0.9571 | no | n/a |

## In-sample results (transparency only — no selection was based on these)

| Lever | Dataset | Variant | n | Win rate | Control WR | Net P&L | Control P&L |
|---|---|---|---|---|---|---|---|
| 2 | bitcoin 4h | D1 | 106 | 37.7% | 29.5% | $-215.23 | $-2991.70 |
| 2 | bitcoin 4h | D2 | 100 | 40.0% | 43.9% | +$1028.03 | +$1586.12 |
| 2 | bitcoin 4h | D3 | 86 | 34.9% | 38.0% | $-164.41 | +$622.47 |
| 2 | bitcoin 4h | D4 | 199 | 36.7% | 30.4% | +$400.47 | $-4218.81 |
| 2 | bitcoin 4h | D5 | 312 | 36.2% | 29.5% | $-1640.41 | $-7464.38 |
| 2 | bitcoin 4h | D6 | 236 | 33.9% | 31.7% | $-1789.16 | $-3637.31 |
| 2 | ethereum 4h | D1 | 116 | 37.1% | 26.5% | +$310.35 | $-3487.41 |
| 2 | ethereum 4h | D2 | 114 | 39.5% | 32.7% | +$1544.53 | $-709.50 |
| 2 | ethereum 4h | D3 | 96 | 35.4% | 33.7% | +$173.49 | $-284.32 |
| 2 | ethereum 4h | D4 | 211 | 31.8% | 32.5% | $-2719.00 | $-2136.77 |
| 2 | ethereum 4h | D5 | 319 | 35.1% | 35.0% | $-2181.53 | $-1682.30 |
| 2 | ethereum 4h | D6 | 225 | 34.2% | 35.3% | $-1893.21 | $-763.98 |
| 2 | BTC/ETH spread 4h | S1 | 143 | 34.3% | 37.4% | $-4090.87 | $-3311.24 |
| 4 | bitcoin 4h | B1 | 289 | 37.0% | 30.2% | $-5672.77 | $-12286.35 |
| 4 | ethereum 4h | B2 | 309 | 36.9% | 34.3% | $-4411.83 | $-6749.38 |

## Per-variant verdicts

- Lever 2 bitcoin 4h D1 (baseline 10/30 + RSI + regime, SL 1.0x, TP 2x, hold 24): no edge — edge -2.2pp not > noise 9.8pp; P&L edge $-1030.29 not > 0; p=0.7314 not < alpha 0.00385.
- Lever 2 bitcoin 4h D2 (wider + longer: SL 1.5x, TP 2x, hold 48, regime on): no edge — edge 1.8pp not > noise 9.9pp; p=0.7926 not < alpha 0.00385.
- Lever 2 bitcoin 4h D3 (widest + longest: SL 2.0x, TP 2x, hold 96, regime on): no edge — edge 8.6pp not > noise 10.6pp; p=0.2338 not < alpha 0.00385.
- Lever 2 bitcoin 4h D4 (wider, no regime: SL 1.5x, TP 2x, hold 48): no edge — edge -2.0pp not > noise 7.0pp; P&L edge $-1203.98 not > 0; p=0.6717 not < alpha 0.00385.
- Lever 2 bitcoin 4h D5 (less selective: 5/20, no regime, SL 1.0x, TP 2x, hold 24): no edge — edge 0.9pp not > noise 5.7pp; p=0.8231 not < alpha 0.00385.
- Lever 2 bitcoin 4h D6 (less selective + wider: 5/20, no regime, SL 1.5x, TP 2x, hold 48): no edge — edge -2.0pp not > noise 6.5pp; P&L edge $-1412.00 not > 0; p=0.6505 not < alpha 0.00385.
- Lever 2 ethereum 4h D1 (baseline 10/30 + RSI + regime, SL 1.0x, TP 2x, hold 24): no edge — edge 2.5pp not > noise 9.6pp; p=0.7016 not < alpha 0.00385.
- Lever 2 ethereum 4h D2 (wider + longer: SL 1.5x, TP 2x, hold 48, regime on): no edge — edge -3.2pp not > noise 10.0pp; P&L edge $-971.83 not > 0; p=0.6415 not < alpha 0.00385.
- Lever 2 ethereum 4h D3 (widest + longest: SL 2.0x, TP 2x, hold 96, regime on): no edge — edge 5.2pp not > noise 10.4pp; p=0.4708 not < alpha 0.00385.
- Lever 2 ethereum 4h D4 (wider, no regime: SL 1.5x, TP 2x, hold 48): no edge — edge 2.8pp not > noise 6.9pp; p=0.5555 not < alpha 0.00385.
- Lever 2 ethereum 4h D5 (less selective: 5/20, no regime, SL 1.0x, TP 2x, hold 24): no edge — edge 1.7pp not > noise 5.8pp; p=0.6512 not < alpha 0.00385.
- Lever 2 ethereum 4h D6 (less selective + wider: 5/20, no regime, SL 1.5x, TP 2x, hold 48): no edge — edge 0.9pp not > noise 6.7pp; p=0.8361 not < alpha 0.00385.
- Lever 2 BTC/ETH spread 4h S1 (BTC/ETH ratio trend: 10/30, no regime, SL 1.5x, TP 2x, hold 48, 40bps): no edge — edge -3.8pp not > noise 8.2pp; P&L edge $-247.45 not > 0; p=0.4869 not < alpha 0.00385.
- Lever 4 bitcoin 4h B1 (Donchian 20-bar breakout, SL 1.5x ATR(14), TP 2x, hold 48, no regime, 80bps): no edge — edge 0.4pp not > noise 5.7pp; p=0.9094 not < alpha 0.02500.
- Lever 4 ethereum 4h B2 (Donchian 20-bar breakout, SL 1.5x ATR(14), TP 2x, hold 48, no regime, 80bps): no edge — edge -0.2pp not > noise 5.6pp; P&L edge $-116.15 not > 0; p=0.9571 not < alpha 0.02500.

## Per-regime OOS breakdown

### Lever 2 — bitcoin 4h — D1

- BULL: n=55, WR 36.4%, net $-676.05
- BEAR: n=50, WR 26.0%, net $-1798.25

### Lever 2 — bitcoin 4h — D2

- BULL: n=54, WR 44.4%, net +$845.76
- BEAR: n=48, WR 35.4%, net $-532.25

### Lever 2 — bitcoin 4h — D3

- BULL: n=49, WR 42.9%, net +$690.08
- BEAR: n=40, WR 42.5%, net +$638.89

### Lever 2 — bitcoin 4h — D4

- BULL: n=46, WR 41.3%, net +$251.89
- CHOP: n=122, WR 32.0%, net $-1966.80
- BEAR: n=38, WR 34.2%, net $-587.33

### Lever 2 — bitcoin 4h — D5

- BULL: n=38, WR 31.6%, net $-754.41
- CHOP: n=227, WR 33.9%, net $-3623.26
- BEAR: n=42, WR 42.9%, net +$569.80

### Lever 2 — bitcoin 4h — D6

- BULL: n=31, WR 45.2%, net +$716.11
- CHOP: n=173, WR 33.5%, net $-2528.10
- BEAR: n=35, WR 48.6%, net +$1046.52

### Lever 2 — ethereum 4h — D1

- BULL: n=55, WR 23.6%, net $-2346.23
- BEAR: n=53, WR 47.2%, net +$1679.30

### Lever 2 — ethereum 4h — D2

- BULL: n=51, WR 21.6%, net $-2372.66
- BEAR: n=50, WR 46.0%, net +$1462.19

### Lever 2 — ethereum 4h — D3

- BULL: n=46, WR 30.4%, net $-829.17
- BEAR: n=47, WR 55.3%, net +$2678.32

### Lever 2 — ethereum 4h — D4

- BULL: n=44, WR 25.0%, net $-1607.15
- CHOP: n=121, WR 33.1%, net $-1325.32
- BEAR: n=43, WR 44.2%, net +$1060.97

### Lever 2 — ethereum 4h — D5

- CHOP: n=222, WR 30.2%, net $-5279.58
- BEAR: n=39, WR 43.6%, net +$819.81
- BULL: n=37, WR 29.7%, net $-907.52

### Lever 2 — ethereum 4h — D6

- CHOP: n=163, WR 32.5%, net $-2089.89
- BEAR: n=33, WR 45.5%, net +$859.58
- BULL: n=29, WR 24.1%, net $-1022.87 — fewer than 30 trades, do not trust

### Lever 2 — BTC/ETH spread 4h — S1

- CHOP: n=80, WR 26.3%, net $-3243.15
- BULL: n=30, WR 46.7%, net +$112.60
- BEAR: n=34, WR 26.5%, net $-1276.40
- HIGH_VOL: n=6, WR 16.7%, net $-327.64 — fewer than 30 trades, do not trust

### Lever 4 — bitcoin 4h — B1

- BULL: n=152, WR 36.2%, net $-5946.63
- CHOP: n=27, WR 29.6%, net $-1443.45 — fewer than 30 trades, do not trust
- BEAR: n=130, WR 36.9%, net $-4437.59

### Lever 4 — ethereum 4h — B2

- BULL: n=157, WR 30.6%, net $-7034.61
- BEAR: n=132, WR 40.2%, net $-1546.46
- CHOP: n=29, WR 10.3%, net $-3000.72 — fewer than 30 trades, do not trust
- HIGH_VOL: n=1, WR 0.0%, net $-110.50 — fewer than 30 trades, do not trust

## Verdict

NO VARIANT PASSED THE GATE (Levers 2 and 4). Do not tune parameters until something passes.

Cheaper execution (20bps vs 80bps) did not rescue the round-2 trend variants, and the Donchian breakout family did not beat its coin-flip control either, on the same 7-year out-of-sample window.
