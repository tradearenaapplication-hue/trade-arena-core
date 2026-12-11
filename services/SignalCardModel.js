/**
 * SignalCardModel — Phase 9A (slot machine integration).
 *
 * Pure, dependency-free view models for the per-bot-card probability
 * display and market energy indicators. UMD like RegimeService /
 * MarketForceMatrix / SuperSignalService: Node requires it for the
 * tests, the browser uses window.SignalCardModel (loaded before the
 * main inline script runs — see the <script src> near the other
 * service scripts at the bottom of index.html).
 *
 * HONESTY RULES (pinned by tests-phase9-a.snippet.js):
 *   - Composite scores are weighted shares of category evidence. They
 *     are rendered as SCORES, never as probabilities. The separate
 *     probabilities distribution is labelled UNCALIBRATED unless the
 *     payload says calibrated: true.
 *   - Expected net return is a score-derived heuristic with
 *     validated: false. It is shown only with the "heuristic, NOT
 *     validated" label, and omitted entirely when the payload has no
 *     value (null is "not computable", not zero).
 *   - An unavailable SSIE/matrix never produces a fabricated
 *     assessment or invented feed data: the model is
 *     { state: 'unavailable', ... } and the card shows the honest
 *     "unavailable — feeds stale" text.
 *   - Energy indicators come ONLY from a real matrix response:
 *     regime + confidence, firing-detector counts by direction, and
 *     volatility state from the firing volatility detectors. A missing
 *     snapshot degrades to candle-only indicators (the feed detectors
 *     simply do not fire); nothing is invented for a feed that is
 *     absent or stale.
 */

(function (root, factory) {
  'use strict';
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.SignalCardModel = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var ASSESSMENTS = ['LONG', 'SHORT', 'HOLD', 'NO-TRADE'];
  var REGIMES = ['BULL', 'BEAR', 'CHOP', 'HIGH_VOL'];

  // Volatility detectors, in the order they are reported when several
  // fire. ids come from MarketForceMatrix.DETECTORS; each entry names
  // the human-readable state and the source detector.
  var VOL_DETECTORS = [
    { id: 'atr_expansion', label: 'ATR expanding', detail: 'ATR% > 2x its 20-bar median' },
    { id: 'atr_contraction', label: 'ATR contracting', detail: 'ATR% < 0.5x its 20-bar median' },
    { id: 'bollinger_squeeze', label: 'Bollinger squeeze', detail: 'bandwidth below its 20th percentile' },
    { id: 'volatility_breakout', label: 'High volatility', detail: 'ATR%(14) > 5%' },
    { id: 'range_expansion', label: 'Range expanding', detail: 'ATR% > 1.5x its 20-bar median' },
    { id: 'range_compression', label: 'Range compressing', detail: 'ATR% < 0.6x its 20-bar median' },
  ];

  function pct(x) {
    var n = Number(x);
    if (!Number.isFinite(n)) return '—';
    return (n * 100).toFixed(1) + '%';
  }

  function safeStr(v) {
    return (v === null || v === undefined) ? '' : String(v);
  }

  // ── SSIE card model ──────────────────────────────────────────────────

  /**
   * Build the render model for one bot card's probability display from
   * a GET /api/market/ssie/:symbol payload (the `ssie` object inside
   * it). Returns { state: 'ok', ... } or { state: 'unavailable',
   * reason, display } — never a fabricated assessment.
   */
  function buildSsieCardModel(ssie) {
    if (!ssie || typeof ssie !== 'object' || !ssie.scores ||
        ASSESSMENTS.indexOf(safeStr(ssie.assessment).toUpperCase()) === -1) {
      return {
        state: 'unavailable',
        reason: 'no-data',
        display: 'Super Signal unavailable — no assessment data',
        title: 'Super Signal: no assessment returned for this token. Nothing is shown rather than a made-up call.',
      };
    }
    var s = ssie.scores;
    var probs = ssie.probabilities || null;
    var calibrated = !!(probs && probs.calibrated === true);
    var regime = REGIMES.indexOf(safeStr(ssie.regime).toUpperCase()) !== -1
      ? safeStr(ssie.regime).toUpperCase() : null;

    // Probabilities are a SEPARATE field from the scores, labelled by
    // their calibration status. With calibrated: false they are a
    // monotone map of the score, not a measured probability — the label
    // says so in the UI text.
    var probText = null;
    var probLabel = null;
    if (probs && Number.isFinite(Number(probs.long)) &&
        Number.isFinite(Number(probs.short)) && Number.isFinite(Number(probs.hold))) {
      probLabel = calibrated ? 'calibrated' : 'UNCALIBRATED';
      probText = 'LONG ' + pct(probs.long) + ' · SHORT ' + pct(probs.short) +
        ' · HOLD ' + pct(probs.hold) + ' (' + probLabel + ')' +
        (calibrated ? '' : ' — monotone map of the score, not a measured probability');
    }

    // Expected net return: shown ONLY with the not-validated label, and
    // omitted (null) when the payload has no value — null means "not
    // computable", never zero.
    var expectedReturn = null;
    var er = ssie.expectedNetReturn;
    if (er && er.value != null && Number.isFinite(Number(er.value))) {
      expectedReturn = {
        value: Number(er.value),
        text: (Number(er.value) * 100).toFixed(2) + '% (heuristic, NOT validated)',
      };
    }

    var scoresText = 'Bull ' + pct(s.bullish) + ' · Bear ' + pct(s.bearish) +
      ' · Neutral ' + pct(s.neutral) + ' (scores, not probabilities)';

    return {
      state: 'ok',
      assessment: safeStr(ssie.assessment).toUpperCase(),
      regime: regime,
      regimeConfidence: typeof ssie.regimeConfidence === 'number' ? ssie.regimeConfidence : null,
      scores: {
        bullish: Number(s.bullish), bearish: Number(s.bearish), neutral: Number(s.neutral),
        text: scoresText,
      },
      probabilities: probText ? { text: probText, calibrated: calibrated, label: probLabel } : null,
      expectedReturn: expectedReturn,
      unavailableCategories: Array.isArray(ssie.unavailable) ? ssie.unavailable.length : null,
      // One-line card text + hover microcopy naming the sources.
      display: safeStr(ssie.assessment).toUpperCase() +
        (regime ? ' · ' + regime : '') + ' — ' + scoresText,
      title: 'Super Signal (advisory only, does not drive trades). Composite ' +
        'scores are weighted shares of category evidence, not probabilities. ' +
        'Probabilities: ' + (probText || 'not supplied') + '. ' +
        'Expected return: ' + (expectedReturn ? expectedReturn.text : 'not computable — no simulation supplied') + '. ' +
        'Categories with no feed are weight 0 and listed in the Learn panel, never faked.',
    };
  }

  /**
   * Unavailable-state model for a failed SSIE fetch. `reason` is one
   * of 'stale' | 'http' | 'network' | 'no-data'. The display text is
   * honest about staleness and never carries an assessment word.
   */
  function ssieUnavailableModel(reason, status) {
    var display;
    if (reason === 'stale') {
      display = 'Super Signal unavailable — feeds stale';
    } else if (reason === 'http') {
      display = 'Super Signal unavailable' + (status ? ' (HTTP ' + status + ')' : '') + ' — feeds stale or unreachable';
    } else if (reason === 'network') {
      display = 'Super Signal unavailable — fetch failed, no live data';
    } else {
      display = 'Super Signal unavailable — no assessment data';
    }
    return {
      state: 'unavailable',
      reason: reason,
      display: display,
      title: 'Super Signal: the endpoint could not vouch for fresh data, so no assessment is shown rather than a stale or made-up one.',
    };
  }

  // ── market energy model ──────────────────────────────────────────────

  /**
   * Build the render model for the market energy strip from a GET
   * /api/market/matrix/:symbol payload (the `matrix` object inside
   * it). Returns { state: 'ok', ... } or { state: 'unavailable', ... }.
   * Every figure comes from the matrix response itself: regime +
   * confidence, firing-detector counts by direction, volatility state
   * from the firing volatility detectors, and a feed note from
   * matrix.inputs.feeds. A missing snapshot only removes the feed
   * detectors — candle detectors still run and the note says
   * "candle-only".
   */
  function buildEnergyModel(matrix) {
    if (!matrix || typeof matrix !== 'object' || matrix.status !== 'fresh' ||
        !Array.isArray(matrix.detectors)) {
      return {
        state: 'unavailable',
        reason: matrix && matrix.status ? matrix.status : 'no-data',
        display: 'Market energy unavailable — no fresh matrix',
        title: 'Market energy: the matrix could not be built from fresh candles, so no indicators are shown rather than invented ones.',
      };
    }
    var detectors = matrix.detectors;
    var longCount = 0, shortCount = 0, neutralCount = 0;
    var firedIds = {};
    detectors.forEach(function (d) {
      firedIds[d.id] = true;
      if (d.direction === 'LONG') longCount += 1;
      else if (d.direction === 'SHORT') shortCount += 1;
      else neutralCount += 1;
    });

    var regime = REGIMES.indexOf(safeStr(matrix.regime).toUpperCase()) !== -1
      ? safeStr(matrix.regime).toUpperCase() : null;
    var regimeConf = typeof matrix.regimeConfidence === 'number' ? matrix.regimeConfidence : null;

    // Volatility state: only from detectors that actually fired. None
    // firing means "no volatility signal", never a guessed state.
    var volFiring = VOL_DETECTORS.filter(function (v) { return firedIds[v.id]; });
    var volState = volFiring.length
      ? volFiring.map(function (v) { return v.label; }).join(' + ')
      : 'no volatility signal';
    var volDetail = volFiring.length
      ? volFiring.map(function (v) { return v.label + ' (' + v.detail + ')'; }).join('; ')
      : 'none of the ATR / Bollinger volatility detectors is firing';

    // Feed note: which live feeds contributed. A snapshot with no fresh
    // feed at all is candle-only — the note says so, and no feed figure
    // is claimed.
    var feeds = (matrix.inputs && matrix.inputs.feeds) || null;
    var freshFeeds = [];
    var staleFeeds = [];
    if (feeds) {
      Object.keys(feeds).forEach(function (f) {
        if (feeds[f] === 'fresh') freshFeeds.push(f);
        else staleFeeds.push(f);
      });
    }
    var feedNote;
    if (!feeds) {
      feedNote = 'candle-only (no snapshot)';
    } else if (freshFeeds.length === 0) {
      feedNote = 'candle-only (no live feed fresh)';
    } else {
      feedNote = 'feeds: ' + freshFeeds.join(', ') + ' fresh' +
        (staleFeeds.length ? '; ' + staleFeeds.join(', ') + ' unavailable' : '');
    }

    var display = (regime || '—') +
      (regimeConf != null ? ' ' + pct(regimeConf) : '') +
      ' · ' + longCount + ' LONG / ' + shortCount + ' SHORT / ' + neutralCount + ' neutral detectors' +
      ' · ' + volState;

    return {
      state: 'ok',
      regime: regime,
      regimeConfidence: regimeConf,
      longCount: longCount,
      shortCount: shortCount,
      neutralCount: neutralCount,
      totalFiring: detectors.length,
      volState: volState,
      volDetail: volDetail,
      feedNote: feedNote,
      display: display,
      title: 'Market energy — sources: regime ' + (regime || '?') +
        (regimeConf != null ? ' (confidence ' + pct(regimeConf) + ')' : '') +
        '; ' + longCount + ' detectors firing LONG, ' + shortCount + ' SHORT, ' +
        neutralCount + ' neutral, out of ' + detectors.length + ' firing of ' +
        (matrix.counts ? matrix.counts.total : '?') + ' registered; volatility: ' +
        volDetail + '; ' + feedNote + '. Counts come from the live matrix only — no hardcoded or random values.',
    };
  }

  return {
    buildSsieCardModel: buildSsieCardModel,
    ssieUnavailableModel: ssieUnavailableModel,
    buildEnergyModel: buildEnergyModel,
    ASSESSMENTS: ASSESSMENTS,
    REGIMES: REGIMES,
  };
});
