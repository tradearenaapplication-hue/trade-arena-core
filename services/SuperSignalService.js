/**
 * SuperSignalService — the brief's Engine 12, Phase 5 (audit §8.5).
 *
 * The central intelligence aggregator. The Phase 1 audit's reframe: there
 * is no QuantBrain to integrate, so Phase 5 builds the aggregation layer
 * (this service) and connects the existing 5-agent Groq voter to it as ONE
 * input among the brief's 8 categories — the voter stays, the SSIE is new.
 *
 * THE 8 CATEGORIES (brief Engine 12 starting weights, configurable):
 *   priceMomentum       15%  — Phase 3 matrix, Price structure + Momentum
 *   liquidityOrderFlow  20%  — Phase 3 matrix, Liquidity + Order flow
 *   derivativesLeverage 15%  — Phase 3 matrix, Derivatives
 *   volatilityPhysics   10%  — Phase 3 matrix, Volatility
 *   whaleOnChain        10%  — NO FEED. Weight forced to 0, listed as
 *                              unavailable in every output. Never faked.
 *   sentimentNews       10%  — NO FEED. Same: weight 0, listed, never faked.
 *   macroCrossMarket    10%  — NO FEED. Same: weight 0, listed, never faked.
 *   simulationForecasts 10%  — Phase 6 Monte Carlo (base scenario upside /
 *                              downside probabilities) blended 50/50 with
 *                              the optional client agentVote — the 5-agent
 *                              voter lives client-side, so it arrives as an
 *                              input ({ direction, conviction }), never as
 *                              a second SSIE. Unavailable when no simulation
 *                              was supplied for this assessment.
 *
 * Weights are renormalised over AVAILABLE categories only, and the
 * effective weights + the unavailable list are shown in every output, so
 * a reader can see exactly what the composite is made of.
 *
 * ADAPTIVE WEIGHTING (brief: "based on historical out-of-sample
 * performance"): the mechanism exists — recordOutcome() banks labelled
 * OOS outcomes per category, and _effectiveWeights() re-weights a category
 * by (0.5 + hitRate) once it has >= minOutcomesForAdaptation (default 20)
 * labelled outcomes, capped to [0.5x, 2x] its starting weight. With no
 * history the factor is 1 and the weights stay at the starting values:
 * the adaptation is DORMANT until labelled outcomes accrue, and the output
 * says so. Adaptation is never faked from unlabelled or in-sample data.
 *
 * SCORES vs PROBABILITIES (kept distinct, per the brief):
 *   - Composite scores (bullish/bearish/neutral, summing to 1) are
 *     weighted shares of category evidence. They are NOT probabilities.
 *   - Calibrated probabilities are a separate distribution. With no
 *     fitted calibrator they are a documented monotone map of the
 *     composite score (identity on the score shares) with
 *     `calibrated: false` and method 'uncalibrated-identity'. Once
 *     fitCalibration() has fitted logistic/isotonic calibrators on
 *     labelled outcomes, probabilities come from those calibrators and
 *     `calibrated: true`. See services/SignalCalibration.js.
 *
 * EXPECTED NET RETURN is honest: with no validated edge anywhere in this
 * codebase (quant lab 0/115), it is a score-derived heuristic — the
 * composite directional lean times the Monte Carlo terminal-return spread
 * — flagged `validated: false`. It is NEVER presented as a measured
 * expectancy, and it is null when no simulation was supplied.
 *
 * ADVISORY ONLY. SSIE must NOT bypass the risk engine or the REGIME_GATE
 * veto and must not change any live/paper trading decision path. It is
 * read by GET /api/market/ssie/:symbol and rendered as a display panel.
 * A non-fresh matrix throws — assess() never guesses an assessment on
 * data it cannot vouch for; the endpoint turns that into a 503.
 *
 * UMD like RegimeService / MarketForceMatrix: no top-level imports (Node
 * requires SignalCalibration; the browser uses window.SignalCalibration,
 * loaded first — the browser never needs this service for the display
 * panel, which reads the endpoint).
 */

(function (root, factory) {
  'use strict';
  var dep = null;
  if (typeof module !== 'undefined' && module.exports) {
    try { dep = require('./SignalCalibration.js'); } catch (_) { dep = null; }
  } else if (root && root.SignalCalibration) dep = root.SignalCalibration;
  if (typeof module !== 'undefined' && module.exports) module.exports = factory(dep);
  else root.SuperSignalService = factory(dep);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Calibration) {

  'use strict';

  // ── category table ─────────────────────────────────────────────────────
  // matrixCategories: which Phase 3 matrix detector categories feed this
  // SSIE category (null = fed elsewhere or not at all). feed: why a
  // category with no feed is unavailable — shown in every output.

  var CATEGORIES = [
    { id: 'priceMomentum', name: 'Price structure and momentum', weight: 0.15,
      matrixCategories: ['Price structure', 'Momentum'], feed: 'matrix' },
    { id: 'liquidityOrderFlow', name: 'Liquidity and order flow', weight: 0.20,
      matrixCategories: ['Liquidity', 'Order flow'], feed: 'matrix' },
    { id: 'derivativesLeverage', name: 'Derivatives and leverage', weight: 0.15,
      matrixCategories: ['Derivatives'], feed: 'matrix' },
    { id: 'volatilityPhysics', name: 'Volatility and physics', weight: 0.10,
      matrixCategories: ['Volatility'], feed: 'matrix' },
    { id: 'whaleOnChain', name: 'Whale and on-chain', weight: 0.10,
      matrixCategories: null, feed: null,
      unavailableReason: 'no whale/on-chain feed exists in the app (no exchange-flow feed)' },
    { id: 'sentimentNews', name: 'Sentiment and news', weight: 0.10,
      matrixCategories: null, feed: null,
      unavailableReason: 'no sentiment/news feed exists in the app (no social/news feed)' },
    { id: 'macroCrossMarket', name: 'Macro and cross-market', weight: 0.10,
      matrixCategories: null, feed: null,
      unavailableReason: 'no macro/cross-market feed exists in the app (no ETF-flow, rate or cross-market feed)' },
    { id: 'simulationForecasts', name: 'Simulation and forecasts', weight: 0.10,
      matrixCategories: null, feed: 'monte-carlo',
      unavailableReason: 'no Monte Carlo simulation was supplied for this assessment' },
  ];

  var CATEGORY_IDS = CATEGORIES.map(function (c) { return c.id; });

  var DEFAULT_THRESHOLDS = {
    longScore: 0.60,   // composite bullish must reach this for LONG
    longMargin: 0.15,  // and exceed bearish by at least this
    shortScore: 0.60,  // composite bearish must reach this for SHORT
    shortMargin: 0.15, // and exceed bullish by at least this
  };

  var DEFAULT_MIN_OUTCOMES = 20; // labelled OOS outcomes before adaptation moves a weight
  var ADAPT_MIN_FACTOR = 0.5;    // a category's weight never drops below half its start
  var ADAPT_MAX_FACTOR = 2.0;    // ... and never rises above twice its start

  var DISCLAIMER = 'Advisory only: an aggregation of the inputs that exist, ' +
    'not a trading decision. It does not bypass the risk engine or the ' +
    'REGIME_GATE veto. No category in this engine has passed the lab gate ' +
    '(quant lab 0/115); nothing here is evidence of an edge.';

  // ── helpers ────────────────────────────────────────────────────────────

  function clamp01(x) { return Math.max(0, Math.min(1, x)); }

  function clone(obj) { return JSON.parse(JSON.stringify(obj)); }

  function normaliseSymbol(sym) {
    return String(sym || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
  }

  function mean(xs) {
    if (!xs.length) return 0;
    var s = 0;
    for (var i = 0; i < xs.length; i++) s += xs[i];
    return s / xs.length;
  }

  function popStd(xs, m) {
    if (xs.length < 2) return 0;
    var mu = (m === undefined) ? mean(xs) : m;
    var s = 0;
    for (var i = 0; i < xs.length; i++) { var d = xs[i] - mu; s += d * d; }
    return Math.sqrt(s / xs.length);
  }

  // A category's directional lean from its triple: 'LONG', 'SHORT', or null
  // when it is exactly neutral (no lean to score against an outcome).
  function leanOf(triple) {
    if (triple.bullish > triple.bearish) return 'LONG';
    if (triple.bearish > triple.bullish) return 'SHORT';
    return null;
  }

  // Score one matrix-fed category from its firing detectors. Each firing
  // detector contributes its confidence (a margin heuristic in [0.5, 0.9],
  // NOT a probability) in its direction; a shrinkage prior of 1 neutral
  // unit means a single firing detector cannot push a category to a pure
  // 1.0, and silence reads as neutral { 0, 0, 1 }. The triple sums to 1.
  function scoreFromDetectors(detectors) {
    var bull = 0, bear = 0, neutral = 0;
    (detectors || []).forEach(function (d) {
      var c = typeof d.confidence === 'number' && Number.isFinite(d.confidence) ? d.confidence : 0.5;
      if (d.direction === 'LONG') bull += c;
      else if (d.direction === 'SHORT') bear += c;
      else neutral += c;
    });
    var total = bull + bear + neutral;
    return {
      bullish: bull / (total + 1),
      bearish: bear / (total + 1),
      neutral: (neutral + 1) / (total + 1),
    };
  }

  // The client 5-agent voter as ONE input among the 8 categories: it is
  // blended 50/50 with the Monte Carlo base scenario inside the
  // simulation/forecasts category, never a category of its own and never a
  // bypass around the other 7. A HOLD vote is a neutral triple.
  function voteTriple(agentVote) {
    if (!agentVote) return null;
    var direction = String(agentVote.direction || '').toUpperCase();
    var conviction = Number(agentVote.conviction);
    if (['LONG', 'SHORT', 'HOLD'].indexOf(direction) === -1) {
      throw new Error('SuperSignalService: agentVote.direction must be LONG, SHORT or HOLD, got "' + agentVote.direction + '"');
    }
    if (!Number.isFinite(conviction) || conviction < 0 || conviction > 1) {
      throw new Error('SuperSignalService: agentVote.conviction must be a number in [0, 1]');
    }
    if (direction === 'LONG') return { bullish: conviction, bearish: 0, neutral: 1 - conviction };
    if (direction === 'SHORT') return { bullish: 0, bearish: conviction, neutral: 1 - conviction };
    return { bullish: 0, bearish: 0, neutral: 1 };
  }

  // Monte Carlo base scenario -> a triple. upsideProb is P(terminal return
  // > 0) over hypothetical paths, downsideProb P(< 0); they are
  // distribution shares, not a forecast that the price will rise. The
  // residual (paths landing exactly at 0) counts as neutral.
  function simulationTriple(simulation) {
    var base = simulation && simulation.scenarios && simulation.scenarios.base;
    if (!base || typeof base.upsideProb !== 'number' || typeof base.downsideProb !== 'number') return null;
    var bull = clamp01(base.upsideProb);
    var bear = clamp01(base.downsideProb);
    var neutral = Math.max(0, 1 - bull - bear);
    var total = bull + bear + neutral;
    if (total <= 0) return null;
    return { bullish: bull / total, bearish: bear / total, neutral: neutral / total };
  }

  // ── service ────────────────────────────────────────────────────────────

  function SuperSignalService(opts) {
    opts = opts || {};
    this._now = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };
    this.thresholds = Object.assign({}, DEFAULT_THRESHOLDS, opts.thresholds || {});
    this.minOutcomesForAdaptation = (typeof opts.minOutcomesForAdaptation === 'number' && opts.minOutcomesForAdaptation > 0)
      ? Math.floor(opts.minOutcomesForAdaptation) : DEFAULT_MIN_OUTCOMES;
    // Starting weights: the brief's table, overridable per category.
    // Unknown ids in opts.weights are ignored, never silently added.
    this.startingWeights = {};
    var self = this;
    CATEGORIES.forEach(function (c) {
      var w = opts.weights && typeof opts.weights[c.id] === 'number' ? opts.weights[c.id] : c.weight;
      if (!Number.isFinite(w) || w < 0) {
        throw new Error('SuperSignalService: weight for ' + c.id + ' must be a non-negative number');
      }
      self.startingWeights[c.id] = w;
    });
    // Labelled out-of-sample outcomes per category: { wins, total }.
    // Empty at construction: adaptation is dormant until outcomes accrue.
    this._history = {};
    CATEGORY_IDS.forEach(function (id) { self._history[id] = { wins: 0, total: 0 }; });
    // Fitted calibrators (null until fitCalibration() succeeds).
    this._calLong = null;
    this._calShort = null;
  }

  SuperSignalService.prototype.getCategories = function () {
    return clone(CATEGORIES);
  };

  SuperSignalService.prototype.getStartingWeights = function () {
    return clone(this.startingWeights);
  };

  /**
   * Adaptation status: per-category labelled-outcome counts and hit rates,
   * and whether ANY category has enough history to move its weight. With
   * no history this reports dormant: true — the honest state, not a
   * claim that adaptation has happened.
   */
  SuperSignalService.prototype.getAdaptation = function () {
    var self = this;
    var perCategory = {};
    var anyActive = false;
    CATEGORY_IDS.forEach(function (id) {
      var h = self._history[id];
      var active = h.total >= self.minOutcomesForAdaptation;
      if (active) anyActive = true;
      perCategory[id] = {
        wins: h.wins, total: h.total,
        hitRate: h.total > 0 ? h.wins / h.total : null,
        active: active,
        factor: active ? Math.max(ADAPT_MIN_FACTOR, Math.min(ADAPT_MAX_FACTOR, 0.5 + h.wins / h.total)) : 1,
      };
    });
    return {
      dormant: !anyActive,
      minOutcomesForAdaptation: this.minOutcomesForAdaptation,
      perCategory: perCategory,
      note: anyActive
        ? 'Adaptive weighting is ACTIVE for categories with >= ' + this.minOutcomesForAdaptation + ' labelled out-of-sample outcomes.'
        : 'Adaptive weighting is DORMANT: no category has >= ' + this.minOutcomesForAdaptation +
          ' labelled out-of-sample outcomes yet, so all weights are the starting weights.',
    };
  };

  /**
   * Effective weights over the AVAILABLE categories for one assessment.
   * available: { categoryId: true } for categories with a feed this time.
   * Renormalised to sum to 1 over available categories only. A category
   * with enough labelled history is re-weighted by (0.5 + hitRate),
   * clamped to [0.5x, 2x] its starting weight; with no history the factor
   * is 1 and the result is the starting weights renormalised.
   */
  SuperSignalService.prototype.effectiveWeights = function (available) {
    var adaptation = this.getAdaptation();
    var raw = {};
    var total = 0;
    var self = this;
    CATEGORY_IDS.forEach(function (id) {
      if (!available[id]) { raw[id] = 0; return; }
      raw[id] = self.startingWeights[id] * adaptation.perCategory[id].factor;
      total += raw[id];
    });
    var effective = {};
    CATEGORY_IDS.forEach(function (id) {
      effective[id] = total > 0 ? raw[id] / total : 0;
    });
    return { weights: effective, adaptation: adaptation, totalStartingWeightAvailable: total };
  };

  /**
   * Bank one labelled out-of-sample outcome against an assessment.
   * assessment: the object returned by assess(). realisedDirection:
   * 'LONG' (price rose over the horizon) or 'SHORT' (price fell). A
   * category only scores when it had a directional lean in that
   * assessment; neutral categories and HOLD/flat outcomes are not scored
   * (a flat outcome is not evidence for or against a directional lean).
   * This is the ONLY way adaptation history accrues — never from
   * in-sample data, never from the composite score itself.
   */
  SuperSignalService.prototype.recordOutcome = function (assessment, realisedDirection) {
    if (!assessment || !Array.isArray(assessment.categories)) {
      throw new Error('SuperSignalService: recordOutcome needs an assess() result');
    }
    if (realisedDirection !== 'LONG' && realisedDirection !== 'SHORT') {
      throw new Error('SuperSignalService: realisedDirection must be LONG or SHORT (flat outcomes are not scored)');
    }
    var self = this;
    assessment.categories.forEach(function (cat) {
      if (!cat.available) return;
      var lean = leanOf(cat.score);
      if (!lean) return; // neutral category: no directional claim to score
      var h = self._history[cat.id];
      h.total += 1;
      if (lean === realisedDirection) h.wins += 1;
    });
    return this.getAdaptation();
  };

  /**
   * Fit probability calibration on labelled outcomes. longSamples:
   * [{ score: composite bullish, outcome: 1 if price rose else 0 }];
   * shortSamples: [{ score: composite bearish, outcome: 1 if price fell
   * else 0 }]. method: 'logistic' (default) or 'isotonic'. Either side
   * may be omitted (null) — the other side still calibrates and the
   * unfitted side stays uncalibrated. Throws (via SignalCalibration)
   * when a side has too few samples or only one class — no calibrator is
   * fitted on inadequate data, and a failed fit leaves any previously
   * fitted calibrator for that side untouched.
   */
  SuperSignalService.prototype.fitCalibration = function (longSamples, shortSamples, method) {
    if (!Calibration) {
      throw new Error('SuperSignalService: SignalCalibration module is not loaded — calibration unavailable');
    }
    method = method || 'logistic';
    if (method !== 'logistic' && method !== 'isotonic') {
      throw new Error('SuperSignalService: calibration method must be logistic or isotonic, got "' + method + '"');
    }
    var fit = method === 'logistic' ? Calibration.fitLogistic : Calibration.fitIsotonic;
    var out = {};
    if (longSamples != null) {
      var calLong = fit(longSamples);
      this._calLong = calLong;
      out.long = calLong;
    }
    if (shortSamples != null) {
      var calShort = fit(shortSamples);
      this._calShort = calShort;
      out.short = calShort;
    }
    return out;
  };

  SuperSignalService.prototype.getCalibrationStatus = function () {
    return {
      calibrated: !!(this._calLong || this._calShort),
      long: this._calLong ? clone(this._calLong) : null,
      short: this._calShort ? clone(this._calShort) : null,
      note: (this._calLong || this._calShort)
        ? 'Probabilities come from fitted calibrators where present; any unfitted side uses the uncalibrated map.'
        : 'No calibrator fitted: no labelled out-of-sample outcomes exist yet, so probabilities are a documented monotone map of the composite score (calibrated: false).',
    };
  };

  SuperSignalService.prototype.resetCalibration = function () {
    this._calLong = null;
    this._calShort = null;
  };

  /**
   * Assess one symbol. input: { symbol, matrix, simulation?, agentVote?,
   * regime? }.
   *   matrix: MarketForceMatrix.evaluate() result — REQUIRED, and its
   *     status must be 'fresh'. Anything else throws: the SSIE never
   *     guesses an assessment on stale or missing data (the endpoint
   *     turns this into a 503).
   *   simulation: MonteCarloService.simulateFromCandles() result, or null.
   *     Null makes the simulation/forecasts category unavailable (weight
   *     0, listed) instead of failing the assessment.
   *   agentVote: optional { direction: 'LONG'|'SHORT'|'HOLD', conviction:
   *     0..1 } — the client 5-agent consensus, blended 50/50 with Monte
   *     Carlo inside the simulation/forecasts category. Ignored when no
   *     simulation is present (a vote alone is not a simulation input).
   *   regime: optional override for matrix.regime (display only).
   *
   * Returns the full SSIE output: composite scores, assessment,
   * probabilities (calibrated or explicitly uncalibrated), expected net
   * return (heuristic, validated: false), forecast uncertainty,
   * supporting/conflicting evidence, per-category scores and weights,
   * unavailable categories, adaptation + calibration status, disclaimers.
   */
  SuperSignalService.prototype.assess = function (input) {
    input = input || {};
    var symbol = normaliseSymbol(input.symbol || '');
    if (!symbol) throw new Error('SuperSignalService: symbol is required');
    var matrix = input.matrix;
    if (!matrix || matrix.status !== 'fresh' || !Array.isArray(matrix.detectors)) {
      throw new Error('SuperSignalService: matrix is unavailable for ' + symbol + ' — refusing to assess without fresh inputs');
    }
    var regime = input.regime || matrix.regime || null;
    var now = this._now();

    var simTriple = simulationTriple(input.simulation || null);
    var vote = input.agentVote != null ? voteTriple(input.agentVote) : null;

    // ── per-category scores + availability ──
    var categories = [];
    var available = {};
    var self = this;
    CATEGORIES.forEach(function (def) {
      var cat = {
        id: def.id, name: def.name,
        startingWeight: self.startingWeights[def.id],
        effectiveWeight: 0, available: false, reason: null,
        score: { bullish: 0, bearish: 0, neutral: 1 },
        detectors: 0, source: null,
      };
      if (def.feed === 'matrix') {
        var dets = matrix.detectors.filter(function (d) {
          return def.matrixCategories.indexOf(d.category) !== -1;
        });
        cat.available = true;
        cat.score = scoreFromDetectors(dets);
        cat.detectors = dets.length;
        cat.source = 'market-force-matrix';
      } else if (def.feed === 'monte-carlo') {
        if (simTriple) {
          cat.available = true;
          if (vote) {
            cat.score = {
              bullish: (simTriple.bullish + vote.bullish) / 2,
              bearish: (simTriple.bearish + vote.bearish) / 2,
              neutral: (simTriple.neutral + vote.neutral) / 2,
            };
            cat.source = 'monte-carlo + agent-vote';
          } else {
            cat.score = simTriple;
            cat.source = 'monte-carlo';
          }
        } else {
          cat.available = false;
          cat.reason = def.unavailableReason;
          cat.source = null;
        }
      } else {
        // No feed exists for this category: weight 0, listed, never faked.
        cat.available = false;
        cat.reason = def.unavailableReason;
        cat.source = null;
      }
      available[def.id] = cat.available;
      categories.push(cat);
    });

    // ── composite (renormalised over available categories) ──
    var eff = this.effectiveWeights(available);
    var composite = { bullish: 0, bearish: 0, neutral: 0 };
    categories.forEach(function (cat) {
      if (!cat.available) return;
      var w = eff.weights[cat.id];
      cat.effectiveWeight = w;
      composite.bullish += w * cat.score.bullish;
      composite.bearish += w * cat.score.bearish;
      composite.neutral += w * cat.score.neutral;
    });
    var cTotal = composite.bullish + composite.bearish + composite.neutral;
    if (cTotal > 0) {
      composite.bullish /= cTotal;
      composite.bearish /= cTotal;
      composite.neutral /= cTotal;
    }

    var unavailable = categories
      .filter(function (c) { return !c.available; })
      .map(function (c) { return { id: c.id, name: c.name, startingWeight: c.startingWeight, reason: c.reason }; });

    // ── assessment ──
    var t = this.thresholds;
    var anyDirectional = categories.some(function (c) {
      return c.available && (c.score.bullish > 0 || c.score.bearish > 0);
    });
    var assessment;
    var assessmentReason;
    if (!anyDirectional) {
      assessment = 'NO-TRADE';
      assessmentReason = 'no directional signal from any available category — every available category is neutral';
    } else if (composite.bullish >= t.longScore && (composite.bullish - composite.bearish) >= t.longMargin) {
      assessment = 'LONG';
      assessmentReason = 'composite bullish ' + composite.bullish.toFixed(3) + ' >= ' + t.longScore +
        ' and leads bearish by ' + (composite.bullish - composite.bearish).toFixed(3) + ' (>= ' + t.longMargin + ')';
    } else if (composite.bearish >= t.shortScore && (composite.bearish - composite.bullish) >= t.shortMargin) {
      assessment = 'SHORT';
      assessmentReason = 'composite bearish ' + composite.bearish.toFixed(3) + ' >= ' + t.shortScore +
        ' and leads bullish by ' + (composite.bearish - composite.bullish).toFixed(3) + ' (>= ' + t.shortMargin + ')';
    } else {
      assessment = 'HOLD';
      assessmentReason = 'neither side reaches its threshold (bullish ' + composite.bullish.toFixed(3) +
        ', bearish ' + composite.bearish.toFixed(3) + ')';
    }

    // ── probabilities: calibrated where fitted, else a documented
    // monotone map of the composite score (identity on the score shares).
    // The two are never the same field: `scores` above are evidence
    // shares; `probabilities` below are the (un)calibrated distribution.
    var calStatus = this.getCalibrationStatus();
    var probabilities;
    if (this._calLong || this._calShort) {
      var pLong = this._calLong
        ? Calibration.predict(this._calLong, composite.bullish)
        : composite.bullish;
      var pShort = this._calShort
        ? Calibration.predict(this._calShort, composite.bearish)
        : composite.bearish;
      var pHold = Math.max(0, 1 - pLong - pShort);
      var pTotal = pLong + pShort + pHold;
      probabilities = {
        long: pLong / pTotal, short: pShort / pTotal, hold: pHold / pTotal,
        calibrated: true,
        method: (this._calLong ? this._calLong.method : 'uncalibrated-identity') + '/' +
          (this._calShort ? this._calShort.method : 'uncalibrated-identity') + ' (long/short)',
        note: 'Calibrated probabilities from fitted calibrators where present; any unfitted side uses the uncalibrated map.',
      };
    } else {
      probabilities = {
        long: composite.bullish, short: composite.bearish, hold: composite.neutral,
        calibrated: false,
        method: 'uncalibrated-identity',
        note: 'NOT a measured probability: with no labelled out-of-sample outcomes there is nothing to calibrate against. ' +
          'This is the composite score shares, relabelled as a distribution — a monotone map of the score, not evidence the price will move that way.',
      };
    }

    // ── expected net return: a score-derived heuristic, NEVER a measured
    // expectancy. Scale = the Monte Carlo terminal-return spread (std);
    // direction = the composite lean. Null without a simulation.
    var expectedNetReturn = null;
    var base = input.simulation && input.simulation.scenarios && input.simulation.scenarios.base;
    if (base && base.terminalReturn && typeof base.terminalReturn.std === 'number') {
      expectedNetReturn = {
        value: (composite.bullish - composite.bearish) * base.terminalReturn.std,
        validated: false,
        method: 'score-heuristic',
        scale: base.terminalReturn.std,
        scaleSource: 'monte-carlo base-scenario terminal-return std over the simulation horizon',
        note: 'Heuristic only: (bullish - bearish) x simulated return spread. Not a measured expectancy — ' +
          'no strategy in this codebase has a validated edge (quant lab 0/115). Do not size a trade on it.',
      };
    } else {
      expectedNetReturn = {
        value: null, validated: false, method: 'score-heuristic', scale: null, scaleSource: null,
        note: 'No Monte Carlo simulation was supplied, so no return scale exists — expected net return is not computable, not zero.',
      };
    }

    // ── forecast uncertainty ──
    var mcSpread = null;
    if (base && base.terminalReturn && base.terminalReturn.percentiles &&
        typeof base.terminalReturn.percentiles.p5 === 'number' &&
        typeof base.terminalReturn.percentiles.p95 === 'number') {
      mcSpread = base.terminalReturn.percentiles.p95 - base.terminalReturn.percentiles.p5;
    }
    var bullScores = categories.filter(function (c) { return c.available; }).map(function (c) { return c.score.bullish; });
    var bearScores = categories.filter(function (c) { return c.available; }).map(function (c) { return c.score.bearish; });
    var forecastUncertainty = {
      value: mcSpread, // p95 - p5 of the simulated terminal return; null without a simulation
      monteCarloSpread: mcSpread,
      categoryDisagreement: {
        bullishStd: popStd(bullScores),
        bearishStd: popStd(bearScores),
        note: 'Population std of the per-category bullish/bearish scores — how much the available categories disagree with each other.',
      },
      availableCategories: categories.filter(function (c) { return c.available; }).length,
      note: mcSpread === null
        ? 'No simulation supplied: uncertainty is the cross-category disagreement only.'
        : 'Monte Carlo p95-p5 spread over hypothetical paths plus cross-category disagreement. A wide spread means the forecast is uncertain, not wrong.',
    };

    // ── evidence ──
    function evidenceEntry(d) {
      return {
        id: d.id, name: d.name, category: d.category, direction: d.direction,
        magnitude: d.magnitude, confidence: d.confidence, provenance: d.provenance || ('trade-arena:matrix:' + d.id),
      };
    }
    var supporting = [];
    var conflicting = [];
    if (assessment === 'LONG') {
      matrix.detectors.forEach(function (d) {
        if (d.direction === 'LONG') supporting.push(evidenceEntry(d));
        else if (d.direction === 'SHORT') conflicting.push(evidenceEntry(d));
      });
    } else if (assessment === 'SHORT') {
      matrix.detectors.forEach(function (d) {
        if (d.direction === 'SHORT') supporting.push(evidenceEntry(d));
        else if (d.direction === 'LONG') conflicting.push(evidenceEntry(d));
      });
    } else {
      // HOLD / NO-TRADE: the neutral observations support holding; the
      // directional detectors ARE the conflict (they disagree with each
      // other, which is why there is no call to make).
      matrix.detectors.forEach(function (d) {
        if (d.direction === 'NEUTRAL') supporting.push(evidenceEntry(d));
        else conflicting.push(evidenceEntry(d));
      });
    }
    if (simTriple) {
      var simEvidence = {
        id: 'monte-carlo-base', name: 'Monte Carlo base scenario', category: 'Simulation',
        direction: simTriple.bullish > simTriple.bearish ? 'LONG' : (simTriple.bearish > simTriple.bullish ? 'SHORT' : 'NEUTRAL'),
        magnitude: Math.abs(simTriple.bullish - simTriple.bearish),
        confidence: null, provenance: 'trade-arena:monte-carlo',
      };
      if (assessment === 'LONG' && simEvidence.direction === 'LONG') supporting.push(simEvidence);
      else if (assessment === 'SHORT' && simEvidence.direction === 'SHORT') supporting.push(simEvidence);
      else if (simEvidence.direction === 'NEUTRAL') supporting.push(simEvidence);
      else conflicting.push(simEvidence);
    }

    return {
      kind: 'super-signal',
      symbol: symbol,
      at: now,
      regime: regime,
      regimeConfidence: typeof matrix.regimeConfidence === 'number' ? matrix.regimeConfidence : null,
      assessment: assessment,
      assessmentReason: assessmentReason,
      scores: {
        bullish: composite.bullish, bearish: composite.bearish, neutral: composite.neutral,
        note: 'Composite scores are weighted shares of category evidence (summing to 1). They are NOT probabilities — see probabilities below.',
      },
      probabilities: probabilities,
      expectedNetReturn: expectedNetReturn,
      forecastUncertainty: forecastUncertainty,
      categories: categories,
      effectiveWeights: eff.weights,
      startingWeights: clone(this.startingWeights),
      unavailable: unavailable,
      supportingEvidence: supporting,
      conflictingEvidence: conflicting,
      inputs: {
        matrixDetectorsFiring: matrix.detectors.length,
        matrixCounts: matrix.counts || null,
        simulationSupplied: !!simTriple,
        agentVoteSupplied: vote !== null,
        agentVote: input.agentVote != null ? { direction: String(input.agentVote.direction).toUpperCase(), conviction: Number(input.agentVote.conviction) } : null,
      },
      adaptation: eff.adaptation,
      calibration: calStatus,
      disclaimer: DISCLAIMER,
    };
  };

  return {
    SuperSignalService: SuperSignalService,
    CATEGORIES: CATEGORIES,
    DEFAULT_THRESHOLDS: DEFAULT_THRESHOLDS,
    DEFAULT_MIN_OUTCOMES: DEFAULT_MIN_OUTCOMES,
    DISCLAIMER: DISCLAIMER,
  };
});
