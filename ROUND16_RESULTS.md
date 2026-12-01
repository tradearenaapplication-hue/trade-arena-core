# Round 16 — Claude's rule-based fallback (one-off, Dan-authorized)

Run: 2026-11-19T12:49:00Z  |  Capital: $10000  |  Bonferroni alpha: 0.000463 (108 cumulative tests)  |  Min trades: 30
Costs: R1/R3 80bps gate ($0.08/trade on $10 bet); R2 Claude's exact cost model (mean $0.305/trade — see below).
Fixed $10 notional per trade. Pre-registration: ROUND16_PREREG.md (written before any round-16 backtest).

## Scope note

Rounds 1–15: 105 gated tests, 0 passes. The hunt was EXHAUSTED and
stopped (edge-hunt-stop file created, round 15). This is a ONE-OFF round
Dan explicitly authorized on 2026-11-19 ~22:55 AEDT after Claude
(claude.ai, via a prompt Budzy wrote) admitted in writing that it never
proposed a profitable strategy or theorem and never ran a backtest. The
60–65% win rate / PF 2.7–3.3 in the README was written by other AI tools
from 20-trade runs — unverified, tiny-sample. v2–v5 invented outcomes/P&L;
v6+ used real CoinGecko prices but no session was ever run.

The ONLY testable piece Claude left is its rule-based fallback
(trade-arena-v11.html). The Claude LLM-vote path is NOT testable:
non-deterministic, not replayable on history without look-ahead
contamination. This round tests the deterministic fallback only:

- Hourly signals; top-5 coins by trailing 24h change (5m bars); if the
  mean 24h change of the top-5 is > 3%, LONG the single top gainer at
  close[t], exit at close[t+1] (5-min hold). Else no trade.
- No stop loss / take profit. Fixed $10 bet.
- R1: gate costs 80bps ($0.08/trade). R2: Claude's exact cost model
  (gas $0.12 + spread 8bps + slippage sqrt(10/vol24h)*150 capped
  0.03–2%, vol24h = trailing-24h quote volume summed from 5m bars, proxy
  for CoinGecko total_volume). R3: only trade when the top gainer's OWN
  24h change > 7% (Claude's isVeryStrong tier), gate costs.

## Data

- Source: Binance US 5m klines, fetched this round via api.binance.us
  (public, no key), 24-symbol universe (ADA, ALGO, ATOM, AVAX, BCH, BONK,
  BTC, DOGE, DOT, ETC, ETH, FIL, FLOKI, LINK, LTC, POL, NEAR, PEPE, SHIB,
  SOL, TRUMP, UNI, WIF, XLM), 2026-01-01 -> 2026-11-18.
- Verified this round: all 24 files 92,628 bars each, first/last dates
  match, timestamps sorted and unique, gap count reconciles exactly
  (92,736 expected minus 108 missing = 92,628). The 108 missing bars are
  ONE exchange-wide 9-hour outage (2026-08-31 03:55 UTC), identical in
  every symbol. It caused 18 skipped signal hours (9 during the outage +
  9 the next day, where the t-288 lookback bar falls in the outage).
- Universe note: Claude's universe is CoinGecko's top-30 by 24h change —
  mostly small-caps with no free 5m history. The Binance US liquid
  universe is the closest honest proxy; it is MORE liquid than
  CoinGecko small-caps, so any 5-min momentum should be cleaner here.
  If the rule fails here, it fails worse on thinner coins after costs.
- Amendment (before any backtest): MATICUSDT no longer exists on Binance
  US — the token migrated MATIC -> POL 1:1 in Sept 2024 and the pair is
  now POLUSDT (confirmed in the live exchangeInfo list). POLUSDT is used
  in its place: same underlying asset, same 24-coin count.
- Control: coin-flip direction at the same entry bars, same costs.
  Seeded mulberry32 (R1/R2 seed 61, R3 seed 62), reproducible — a
  re-run of the backtest produced bit-identical results.
- Spot-check (independent recomputation): first OOS signal 2026-07-01
  00:00 UTC — top-5 avg +3.58% > 3%, top gainer WIF (+10.8% 24h),
  entry 0.195, exit 0.195, 5-min return +0.000%, net −$0.08. Matches
  the engine. Note the top-5 that hour included three NEGATIVE 24h
  changes (DOT, BCH, ATOM) — the rule trades the top gainer even in a
  down market, exactly as Claude's code does.

## Out-of-sample results

| Variant | n | Win rate | Control WR | Edge (pp) | Noise (pp) | Net P&L | Control P&L | p | Pass |
|---|---|---|---|---|---|---|---|---|---|
| R1 Claude fallback, 80bps | 1701 | 3.4% | 3.8% | −0.5 | 2.4 | $−142.68 | $−140.38 | 0.4607 | no |
| R2 Claude fallback, Claude's exact costs | 1701 | 0.1% | 0.2% | −0.1 | 2.4 | $−512.84 | $−510.53 | 0.6545 | no |
| R3 Top gainer > 7% only, 80bps | 1265 | 4.1% | 5.5% | −1.4 | 2.8 | $−108.38 | $−102.08 | 0.0948 | no |

## In-sample results (transparency only — no selection was based on these)

| Variant | n | Win rate | Control WR | Net P&L | Control P&L | p |
|---|---|---|---|---|---|---|
| R1 | 1857 | 4.9% | 5.5% | $−152.03 | $−147.80 | 0.4161 |
| R2 | 1857 | 0.5% | 0.6% | $−582.39 | $−578.15 | 0.6689 |
| R3 | 1296 | 6.0% | 6.8% | $−107.29 | $−104.88 | 0.4224 |

## Verdict

NO VARIANT PASSED THE GATE. Do not tune parameters until something passes.

No variant is a near-miss by the pre-registered definition:
- R1: edge −0.5pp (within half-noise 1.2pp) but P&L edge is NEGATIVE
  (−$2.30 vs the control) — it lost more than random. p=0.46.
- R2: edge −0.1pp, P&L edge −$2.31, p=0.65.
- R3: edge −1.4pp vs half-noise 1.4pp, but P&L edge is NEGATIVE (−$6.30),
  and p=0.0948 is not < 0.05. The strongest gainers do WORSE than
  random, not better.

What this round establishes:
- The rule behaves exactly as Claude described: the top gainer is almost
  always a volatile mid/small-cap (NEAR 537 trades, FIL 288, UNI 285,
  PEPE 275, TRUMP 272; BTC only 2, ETH 34). 3,558 trades over 7,704
  signal hours; 4,128 hours had avg(top-5) <= 3% and no trade.
- Buying the top 24h gainer and holding 5 minutes has NO directional
  edge: OOS win rate 3.4% vs 3.8% for a coin flip at the same bars. The
  average 5-min gross return on the top gainer is ≈ −0.04% per trade —
  essentially zero. Momentum does not continue at 5 minutes; if
  anything the strongest gainers (R3) fade slightly.
- The cost hurdle dominates everything: at 80bps a trade needs a +0.8%
  move in 5 minutes just to break even, which happens only ~3–5% of the
  time. At Claude's OWN cost model the bleed is far worse — mean
  $0.305/trade (gas $0.12 + spread $0.008 + slippage, which hits its 2%
  cap on thin coins), i.e. ~305bps per $10 trade. Only 2 of 1,701 OOS
  trades were net profitable. As implemented, the engine loses ~$0.30
  per $10 trade before direction even matters.
- In-sample agrees with out-of-sample (R1 IS 4.9% vs 5.5% control,
  p=0.42) — there is no hidden in-sample edge and no contradiction to
  hide behind. The rule fails in both halves.
- Claude's caveats check out as stated: the 6-bot version would just
  repeat this same losing bet 6x (same win rate, P&L x6); the
  unmapped-token defect does not apply here (all universe coins are
  live Binance pairs).

## One-off scope

This round was authorized by Dan for this one Claude-fallback test only.
It changes nothing about the hunt's status: the edge-hunt-stop file is
re-created after this round regardless of outcome (it failed, so the
hunt stays stopped). Sixteen rounds, 108 gated tests, 0 passes. No
further rounds run unless Dan says so.
