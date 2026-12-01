# Round 3 — every honest lever tried: RESULT: NO EDGE FOUND

Run: 2026-11-19. Goal: "Trade Arena makes profitable trades"
(goal_1a50324386cb). Pre-registration: ROUND3_PREREG.md — written BEFORE
any result was seen; no variant was added, removed, or re-parameterised.
Family: 32 tests (31 backtests + 1 arbitrage paper test). Global
family-wise alpha 0.05/32 = 0.00156.

## Bottom line
**0 of 32 tests passed. No real edge was found anywhere.**
Every lever was tried honestly — funding carry, cheap execution, longer
horizons, a new breakout family, corrected crypto arbitrage — and every
one failed the gate (out-of-sample, coin-flip control, Bonferroni
correction, n >= 30). The two feasibility studies (sports arbitrage,
copy trading, whale signals) also fail as avenues for Trade Arena. No
strategy module was implemented: there is nothing honest to implement.

## Lever 1 — Funding-rate carry: 0/4 (alpha 0.0125)
Full results: FUNDING_CARRY_RESULTS.md. Data: 7,488 funding rates per
symbol, Binance Vision 2020-01 → 2026-10, 0 gaps; price from cached 4h
klines. Costs 20bps round trip (80bps sensitivity also reported).

| Variant | n | Win rate | Control | Edge | Noise | Net P&L | Control P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| F1 BTC thr=0 | 535 | 40.2% | 40.2% | 0.0pp | 4.3 | -$18,405 | -$27,204 | 1.0000 | no |
| F2 BTC thr=0.0001 | 60 | 50.0% | 38.3% | 11.7pp | 12.9 | -$1,846 | -$3,653 | 0.1982 | no |
| F3 ETH thr=0 | 597 | 49.9% | 45.2% | 4.7pp | 4.1 | -$15,671 | -$19,516 | 0.1047 | no |
| F4 ETH thr=0.0001 | 66 | 47.0% | 47.0% | 0.0pp | 12.3 | -$670 | +$764 | 1.0000 | no |

The funding itself is real (every variant earned +$719 to +$2,600 funding
OOS) but it pays ~0.01%/8h while positions last ~2 days on average, and
the price leg eats it (F1/F3 price P&L -$10,257/-$6,331 — short into a
rising market). At thr=0, costs alone (-$10,700/-$11,940) exceed funding
earned. At 80bps all four are still net-negative. Independent Python
re-implementation reproduced every result cell exactly.

## Lever 2 — Cheap execution (20bps): 0/13 (alpha 0.00385)
Full results: ROUND3_CHEAP_DONCHIAN_RESULTS.md. Identical re-run of
round 2's 13 variants, only the cost changed (20bps directional, 40bps
spread). Cross-check: ETH D3 at 80bps through the shared engine
reproduces round 2 exactly (n=93, WR 43.0%, net +$45.35, p=0.4708).

| Dataset | Variant | n | Win rate | Control | Edge | Noise | Net P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| BTC | D1 | 105 | 31.4% | 33.7% | -2.2pp | 9.8 | -$2,474 | 0.7314 | no |
| BTC | D2 | 102 | 40.2% | 38.4% | 1.8pp | 9.9 | +$314 | 0.7926 | no |
| BTC | D3 | 89 | 42.7% | 34.1% | 8.6pp | 10.6 | +$1,329 | 0.2338 | no |
| BTC | D4 | 206 | 34.5% | 36.5% | -2.0pp | 7.0 | -$2,302 | 0.6717 | no |
| BTC | D5 | 307 | 34.9% | 34.0% | 0.9pp | 5.7 | -$3,808 | 0.8231 | no |
| BTC | D6 | 239 | 37.2% | 39.3% | -2.0pp | 6.5 | -$765 | 0.6505 | no |
| ETH | D1 | 108 | 35.2% | 32.7% | 2.5pp | 9.6 | -$667 | 0.7016 | no |
| ETH | D2 | 101 | 33.7% | 36.8% | -3.2pp | 10.0 | -$910 | 0.6415 | no |
| ETH | D3 | 93 | 43.0% | 37.8% | 5.2pp | 10.4 | +$1,849 | 0.4708 | no |
| ETH | D4 | 208 | 33.7% | 30.9% | 2.8pp | 6.9 | -$1,872 | 0.5555 | no |
| ETH | D5 | 298 | 31.9% | 30.1% | 1.7pp | 5.8 | -$5,367 | 0.6512 | no |
| ETH | D6 | 225 | 33.3% | 32.4% | 0.9pp | 6.7 | -$2,253 | 0.8361 | no |
| Spread | S1 | 150 | 30.0% | 33.8% | -3.8pp | 8.2 | -$4,735 | 0.4869 | no |

Cheaper execution helped P&L (ETH D3 +$45 → +$1,849) but did not create
an edge: the closest, BTC D3, has an 8.6pp edge against 10.6pp of noise,
p=0.23. The signal direction is the problem, not the cost.

## Lever 3 — Longer horizons: 0/12 (alpha 0.00417)
Full results: ROUND3_LONGER_HORIZONS_RESULTS.md. Daily bars (2,614,
resampled from cached 4h) and weekly bars (373).

| Test | n | Win rate | Control | Edge | Noise | Net P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|
| BTC H1 (daily) | 12 | 16.7% | 16.7% | 0.0pp | 28.9 | -$914 | 1.0000 | no |
| BTC H2 (daily) | 12 | 25.0% | 50.0% | -25.0pp | 28.9 | -$509 | 0.2059 | no |
| BTC H3 (daily) | 10 | 40.0% | 44.4% | -4.4pp | 31.6 | +$71 | 0.8447 | no |
| BTC W1–W3 (weekly) | 0 | — | — | — | ∞ | $0 | 1.0000 | no |
| ETH H1 (daily) | 16 | 37.5% | 50.0% | -12.5pp | 25.0 | -$153 | 0.4760 | no |
| ETH H2 (daily) | 16 | 37.5% | 56.3% | -18.8pp | 25.0 | -$35 | 0.2879 | no |
| ETH H3 (daily) | 16 | 37.5% | 42.9% | -5.4pp | 25.0 | +$23 | 0.7651 | no |
| ETH W1–W3 (weekly) | 0 | — | — | — | ∞ | $0 | 1.0000 | no |

Diagnostic (not a re-run): weekly produced ZERO trades because the
regime gate labels a bar HIGH_VOL when ATR% > 5 — calibrated on 4h bars —
while weekly ATR% runs 11% (BTC) / 14.7% (ETH), so 354 of 373 weekly bars
are HIGH_VOL and the gate blocks every signal (only 11 crossovers in 7
years even with the filter off). The weekly test as pre-registered is
therefore uninformative about weekly trend itself — the filter, not the
signal, produced the zero. Testing weekly trend honestly needs a
recalibrated regime filter and its own pre-registration. Daily variants
also fail the n >= 30 leg (10–16 OOS trades).

## Lever 4 — Donchian breakout: 0/2 (alpha 0.025)
Full results: ROUND3_CHEAP_DONCHIAN_RESULTS.md.

| Dataset | Variant | n | Win rate | Control | Edge | Noise | Net P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| BTC | B1 | 309 | 35.9% | 35.5% | 0.4pp | 5.7 | -$11,828 | 0.9094 | no |
| ETH | B2 | 319 | 32.6% | 32.8% | -0.2pp | 5.6 | -$11,692 | 0.9571 | no |

Essentially a coin flip (edges +0.4pp / -0.2pp), heavily loss-making in
absolute terms (PF 0.58–0.59) — frequent false breakouts hitting the
1.5x ATR stop.

## Lever 5 — Crypto arbitrage paper test: GATE FAILS
Full results: ARBITRAGE_RESULTS.md; design: ARB_PREREG.md (written
before any profitability was computed). Uniswap V3 on Base, triangles
USDC→WETH→cbBTC→USDC and reverse, QuoterV2 exact-input quotes, $1,000
flash-loan notional, Aave flash fee 0.05%, gas from live baseFee,
per-leg health gate (implied price within 2% of Binance US reference).
Window: 7 complete UTC days 2026-11-12 → 2026-11-18, every 6h = 56 round
trips. Scanned 56, net-profitable 0, best net -$1.01, median -$1.88.
Nets cluster on the cost floor (3x 0.05% pool fees $1.50 + $0.50 flash +
~$0.005 gas ≈ -$2.01); mispricing contributed only ±~$0.50 noise.
Sensitivities $100/$10,000: 0 profitable at any size. The market, not
the code, is the binding constraint. (The current ArbitrageEngine.js
remains broken as audited — one-way quotes, threshold below its own gas
estimate, quote size ≠ execution size — but fixing it would not create
profitable round trips on this evidence.)

## Feasibility studies (no backtest — verdicts)
- **Sports arbitrage** (SPORTS_ARBITRAGE_FEASIBILITY.md): real but hard.
  Typical margins 1–3%; opportunities last seconds; scanners cost
  ~$30–$100/mo (RebelBetting ~$99/mo, BetBurger €79.99/mo prematch);
  odds APIs have usable free tiers (The Odds API 500 credits/mo,
  OddsPapi 250 req/mo). Australian books limit arbers within weeks
  (BlueBet 40–80 bets, mid-tier 100–300, TAB 500+); Betfair Exchange
  does not limit winners (6.5% commission) and is the anchor. Federal
  ban on internet in-play betting means all AU arbs must be pre-match.
  Not for Trade Arena — different product, different skill set,
  gambling. First step if pursued separately: Betfair account + 2 weeks
  of paper-scanning on a free odds tier before depositing anything.
- **Copy trading** (COPY_TRADING_FEASIBILITY.md): leaderboards are
  survivorship-biased by construction (80–90% of retail leveraged
  traders blow up within 12 months; leaders can close losing portfolios
  and reopen new ones; apparent persistence is manufactured by
  truncation — Brown et al. 1992). Measured follower gap: in a 90-day
  study of 100,236 crypto copy outcomes, only 48.48% of followers were
  profitable while 97.04% of leaders were. Fees (10–30% profit share),
  slippage, and latency eat the edge. Not a shortcut to an edge, and not
  a product feature to build (would need followers' exchange API keys).
- **Whale signals** (WHALE_SIGNALS_FEASIBILITY.md): most flagged moves
  are custody/routing; exchange inflows are preparation, not selling;
  Chainalysis found whale exchange inflows have no statistically
  significant direct price effect; the alert is public and instant, so
  any edge is gone in seconds. Not a usable standalone signal. A small
  free test is sketched (alert timestamps vs random-time control) but is
  expected to fail.

## Not investigated (per instruction)
- **Congress-trade signals:** US stocks with 30–45 day disclosure
  delays — stale by the time they are public, and not crypto, so not a
  Trade Arena strategy.
- **Trading-agent CLIs** (e.g. MetaMask agent tooling): execution
  plumbing, not a strategy — they run whatever logic you give them, so
  they add no edge by themselves, and any agent holding wallet keys is
  a security risk that would need the kill-switch and caps.

## What this means, honestly
Three rounds, 7 years of data, 45+ pre-registered backtests plus a
live-quote arbitrage test: directional crypto signals (trend, breakout),
funding carry, spread mean-reversion, and triangular arbitrage all fail
to beat a coin flip after costs. The binding constraint is the edge
itself, not data, not costs, not horizon. The strategies tested lose
money in absolute terms almost everywhere — the typical outcome is a
slow bleed to costs, not a near-miss.

## Ranked next steps
1. **Stop searching for a directional crypto edge with indicators.**
   Three rounds say the family does not work at any tested cost,
   horizon, or signal shape. Further indicator variants are expected to
   fail the same way.
2. **Recalibrate and test weekly trend properly** — the one lever whose
   test was uninformative rather than negative. Recalibrate the regime
   filter for weekly ATR (or drop the HIGH_VOL gate for weekly bars),
   pre-register it as its own round, and run it. Expect a small n; treat
   it as a final check, not a new hope.
3. **Reconsider what Trade Arena sells.** The app's honest value is not
   a profitable bot — it is the arena/duel product (entry fees, rake,
   subscriptions) and the research tooling (the lab, the Crucible).
   Earning from customers was ruled out of the goal by Dan, so this
   needs an explicit conversation: either the goal changes, or the
   product needs a fundamentally different edge source (e.g. market
   making with rebates — untested, needs exchange fee data — or a
   strategy family not yet tried, each pre-registered and gated the
   same way).
4. **Do not risk real money on any tested strategy.** Nothing passed;
   the worker stays off; the app stays demo-only until a strategy
   passes the gate AND paper-trades profitably for 14 days.
5. **Fix the app safety issues before any live money regardless**
   (audit 5/10: unauthenticated endpoints, fake balances, JSON-file DB,
   worker exit-unit bug). They are independent of the edge question.

## Hygiene
- `node tests.js`: 0 failures (verified by the coordinator after all
  children completed).
- No money-moving code touched (server.js, OnchainExecutionEngine,
  kill-switch, worker, ArbitrageEngine.js — git diff empty on those);
  no .env changes; no keys; no accounts created; no live trades; no git
  push. `data/trade_arena.json` and `users.json` show as modified —
  runtime state from test runs, never commit per repo convention.
- Files: ROUND3_PREREG.md, ROUND3_RESULTS.md (this file),
  FUNDING_CARRY_RESULTS.md, ROUND3_CHEAP_DONCHIAN_RESULTS.md,
  ROUND3_LONGER_HORIZONS_RESULTS.md, ARBITRAGE_RESULTS.md,
  ARB_PREREG.md, arb-paper-test-results.json,
  SPORTS_ARBITRAGE_FEASIBILITY.md, COPY_TRADING_FEASIBILITY.md,
  WHALE_SIGNALS_FEASIBILITY.md, scripts/backtest-engine.js,
  scripts/validate-funding-carry.js,
  scripts/validate-round3-cheap-donchian.js,
  scripts/validate-longer-horizons.js, scripts/arb-paper-test.js,
  data/market-data/ (funding zips + resampled daily/weekly bars).
