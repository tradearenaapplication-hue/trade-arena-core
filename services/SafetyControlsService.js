/**
 * SafetyControlsService — per-address Safety Controls state transitions.
 *
 * UI fixes, 2026-12-01. Pure functions, zero imports (UMD, like
 * EvolutionService): the server owns persistence (db.saveSafetyState) and
 * the client owns rendering; this module is the one place the semantics
 * live, so the server endpoints, the swap-path check and the tests all
 * agree on what a limit increase, a take-a-break and a cooling-off mean.
 *
 * The semantics are copied verbatim from SafetyControlsEngine in
 * trading-engine.js (which the browser never loads — see the UI-fixes
 * report for why loading that file was rejected): default $50 daily loss
 * limit, decreases immediate, increases take effect after a compulsory
 * 24-hour delay, take-a-break locks trading until the chosen time,
 * hitting the daily loss limit twice in 7 days escalates to an
 * un-overrideable 7-day cool-off. Nothing here invents new risk
 * semantics, and nothing here touches the risk caps (0.05 ETH/trade,
 * 0.5 ETH/24h) or the kill-switch — those live in the risk service and
 * the kill-switch state and are consulted separately.
 *
 * State shape (all timestamps are epoch ms):
 *   {
 *     dailyLossLimit: 50,            // effective limit in USD
 *     pendingLossLimit: null,        // increase waiting out its 24h delay
 *     limitIncreaseEffectiveAt: 0,   // when the pending increase applies
 *     dailyLossHits: [],             // timestamps of limit breaches (7d window)
 *     coolingUntil: 0,              // trading locked until this time
 *     coolingReason: null,          // 'USER_TAKE_A_BREAK' | 'SELF_EXCLUSION_7D' | 'DAILY_LOSS_LIMIT' | 'ESCALATED_7D'
 *     coolingEscalated: false       // true only for the 7-day escalated lock
 *   }
 *
 * Functions mutate the state object passed in (it is always a freshly
 * loaded copy from the db, or a fresh default) and return a result
 * object. `now` is an explicit parameter so tests can time-travel
 * without touching Date.
 */
(function (root, factory) {
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = factory();
    } else {
        root.SafetyControlsService = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var DAY_MS = 24 * 60 * 60 * 1000;
    var HOUR_MS = 60 * 60 * 1000;

    function defaultSafetyState() {
        return {
            dailyLossLimit: 50.00,
            pendingLossLimit: null,
            limitIncreaseEffectiveAt: 0,
            dailyLossHits: [],
            coolingUntil: 0,
            coolingReason: null,
            coolingEscalated: false
        };
    }

    // A state loaded from the db may predate a field (older rows) or carry
    // junk; normalise it so every later function can assume the shape.
    function normaliseState(state) {
        var s = (state && typeof state === 'object') ? state : {};
        var out = defaultSafetyState();
        if (typeof s.dailyLossLimit === 'number' && isFinite(s.dailyLossLimit) && s.dailyLossLimit > 0) out.dailyLossLimit = s.dailyLossLimit;
        if (typeof s.pendingLossLimit === 'number' && isFinite(s.pendingLossLimit) && s.pendingLossLimit > 0) out.pendingLossLimit = s.pendingLossLimit;
        if (typeof s.limitIncreaseEffectiveAt === 'number' && isFinite(s.limitIncreaseEffectiveAt)) out.limitIncreaseEffectiveAt = s.limitIncreaseEffectiveAt;
        if (Array.isArray(s.dailyLossHits)) out.dailyLossHits = s.dailyLossHits.filter(function (t) { return typeof t === 'number' && isFinite(t); });
        if (typeof s.coolingUntil === 'number' && isFinite(s.coolingUntil)) out.coolingUntil = s.coolingUntil;
        if (typeof s.coolingReason === 'string') out.coolingReason = s.coolingReason;
        if (s.coolingEscalated === true) out.coolingEscalated = true;
        return out;
    }

    // Apply a due pending increase. Returns the effective limit.
    function getEffectiveDailyLossLimit(state, now) {
        var t = (typeof now === 'number') ? now : Date.now();
        if (state.pendingLossLimit !== null && t >= state.limitIncreaseEffectiveAt) {
            state.dailyLossLimit = state.pendingLossLimit;
            state.pendingLossLimit = null;
        }
        return state.dailyLossLimit;
    }

    // Decrease: immediate. Increase: pending, effective after 24 hours.
    function requestLimitIncrease(state, newLimit, now) {
        var t = (typeof now === 'number') ? now : Date.now();
        var num = Number(newLimit);
        if (isNaN(num) || num <= 0) return { success: false, error: 'Invalid loss limit' };
        if (num <= state.dailyLossLimit) {
            state.dailyLossLimit = num;
            state.pendingLossLimit = null;
            return { success: true, immediate: true, limit: num };
        }
        state.pendingLossLimit = num;
        state.limitIncreaseEffectiveAt = t + DAY_MS;
        return {
            success: true,
            immediate: false,
            currentLimit: state.dailyLossLimit,
            pendingLimit: num,
            effectiveAt: state.limitIncreaseEffectiveAt
        };
    }

    // Record a daily-loss-limit breach. Hits within the same hour count
    // once (debounce). Two hits inside 7 days escalate to an
    // un-overrideable 7-day cool-off; a single hit locks 24 hours.
    function recordDailyLossHit(state, now) {
        var t = (typeof now === 'number') ? now : Date.now();
        var sevenDaysAgo = t - (7 * DAY_MS);
        state.dailyLossHits = (state.dailyLossHits || []).filter(function (ts) { return ts >= sevenDaysAgo; });
        if (!state.dailyLossHits.some(function (ts) { return t - ts < HOUR_MS; })) {
            state.dailyLossHits.push(t);
        }
        if (state.dailyLossHits.length >= 2) {
            state.coolingUntil = t + (7 * DAY_MS);
            state.coolingReason = 'ESCALATED_7D';
            state.coolingEscalated = true;
        } else {
            state.coolingUntil = Math.max(state.coolingUntil, t + DAY_MS);
            state.coolingReason = 'DAILY_LOSS_LIMIT';
            state.coolingEscalated = false;
        }
        return {
            success: true,
            hits: state.dailyLossHits.length,
            coolingUntil: state.coolingUntil,
            coolingReason: state.coolingReason,
            coolingEscalated: state.coolingEscalated
        };
    }

    // Lock trading until now + hours. A longer lock never shortens an
    // existing one. Overriding an escalated lock is impossible — only a
    // fresh take-a-break can set the reason, and it clears escalation.
    function triggerTakeABreak(state, durationHours, now) {
        var t = (typeof now === 'number') ? now : Date.now();
        var hours = Number(durationHours) || 24;
        if (hours < 1) hours = 1;
        if (hours > 24 * 30) hours = 24 * 30;
        state.coolingUntil = Math.max(state.coolingUntil, t + (hours * HOUR_MS));
        state.coolingReason = hours >= 168 ? 'SELF_EXCLUSION_7D' : 'USER_TAKE_A_BREAK';
        state.coolingEscalated = false;
        return { success: true, coolingUntil: state.coolingUntil, reason: state.coolingReason };
    }

    // Clear a cooling-off lock. Refused while escalated (7-day lock from
    // two daily-loss hits in 7 days cannot be overridden by the user).
    function overrideCoolingOff(state, now) {
        if (state.coolingEscalated) {
            return { success: false, error: 'Override disabled: Safety Controls escalated 7-day cool-off due to multiple loss limit breaches in 7 days.' };
        }
        state.coolingUntil = 0;
        state.coolingReason = null;
        return { success: true, coolingUntil: 0 };
    }

    // The block check the client AUTO loop and the swap path both use.
    // Cooling-off blocks first; otherwise a daily net P&L at or below the
    // negative effective limit blocks and records the hit (which may
    // escalate). Pure except for that recorded hit, which is the engine's
    // own behaviour.
    function isTradeExecutionBlocked(state, dailyNetPnl, now) {
        var t = (typeof now === 'number') ? now : Date.now();
        if (t < state.coolingUntil) {
            return {
                blocked: true,
                reason: state.coolingReason || 'COOLING_OFF',
                coolingUntil: state.coolingUntil,
                escalated: state.coolingEscalated
            };
        }
        var effectiveLimit = getEffectiveDailyLossLimit(state, t);
        if (dailyNetPnl <= -effectiveLimit) {
            recordDailyLossHit(state, t);
            return {
                blocked: true,
                reason: state.coolingReason || 'DAILY_LOSS_LIMIT',
                coolingUntil: state.coolingUntil,
                escalated: state.coolingEscalated
            };
        }
        return { blocked: false };
    }

    // What the API returns: the stored state plus the effective limit
    // (with any due pending increase applied first).
    function toPublicState(state, now) {
        var t = (typeof now === 'number') ? now : Date.now();
        var effectiveLimit = getEffectiveDailyLossLimit(state, t);
        return {
            dailyLossLimit: state.dailyLossLimit,
            pendingLossLimit: state.pendingLossLimit,
            limitIncreaseEffectiveAt: state.limitIncreaseEffectiveAt,
            dailyLossHits: (state.dailyLossHits || []).slice(),
            coolingUntil: state.coolingUntil,
            coolingReason: state.coolingReason,
            coolingEscalated: state.coolingEscalated,
            effectiveLimit: effectiveLimit
        };
    }

    return {
        defaultSafetyState: defaultSafetyState,
        normaliseState: normaliseState,
        getEffectiveDailyLossLimit: getEffectiveDailyLossLimit,
        requestLimitIncrease: requestLimitIncrease,
        recordDailyLossHit: recordDailyLossHit,
        triggerTakeABreak: triggerTakeABreak,
        overrideCoolingOff: overrideCoolingOff,
        isTradeExecutionBlocked: isTradeExecutionBlocked,
        toPublicState: toPublicState
    };
}));
