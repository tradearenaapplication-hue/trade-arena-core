/**
 * ON-CHAIN REGIME ANALYTICS
 * ============================================================================
 * Derives BULL / BEAR / CHOP / HIGH_VOL from REAL market candles instead of
 * hardcoded win-rate constants.
 *
 * WHY THIS FILE EXISTS
 * The Crucible V2 panel used to call `simulateCrucibleV2Results()`, which
 * returned literal numbers from a table:
 *
 *     BULL: { winRate: 0.65, pnlPerTrade: 15 }
 *     BEAR: { winRate: 0.45, pnlPerTrade: 5  }
 *     ...
 *
 * Nothing was measured. Changing the regime selector changed nothing, because
 * `runCrucibleV2Batch()` read the button id with `.replace('regime','')`, which
 * yields "Bull"/"Bear"/"Chop"/"HighVol" - none of which match those keys - so
 * every run fell through to `baseStats.BULL`. The panel reported a BULL result
 * no matter what was selected.
 *
 * WHAT THIS DOES INSTEAD
 * 1. Fetches real OHLC candles from CoinGecko's public endpoints.
 * 2. Derives RSI(14), ATR%(14) and SMA(20) from those candles only.
 * 3. Classifies the regime with classifyRegime() from crucible-test.js.
 * 4. Backtests a directional strategy over those SAME real candles, charging a
 *    realistic fee + slippage per side, and compares it against honest
 *    baselines (buy-and-hold, short-and-hold, momentum and a coin-flip).
 *
 * Every number the UI shows therefore traces back to a price that traded.
 *
 * DATA PROVENANCE
 * CoinGecko aggregates on-chain DEX and centralized-exchange prices. It is the
 * same source index.html's getLivePrice()/getMarketData() already use, so the
 * regime shown here is consistent with the prices the bots actually trade at.
 * To use strictly single-venue DEX data, pass a different `fetchImpl`/candle
 * source to backtestRegime() - nothing below is CoinGecko specific.
 *
 * Works in the browser (fetch) and in Node >= 18 (global fetch). No imports.
 */

const OnchainRegime = (() => {
  "use strict";

  // ── CONFIG ────────────────────────────────────────────────────────────────

  const DEFAULT_CONFIG = {
    feeBps: 30,            // 0.30% taker fee per side (Uniswap v3 0.3% tier)
    slippageBps: 10,       // 0.10% execution slippage per side
    stressMultiplier: 1.5, // STRESS_1_5X scales all costs by this
    minCandles: 30,        // below this a regime read is not trustworthy
  };

  // (CG_BASE lived here for the old fetchCandles; fetching is now in
  // RegimeService. DEFAULT_CONFIG below still belongs to the backtest.)

  // ── CANDLES + CLASSIFICATION — DELEGATED (Phase 3) ───────────────────
  //
  // The candle fetching, indicator maths and classifier used to live here,
  // duplicated from crucible-test.js. They now live in exactly one place:
  // services/RegimeService.js. These aliases keep every existing caller and
  // export working unchanged (same shapes, same cache directory, same
  // CoinGecko endpoints). The backtest harness below is unchanged.
  const RegimeServiceForRegime = (function () {
    if (typeof require === 'function') {
      try { return require('./services/RegimeService.js'); } catch (_) { /* fall through */ }
    }
    if (typeof globalThis !== 'undefined' && globalThis.RegimeService) return globalThis.RegimeService;
    throw new Error('crucible-regime.js: RegimeService not available — load services/RegimeService.js first');
  })();
  const candlesFromCloses = RegimeServiceForRegime.candlesFromCloses;
  const candlesFromOhlc = RegimeServiceForRegime.candlesFromOhlc;
  const fetchCandles = RegimeServiceForRegime.fetchCandles;
  const classifyCandles = RegimeServiceForRegime.classifyCandles;

  // ── BACKTEST ──────────────────────────────────────────────────────────────

  /**
   * Per-trade round-trip cost in basis points.
   * Charged on BOTH the entry and the exit, hence doubled - matching how the
   * arena charges costs in index.html's cost model.
   */
  function costBps(cfg, costModel) {
    const mult = costModel === "STRESS_1_5X" ? cfg.stressMultiplier : 1;
    return (cfg.feeBps + cfg.slippageBps) * 2 * mult;
  }

  /**
   * Deterministic PRNG (mulberry32).
   *
   * A fixed seed makes the random baseline reproducible: re-running the same
   * backtest on the same candles gives the same numbers, so a change in the
   * result always means a change in the data or the logic, never a fresh dice
   * roll.
   */
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function hashSeed(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  /**
   * Run one directional strategy over real closes and report honest stats.
   *
   * @param {Object} candles
   * @param {Object} opts - { direction: 'long'|'short'|'random'|'momentum', horizon, costBps, notional, rand }
   */
  function backtestStrategy(candles, opts) {
    const close = candles.close;
    const horizon = Math.max(1, opts.horizon || 1);
    const costFrac = (opts.costBps || 0) / 10000;
    const notional = opts.notional || 100;
    const rand = opts.rand || mulberry32(12345);

    const trades = [];
    // Start at `horizon` so every trade has a real entry price to compare to.
    for (let i = horizon; i < close.length; i++) {
      const entry = close[i - horizon];
      const exit = close[i];
      if (!(entry > 0)) continue;

      let direction;
      if (opts.direction === "long") direction = 1;
      else if (opts.direction === "short") direction = -1;
      else if (opts.direction === "momentum") direction = close[i - 1] > close[i - 2] ? 1 : -1;
      else direction = rand() < 0.5 ? 1 : -1;

      const gross = direction * ((exit - entry) / entry);
      // Cost is paid regardless of direction and regardless of outcome.
      const net = gross - costFrac;
      trades.push({ i, direction, gross, net, pnl: net * notional });
    }

    const wins = trades.filter((t) => t.net > 0);
    const losses = trades.filter((t) => t.net <= 0);
    const winSum = wins.reduce((s, t) => s + t.net, 0);
    const lossSum = Math.abs(losses.reduce((s, t) => s + t.net, 0));
    const netPnl = trades.reduce((s, t) => s + t.pnl, 0);
    const deployed = trades.length * notional;

    return {
      direction: opts.direction,
      trades: trades.length,
      wins: wins.length,
      losses: losses.length,
      winRate: trades.length ? (wins.length / trades.length) * 100 : 0,
      netPnl,
      netReturnPct: deployed > 0 ? (netPnl / deployed) * 100 : 0,
      // Profit factor is undefined with zero losses; Infinity is the honest
      // answer and the UI renders it as "n/a".
      profitFactor: lossSum > 0 ? winSum / lossSum : winSum > 0 ? Infinity : 0,
      avgWin: wins.length ? winSum / wins.length : 0,
      avgLoss: losses.length ? lossSum / losses.length : 0,
    };
  }

  /**
   * Full Crucible regime backtest over REAL candles.
   *
   * `requestedRegime` selects the DIRECTION BIAS to test, because you cannot
   * manufacture a bull market that did not happen. We report the regime the
   * data actually shows, and when that differs from the button the user
   * pressed we flag it (`regimeMismatch`) rather than quietly relabelling the
   * data to match the click.
   *
   * @param {Object} candles - real OHLC candles
   * @param {Object} [opts] - { requestedRegime, costModel, notional, horizon, config }
   */
  function backtestRegime(candles, opts = {}) {
    const cfg = { ...DEFAULT_CONFIG, ...(opts.config || {}) };
    const costModel = opts.costModel || "REALISTIC_1X";
    const notional = opts.notional || 100;
    const horizon = Math.max(1, opts.horizon || 1);

    const detected = classifyCandles(candles);
    const requested = opts.requestedRegime || null;

    // Map a regime onto the directional bias that is actually testable.
    const biasFor = (regime) => {
      switch (regime) {
        case "BULL": return "long";
        case "BEAR": return "short";
        default: return "random"; // CHOP / HIGH_VOL have no persistent direction
      }
    };

    const cBps = costBps(cfg, costModel);
    // Seed from the data itself so the same candles always reproduce the same
    // control, while a different market produces a different sample.
    const seedKey =
      `${candles.close.length}:${candles.close[0]}:${candles.close[candles.close.length - 1]}`;

    const primary = backtestStrategy(candles, {
      direction: biasFor(requested || detected.regime),
      horizon,
      costBps: cBps,
      notional,
      rand: mulberry32(hashSeed(seedKey + ":primary")),
    });

    // Buy/short-and-hold span the entire window (one single trade).
    const fullWindow = Math.max(1, candles.close.length - 1);
    const baselines = {
      buyAndHold: backtestStrategy(candles, {
        direction: "long", horizon: fullWindow, costBps: cBps, notional,
      }),
      shortAndHold: backtestStrategy(candles, {
        direction: "short", horizon: fullWindow, costBps: cBps, notional,
      }),
      // Same trade count and same costs as the strategy - the ONLY difference
      // is that direction is a coin flip. This is the fair control.
      random: backtestStrategy(candles, {
        direction: "random", horizon, costBps: cBps, notional,
        rand: mulberry32(hashSeed(seedKey + ":baseline")),
      }),
      momentum: backtestStrategy(candles, {
        direction: "momentum", horizon, costBps: cBps, notional,
      }),
    };

    // A real edge must beat the coin-flip control by more than the sampling
    // noise on n samples: 2/sqrt(n) is the standard-error band.
    const noiseBandPct = primary.trades ? (2 / Math.sqrt(primary.trades)) * 100 : 0;
    const winRateEdge = primary.winRate - baselines.random.winRate;
    const beatsRandom = primary.netPnl > baselines.random.netPnl;
    const edgeSignificant = beatsRandom && winRateEdge > noiseBandPct;

    return {
      detectedRegime: detected.regime,
      requestedRegime: requested,
      // True when the user asked for a regime the real data does not show.
      regimeMismatch: !!requested && requested !== detected.regime,
      indicators: detected.indicators,
      candles: detected.candles,
      window: { from: detected.firstTimestamp, to: detected.lastTimestamp },
      costModel,
      costBpsPerRoundTrip: cBps,
      notional,
      strategy: primary,
      baselines,
      beatsRandom,
      edgeSignificant,
      noiseBandPct,
      winRateEdgePct: winRateEdge,
    };
  }

  return {
    DEFAULT_CONFIG,
    candlesFromCloses,
    candlesFromOhlc,
    fetchCandles,
    classifyCandles,
    backtestStrategy,
    backtestRegime,
    costBps,
    mulberry32,
    hashSeed,
  };
})();

// Browser + Node export.
if (typeof window !== "undefined") window.OnchainRegime = OnchainRegime;
if (typeof module !== "undefined" && module.exports) module.exports = OnchainRegime;
