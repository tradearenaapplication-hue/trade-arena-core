# Round 7 — C1/C2 at 20bps, Coinbase premium, weekend seasonality

Run: 2026-11-19T06:09:05.966Z  |  Capital: $10000  |  Bonferroni alpha: 0.00714 (7 tests)  |  Min trades: 30
Costs: 20bps = documented Binance VIP-0 spot fee (0.10% maker/taker per side, binance.com/en/fee/schedule, Nov 2026); 80bps = rounds 2–6 conservative all-in estimate. Spread/slippage NOT modelled at either level.
Pre-registration: ROUND7_PREREG.md (written before any round-7 backtest and before the Coinbase data was fetched).

## Data

- Source: Binance US public klines (api.binance.us, no key), 4h bars; Coinbase public 1h candles (api.exchange.coinbase.com, no key).
- BTC/ETH: 15,672 bars each, 2019-09-23 → 2026-11-18; split at bar 7836 (2023-04-22).
- Coinbase BTC-USD 1h: 62696 candles, 2019-09-23 → 2026-11-18, gaps: 7, bad: 0.
- Deribit options skew NOT tested: public API is reachable but has no usable historical skew series. Binance global futures positioning NOT tested: geo-blocked from this VM (confirmed again this round).
- Reproduction check: C1@80 and C2@80 reproduce the round-6 numbers exactly (C1 OOS 36 trades +$259.51; C2 OOS 42 trades -$507.18) — engine did not drift.

## Out-of-sample results

| Variant | Cost | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|---|
| C1-BTC@20 | 20bps | 36 | 44.4% | 40.0% | 4.4 | 16.7 | +$996.69 | $-576.80 | 0.6952 | no |
| C1-BTC@80 | 80bps | 36 | 36.1% | 42.1% | -6.0 | 16.7 | +$259.51 | $-619.80 | 0.5975 | no |
| C2-ETH@20 | 20bps | 42 | 35.7% | 47.6% | -11.9 | 15.4 | +$158.74 | +$12.72 | 0.2685 | no |
| C2-ETH@80 | 80bps | 42 | 35.7% | 34.9% | 0.8 | 15.4 | $-507.18 | $-1596.10 | 0.9361 | no |
| D1 | 80bps | 202 | 36.1% | 34.0% | 2.2 | 7.0 | $-4651.83 | $-5781.02 | 0.6478 | no |
| E1 | 80bps | 186 | 39.8% | 41.4% | -1.6 | 7.3 | $-13045.42 | $-6452.63 | 0.7514 | no |
| E2 | 80bps | 186 | 45.7% | 41.4% | 4.3 | 7.3 | $-14128.23 | $-12188.68 | 0.4028 | no |

## In-sample results (transparency only — no selection was based on these)

| Variant | n | Win rate | Control WR | Net P&L | Control P&L |
|---|---|---|---|---|---|
| C1-BTC@20 | 36 | 50.0% | 48.6% | +$1777.10 | +$1127.53 |
| C1-BTC@80 | 36 | 47.2% | 43.6% | +$1190.79 | +$625.74 |
| C2-ETH@20 | 40 | 52.5% | 46.5% | +$921.02 | $-198.17 |
| C2-ETH@80 | 40 | 52.5% | 39.6% | +$468.67 | $-1092.02 |
| D1 | 168 | 41.7% | 36.2% | $-446.64 | $-3751.51 |
| E1 | 186 | 40.3% | 40.9% | $-13708.19 | $-12669.18 |
| E2 | 186 | 43.0% | 44.6% | $-5622.19 | $-13863.23 |

## Verdict

NO VARIANT PASSED THE GATE. Do not tune parameters until something passes.

What this round establishes:
- The closest round-6 miss does not clear the gate even at documented 20bps execution (see the C1@20 row above).
- The Coinbase premium does not lead BTC price direction at the pre-registered |z|>=2 continuation rule.
- The weekend seasonality rule does not beat random 13-bar long windows after 80bps costs.

What is worth a round 8 (only if Dan wants to keep hunting):
1. Re-test the Dex Gate 1 strategy honestly in this lab. Tactyl's chat holds a 15 Sept 2026 Gate 1 report (Jules package): 142 trades, 12 Aug–11 Sept 2026, +A$118.56 on A$456 (~+26%), profit factor 1.94, max drawdown 1.15%, 69% oversold-buying signals — but Tactyl itself says it does not prove the edge (one-month bullish window only, long-biased, bear/chop Crucible test outstanding). FIRST recover the exact strategy rules from the repo/Jules docs; if the rules cannot be recovered exactly, it cannot be honestly re-tested. Then run it through this lab gate on the full 7-year history including bear/chop windows. (The ~65% win rate shown on the Tactyl page is NOT a measured result — it comes from a demo brief telling Jules to script the first trade as a win for dopamine; ignore it.)
2. Dip-buying mean-reversion with a volatility filter (buy sharp sell-offs only when realised vol is falling) — the one mean-reversion shape not yet tested, and the shape the best public 'AI' vaults appear to run. Pre-register it the same way; expect it to fail like the others.
3. A genuinely different data source that was NOT reachable this round: Deribit options skew needs a historical series (only current chains are public), and Binance futures positioning is geo-blocked — either needs a new access route before it can be tested honestly.
4. Otherwise, stop hunting: seven rounds and 80+ gated tests with 0 passes is strong evidence the app's own directional/relative trading is not where the money is. The honest pivot is the app earning another way (fees, subscriptions, duels) while any trading stays paper-only.
