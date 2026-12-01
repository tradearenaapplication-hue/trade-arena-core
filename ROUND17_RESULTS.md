# Round 17 — Cross-DEX same-pair arbitrage: results

Date run: 2026-11-19 (run at ~15:54 UTC; latest block 59,566,545).
Design pre-registered in `ROUND17_PREREG.md` BEFORE this run.
Raw per-sample data: `crossdex-arb-test-results.json`. Test script:
`scripts/crossdex-arb-test.js` (read-only: `eth_call` quotes + public REST).

## Verdict: GATE FAILS — no profitable round trip in the window

- Round trips scanned: **56** (28 samples x 2 directions), 0 excluded,
  0 failed.
- Net-profitable (net > $1.00 after ALL costs): **0**.
- Best net result: **-$2.99** (BUY_AERO_SELL_UNI, 2026-11-17 12:00 UTC).
- Median net: **-$5.63**; mean -$5.71; stdev $1.87;
  range -$8.61 to -$2.99.
- Bonferroni alpha for the cumulative count (0.05/109 = 0.000459) is
  moot: with zero hits there is nothing to test against it, and the
  gate does not pass.
- **Cross-DEX same-pair arbitrage on Base, as tested, is not an edge
  for this app.** The last untested arbitrage shape is now tested,
  and it fails like the rest.

## By direction

| Direction | n | Best | Median | Mean | Worst |
|---|---|---|---|---|---|
| BUY_UNI_SELL_AERO (buy WETH on Uniswap, sell on Aerodrome) | 28 | -$3.01 | -$5.05 | -$5.30 | -$8.54 |
| BUY_AERO_SELL_UNI (buy WETH on Aerodrome, sell on Uniswap) | 28 | -$2.99 | -$5.98 | -$6.13 | -$8.61 |

Neither direction ever comes close to breakeven, let alone the +$1.00
threshold. The best trip in the whole week (gross -$2.48, before the
$0.50 flash fee and $0.01 gas) still lost $2.99 net.

## What the numbers mean

The nets cluster around the two-leg fee floor, which is exactly what
an efficient market looks like. Expected loss with zero mispricing at
$1,000 notional: Uniswap leg ~0.05% ($0.50, fee-100 tier was chosen
in 32 of 56 trips) + Aerodrome volatile-pool fee ~0.3% (~$3.00) +
flash fee 0.05% ($0.50) + gas ~$0.01 ≈ **-$4.00**. Observed median
-$5.63, stdev $1.87: the venues' price disagreement contributed only
about ±$1.90 of noise around the fee floor, and never once overcame
it.

The raw cross-venue gap looks tempting until the fees are counted.
The diagnostic gap (Aerodrome implied ETH price minus Uniswap implied
ETH price, from the USDC -> WETH quotes) ran **+17.7 to +73.5bps,
mean +49.5bps, median +50.9bps — always positive**. But that gap is
mostly the fee differential itself: Aerodrome's volatile pool charges
~0.3% while Uniswap's fee-100/500 tiers charge 0.05–0.10%, and the
Aerodrome pool is thinner (~$513k USDC reserves vs Uniswap's deeper
WETH/USDC pools), so its quotes carry more price impact. A gap that
exists because one venue charges more is not a dislocation — it is
the cost of using that venue, and the round trip pays it on the way
back too. Both directions lose for the same reason: whichever venue
you buy on, the other venue's fee is waiting on the sell leg.

Size sensitivities (same venues/tiers, not part of the gate):
$100 notional — median net -$0.39, best -$0.09, 0 profitable.
$10,000 notional — only 22 of 56 trips could even be quoted within
the health gate (34 excluded: at $10,000 the price impact on the
~$513k Aerodrome pool pushes the implied price more than 2% from the
reference, so those trips are excluded as unhealthy, not counted as
opportunities); of the 22 quotable, median net -$206.59, best
-$194.69, 0 profitable. Bigger size is worse (price impact grows);
smaller size just loses less in dollars. No size rescues it.

## Verification

- **Re-run:** the full script was run a second time; the results file
  is bit-identical to the first run except for `runAt` and
  `latestBlock` in the metadata (both runs, 56/56 trips, same nets to
  the last decimal).
- **Independent spot-check:** two trips recomputed from scratch with
  separate code (different script, no shared functions) against the
  recorded blocks — 2026-11-17 12:00 UTC BUY_AERO_SELL_UNI (the best
  trip: out $997.5165, gas $0.0075, net -$2.9910) and 2026-11-12
  00:00 UTC BUY_UNI_SELL_AERO (out $994.2308, gas $0.0081, net
  -$6.2774). Both matched the recorded figures exactly.
- **Block alignment:** 0 corrections across all 28 samples — the
  0.2s/block mapping landed on target timestamps exactly.
- **Gas charged:** $0.0066–$0.0095 per round trip (quoter gasEstimate
  for the Uniswap leg + 200,000 fixed units for the Aerodrome leg +
  100,000 flash-loan overhead, x baseFee x 2). Gas is not the binding
  constraint on Base; the pool fees are.

## Phase A feasibility — what was verified before the run

- Aerodrome classic Router `0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43`
  (23,581 bytes code) and PoolFactory
  `0x420DD381b31aEf6683db6B902084cB0FFECe40Da` (3,516 bytes), confirmed
  from three independent public sources and on-chain. The Router
  address first recalled from memory was WRONG; the verified address
  is the one used.
- WETH/USDC volatile pool `0xcDAC0d6c6C59727a65F871236188350531885C43`
  (EIP-1167 clone proxy, 45 bytes — as expected), reserves 289.26
  WETH / 513,052.78 USDC at probe time.
- `getAmountsOut` sane vs Binance US at the current block and at 1d-
  and 7d-old blocks (historical `eth_call` works; block mapping exact
  to the second).
- Empirical Aerodrome swap gas from 5 real receipts: single-hop
  191,146 / 197,919 gas; multi-route ~316,199 gas. The 200,000-unit
  Aerodrome leg charge sits just above the observed single-hop max.

## Limitations — what this does NOT prove

- **Sampling, not surveillance.** 6-hourly samples measure persistent
  mispricing, not millisecond dislocations. A bot scanning every
  block could catch brief windows this test would miss. The claim is
  "no cross-DEX gap > ~40bps persisted to a 6h sample in this week",
  not "cross-DEX arbitrage never exists on Base".
- **One pair, two venues.** Only WETH/USDC, only Uniswap V3 vs
  Aerodrome classic AMM. Other pairs, other DEXes, and Aerodrome
  Slipstream (concentrated liquidity, different quoter) were not
  tested.
- **Paper only.** Atomic execution, revert risk, MEV/front-running,
  and the fact that a quoter simulation is not a filled trade are not
  measured. A live attempt would face all of them on top of the
  -$5.63 median. The flash-loan execution shape is assumed, not
  demonstrated — no flash-loan contract exists in the app that does
  this.
- **One week.** 2026-11-12 → 2026-11-18 was a falling market
  (ETH ~$2,051 → ~$1,777). A different regime could differ — but the
  loss is structural (fees), not regime-dependent: the edge would need
  a >40bps dislocation, and the largest observed buy-side gap
  (+73.5bps) still produced a net loss once both legs' fees were paid.

## What it would take to pursue this honestly

- **To catch brief dislocations:** a live scanner (every block),
  not 6h samples — i.e. a running service, not a paper test.
- **To trade it:** a real flash-loan executor contract that does both
  legs atomically (the app has none that does this — its
  ArbitrageEngine does one-way swaps through a missing CLI), plus
  MEV protection. The expected value from this week is negative, so
  none of that is justified by this evidence.
- **To re-test:** re-run `node scripts/crossdex-arb-test.js` in a
  different week/regime; the script is deterministic given the window.

## Bottom line for Dan

The last untested arbitrage shape is dead on this evidence: 56 round
trips, best result still a $2.99 loss after all costs, median loss
$5.63 per $1,000. The two venues do disagree on price — by 18 to
74bps — but the disagreement is mostly the fee difference between
them, and the round trip pays both venues' fees. Every arbitrage
family the lab could test with free data is now tested and failed:
triangular DEX, cross-DEX same-pair, funding carry, cross-exchange
basis as a signal, sports (feasibility only). Do not fund this, do
not build a cross-DEX executor to chase it — the market, not the
code, is the binding constraint.
