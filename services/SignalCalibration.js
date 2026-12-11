/**
 * SignalCalibration — probability calibration for the Super Signal
 * Intelligence Engine (Phase 5, brief Engine 12).
 *
 * The SSIE keeps composite signal scores DISTINCT from calibrated
 * probabilities. A composite score is a weighted share of category evidence;
 * a calibrated probability is a measured statement about how often a score
 * of that size was followed by the outcome it points at. Calibration can
 * only be FIT on labelled out-of-sample outcomes (score -> realised
 * direction over a fixed horizon). Until such outcomes exist, there is
 * nothing to fit and the SSIE reports `calibrated: false` with an
 * uncalibrated monotone map of the score — never a pretend probability.
 *
 * Two methods, both standard textbook:
 *   - Logistic (Platt) calibration: P(y=1) = sigmoid(a + b*score), fitted
 *     by Newton-Raphson on the log-loss with a small ridge for stability.
 *     Needs >= 10 samples with both classes present, else it throws.
 *   - Isotonic regression: a non-decreasing step function fitted by the
 *     pool-adjacent-violators algorithm (PAVA). Same minimum data rule.
 *
 * A fitted calibrator is a plain object { method, ...params, n, nPos,
 * logLoss, fittedAt } — JSON-serialisable, so it can be persisted and
 * reloaded without re-fitting. `predict(calibrator, score)` applies it.
 *
 * UMD like RegimeService / MarketForceMatrix: no top-level imports, works
 * in Node (required by SuperSignalService) and in the browser
 * (window.SignalCalibration).
 */

(function (root, factory) {
  'use strict';
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.SignalCalibration = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var MIN_SAMPLES = 10;

  function sigmoid(x) {
    if (x >= 0) {
      var z = Math.exp(-x);
      return 1 / (1 + z);
    }
    var e = Math.exp(x);
    return e / (1 + e);
  }

  function clamp01(x) { return Math.max(0, Math.min(1, x)); }

  // Validate a labelled sample set: [{ score: number, outcome: 0|1 }].
  // Returns { n, nPos } or throws with the reason calibration is impossible.
  function validateSamples(samples, method) {
    if (!Array.isArray(samples)) {
      throw new Error('SignalCalibration: ' + method + ' needs an array of { score, outcome } samples');
    }
    var clean = [];
    for (var i = 0; i < samples.length; i++) {
      var s = samples[i];
      if (!s || typeof s.score !== 'number' || !Number.isFinite(s.score)) {
        throw new Error('SignalCalibration: sample ' + i + ' has no finite numeric score');
      }
      if (s.outcome !== 0 && s.outcome !== 1) {
        throw new Error('SignalCalibration: sample ' + i + ' outcome must be 0 or 1, got ' + s.outcome);
      }
      clean.push({ score: s.score, outcome: s.outcome });
    }
    if (clean.length < MIN_SAMPLES) {
      throw new Error('SignalCalibration: ' + method + ' needs at least ' + MIN_SAMPLES +
        ' labelled outcomes, got ' + clean.length + ' — no calibration fitted');
    }
    var nPos = 0;
    for (var j = 0; j < clean.length; j++) if (clean[j].outcome === 1) nPos++;
    if (nPos === 0 || nPos === clean.length) {
      throw new Error('SignalCalibration: ' + method + ' needs both outcomes present ' +
        '(got ' + nPos + '/' + clean.length + ' positives) — a single-class sample cannot calibrate');
    }
    return { clean: clean, n: clean.length, nPos: nPos };
  }

  function logLoss(samples, predictFn) {
    var sum = 0;
    for (var i = 0; i < samples.length; i++) {
      var p = clamp01(predictFn(samples[i].score));
      p = Math.max(1e-15, Math.min(1 - 1e-15, p));
      sum += samples[i].outcome === 1 ? -Math.log(p) : -Math.log(1 - p);
    }
    return sum / samples.length;
  }

  /**
   * Logistic (Platt) calibration. Fits P(y=1) = sigmoid(a + b*score) by
   * Newton-Raphson on the log-loss. The ridge (1e-6) keeps the 2x2 Hessian
   * invertible when the sample separates perfectly (p(1-p) -> 0).
   * Returns { method: 'logistic', a, b, n, nPos, logLoss, fitted: true,
   * fittedAt }.
   */
  function fitLogistic(samples) {
    var v = validateSamples(samples, 'logistic');
    var data = v.clean;
    var a = 0;
    var b = 1;
    var ridge = 1e-6;
    for (var iter = 0; iter < 100; iter++) {
      var g0 = 0, g1 = 0, h00 = 0, h01 = 0, h11 = 0;
      for (var i = 0; i < data.length; i++) {
        var x = data[i].score;
        var y = data[i].outcome;
        var p = sigmoid(a + b * x);
        var w = Math.max(p * (1 - p), 1e-12);
        var r = p - y;
        g0 += r;
        g1 += r * x;
        h00 += w;
        h01 += w * x;
        h11 += w * x * x;
      }
      h00 += ridge;
      h11 += ridge;
      var det = h00 * h11 - h01 * h01;
      if (!Number.isFinite(det) || Math.abs(det) < 1e-18) break;
      var da = (h11 * g0 - h01 * g1) / det;
      var db = (h00 * g1 - h01 * g0) / det;
      a -= da;
      b -= db;
      if (Math.abs(da) < 1e-8 && Math.abs(db) < 1e-8) break;
    }
    var calibrator = {
      method: 'logistic', a: a, b: b, n: v.n, nPos: v.nPos,
      logLoss: logLoss(data, function (s) { return sigmoid(a + b * s); }),
      fitted: true, fittedAt: Date.now(),
    };
    return calibrator;
  }

  /**
   * Isotonic regression (PAVA). Fits a non-decreasing step function:
   * points sorted by score, each block carrying the mean outcome of its
   * samples; adjacent blocks are pooled while a block's value is below its
   * predecessor's. Returns { method: 'isotonic', points: [{ score, prob }],
   * n, nPos, logLoss, fitted: true, fittedAt }. `score` on a point is the
   * highest score in its block, so predict() takes the last point with
   * score <= x (first point below the range, last point above it).
   */
  function fitIsotonic(samples) {
    var v = validateSamples(samples, 'isotonic');
    var sorted = v.clean.slice().sort(function (x, y) { return x.score - y.score; });
    // Blocks: { score (max score in block), sum, count, prob }.
    var blocks = [];
    for (var i = 0; i < sorted.length; i++) {
      blocks.push({ score: sorted[i].score, sum: sorted[i].outcome, count: 1, prob: sorted[i].outcome });
      while (blocks.length >= 2) {
        var last = blocks[blocks.length - 1];
        var prev = blocks[blocks.length - 2];
        if (prev.prob <= last.prob) break;
        prev.sum += last.sum;
        prev.count += last.count;
        prev.score = last.score;
        prev.prob = prev.sum / prev.count;
        blocks.pop();
      }
    }
    var points = blocks.map(function (blk) { return { score: blk.score, prob: blk.prob }; });
    var calibrator = {
      method: 'isotonic', points: points, n: v.n, nPos: v.nPos,
      logLoss: logLoss(sorted, function (s) { return predictIsotonic(points, s); }),
      fitted: true, fittedAt: Date.now(),
    };
    return calibrator;
  }

  function predictLogistic(calibrator, score) {
    return clamp01(sigmoid(calibrator.a + calibrator.b * score));
  }

  function predictIsotonic(points, score) {
    if (!points.length) return 0.5;
    var prob = points[0].prob;
    for (var i = 0; i < points.length; i++) {
      if (score >= points[i].score) prob = points[i].prob;
      else break;
    }
    return clamp01(prob);
  }

  /**
   * Apply a fitted calibrator to a score. Throws on an unfitted or
   * unknown-method object — callers must check `calibrated` first and use
   * the uncalibrated map instead. Never silently returns an uncalibrated
   * number as if it were calibrated.
   */
  function predict(calibrator, score) {
    if (!calibrator || calibrator.fitted !== true) {
      throw new Error('SignalCalibration: cannot predict with an unfitted calibrator');
    }
    if (typeof score !== 'number' || !Number.isFinite(score)) {
      throw new Error('SignalCalibration: score must be a finite number');
    }
    if (calibrator.method === 'logistic') return predictLogistic(calibrator, score);
    if (calibrator.method === 'isotonic') return predictIsotonic(calibrator.points || [], score);
    throw new Error('SignalCalibration: unknown calibration method "' + calibrator.method + '"');
  }

  return {
    MIN_SAMPLES: MIN_SAMPLES,
    sigmoid: sigmoid,
    fitLogistic: fitLogistic,
    fitIsotonic: fitIsotonic,
    predict: predict,
  };
});
