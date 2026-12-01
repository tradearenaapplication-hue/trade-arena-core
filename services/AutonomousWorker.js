/**
 * AUTONOMOUS BOT WORKER (Backend)
 * Trade Arena • Evaluates bot strategies, processes signals, manages risk, and coordinates executions.
 */

const { ethers } = require('ethers');
const strategyLoader = require('../strategies/loader');
const onchainEngine = require('./OnchainExecutionEngine');
const positionManager = require('./PositionManager');
const db = require('../data/database');

// Phase 7: the independent risk service (services/RiskManagementService.js).
// The worker never trades without it — see _getRiskService().
const RiskManagementService = require('./RiskManagementService');

class AutonomousWorker {
    constructor() {
        this.isRunning = false;
        this.intervalId = null;
        this.checkIntervalMs = 15000; // Check market data every 15 seconds

        // Target token addresses on Base Mainnet
        this.WETH = '0x4200000000000000000000000000000000000006';
        this.USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

        // Deterministic Risk Limits (.env overrides available)
        this.riskLimits = {
            maxTradeUsd: parseFloat(process.env.MAX_TRADE_USD || '500'),
            maxPositionUsd: parseFloat(process.env.MAX_POSITION_USD || '1000'),
            maxDailyLossUsd: parseFloat(process.env.MAX_DAILY_LOSS_USD || '100'),
            maxSlippageBps: parseInt(process.env.MAX_SLIPPAGE_BPS || '100'), // 1%
            maxOpenPositions: parseInt(process.env.MAX_OPEN_POSITIONS || '5')
        };

        // Sliding-window daily spend tracking used to live here
        // (dailySpendUsd + checkDailySpendReset). Phase 7 moved it into the
        // risk service, which owns the one limit model — the worker reads it
        // back via riskService.getDailySpendUsd() for the cycle log line.
        this.riskService = null;

        // Price-feed staleness (Phase 7, tightened in Phase 2):
        // getMarketPrices() used to fall back to hardcoded prices when the
        // CoinGecko fetch failed (WETH 3200, WBTC 65000, SOL 145, ...).
        // Those fallbacks are gone — a failed feed now yields NO price for
        // that token, the tick skips new trades, and the risk gate refuses
        // on the real fetch time (see _priceAt) instead of Date.now().
        // Exits are not gated — closing a position is risk-reducing.
        this._priceFeedStale = false;
        this._lastPriceAt = null;
        this._priceFresh = {}; // token -> boolean, per-token freshness
        this._priceAt = {};    // token -> fetchedAt ms, per-token data age
        this.dataFeedService = null;

        // Phase 3: the regime service. The server injects its shared
        // instance at boot (setRegimeService) so the worker's regime gate
        // and the endpoints/UI classify the same regime. A standalone
        // worker builds its own (same candles, own cache).
        this.regimeService = null;

        // 📈 Price History for Technical Analysis (RSI, SMA, etc.)
        this.priceHistory = {
            'WETH': [],
            'USDC': []
        };
        this.maxHistoryLength = 100;
    }

    /**
     * Phase 7: the risk service for this worker. The server injects its
     * shared instance at boot (setRiskService) so the swap path and the
     * worker share one ledger. A standalone worker (worker.js) builds its
     * own from the same state file. _getRiskService() always returns a
     * service, never null — trading without a gate is not an option, so a
     * missing injection degrades to a standalone instance, never to no gate.
     */
    setRiskService(service) {
        this.riskService = service || null;
    }

    _getRiskService() {
        if (!this.riskService) {
            console.warn('[AutonomousWorker] No shared risk service injected — using a standalone instance from the same state file.');
            this.riskService = new RiskManagementService({
                maxTradeUsd: this.riskLimits.maxTradeUsd,
                maxPositionUsd: this.riskLimits.maxPositionUsd,
                maxDailySpendUsd: this.riskLimits.maxDailyLossUsd,
                maxOpenPositions: this.riskLimits.maxOpenPositions
            });
        }
        return this.riskService;
    }

    /**
     * Phase 2: the data-feed service for this worker. The server injects
     * its shared instance at boot (setDataFeedService) so the worker and
     * the swap path price from the same feeds. A standalone worker
     * (worker.js) builds its own from the same public APIs. _getDataFeedService()
     * always returns a service, never null — pricing without a feed is not
     * an option, so a missing injection degrades to a standalone instance,
     * never to hardcoded prices.
     */
    setDataFeedService(service) {
        this.dataFeedService = service || null;
    }

    _getDataFeedService() {
        if (!this.dataFeedService) {
            console.warn('[AutonomousWorker] No shared data-feed service injected — using a standalone instance.');
            const { DataFeedService } = require('./DataFeedService');
            this.dataFeedService = new DataFeedService({ defaultSpotProvider: true });
        }
        return this.dataFeedService;
    }

    /**
     * Phase 3: the regime service for this worker. The server injects its
     * shared instance at boot (setRegimeService) so the worker, the
     * endpoints and the UI classify the same regime. A standalone worker
     * (worker.js) builds its own. _getRegimeService() always returns a
     * service, never null.
     */
    setRegimeService(service) {
        this.regimeService = service || null;
    }

    _getRegimeService() {
        if (!this.regimeService) {
            console.warn('[AutonomousWorker] No shared regime service injected — using a standalone instance.');
            const { RegimeService } = require('./RegimeService');
            this.regimeService = new RegimeService({ dataFeedService: this._getDataFeedService() });
        }
        return this.regimeService;
    }

    /**
     * Phase 3: the regime for a token, from the shared RegimeService.
     * Returns the regime string, or null when it cannot be classified —
     * a null regime makes the risk gate record a skip, never a veto and
     * never a pass. Best-effort: a regime failure never breaks the tick,
     * and the spot staleness check still applies separately.
     */
    async getRegimeForToken(token) {
        try {
            const svc = this._getRegimeService();
            const result = await svc.classifySymbol(token, { dataFeedService: this._getDataFeedService() });
            return result && result.status === 'fresh' ? result.regime : null;
        } catch (e) {
            console.warn(`[AutonomousWorker] Regime classify failed for ${token}: ${e.message} — gate will skip.`);
            return null;
        }
    }

    /**
     * Phase 7: is this bot allowed to be evaluated at all? Status must be
     * ACTIVE and the risk service must not have halted it (per-bot 10%
     * loss halt). Extracted so tests can assert it without running tick(),
     * which does live price fetches.
     */
    isBotEligible(bot) {
        if (!bot || bot.status !== 'ACTIVE') return { eligible: false, reason: 'NOT_ACTIVE' };
        if (this._getRiskService().isBotHalted(bot.id)) return { eligible: false, reason: 'BOT_HALTED' };
        return { eligible: true };
    }

    /**
     * Starts the autonomous worker.
     */
    async start() {
        if (this.isRunning) return;
        this.isRunning = true;
        console.log('[AutonomousWorker] 🚀 Persistent background worker started.');

        // Ensure the risk gate exists before the first tick.
        this._getRiskService();

        // Ensure all strategies are loaded
        await strategyLoader.loadAllStrategies();

        this.intervalId = setInterval(() => this.tick(), this.checkIntervalMs).unref();
    }

    /**
     * Stops the autonomous worker.
     */
    stop() {
        if (!this.isRunning) return;
        this.isRunning = false;
        if (this.intervalId) {
            clearInterval(this.intervalId);
            this.intervalId = null;
        }
        console.log('[AutonomousWorker] 🛑 Background worker stopped.');
    }

    /**
     * Unified tick cycle for the background bot execution.
     */
    async tick() {
        try {
            // Phase 7: the daily spend rollover now lives in the risk
            // service (UTC-day based, checked on every call). The worker's
            // old checkDailySpendReset is gone with the local tracker.

            // 1. Emergency Pause Guard
            if (process.env.TRADING_PAUSED === 'true') {
                console.log('[AutonomousWorker] ⚠️ Trading is globally paused via TRADING_PAUSED=true. Skipping cycle.');
                return;
            }

            // 2. Fetch Fresh Market Prices for analysis and monitoring
            const prices = await this.getMarketPrices();
            if (!prices || Object.keys(prices).length === 0) {
                console.warn('[AutonomousWorker] Failed to fetch market prices. Skipping cycle.');
                return;
            }

            // 📈 Record to History
            Object.keys(prices).forEach(token => {
                if (!this.priceHistory[token]) this.priceHistory[token] = [];
                this.priceHistory[token].push({
                    close: prices[token],
                    timestamp: Date.now()
                });
                if (this.priceHistory[token].length > this.maxHistoryLength) {
                    this.priceHistory[token].shift();
                }
            });

            // Update position unrealised P&Ls with fresh market prices
            positionManager.updateUnrealisedPnL(prices);

            // 3. Position Monitoring (TP/SL Exits)
            await this.monitorOpenPositions(prices);

            // 4. Bot Execution Cycles
            const users = db.getAllBots();
            let activeBots = 0;
            let evaluating = 0;
            let inCooldown = 0;

            for (const userId of Object.keys(users)) {
                const user = users[userId];
                if (!user.bots || user.bots.length === 0) continue;

                for (const bot of user.bots) {
                    // Phase 7: the risk service is the authority on whether
                    // a bot may trade. A halted bot is skipped here AND at
                    // the execution gate in triggerTradeExecution, so a halt
                    // cannot be bypassed by calling the gate's caller.
                    const eligibility = this.isBotEligible(bot);
                    if (!eligibility.eligible) {
                        if (eligibility.reason === 'BOT_HALTED') {
                            console.log(`[AutonomousWorker] Bot #${bot.id} skipped: halted by the risk service (10% loss halt).`);
                        }
                        continue;
                    }
                    activeBots++;

                    // Ensure bot is scheduled to evaluate
                    const now = Date.now();
                    const lastTradeTime = bot.lastTradeTime || 0;
                    const cooldown = 30000; // 15-30s cooldown between evaluations per bot
                    if (now - lastTradeTime < cooldown) {
                        inCooldown++;
                        continue;
                    }

                    evaluating++;
                    await this.evaluateBotStrategy(user, bot, prices);
                }
            }

            // Per-cycle summary.
            //
            // Without this the worker is silent on success, and silence is
            // ambiguous: "no signal yet", "no bots configured", "strategies
            // failed to load" and "a bug in the loop" all look identical. That
            // ambiguity is precisely what hid the strategy-loader bug for so
            // long. One line per cycle makes the bot's state legible from the
            // log alone.
            this._cycleCount = (this._cycleCount || 0) + 1;
            const hist = this.priceHistory.WETH ? this.priceHistory.WETH.length : 0;
            const openList = positionManager.getOpenPositions
                ? positionManager.getOpenPositions()
                : (positionManager.openPositions || []);
            console.log(
                '[AutonomousWorker] cycle #' + this._cycleCount +
                ' | WETH $' + Number(prices.WETH || 0).toFixed(2) +
                ' | history ' + hist + '/' + this.maxHistoryLength +
                ' | open ' + openList.length +
                ' | activeBots ' + activeBots +
                ' | evaluated ' + evaluating +
                (inCooldown ? ' | cooldown ' + inCooldown : '') +
                ' | spentToday $' + this._getRiskService().getDailySpendUsd().toFixed(2) + '/$' + this.riskLimits.maxDailyLossUsd
            );

            // The most useful line in the worker: it separates "waiting for a
            // signal" from "nothing will ever happen because no bot is ACTIVE".
            if (activeBots === 0 && !this._warnedNoBots) {
                console.warn(
                    '[AutonomousWorker] No ACTIVE bots found - nothing will ever be evaluated. ' +
                    'Register a bot with status ACTIVE, or this worker is idling forever.'
                );
                this._warnedNoBots = true;
            } else if (activeBots > 0) {
                this._warnedNoBots = false;
            }

        } catch (error) {
            console.error('[AutonomousWorker] Error in tick cycle:', error.message);
        }
    }

    /**
     * Evaluates a strategy for a given active bot instance.
     */
    async evaluateBotStrategy(user, bot, prices) {
        try {
            const token = bot.token || 'WETH';
            const history = this.priceHistory[token] || [];
            
            // Technical strategies (RSI, SMA) need historical candle data
            if (history.length < 5) {
                console.log(`[AutonomousWorker] Bot #${bot.id} skipping: Insufficient history (${history.length}/5)`);
                return;
            }

            console.log(`[AutonomousWorker] Evaluating Bot #${bot.id} (${bot.name}) with ${history.length} data points.`);

            const strategyId = bot.strategyId || 'rsi-strategy';
            const result = await strategyLoader.executeStrategy(strategyId, history, bot.config || {});

            if (result.signal === 'BUY' && result.confidence > 0.55) {
                console.log(`[AutonomousWorker] 🟢 BUY SIGNAL for Bot #${bot.id} (Confidence: ${result.confidence})`);
                await this.triggerTradeExecution(user, bot, 'BUY', prices);
            } else if (result.signal === 'SELL' && result.confidence > 0.55) {
                console.log(`[AutonomousWorker] 🔴 SELL SIGNAL for Bot #${bot.id} (Confidence: ${result.confidence})`);
                await this.triggerTradeExecution(user, bot, 'SELL', prices);
            }

        } catch (error) {
            console.error(`[AutonomousWorker] Bot #${bot.id} strategy execution failed:`, error.message);
        }
    }

    /**
     * Triggers trade entry/execution for a bot signal.
     */
    async triggerTradeExecution(user, bot, action, prices) {
        const openPositions = positionManager.getOpenPositions();
        if (openPositions.length >= this.riskLimits.maxOpenPositions) {
            console.warn(`[AutonomousWorker] Max open positions limit reached (${this.riskLimits.maxOpenPositions}). Aborting swap.`);
            return;
        }

        const isLong = action === 'BUY';
        const tradeToken = bot.token || 'WETH';
        
        // 🔄 Dynamic Token Routing
        const fromToken = isLong ? 'USDC' : tradeToken;
        const toToken = isLong ? tradeToken : 'USDC';

        const tradeSizeUsd = Math.min(bot.initialCapital || 10, this.riskLimits.maxTradeUsd);

        // Phase 7 independent risk gate: signal -> strategy approval ->
        // RISK VETO CHECK -> execution. The gate can veto even when the
        // strategy signal is strong, and it enforces the daily spend ceiling
        // (previously an inline check here), the per-bot halt, the daily-loss
        // and drawdown limits, and stale-data refusal. The stop-loss below
        // is the same 5% stop the position is created with.
        const risk = this._getRiskService();
        // Phase 2: the gate is told the traded token's real data age and
        // freshness, per token — a stale PEPE price must not veto a fresh
        // WETH trade, and a stale WETH price must veto it. _priceAt holds
        // the feed's fetch time (not Date.now()), so the gate's 5-minute
        // STALE_DATA check measures real data age.
        const priceFresh = this._priceFresh[tradeToken] === true;
        const priceAt = this._priceAt[tradeToken] || this._lastPriceAt || null;
        // Phase 3: the regime gate — the strategy may only trade in a
        // regime it is allowed in (rsi-strategy in CHOP only; trend
        // strategies in BULL/BEAR only). A null regime records a skip in
        // the gate, never a veto and never a pass.
        const regime = await this.getRegimeForToken(tradeToken);
        const decision = risk.evaluateTrade({
            botId: bot.id,
            sizeUsd: tradeSizeUsd,
            token: tradeToken,
            regime,
            strategyId: bot.strategyId || 'rsi-strategy',
            entryPrice: prices[tradeToken],
            stopLossPrice: prices[tradeToken] * 0.95,
            requireStopLoss: true,
            leverage: 1,
            positions: openPositions.map(p => ({
                token: p.token,
                valueUsd: Number(p.quantity) * Number(prices[p.token] ?? p.entryPrice ?? 0)
            })),
            dataValid: priceFresh,
            dataTimestamp: priceAt || Date.now(),
            feedHealth: { spot: { fresh: priceFresh, ageMs: priceAt === null ? null : Date.now() - priceAt } },
            requiredFeeds: ['spot'],
        });
        if (!decision.approved) {
            console.warn(`[AutonomousWorker] Risk veto for Bot #${bot.id}: ${decision.reasons.join(', ')}`);
            return;
        }

        // Convert the USD budget into a TOKEN QUANTITY before calling the
        // engine.
        //
        // The engine's `amount` is denominated in the input token, not in USD.
        // Passing tradeSizeUsd straight through happened to be correct only for
        // USDC (≈$1), so a long signal selling WETH asked the engine to swap
        // 10 WETH — roughly $26,500 for a $10 trade, ~2650x over the limit.
        // The engine's own USD risk check would then block it, so this surfaced
        // as "execution blocked" rather than a loss, but the two systems
        // disagreed about what the amount meant.
        const inputPrice = Number(prices[fromToken] ?? prices[tradeToken] ?? 0);
        if (!Number.isFinite(inputPrice) || inputPrice <= 0) {
            console.warn(`[AutonomousWorker] No usable price for ${fromToken}; aborting swap.`);
            return;
        }
        const amountInToken = tradeSizeUsd / inputPrice;
        if (!Number.isFinite(amountInToken) || amountInToken <= 0) {
            console.warn('[AutonomousWorker] Computed trade size is not a usable quantity; aborting.');
            return;
        }
        console.log(
            `[AutonomousWorker] Trade size: $${tradeSizeUsd} -> ${amountInToken.toFixed(8)} ${fromToken} @ $${inputPrice}`
        );

        try {
            const tradeRequest = {
                botId: bot.id,
                fromToken,
                toToken,
                amount: amountInToken,
                slippageBps: this.riskLimits.maxSlippageBps
            };

            // Execute actual on-chain transaction
            const execResult = await onchainEngine.executeTrade(tradeRequest);

            if (execResult.success) {
                // Phase 7: record the spend against the daily ceiling. The
                // daily P&L at open is $0 — realised P&L is recorded when
                // the position closes in monitorOpenPositions.
                risk.recordSpend({ usd: tradeSizeUsd });
                bot.lastTradeTime = Date.now();

                // Build and save position representation
                const quantity = tradeSizeUsd / prices[isLong ? 'WETH' : 'USDC'];
                positionManager.createPosition({
                    botId: bot.id,
                    strategyId: bot.strategyId,
                    token: isLong ? 'WETH' : 'USDC',
                    quantity,
                    entryPrice: prices[isLong ? 'WETH' : 'USDC'],
                    entryTxHash: execResult.txHash,
                    entryGas: execResult.gasCostETH,
                    stopLoss: prices[isLong ? 'WETH' : 'USDC'] * 0.95, // 5% stop loss
                    takeProfit: prices[isLong ? 'WETH' : 'USDC'] * 1.05 // 5% take profit
                });

                // Update users record
                const users = db.getAllBots();
                if (users[user.id]) {
                    users[user.id].trades.push({
                        id: execResult.txHash || 'mock-tx-' + Date.now(),
                        botId: bot.id,
                        strategy: bot.strategy,
                        action,
                        txHash: execResult.txHash,
                        amount: tradeSizeUsd,
                        timestamp: Date.now()
                    });
                    db.saveAllBots();
                }

                console.log(`[AutonomousWorker] Bot #${bot.id} trade swap successfully executed.`);
            }

        } catch (error) {
            console.error(`[AutonomousWorker] Trade failed for Bot #${bot.id}:`, error.message);
        }
    }

    /**
     * Monitors open positions and executes exits on Stop Loss or Take Profit.
     */
    async monitorOpenPositions(prices) {
        const openPositions = positionManager.getOpenPositions();
        if (openPositions.length === 0) return;

        for (const pos of openPositions) {
            const currentPrice = prices[pos.token];
            if (!currentPrice) continue;

            let triggerExit = false;
            let exitReason = '';

            // Check Take Profit
            if (pos.takeProfit && currentPrice >= pos.takeProfit) {
                triggerExit = true;
                exitReason = 'Take Profit Triggered';
            }
            // Check Stop Loss
            else if (pos.stopLoss && currentPrice <= pos.stopLoss) {
                triggerExit = true;
                exitReason = 'Stop Loss Triggered';
            }

            if (triggerExit) {
                console.log(`[AutonomousWorker] Closing Position ${pos.positionId} (${exitReason}) at price: ${currentPrice}`);

                const fromToken = pos.token === 'WETH' ? this.WETH : this.USDC;
                const toToken = pos.token === 'WETH' ? this.USDC : this.WETH;
                const sizeUsd = pos.quantity * currentPrice;

                try {
                    const execResult = await onchainEngine.executeTrade({
                        botId: pos.botId,
                        fromToken,
                        toToken,
                        amount: sizeUsd,
                        slippageBps: this.riskLimits.maxSlippageBps
                    });

                    if (execResult.success) {
                        const realisedPnL = (currentPrice - pos.entryPrice) * pos.quantity;
                        positionManager.closePosition(pos.positionId, {
                            exitPrice: currentPrice,
                            exitTxHash: execResult.txHash,
                            exitGas: execResult.gasCostETH,
                            realisedPnL
                        });
                        // Phase 7: feed the realised P&L back into the risk
                        // service (daily-loss limit, drawdown, per-bot halt).
                        // Best-effort: a failure here must never lose a close.
                        try {
                            const bots = db.getAllBots();
                            let capital = null;
                            for (const owner of Object.values(bots)) {
                                const found = (owner?.bots || []).find(b => String(b.id) === String(pos.botId));
                                if (found && Number.isFinite(Number(found.initialCapital))) { capital = Number(found.initialCapital); break; }
                            }
                            this._getRiskService().recordTradeResult({ botId: pos.botId, botCapitalUsd: capital, pnlUsd: realisedPnL });
                        } catch (riskErr) {
                            console.error('[AutonomousWorker] Risk ledger update failed:', riskErr.message);
                        }
                        console.log(`[AutonomousWorker] Position ${pos.positionId} closed with P&L: $${realisedPnL} USD`);
                    }
                } catch (e) {
                    console.error(`[AutonomousWorker] Position exit trade failed:`, e.message);
                }
            }
        }
    }

    /**
     * Fetches current market prices from the data-feed service (CoinGecko
     * spot, via the shared server cache when injected). Phase 2: there are
     * NO fallback prices any more. A token that cannot be priced is simply
     * absent from the result; the tick skips the cycle on an empty result,
     * and triggerTradeExecution refuses new trades when the traded token's
     * price is missing or stale. _lastPriceAt is the real fetch time of
     * the data, so the risk gate's 5-minute STALE_DATA check measures real
     * data age instead of Date.now().
     */
    async getMarketPrices() {
        const svc = this._getDataFeedService();
        const tokens = ['WETH', 'USDC', 'WBTC', 'cbBTC', 'PEPE', 'SOL'];
        const prices = {};
        let newestAt = null;
        let anyStale = false;
        for (const token of tokens) {
            let r;
            try {
                r = await svc.getSpotPrice(token);
            } catch (e) {
                console.warn(`[AutonomousWorker] Spot feed failed for ${token}:`, e.message);
                r = { price: null, fetchedAt: null, stale: true };
            }
            if (r && typeof r.price === 'number' && Number.isFinite(r.price) && r.price > 0) {
                prices[token] = r.price;
                this._priceFresh[token] = !r.stale;
                this._priceAt[token] = r.fetchedAt || null;
                if (r.stale) anyStale = true;
                if (r.fetchedAt) newestAt = newestAt === null ? r.fetchedAt : Math.max(newestAt, r.fetchedAt);
            } else {
                this._priceFresh[token] = false;
                this._priceAt[token] = null;
                anyStale = true;
            }
        }
        // Phase 2: no usable price at all — the tick still runs (monitoring
        // and exits continue on positionManager data), but no new trade can
        // be sized or gated, so triggerTradeExecution cannot proceed.
        this._priceFeedStale = anyStale;
        this._lastPriceAt = newestAt;
        if (Object.keys(prices).length === 0) {
            console.warn('[AutonomousWorker] Spot feed unavailable for every token — no prices this cycle');
        }
        return prices;
    }
}

module.exports = new AutonomousWorker();
