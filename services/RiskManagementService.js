'use strict';

/**
 * RiskManagementService — Phase 7: Institutional Risk & Portfolio Management
 * (mission brief Engine 14; audit §8.7).
 *
 * An INDEPENDENT risk service with absolute veto authority. It is deliberately
 * separate from the 5-agent consensus: risk used to be a voter/veto INSIDE
 * getWeightedConsensus, which is not the same thing as an independent gate —
 * a voter can be outvoted, a gate cannot. Every trade decision must pass
 * evaluateTrade() (directional trades) or evaluateFlashloanTrade() (atomic
 * arbitrage) BEFORE execution:
 *
 *   signal -> strategy approval -> RISK VETO CHECK -> execution
 *
 * The service can block a trade even when consensus says go, and it logs the
 * veto reason. It never approves a trade on its own: approval only means "no
 * risk rule forbids this"; the strategy/consensus still has to want it.
 *
 * What it enforces (all configurable; brief defaults in DEFAULT_CONFIG):
 *   - Fractional-Kelly sizing with conservative caps + ATR volatility sizing
 *   - Maximum trade risk (0.5% of equity), maximum position / trade size
 *   - Daily loss limit (2% of equity), daily spend ceiling
 *   - Portfolio drawdown review threshold (10% — a latched review, cleared
 *     by an admin or by recovery)
 *   - Portfolio exposure + asset concentration + correlation controls
 *   - Leverage restrictions + liquidation-distance monitoring
 *   - Stop-loss requirement (when the caller asks for it) + stop suggestion
 *   - Per-bot 10% loss halt (KILL_SWITCH_PLAN.md part 4 — designed, not
 *     built until now): a bot that loses 10% of its capital halts and stays
 *     halted until an admin resumes it explicitly
 *   - Stale/invalid market data refusal
 *   - Global halt (kill-switch) veto, via an injected haltProvider
 *   - New strategies start in paper mode
 *   - Regime gate (Phase 3, audit §8.3): a strategy may be vetoed in a
 *     regime it is not allowed in (rsi-strategy in CHOP only; trend
 *     strategies in BULL/BEAR only). The gate vetoes, never forces.
 *   - Monte Carlo advisory (Phase 6, audit §8.6): a simulation attached to
 *     the decision is recorded in checks.monteCarlo and NEVER vetoes — a
 *     distribution over hypothetical paths is not evidence about a trade.
 *
 * Flashloan arbitrage trades get their own decision path
 * (evaluateFlashloanTrade): they are atomic — profit after the Aave premium
 * + gas, or the whole thing reverts and only gas is lost — so exposure,
 * concentration, leverage, liquidation and stop-loss checks do not apply
 * (recorded as not-applicable, not as passed). What DOES apply: a credible,
 * fresh simulation showing profit after ALL costs, gas caps, a daily gas
 * budget, the daily-loss / drawdown / global-halt checks, and the contract
 * allowlist when one is configured. The gate REFUSES approval when the
 * simulation, the cost components or the limits are missing or stale.
 * It does NOT do tx simulation or allowlist enforcement itself — those are
 * Phase 8 execution work; the gate only consumes their outputs.
 *
 * State & persistence
 * -------------------
 * Daily P&L, equity/peak, per-bot P&L and halts, and the arb gas budget are
 * kept in memory and persisted to data/risk-state.json (runtime state,
 * gitignored — never commit it). A halt MUST survive a restart, so the file
 * is loaded at construction and written on every mutation (atomic tmp +
 * rename, same pattern as the kill-switch state). If the file is corrupt or
 * unreadable the service fails closed: every evaluation vetoes with
 * STATE_CORRUPT until an admin clears it.
 *
 * Cross-process note: the server process and a standalone arb-worker process
 * share this one file. Each public method re-reads the file when its mtime
 * moved, so a write from the other process is picked up on the next call
 * instead of being silently overwritten. Two processes writing in the same
 * millisecond can still race (last write wins); that is acceptable while
 * arb execution is flag-disabled, and must be revisited before live arb
 * (Phase 8) — e.g. a single risk-service owner or a real store.
 *
 * Units — one limit model (audit §8.7)
 * --------------------------------------
 * USD is canonical. The T-002 hardcoded ETH caps (0.05 ETH/trade,
 * 0.5 ETH/24h) are kept as ETH values and converted to USD only when an ETH
 * price is supplied (getLimits({ ethPriceUsd })), so no cap value changes:
 * the caps are the same caps, expressed in one unit. The worker's USD caps
 * ($500/trade, $100/day spend, $1000/position, 5 open) are the same fields
 * in this one config. Callers that only know ETH (the swap path) pass
 * sizeEth; callers that only know USD pass sizeUsd; both are checked.
 *
 * This service never trades, never signs, never touches a wallet, and never
 * enables autonomous trading. Mode 5 stays off; this phase builds the
 * guardrails, it does not switch them on.
 */

const fs = require('fs');
const path = require('path');
const { gateStrategy } = require('./RegimeService.js');

const DEFAULT_STATE_FILE = path.join(__dirname, '..', 'data', 'risk-state.json');

// Credible simulation sources for flashloan decisions. Anything else —
// including the POST /api/flash-loan/simulate endpoint, whose "profit" is
// Math.random-based and is a demo toy, not a simulation — is untrusted and
// the gate refuses to approve on it.
const CREDIBLE_ARB_SIMULATION_SOURCES = ['tenderly', 'scanner', 'mm-quote'];

function numEnv(name, fallback) {
    const v = Number(process.env[name]);
    return Number.isFinite(v) ? v : fallback;
}

function utcDay(d = new Date()) {
    return d.toISOString().slice(0, 10);
}

function clamp(n, lo, hi) {
    return Math.min(hi, Math.max(lo, n));
}

const DEFAULT_CONFIG = {
    // Brief Engine 14 defaults.
    startingEquityUsd: 10000,
    maxTradeRiskPct: 0.005,          // 0.5% of equity per trade
    dailyLossLimitPct: 0.02,         // 2% of equity per day
    drawdownReviewPct: 0.10,         // 10% drawdown triggers a review (latched)
    maxExposurePct: 0.80,            // 80% of equity deployed at once
    maxConcentrationPct: 0.50,       // 50% of equity in one asset
    maxLeverage: 1,                  // 1x — no leverage unless configured
    minLiquidationDistancePct: 0.25, // 25% from the liquidation price
    kellyFraction: 0.25,             // quarter-Kelly
    kellyCapPct: 0.02,               // Kelly sizing never risks > 2% of equity
    atrMultiple: 2,                  // stop distance = 2x ATR by default
    // Worker legacy caps (same fields, one model — see header).
    maxPositionUsd: 1000,
    maxTradeUsd: 500,
    maxDailySpendUsd: 100,
    maxOpenPositions: 5,
    // T-002 hardcoded ETH caps — values unchanged, USD is only a view.
    maxTradeEth: 0.05,
    max24hEth: 0.5,
    // Per-bot halt (KILL_SWITCH_PLAN.md part 4).
    perBotHaltPct: 0.10,
    // Staleness (full staleness protection is Phase 2; this is the gate).
    staleDataMaxAgeMs: 5 * 60 * 1000, // 5 minutes
    // Correlation controls.
    maxCorrelation: 0.85,
    maxCorrelatedExposurePct: 0.50,
    // Flashloan arbitrage.
    minArbProfitUsd: 5,             // matches flashloanExecutionService MIN_PROFIT_USD
    maxArbGasUsd: 2,                // matches flashloanExecutionService MAX_GAS_USD
    maxArbDailyGasUsd: 20,          // daily gas budget for arb attempts
    arbFlashPremiumRate: 0.0009      // Aave v3 0.09% flash premium
};

class RiskManagementService {
    constructor(opts = {}) {
        this.config = {
            startingEquityUsd: numEnv('RISK_STARTING_EQUITY_USD', DEFAULT_CONFIG.startingEquityUsd),
            maxTradeRiskPct: numEnv('RISK_MAX_TRADE_RISK_PCT', DEFAULT_CONFIG.maxTradeRiskPct),
            dailyLossLimitPct: numEnv('RISK_DAILY_LOSS_PCT', DEFAULT_CONFIG.dailyLossLimitPct),
            drawdownReviewPct: numEnv('RISK_DRAWDOWN_REVIEW_PCT', DEFAULT_CONFIG.drawdownReviewPct),
            maxExposurePct: numEnv('RISK_MAX_EXPOSURE_PCT', DEFAULT_CONFIG.maxExposurePct),
            maxConcentrationPct: numEnv('RISK_MAX_CONCENTRATION_PCT', DEFAULT_CONFIG.maxConcentrationPct),
            maxLeverage: numEnv('RISK_MAX_LEVERAGE', DEFAULT_CONFIG.maxLeverage),
            minLiquidationDistancePct: numEnv('RISK_MIN_LIQ_DISTANCE_PCT', DEFAULT_CONFIG.minLiquidationDistancePct),
            kellyFraction: numEnv('RISK_KELLY_FRACTION', DEFAULT_CONFIG.kellyFraction),
            kellyCapPct: numEnv('RISK_KELLY_CAP_PCT', DEFAULT_CONFIG.kellyCapPct),
            atrMultiple: numEnv('RISK_ATR_MULTIPLE', DEFAULT_CONFIG.atrMultiple),
            maxPositionUsd: numEnv('RISK_MAX_POSITION_USD', DEFAULT_CONFIG.maxPositionUsd),
            maxTradeUsd: numEnv('RISK_MAX_TRADE_USD', DEFAULT_CONFIG.maxTradeUsd),
            maxDailySpendUsd: numEnv('RISK_MAX_DAILY_SPEND_USD', DEFAULT_CONFIG.maxDailySpendUsd),
            maxOpenPositions: numEnv('RISK_MAX_OPEN_POSITIONS', DEFAULT_CONFIG.maxOpenPositions),
            maxTradeEth: numEnv('RISK_MAX_TRADE_ETH', DEFAULT_CONFIG.maxTradeEth),
            max24hEth: numEnv('RISK_MAX_24H_ETH', DEFAULT_CONFIG.max24hEth),
            perBotHaltPct: numEnv('RISK_PER_BOT_HALT_PCT', DEFAULT_CONFIG.perBotHaltPct),
            staleDataMaxAgeMs: numEnv('RISK_STALE_DATA_MAX_AGE_MS', DEFAULT_CONFIG.staleDataMaxAgeMs),
            maxCorrelation: numEnv('RISK_MAX_CORRELATION', DEFAULT_CONFIG.maxCorrelation),
            maxCorrelatedExposurePct: numEnv('RISK_MAX_CORRELATED_EXPOSURE_PCT', DEFAULT_CONFIG.maxCorrelatedExposurePct),
            minArbProfitUsd: numEnv('RISK_ARB_MIN_PROFIT_USD', DEFAULT_CONFIG.minArbProfitUsd),
            maxArbGasUsd: numEnv('RISK_ARB_MAX_GAS_USD', DEFAULT_CONFIG.maxArbGasUsd),
            maxArbDailyGasUsd: numEnv('RISK_ARB_MAX_DAILY_GAS_USD', DEFAULT_CONFIG.maxArbDailyGasUsd),
            arbFlashPremiumRate: numEnv('RISK_ARB_FLASH_PREMIUM_RATE', DEFAULT_CONFIG.arbFlashPremiumRate),
            ...opts.config
        };
        // Direct opts (worker legacy env mapping) override the RISK_* env.
        // The server passes the worker's MAX_* values here so the shared
        // instance enforces exactly the limits the worker was configured with.
        for (const key of Object.keys(DEFAULT_CONFIG)) {
            if (opts[key] !== undefined) this.config[key] = opts[key];
        }

        this.stateFile = opts.stateFile || DEFAULT_STATE_FILE;
        // Injected by the server: () => killSwitchState.engaged. Absent means
        // "no global halt wired" — the gate still works, it just has no
        // external halt to honour. Tests pass their own provider.
        this.haltProvider = typeof opts.haltProvider === 'function' ? opts.haltProvider : null;
        this._corrupt = false;
        this._stateMtimeMs = 0;
        this._state = this._freshState();
        this._load();
    }

    // ----- state -----

    _freshState() {
        return {
            version: 1,
            day: utcDay(),
            equityUsd: this.config.startingEquityUsd,
            peakEquityUsd: this.config.startingEquityUsd,
            dailyPnlUsd: 0,
            dailySpendUsd: 0,
            arbDailyGasUsd: 0,
            arbAttemptsToday: 0,
            botPnl: {},      // botId -> { capitalUsd, pnlUsd }
            haltedBots: {},  // botId -> { reason, at, lossPct, capitalUsd }
            drawdownReview: { active: false, at: null, drawdownPctAtActivation: 0, clearedDrawdownPct: 0 }
        };
    }

    _load() {
        try {
            if (!fs.existsSync(this.stateFile)) return;
            const raw = fs.readFileSync(this.stateFile, 'utf8');
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) {
                throw new Error('unsupported risk-state version');
            }
            const fresh = this._freshState();
            this._state = { ...fresh, ...parsed };
            this._state.botPnl = parsed.botPnl && typeof parsed.botPnl === 'object' ? parsed.botPnl : {};
            this._state.haltedBots = parsed.haltedBots && typeof parsed.haltedBots === 'object' ? parsed.haltedBots : {};
            this._state.drawdownReview = { ...fresh.drawdownReview, ...(parsed.drawdownReview || {}) };
            this._stateMtimeMs = fs.statSync(this.stateFile).mtimeMs;
            this._rollover();
        } catch (err) {
            // Fail closed: an unreadable/corrupt state file must never be read
            // as "no losses, no halts". Every evaluation vetoes until an admin
            // clears it (resetState). Same philosophy as the kill-switch's
            // CORRUPT_STATE behaviour.
            console.error('[RiskManagementService] State file unreadable, failing closed:', err.message);
            this._corrupt = true;
        }
    }

    _refresh() {
        // Pick up writes from another process sharing this file (server +
        // standalone arb worker). Only re-reads when the file actually moved,
        // so in-memory state is never clobbered by a stale read.
        try {
            if (!fs.existsSync(this.stateFile)) return;
            const mtime = fs.statSync(this.stateFile).mtimeMs;
            if (mtime > this._stateMtimeMs) this._load();
        } catch (err) {
            console.error('[RiskManagementService] State refresh failed, failing closed:', err.message);
            this._corrupt = true;
        }
    }

    _persist() {
        try {
            fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
            const tmp = this.stateFile + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(this._state, null, 2));
            fs.renameSync(tmp, this.stateFile);
            this._stateMtimeMs = fs.statSync(this.stateFile).mtimeMs;
        } catch (err) {
            console.error('[RiskManagementService] FAILED to persist state:', err.message);
            this._corrupt = true;
        }
    }

    _rollover() {
        const today = utcDay();
        if (this._state.day !== today) {
            this._state.day = today;
            this._state.dailyPnlUsd = 0;
            this._state.dailySpendUsd = 0;
            this._state.arbDailyGasUsd = 0;
            this._state.arbAttemptsToday = 0;
        }
    }

    /** Test/support hook: wipe in-memory AND persisted state. Not an endpoint. */
    resetState() {
        this._corrupt = false;
        this._state = this._freshState();
        this._persist();
    }

    // ----- derived figures -----

    get equityUsd() { return this._state.equityUsd; }

    getDrawdownPct() {
        const peak = this._state.peakEquityUsd;
        if (!peak || peak <= 0) return 0;
        return Math.max(0, (peak - this._state.equityUsd) / peak);
    }

    isBotHalted(botId) {
        if (botId === undefined || botId === null) return false;
        this._refresh();
        return Boolean(this._state.haltedBots[String(botId)]);
    }

    getHaltedBots() {
        this._refresh();
        return JSON.parse(JSON.stringify(this._state.haltedBots));
    }

    getDailySpendUsd() {
        this._refresh();
        this._rollover();
        return this._state.dailySpendUsd;
    }

    getDailyPnlUsd() {
        this._refresh();
        this._rollover();
        return this._state.dailyPnlUsd;
    }

    // ----- sizing -----

    /**
     * Fractional-Kelly fraction for a strategy with a known edge.
     * f* = (p*b - q) / b, b = avgWin / avgLoss, q = 1 - p.
     * Returns 0 when there is no edge (f* <= 0) or the inputs are unusable —
     * a negative-expectation setup gets no size, it does not get a small one.
     */
    kellyFraction(winRate, avgWinUsd, avgLossUsd) {
        const p = Number(winRate);
        const win = Number(avgWinUsd);
        const loss = Number(avgLossUsd);
        if (![p, win, loss].every(Number.isFinite) || p <= 0 || p >= 1 || win <= 0 || loss <= 0) return 0;
        const b = win / loss;
        const fStar = (p * b - (1 - p)) / b;
        return fStar > 0 ? fStar : 0;
    }

    /**
     * Size a directional trade from the risk budget, not from the notional.
     * The risk budget is equity * min(maxTradeRiskPct, kellyFraction * f*,
     * kellyCapPct). With a stop (or ATR) the budget buys quantity =
     * budget / stop-distance; without either, the notional IS the budget
     * (you could lose all of it, so it cannot exceed the risk allowance).
     * The notional is then capped by maxPositionUsd, maxTradeUsd and any
     * remaining exposure headroom. Returns every intermediate so a caller
     * (and a test) can see exactly which cap bound the size.
     */
    sizePosition(input = {}) {
        const equity = Number(input.equityUsd ?? this._state.equityUsd);
        const entry = Number(input.entryPrice);
        const stop = input.stopLossPrice !== undefined && input.stopLossPrice !== null
            ? Number(input.stopLossPrice) : null;
        const atr = input.atr !== undefined && input.atr !== null ? Number(input.atr) : null;
        const positions = Array.isArray(input.positions) ? input.positions : [];

        let kellyF = null;
        let riskPct = this.config.maxTradeRiskPct;
        if (input.winRate !== undefined) {
            kellyF = this.kellyFraction(input.winRate, input.avgWinUsd, input.avgLossUsd);
            riskPct = Math.min(
                this.config.maxTradeRiskPct,
                this.config.kellyCapPct,
                this.config.kellyFraction * kellyF
            );
        }
        const riskBudgetUsd = Math.max(0, equity * riskPct);

        let stopDistance = null;
        if (stop !== null && Number.isFinite(entry) && Number.isFinite(stop) && entry > 0) {
            stopDistance = Math.abs(entry - stop);
        } else if (atr !== null && Number.isFinite(atr) && atr > 0) {
            stopDistance = this.config.atrMultiple * atr;
        }

        let quantity = 0;
        let notionalUsd = 0;
        let cappedBy = null;
        if (riskBudgetUsd > 0 && Number.isFinite(entry) && entry > 0) {
            if (stopDistance !== null && stopDistance > 0) {
                quantity = riskBudgetUsd / stopDistance;
                notionalUsd = quantity * entry;
            } else {
                // No stop and no ATR: the whole notional is at risk.
                notionalUsd = riskBudgetUsd;
                quantity = notionalUsd / entry;
            }
        }

        for (const cap of [
            { name: 'maxPositionUsd', value: this.config.maxPositionUsd },
            { name: 'maxTradeUsd', value: this.config.maxTradeUsd }
        ]) {
            if (notionalUsd > cap.value) {
                notionalUsd = cap.value;
                quantity = Number.isFinite(entry) && entry > 0 ? notionalUsd / entry : 0;
                cappedBy = cap.name;
            }
        }
        if (positions.length > 0 && Number.isFinite(equity) && equity > 0) {
            const deployed = positions.reduce((s, p) => s + (Number(p.valueUsd) || 0), 0);
            const headroom = Math.max(0, this.config.maxExposurePct * equity - deployed);
            if (notionalUsd > headroom) {
                notionalUsd = headroom;
                quantity = Number.isFinite(entry) && entry > 0 ? notionalUsd / entry : 0;
                cappedBy = 'maxExposurePct';
            }
        }

        return {
            notionalUsd,
            quantity,
            riskUsd: Math.min(riskBudgetUsd, stopDistance !== null ? notionalUsd * (stopDistance / entry) : notionalUsd),
            riskPct,
            kellyF,
            stopDistance,
            cappedBy
        };
    }

    /** Stop-loss suggestion: entry ∓ atrMultiple × ATR. A hook, not a mandate. */
    suggestStopLoss({ entryPrice, atr, direction = 'LONG' } = {}) {
        const entry = Number(entryPrice);
        const a = Number(atr);
        if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(a) || a <= 0) return null;
        const distance = this.config.atrMultiple * a;
        return direction === 'SHORT' ? entry + distance : entry - distance;
    }

    // ----- unified limit model -----

    /**
     * One limit model, USD canonical. The ETH caps are the same T-002 caps,
     * converted only when an ETH price is supplied — no cap value changes.
     */
    getLimits({ ethPriceUsd } = {}) {
        const c = this.config;
        const eth = Number(ethPriceUsd);
        const out = {
            maxTradeRiskUsd: c.maxTradeRiskPct * this._state.equityUsd,
            maxTradeRiskPct: c.maxTradeRiskPct,
            dailyLossLimitUsd: c.dailyLossLimitPct * this._state.equityUsd,
            dailyLossLimitPct: c.dailyLossLimitPct,
            drawdownReviewPct: c.drawdownReviewPct,
            maxExposureUsd: c.maxExposurePct * this._state.equityUsd,
            maxExposurePct: c.maxExposurePct,
            maxConcentrationUsd: c.maxConcentrationPct * this._state.equityUsd,
            maxConcentrationPct: c.maxConcentrationPct,
            maxLeverage: c.maxLeverage,
            minLiquidationDistancePct: c.minLiquidationDistancePct,
            maxPositionUsd: c.maxPositionUsd,
            maxTradeUsd: c.maxTradeUsd,
            maxDailySpendUsd: c.maxDailySpendUsd,
            maxOpenPositions: c.maxOpenPositions,
            maxTradeEth: c.maxTradeEth,
            max24hEth: c.max24hEth,
            minArbProfitUsd: c.minArbProfitUsd,
            maxArbGasUsd: c.maxArbGasUsd,
            maxArbDailyGasUsd: c.maxArbDailyGasUsd,
            perBotHaltPct: c.perBotHaltPct
        };
        if (Number.isFinite(eth) && eth > 0) {
            out.maxTradeEthUsd = c.maxTradeEth * eth;
            out.max24hEthUsd = c.max24hEth * eth;
        }
        return out;
    }

    getStatus() {
        this._refresh();
        this._rollover();
        return {
            mode: 'RISK_GATE',
            equityUsd: this._state.equityUsd,
            peakEquityUsd: this._state.peakEquityUsd,
            drawdownPct: this.getDrawdownPct(),
            drawdownReview: { ...this._state.drawdownReview },
            dailyPnlUsd: this._state.dailyPnlUsd,
            dailySpendUsd: this._state.dailySpendUsd,
            arbDailyGasUsd: this._state.arbDailyGasUsd,
            arbAttemptsToday: this._state.arbAttemptsToday,
            haltedBots: this.getHaltedBots(),
            globalHalt: this.haltProvider ? Boolean(this.haltProvider()) : false,
            corruptState: this._corrupt,
            limits: this.getLimits()
        };
    }

    // ----- shared checks -----

    _checkGlobalHalt(checks, reasons) {
        if (this.haltProvider && this.haltProvider()) {
            checks.globalHalt = { passed: false, detail: 'kill-switch engaged' };
            reasons.push('GLOBAL_HALT');
        } else {
            checks.globalHalt = { passed: true, detail: this.haltProvider ? 'kill-switch disengaged' : 'no halt provider wired' };
        }
    }

    _checkBotHalted(ctx, checks, reasons) {
        if (ctx.botId === undefined || ctx.botId === null) {
            checks.botHalted = { passed: true, detail: 'no botId supplied', skipped: true };
            return;
        }
        const halted = this.isBotHalted(ctx.botId);
        checks.botHalted = halted
            ? { passed: false, detail: `bot ${ctx.botId} halted: ${this._state.haltedBots[String(ctx.botId)].reason}` }
            : { passed: true, detail: `bot ${ctx.botId} not halted` };
        if (halted) reasons.push('BOT_HALTED');
    }

    _checkStaleData(ctx, checks, reasons) {
        if (ctx.dataValid === false) {
            checks.staleData = { passed: false, detail: 'caller flagged market data invalid' };
            reasons.push('STALE_DATA');
            return;
        }
        if (ctx.dataTimestamp !== undefined && ctx.dataTimestamp !== null) {
            const age = Date.now() - Number(ctx.dataTimestamp);
            if (!Number.isFinite(age) || age < 0 || age > this.config.staleDataMaxAgeMs) {
                checks.staleData = { passed: false, detail: `market data age ${age}ms exceeds ${this.config.staleDataMaxAgeMs}ms` };
                reasons.push('STALE_DATA');
                return;
            }
            checks.staleData = { passed: true, detail: `market data age ${age}ms` };
            return;
        }
        checks.staleData = { passed: true, detail: 'no timestamp supplied — check skipped', skipped: true };
    }

    /**
     * Phase 2: per-feed freshness. A caller that knows which feeds its
     * decision depends on passes feedHealth (feed -> { fresh }) plus the
     * requiredFeeds list; any required feed that is not fresh vetoes with
     * STALE_FEED. Callers that do not supply it get the check recorded as
     * skipped — the timestamp-based STALE_DATA check above still applies.
     */
    _checkFeedHealth(ctx, checks, reasons) {
        if (!ctx.feedHealth || !Array.isArray(ctx.requiredFeeds) || ctx.requiredFeeds.length === 0) {
            checks.feedHealth = { passed: true, detail: 'no required feeds supplied — check skipped', skipped: true };
            return;
        }
        const stale = ctx.requiredFeeds.filter((f) => !(ctx.feedHealth[f] && ctx.feedHealth[f].fresh === true));
        if (stale.length > 0) {
            checks.feedHealth = { passed: false, detail: `required feeds not fresh: ${stale.join(', ')}` };
            reasons.push('STALE_FEED');
        } else {
            checks.feedHealth = { passed: true, detail: `required feeds fresh: ${ctx.requiredFeeds.join(', ')}` };
        }
    }

    /**
     * Phase 3 — regime gate (audit §8.3): a regime can veto a strategy,
     * never force one. Only when the caller supplies BOTH a known regime
     * and a strategy id the gate table knows (services/RegimeService.js
     * STRATEGY_GATE, from the lab's allowedRegimes). Anything else is
     * recorded as skipped — the gate cannot veto what it cannot classify,
     * and an unknown regime is not a pass, it is a skip. This is a veto,
     * not a risk limit: it does not change sizing, only whether the
     * strategy may trade in this regime at all.
     */
    _checkRegimeGate(ctx, checks, reasons) {
        if (!ctx.regime || !ctx.strategyId) {
            checks.regimeGate = { passed: true, detail: 'no regime/strategy supplied — gate skipped', skipped: true };
            return;
        }
        const gate = gateStrategy(ctx.strategyId, ctx.regime);
        if (gate.skipped) {
            checks.regimeGate = { passed: true, detail: gate.reason, skipped: true };
        } else if (!gate.allowed) {
            checks.regimeGate = { passed: false, detail: gate.reason };
            reasons.push('REGIME_GATE');
        } else {
            checks.regimeGate = { passed: true, detail: gate.reason };
        }
    }

    /**
     * Phase 6 — Monte Carlo advisory (audit §8.6): a simulation attached to
     * the decision is RECORDED, never a veto and never an approval. A Monte
     * Carlo output is a distribution over hypothetical paths, not evidence
     * about this trade — it cannot block a trade (a bad tail is not a failed
     * check) and it cannot pass one (a good median is not an edge). The
     * caller supplies ctx.monteCarlo (a MonteCarloService result, or its
     * scenarios.base stats); the service only records the summary. Absent or
     * malformed simulations are recorded as skipped. This method deliberately
     * never touches `reasons`.
     */
    _checkMonteCarlo(ctx, checks, reasons) {
        const mc = ctx.monteCarlo;
        if (!mc || typeof mc !== 'object') {
            checks.monteCarlo = { passed: true, detail: 'no simulation supplied — check skipped', skipped: true };
            return;
        }
        const base = mc.scenarios && mc.scenarios.base ? mc.scenarios.base : mc;
        const es = Number(base.expectedShortfall95);
        const dd = Number(base.downsideProb);
        const v95 = Number(base.var95);
        if (!Number.isFinite(es) || !Number.isFinite(dd) || !Number.isFinite(v95)) {
            checks.monteCarlo = { passed: true, detail: 'malformed simulation supplied — ignored, check skipped', skipped: true };
            return;
        }
        checks.monteCarlo = {
            passed: true,
            skipped: false,
            detail: `simulated (advisory only): ES95 ${(es * 100).toFixed(1)}% loss, VaR95 ${(v95 * 100).toFixed(1)}%, downside prob ${(dd * 100).toFixed(1)}% — a simulation is not evidence and never vetoes`,
            simulation: { expectedShortfall95: es, var95: v95, downsideProb: dd, scenario: base.scenario || 'base' },
        };
        // Deliberately no reasons.push: advisory only.
        void reasons;
    }

    _checkDailyLoss(checks, reasons) {
        const limit = this.config.dailyLossLimitPct * this._state.equityUsd;
        const loss = -this._state.dailyPnlUsd;
        if (this._state.dailyPnlUsd < 0 && loss >= limit) {
            checks.dailyLoss = { passed: false, detail: `daily loss $${loss.toFixed(2)} at/over limit $${limit.toFixed(2)}` };
            reasons.push('DAILY_LOSS_LIMIT');
        } else {
            checks.dailyLoss = { passed: true, detail: `daily P&L $${this._state.dailyPnlUsd.toFixed(2)}, limit $${limit.toFixed(2)}` };
        }
    }

    _updateDrawdownReview() {
        const dd = this.getDrawdownPct();
        const review = this._state.drawdownReview;
        if (dd < this.config.drawdownReviewPct) {
            if (review.active || review.clearedDrawdownPct) {
                review.active = false;
                review.clearedDrawdownPct = 0;
                review.at = null;
                review.drawdownPctAtActivation = 0;
            }
            return;
        }
        // At/over threshold: latch a review unless an admin already cleared
        // THIS drawdown (within 2pp). A materially worse drawdown re-latches.
        if (!review.active && dd > (review.clearedDrawdownPct || 0) + 0.02) {
            review.active = true;
            review.at = new Date().toISOString();
            review.drawdownPctAtActivation = dd;
        }
    }

    _checkDrawdown(checks, reasons) {
        this._updateDrawdownReview();
        const dd = this.getDrawdownPct();
        if (this._state.drawdownReview.active) {
            checks.drawdown = { passed: false, detail: `drawdown ${(dd * 100).toFixed(2)}% at/over ${(this.config.drawdownReviewPct * 100).toFixed(0)}% review threshold` };
            reasons.push('DRAWDOWN_REVIEW');
        } else {
            checks.drawdown = { passed: true, detail: `drawdown ${(dd * 100).toFixed(2)}%` };
        }
    }

    /** Admin action: acknowledge the current drawdown and allow trading to resume. */
    clearDrawdownReview() {
        this._refresh();
        const dd = this.getDrawdownPct();
        this._state.drawdownReview.active = false;
        this._state.drawdownReview.clearedDrawdownPct = dd;
        this._state.drawdownReview.at = new Date().toISOString();
        this._persist();
        return { cleared: true, drawdownPct: dd };
    }

    // ----- directional trade decision -----

    /**
     * The independent veto gate for directional trades.
     * ctx: { botId, sizeUsd, sizeEth, ethPriceUsd, spend24hEth, equityUsd,
     *   entryPrice, stopLossPrice, requireStopLoss, leverage, liquidationPrice,
     *   currentPrice, atr, winRate, avgWinUsd, avgLossUsd,
     *   positions: [{token, valueUsd}], correlations: {token: 0..1},
     *   dataTimestamp, dataValid, isNewStrategy, paperMode,
     *   monteCarlo: MonteCarloService result (advisory only, never a veto) }
     * Every check that cannot run on the supplied inputs is recorded as
     * skipped, never silently passed — a caller can see exactly what was and
     * was not verified.
     */
    evaluateTrade(ctx = {}) {
        this._refresh();
        this._rollover();
        const checks = {};
        const reasons = [];

        if (this._corrupt) {
            return {
                approved: false,
                reasons: ['STATE_CORRUPT'],
                checks: { state: { passed: false, detail: 'risk state file unreadable — failing closed' } },
                sized: null,
                limits: this.getLimits({ ethPriceUsd: ctx.ethPriceUsd })
            };
        }

        this._checkGlobalHalt(checks, reasons);
        this._checkBotHalted(ctx, checks, reasons);
        this._checkStaleData(ctx, checks, reasons);
        this._checkFeedHealth(ctx, checks, reasons);
        this._checkRegimeGate(ctx, checks, reasons);
        this._checkMonteCarlo(ctx, checks, reasons);
        this._checkDailyLoss(checks, reasons);
        this._checkDrawdown(checks, reasons);

        const equity = Number(ctx.equityUsd ?? this._state.equityUsd);
        const sizeUsd = ctx.sizeUsd !== undefined && ctx.sizeUsd !== null ? Number(ctx.sizeUsd) : null;
        const sizeEth = ctx.sizeEth !== undefined && ctx.sizeEth !== null ? Number(ctx.sizeEth) : null;

        // New strategies start in paper mode (brief Engine 14).
        if (ctx.isNewStrategy === true && ctx.paperMode === false) {
            checks.newStrategy = { passed: false, detail: 'new strategy must start in paper mode' };
            reasons.push('NEW_STRATEGY_PAPER_ONLY');
        } else {
            checks.newStrategy = { passed: true, detail: 'not a new live strategy', skipped: ctx.isNewStrategy !== true };
        }

        // Daily spend ceiling (worker legacy cap, now in the one limit model).
        if (sizeUsd !== null && Number.isFinite(sizeUsd)) {
            if (this._state.dailySpendUsd + sizeUsd > this.config.maxDailySpendUsd) {
                checks.dailySpend = { passed: false, detail: `daily spend $${this._state.dailySpendUsd.toFixed(2)} + $${sizeUsd.toFixed(2)} exceeds $${this.config.maxDailySpendUsd}` };
                reasons.push('DAILY_SPEND_LIMIT');
            } else {
                checks.dailySpend = { passed: true, detail: `daily spend $${this._state.dailySpendUsd.toFixed(2)} + $${sizeUsd.toFixed(2)} within $${this.config.maxDailySpendUsd}` };
            }
            if (sizeUsd > this.config.maxTradeUsd) {
                checks.maxTradeUsd = { passed: false, detail: `$${sizeUsd.toFixed(2)} exceeds $${this.config.maxTradeUsd}` };
                reasons.push('MAX_TRADE_USD');
            } else {
                checks.maxTradeUsd = { passed: true, detail: `$${sizeUsd.toFixed(2)} within $${this.config.maxTradeUsd}` };
            }
        } else {
            checks.dailySpend = { passed: true, detail: 'no USD size supplied — check skipped', skipped: true };
            checks.maxTradeUsd = { passed: true, detail: 'no USD size supplied — check skipped', skipped: true };
        }

        // Maximum trade risk: the dollars actually at risk, not the notional.
        // With a stop, risk = size * |entry - stop| / entry; without one, the
        // whole notional is at risk.
        if (sizeUsd !== null && Number.isFinite(sizeUsd)) {
            const entry = Number(ctx.entryPrice);
            const stop = ctx.stopLossPrice !== undefined && ctx.stopLossPrice !== null ? Number(ctx.stopLossPrice) : null;
            let riskUsd = sizeUsd;
            if (Number.isFinite(entry) && entry > 0 && stop !== null && Number.isFinite(stop)) {
                riskUsd = sizeUsd * (Math.abs(entry - stop) / entry);
            }
            const cap = this.config.maxTradeRiskPct * equity;
            if (riskUsd > cap) {
                checks.maxTradeRisk = { passed: false, detail: `trade risk $${riskUsd.toFixed(2)} exceeds ${(this.config.maxTradeRiskPct * 100).toFixed(2)}% of equity ($${cap.toFixed(2)})` };
                reasons.push('MAX_TRADE_RISK');
            } else {
                checks.maxTradeRisk = { passed: true, detail: `trade risk $${riskUsd.toFixed(2)} within $${cap.toFixed(2)}` };
            }
        } else {
            checks.maxTradeRisk = { passed: true, detail: 'no USD size supplied — check skipped', skipped: true };
        }

        // Exposure + concentration (needs a portfolio view; skipped without one).
        const positions = Array.isArray(ctx.positions) ? ctx.positions : [];
        if (positions.length > 0 && sizeUsd !== null && Number.isFinite(sizeUsd)) {
            const deployed = positions.reduce((s, p) => s + (Number(p.valueUsd) || 0), 0);
            const exposureCap = this.config.maxExposurePct * equity;
            if (deployed + sizeUsd > exposureCap) {
                checks.exposure = { passed: false, detail: `deployed $${deployed.toFixed(2)} + $${sizeUsd.toFixed(2)} exceeds ${(this.config.maxExposurePct * 100).toFixed(0)}% of equity ($${exposureCap.toFixed(2)})` };
                reasons.push('EXPOSURE_LIMIT');
            } else {
                checks.exposure = { passed: true, detail: `deployed $${deployed.toFixed(2)} + $${sizeUsd.toFixed(2)} within $${exposureCap.toFixed(2)}` };
            }
            const token = ctx.token ? String(ctx.token) : null;
            if (token) {
                const sameAsset = positions.filter(p => String(p.token) === token)
                    .reduce((s, p) => s + (Number(p.valueUsd) || 0), 0);
                const concCap = this.config.maxConcentrationPct * equity;
                if (sameAsset + sizeUsd > concCap) {
                    checks.concentration = { passed: false, detail: `${token} $${sameAsset.toFixed(2)} + $${sizeUsd.toFixed(2)} exceeds ${(this.config.maxConcentrationPct * 100).toFixed(0)}% of equity ($${concCap.toFixed(2)})` };
                    reasons.push('CONCENTRATION_LIMIT');
                } else {
                    checks.concentration = { passed: true, detail: `${token} $${sameAsset.toFixed(2)} + $${sizeUsd.toFixed(2)} within $${concCap.toFixed(2)}` };
                }
            } else {
                checks.concentration = { passed: true, detail: 'no token supplied — check skipped', skipped: true };
            }
        } else {
            checks.exposure = { passed: true, detail: 'no portfolio view supplied — check skipped', skipped: true };
            checks.concentration = { passed: true, detail: 'no portfolio view supplied — check skipped', skipped: true };
        }

        // Correlation: only when the caller supplies correlations (Phase 3
        // regime work will produce them; the gate cannot invent them).
        if (ctx.correlations && typeof ctx.correlations === 'object' && positions.length > 0 && sizeUsd !== null) {
            const token = ctx.token ? String(ctx.token) : null;
            let correlatedValue = 0;
            for (const p of positions) {
                const corr = Number(ctx.correlations[String(p.token)] ?? 0);
                if (Number.isFinite(corr) && corr >= this.config.maxCorrelation) {
                    correlatedValue += Number(p.valueUsd) || 0;
                }
            }
            const cap = this.config.maxCorrelatedExposurePct * equity;
            if (correlatedValue + sizeUsd > cap) {
                checks.correlation = { passed: false, detail: `correlated exposure $${correlatedValue.toFixed(2)} + $${sizeUsd.toFixed(2)} exceeds ${(this.config.maxCorrelatedExposurePct * 100).toFixed(0)}% of equity ($${cap.toFixed(2)})` };
                reasons.push('CORRELATED_EXPOSURE');
            } else {
                checks.correlation = { passed: true, detail: `correlated exposure $${correlatedValue.toFixed(2)} within $${cap.toFixed(2)}` };
            }
        } else {
            checks.correlation = { passed: true, detail: 'no correlations supplied — check skipped', skipped: true };
        }

        // Leverage + liquidation distance.
        const leverage = ctx.leverage !== undefined && ctx.leverage !== null ? Number(ctx.leverage) : 1;
        if (Number.isFinite(leverage) && leverage > this.config.maxLeverage) {
            checks.leverage = { passed: false, detail: `leverage ${leverage}x exceeds ${this.config.maxLeverage}x` };
            reasons.push('LEVERAGE_LIMIT');
        } else {
            checks.leverage = { passed: true, detail: `leverage ${Number.isFinite(leverage) ? leverage : 1}x within ${this.config.maxLeverage}x` };
        }
        if (Number.isFinite(leverage) && leverage > 1 &&
            ctx.liquidationPrice !== undefined && ctx.currentPrice !== undefined) {
            const liq = Number(ctx.liquidationPrice);
            const cur = Number(ctx.currentPrice);
            if (Number.isFinite(liq) && Number.isFinite(cur) && cur > 0) {
                const distance = Math.abs(cur - liq) / cur;
                if (distance < this.config.minLiquidationDistancePct) {
                    checks.liquidation = { passed: false, detail: `liquidation distance ${(distance * 100).toFixed(1)}% under ${(this.config.minLiquidationDistancePct * 100).toFixed(0)}% minimum` };
                    reasons.push('LIQUIDATION_RISK');
                } else {
                    checks.liquidation = { passed: true, detail: `liquidation distance ${(distance * 100).toFixed(1)}%` };
                }
            } else {
                checks.liquidation = { passed: true, detail: 'unusable liquidation/current price — check skipped', skipped: true };
            }
        } else {
            checks.liquidation = { passed: true, detail: 'spot (leverage 1) or no liquidation price — not applicable', skipped: true };
        }

        // Stop-loss requirement (only when the caller asks for it).
        if (ctx.requireStopLoss === true) {
            if (ctx.stopLossPrice === undefined || ctx.stopLossPrice === null) {
                checks.stopLoss = { passed: false, detail: 'stop-loss required but none supplied' };
                reasons.push('NO_STOP_LOSS');
            } else {
                checks.stopLoss = { passed: true, detail: `stop-loss at ${ctx.stopLossPrice}` };
            }
        } else {
            checks.stopLoss = { passed: true, detail: 'stop-loss not required for this path', skipped: true };
        }

        // T-002 ETH caps (values unchanged; the swap path enforces them too —
        // this is the same check in the one limit model, not a second cap).
        if (sizeEth !== null && Number.isFinite(sizeEth)) {
            if (sizeEth > this.config.maxTradeEth) {
                checks.maxTradeEth = { passed: false, detail: `${sizeEth} ETH exceeds ${this.config.maxTradeEth} ETH` };
                reasons.push('MAX_TRADE_ETH');
            } else {
                checks.maxTradeEth = { passed: true, detail: `${sizeEth} ETH within ${this.config.maxTradeEth} ETH` };
            }
            const spend24h = Number(ctx.spend24hEth ?? 0);
            if (spend24h + sizeEth > this.config.max24hEth) {
                checks.max24hEth = { passed: false, detail: `24h spend ${spend24h} + ${sizeEth} ETH exceeds ${this.config.max24hEth} ETH` };
                reasons.push('MAX_24H_ETH');
            } else {
                checks.max24hEth = { passed: true, detail: `24h spend ${spend24h} + ${sizeEth} ETH within ${this.config.max24hEth} ETH` };
            }
        } else {
            checks.maxTradeEth = { passed: true, detail: 'no ETH size supplied — check skipped', skipped: true };
            checks.max24hEth = { passed: true, detail: 'no ETH size supplied — check skipped', skipped: true };
        }

        // Kelly edge: only when the caller supplies strategy statistics.
        if (ctx.winRate !== undefined) {
            const f = this.kellyFraction(ctx.winRate, ctx.avgWinUsd, ctx.avgLossUsd);
            if (f <= 0) {
                checks.kellyEdge = { passed: false, detail: 'supplied strategy statistics show no edge (Kelly f* <= 0)' };
                reasons.push('NO_KELLY_EDGE');
            } else {
                checks.kellyEdge = { passed: true, detail: `Kelly f* ${f.toFixed(4)}` };
            }
        } else {
            checks.kellyEdge = { passed: true, detail: 'no strategy statistics supplied — check skipped', skipped: true };
        }

        let sized = null;
        if (ctx.entryPrice !== undefined) {
            sized = this.sizePosition({
                equityUsd: equity,
                entryPrice: ctx.entryPrice,
                stopLossPrice: ctx.stopLossPrice,
                atr: ctx.atr,
                winRate: ctx.winRate,
                avgWinUsd: ctx.avgWinUsd,
                avgLossUsd: ctx.avgLossUsd,
                positions
            });
        }

        return {
            approved: reasons.length === 0,
            reasons,
            checks,
            sized,
            limits: this.getLimits({ ethPriceUsd: ctx.ethPriceUsd })
        };
    }

    // ----- flashloan arbitrage decision -----

    /**
     * The risk decision for atomic flashloan arbitrage.
     *
     * Different shape from a directional trade, so it gets its own path:
     * the loan is borrowed and repaid inside one transaction (Aave v3), and
     * an unprofitable route reverts the whole thing — the only cost is gas.
     * There is no position, no market exposure, no leverage and no
     * liquidation, so those checks are recorded as not-applicable rather
     * than passed. The ETH trade caps do not apply to the borrowed
     * principal either: it is not the arena's capital, it is repaid or the
     * transaction reverts. What is at risk is gas, so gas is what is capped.
     *
     * ctx: { grossProfitUsd (or expectedProfitUsd), premiumUsd, gasUsd,
     *   slippageUsd, simulatedAt (ms), simulationSource,
     *   contractAddress, allowlistedContracts: string[],
     *   botId, ethPriceUsd }
     *
     * Refuses approval when the simulation, the cost components or the
     * limits are missing or stale. A missing slippage figure is flagged
     * (slippageUnknown) rather than a veto — the scanner supplies it, the
     * mm-quote path does not — but the margin check then runs on the
     * optimistic (zero-slippage) number and says so in the decision.
     */
    evaluateFlashloanTrade(ctx = {}) {
        this._refresh();
        this._rollover();
        const checks = {};
        const reasons = [];

        if (this._corrupt) {
            return {
                approved: false,
                reasons: ['STATE_CORRUPT'],
                checks: { state: { passed: false, detail: 'risk state file unreadable — failing closed' } },
                netProfitUsd: null,
                costs: null,
                limits: this.getLimits({ ethPriceUsd: ctx.ethPriceUsd })
            };
        }

        this._checkGlobalHalt(checks, reasons);
        this._checkBotHalted(ctx, checks, reasons);
        this._checkDailyLoss(checks, reasons);
        this._checkDrawdown(checks, reasons);

        // Simulation: present, fresh, and from a credible source.
        if (ctx.simulatedAt === undefined || ctx.simulatedAt === null) {
            checks.simulation = { passed: false, detail: 'no simulation timestamp supplied' };
            reasons.push('ARB_SIMULATION_MISSING');
        } else {
            const age = Date.now() - Number(ctx.simulatedAt);
            if (!Number.isFinite(age) || age < 0 || age > this.config.staleDataMaxAgeMs) {
                checks.simulation = { passed: false, detail: `simulation age ${age}ms exceeds ${this.config.staleDataMaxAgeMs}ms` };
                reasons.push('ARB_SIMULATION_STALE');
            } else {
                checks.simulation = { passed: true, detail: `simulation age ${age}ms` };
            }
        }
        const source = ctx.simulationSource ? String(ctx.simulationSource) : null;
        if (!source || !CREDIBLE_ARB_SIMULATION_SOURCES.includes(source)) {
            checks.simulationSource = {
                passed: false,
                detail: source
                    ? `simulation source '${source}' is not credible (credible: ${CREDIBLE_ARB_SIMULATION_SOURCES.join(', ')}). The /api/flash-loan/simulate endpoint is not a source: its profit is Math.random-based.`
                    : 'no simulation source supplied'
            };
            reasons.push('ARB_SIMULATION_UNTRUSTED');
        } else {
            checks.simulationSource = { passed: true, detail: `source '${source}'` };
        }

        // Phase 2 — orderbook depth: when the caller supplies it, a stale
        // book vetoes (an arb priced on a dead book is not an opportunity).
        // When fresh, the depth is recorded so the decision shows what
        // liquidity the trade was sized against. Absent means the check is
        // skipped (recorded, never silently passed). No minimum-depth veto
        // is set here — that threshold is a policy decision for Dan, not
        // something this phase invents.
        if (ctx.orderbook !== undefined && ctx.orderbook !== null) {
            const ob = ctx.orderbook;
            if (ob.fresh !== true) {
                checks.orderbook = { passed: false, detail: `orderbook depth stale/unavailable (fetchedAt ${ob.fetchedAt ?? 'never'})` };
                reasons.push('STALE_ORDERBOOK');
            } else {
                checks.orderbook = { passed: true, detail: `orderbook depth $${Number(ob.depthUsd || 0).toFixed(2)} within 1% (source ${ob.source || 'unknown'})` };
            }
        } else {
            checks.orderbook = { passed: true, detail: 'no orderbook depth supplied — check skipped', skipped: true };
        }

        // Cost components: the gate computes net itself from the parts; it
        // never trusts a caller-supplied "net profit" figure.
        const gross = ctx.grossProfitUsd !== undefined && ctx.grossProfitUsd !== null
            ? Number(ctx.grossProfitUsd)
            : (ctx.expectedProfitUsd !== undefined && ctx.expectedProfitUsd !== null
                ? Number(ctx.expectedProfitUsd) : null);
        const premium = ctx.premiumUsd !== undefined && ctx.premiumUsd !== null ? Number(ctx.premiumUsd) : null;
        const gas = ctx.gasUsd !== undefined && ctx.gasUsd !== null ? Number(ctx.gasUsd) : null;
        const slippage = ctx.slippageUsd !== undefined && ctx.slippageUsd !== null ? Number(ctx.slippageUsd) : null;
        const missing = [];
        if (gross === null || !Number.isFinite(gross)) missing.push('grossProfitUsd');
        if (premium === null || !Number.isFinite(premium)) missing.push('premiumUsd');
        if (gas === null || !Number.isFinite(gas)) missing.push('gasUsd');
        if (missing.length > 0) {
            checks.costs = { passed: false, detail: `missing cost components: ${missing.join(', ')}` };
            reasons.push('ARB_COSTS_MISSING');
        } else {
            checks.costs = { passed: true, detail: `gross $${gross.toFixed(2)} - premium $${premium.toFixed(2)} - gas $${gas.toFixed(2)}${slippage !== null ? ` - slippage $${slippage.toFixed(2)}` : ' - slippage unknown (treated as $0, flagged)'}` };
        }
        const slippageUnknown = slippage === null;
        const netProfitUsd = (gross !== null && premium !== null && gas !== null)
            ? gross - premium - gas - (slippage !== null ? slippage : 0)
            : null;

        if (gas !== null && Number.isFinite(gas)) {
            if (gas > this.config.maxArbGasUsd) {
                checks.gasCap = { passed: false, detail: `gas $${gas.toFixed(2)} exceeds $${this.config.maxArbGasUsd}` };
                reasons.push('ARB_GAS_TOO_HIGH');
            } else {
                checks.gasCap = { passed: true, detail: `gas $${gas.toFixed(2)} within $${this.config.maxArbGasUsd}` };
            }
            if (this._state.arbDailyGasUsd + gas > this.config.maxArbDailyGasUsd) {
                checks.dailyGasBudget = { passed: false, detail: `arb gas today $${this._state.arbDailyGasUsd.toFixed(2)} + $${gas.toFixed(2)} exceeds $${this.config.maxArbDailyGasUsd}` };
                reasons.push('ARB_DAILY_GAS_LIMIT');
            } else {
                checks.dailyGasBudget = { passed: true, detail: `arb gas today $${this._state.arbDailyGasUsd.toFixed(2)} + $${gas.toFixed(2)} within $${this.config.maxArbDailyGasUsd}` };
            }
        } else {
            checks.gasCap = { passed: true, detail: 'no gas figure — check skipped', skipped: true };
            checks.dailyGasBudget = { passed: true, detail: 'no gas figure — check skipped', skipped: true };
        }

        if (netProfitUsd !== null) {
            if (netProfitUsd < this.config.minArbProfitUsd) {
                checks.margin = { passed: false, detail: `net profit $${netProfitUsd.toFixed(2)} below minimum $${this.config.minArbProfitUsd}` };
                reasons.push('ARB_INSUFFICIENT_MARGIN');
            } else {
                checks.margin = { passed: true, detail: `net profit $${netProfitUsd.toFixed(2)} at/over minimum $${this.config.minArbProfitUsd}${slippageUnknown ? ' (slippage unknown — optimistic)' : ''}` };
            }
        } else {
            checks.margin = { passed: true, detail: 'net profit not computable — see costs check', skipped: true };
        }

        // Contract allowlist: enforced when configured; Phase 8 owns the
        // enforcement plumbing (tx simulation + allowlist config). When no
        // allowlist is configured the check is skipped and the decision says
        // so — it is not silently passed.
        if (Array.isArray(ctx.allowlistedContracts) && ctx.allowlistedContracts.length > 0) {
            const addr = ctx.contractAddress ? String(ctx.contractAddress).toLowerCase() : null;
            const allowed = ctx.allowlistedContracts.map(a => String(a).toLowerCase());
            if (!addr || !allowed.includes(addr)) {
                checks.allowlist = { passed: false, detail: `contract ${ctx.contractAddress || '(none supplied)'} is not on the allowlist` };
                reasons.push('CONTRACT_NOT_ALLOWLISTED');
            } else {
                checks.allowlist = { passed: true, detail: `contract ${ctx.contractAddress} is allowlisted` };
            }
        } else {
            checks.allowlist = { passed: true, detail: 'no contract allowlist configured — check skipped (Phase 8 owns allowlist enforcement)', skipped: true };
        }

        // Not applicable to an atomic trade — recorded, not passed.
        for (const name of ['exposure', 'concentration', 'correlation', 'leverage', 'liquidation', 'stopLoss']) {
            checks[name] = { passed: true, detail: 'not applicable to an atomic flashloan trade (no position held)', skipped: true, notApplicable: true };
        }
        checks.ethCaps = { passed: true, detail: 'not applicable: the borrowed principal is repaid atomically or the transaction reverts; only gas is at risk', skipped: true, notApplicable: true };

        return {
            approved: reasons.length === 0,
            reasons,
            checks,
            netProfitUsd,
            costs: { grossProfitUsd: gross, premiumUsd: premium, gasUsd: gas, slippageUsd: slippage, slippageUnknown },
            limits: this.getLimits({ ethPriceUsd: ctx.ethPriceUsd })
        };
    }

    // ----- recording outcomes -----

    /**
     * Record a realised trade result. Feeds the daily-loss limit, the
     * equity/peak/drawdown tracking, and the per-bot halt. Call after every
     * fill/close with the REALISED P&L (ledger figure, not an estimate).
     * Returns what tripped, if anything.
     */
    recordTradeResult({ botId, botCapitalUsd, pnlUsd } = {}) {
        this._refresh();
        this._rollover();
        const pnl = Number(pnlUsd);
        const out = { halted: false, botHalted: false, dailyPnlUsd: this._state.dailyPnlUsd, drawdownPct: this.getDrawdownPct(), equityUsd: this._state.equityUsd };
        if (!Number.isFinite(pnl)) return out;
        this._state.dailyPnlUsd += pnl;
        this._state.equityUsd += pnl;
        if (this._state.equityUsd > this._state.peakEquityUsd) {
            this._state.peakEquityUsd = this._state.equityUsd;
        }
        if (botId !== undefined && botId !== null) {
            const id = String(botId);
            const prev = this._state.botPnl[id] || { capitalUsd: null, pnlUsd: 0 };
            const capital = Number.isFinite(Number(botCapitalUsd)) ? Number(botCapitalUsd)
                : (Number.isFinite(Number(prev.capitalUsd)) ? Number(prev.capitalUsd) : null);
            prev.capitalUsd = capital;
            prev.pnlUsd = (Number(prev.pnlUsd) || 0) + pnl;
            this._state.botPnl[id] = prev;
            // Per-bot 10% loss halt: realised+unrealised loss past 10% of the
            // bot's capital halts it. It stays halted until an admin resumes
            // it explicitly (resumeBot) — never auto-resumes.
            if (capital !== null && capital > 0 && prev.pnlUsd < 0 &&
                -prev.pnlUsd >= this.config.perBotHaltPct * capital &&
                !this._state.haltedBots[id]) {
                this._state.haltedBots[id] = {
                    reason: 'PER_BOT_LOSS_HALT',
                    at: new Date().toISOString(),
                    lossPct: -prev.pnlUsd / capital,
                    capitalUsd: capital
                };
                out.botHalted = true;
                out.halted = true;
            }
        }
        this._updateDrawdownReview();
        out.dailyPnlUsd = this._state.dailyPnlUsd;
        out.drawdownPct = this.getDrawdownPct();
        out.equityUsd = this._state.equityUsd;
        out.halted = out.botHalted || this._state.drawdownReview.active;
        this._persist();
        return out;
    }

    /** Record USD spend against the daily spend ceiling (worker path). */
    recordSpend({ usd } = {}) {
        this._refresh();
        this._rollover();
        const amount = Number(usd);
        if (Number.isFinite(amount) && amount > 0) {
            this._state.dailySpendUsd += amount;
            this._persist();
        }
        return { dailySpendUsd: this._state.dailySpendUsd };
    }

    /**
     * Record a flashloan attempt after it settles. Gas is spent whether the
     * transaction succeeded or reverted (a revert still pays gas), so the
     * gas budget is charged on every attempt. netProfitUsd is the gate's
     * computed net on success, or -gasUsd on a revert.
     */
    recordArbAttempt({ gasUsd, netProfitUsd } = {}) {
        this._refresh();
        this._rollover();
        // P&L first (recordTradeResult refreshes + persists), then the gas
        // counters, then one final persist — so a refresh inside the P&L
        // call can never wipe the gas update.
        let result = null;
        if (Number.isFinite(Number(netProfitUsd))) {
            result = this.recordTradeResult({ pnlUsd: Number(netProfitUsd) });
        }
        const gas = Number(gasUsd);
        if (Number.isFinite(gas) && gas > 0) {
            this._state.arbDailyGasUsd += gas;
            this._state.arbAttemptsToday += 1;
        }
        this._persist();
        return {
            arbDailyGasUsd: this._state.arbDailyGasUsd,
            arbAttemptsToday: this._state.arbAttemptsToday,
            dailyPnlUsd: this._state.dailyPnlUsd,
            result
        };
    }

    /**
     * Admin action: resume a halted bot. Clears the halt AND resets that
     * bot's tracked loss to zero — the admin is deliberately restarting it,
     * so the old loss must not re-halt it on the next losing trade.
     */
    resumeBot(botId) {
        this._refresh();
        if (botId === undefined || botId === null) return { resumed: false, reason: 'no botId' };
        const id = String(botId);
        if (!this._state.haltedBots[id]) return { resumed: false, reason: 'bot is not halted' };
        delete this._state.haltedBots[id];
        if (this._state.botPnl[id]) this._state.botPnl[id].pnlUsd = 0;
        this._persist();
        return { resumed: true, botId: id };
    }
}

module.exports = RiskManagementService;
module.exports.DEFAULT_CONFIG = DEFAULT_CONFIG;
module.exports.CREDIBLE_ARB_SIMULATION_SOURCES = CREDIBLE_ARB_SIMULATION_SOURCES;
