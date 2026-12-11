/**
 * MarketSnapshot — Phase 5 (audit §8.5, Engine 13): ONE timestamped
 * common market snapshot that every AI provider forecasts from.
 *
 * The brief requires each model to "receive a common, timestamped market
 * snapshot" so forecasts are comparable across models. This module builds
 * that snapshot from the services that already exist:
 *
 *   RegimeService        -> regime label + confidence + indicators
 *   MarketForceMatrix    -> firing detectors (8-field schema)
 *   DataFeedService      -> spot price + freshness, other feeds when live
 *   MonteCarloService    -> simulation summary (advisory only, never a
 *                           prediction — see its DISCLAIMER)
 *
 * Inputs are real data or explicit unavailability — never invented:
 *   - With no DataFeedService (offline / cached-candle use), spot is the
 *     last candle close, status 'cached-candles', fetchedAt = the bar time.
 *   - With no forceMatrix / monteCarloService, those sections are null
 *     with a reason — the snapshot is still usable, just thinner.
 *   - Under 30 candles the regime cannot be classified (RegimeService
 *     minCandles) and the snapshot reports regime unavailable instead of
 *     guessing a label.
 *
 * snapshotHash: SHA-256 over a canonical JSON of the snapshot's CONTENT
 * (symbol, spot price + source, regime + indicators, firing detectors,
 * Monte Carlo summary, candle window). The wall-clock timestamp is NOT in
 * the hash, so the same market inputs always produce the same hash — two
 * forecasts made from the same snapshot are provably comparable, and a
 * forecast records the hash it was made from. A different price, regime or
 * detector set changes the hash.
 *
 * This module takes no trading action and calls no trade endpoint.
 */

'use strict';

var crypto = require('crypto');
var Regime = require('./RegimeService.js');
var MC_DEFAULTS = { paths: 200, horizonSteps: 6, stepHours: 4 }; // 6 x 4h = 24h

function round6(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v;
}

// Canonical JSON: sorted keys, rounded numbers, so the hash is stable.
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  var keys = Object.keys(value).sort();
  return '{' + keys.map(function (k) {
    return JSON.stringify(k) + ':' + canonicalJson(value[k]);
  }).join(',') + '}';
}

function snapshotHashOf(content) {
  return crypto.createHash('sha256').update(canonicalJson(content)).digest('hex');
}

function seedFromTimestamp(tsMs) {
  // Deterministic Monte Carlo seed from the snapshot time, so rebuilding
  // the same snapshot reproduces the same simulation summary.
  var h = crypto.createHash('sha256').update(String(tsMs)).digest();
  return (h.readUInt32BE(0) % 2147483646) + 1;
}

function summariseMonteCarlo(sim) {
  if (!sim || !sim.scenarios) return null;
  var stats = sim.scenarios.base || sim.scenarios[Object.keys(sim.scenarios)[0]];
  if (!stats) return null;
  var pct = (stats.terminalReturn && stats.terminalReturn.percentiles) || {};
  return {
    horizonSteps: stats.horizonSteps,
    paths: stats.paths,
    upsideProb: round6(stats.upsideProb),
    downsideProb: round6(stats.downsideProb),
    medianTerminalReturn: round6(pct.p50),
    p5TerminalReturn: round6(pct.p5),
    p95TerminalReturn: round6(pct.p95),
    expectedShortfall95: round6(stats.expectedShortfall95),
    var95: round6(stats.var95),
  };
}

/**
 * Build one snapshot.
 *
 * opts: {
 *   symbol: 'BTC' (required),
 *   candles: { open, high, low, close, timestamp, [volume], [degraded],
 *     [source] } — required unless regimeService can fetch them,
 *   dataFeedService: optional (live feeds + spot; offline when omitted),
 *   regimeService: optional instance (only used to FETCH candles when
 *     `candles` is not supplied),
 *   forceMatrix: optional MarketForceMatrix instance,
 *   monteCarloService: optional MonteCarloService instance,
 *   horizonHours: forecast horizon the snapshot is built for (default 4),
 *   now: () => ms epoch, or a fixed ms number (historical snapshots pass
 *     the last bar's timestamp so `timestamp` is the bar time),
 *   monteCarlo: { paths, horizonSteps, stepHours } overrides (defaults
 *     200 / 6 / 4 — small on purpose: the summary is an input, not the
 *     product, and a snapshot build must stay fast),
 * }
 *
 * Returns the snapshot object (see header). Never throws for missing
 * optional inputs — those sections report unavailable. Throws only when
 * there is no usable candle series at all.
 */
async function buildMarketSnapshot(opts) {
  opts = opts || {};
  var symbol = Regime.normaliseSymbol(opts.symbol || '');
  if (!symbol) throw new Error('MarketSnapshot: symbol required');
  var nowMs = typeof opts.now === 'function' ? opts.now()
    : typeof opts.now === 'number' ? opts.now : Date.now();
  var horizonHours = Number(opts.horizonHours) || 4;

  var candles = opts.candles || null;
  var candleSource = candles && candles.source ? candles.source : null;
  if (!candles && opts.regimeService && typeof opts.regimeService.getCandles === 'function') {
    var fetched = await opts.regimeService.getCandles(symbol);
    candles = Object.assign({}, fetched.candles, {
      degraded: fetched.degraded,
      source: fetched.source,
    });
    candleSource = fetched.source;
  }
  if (!candles || !Array.isArray(candles.close) || candles.close.length < 2) {
    throw new Error('MarketSnapshot: no usable candle series for ' + symbol);
  }
  var lastClose = candles.close[candles.close.length - 1];
  var lastTs = candles.timestamp && candles.timestamp.length
    ? candles.timestamp[candles.timestamp.length - 1] : nowMs;
  var firstTs = candles.timestamp && candles.timestamp.length ? candles.timestamp[0] : null;
  if (!(lastClose > 0)) throw new Error('MarketSnapshot: last candle close is not a positive price');

  // ── Spot ──
  var spot;
  var feedSnapshot = null;
  var feedStatus = {};
  if (opts.dataFeedService && typeof opts.dataFeedService.getSnapshot === 'function') {
    feedSnapshot = await opts.dataFeedService.getSnapshot(symbol);
    var spotEntry = feedSnapshot.spot || {};
    var spotVal = spotEntry.value || {};
    spot = {
      price: typeof spotVal.price === 'number' ? spotVal.price : null,
      fetchedAt: spotVal.fetchedAt != null ? spotVal.fetchedAt : (spotEntry.fetchedAt || null),
      ageMs: spotEntry.fetchedAt != null ? nowMs - spotEntry.fetchedAt : null,
      source: spotEntry.source || null,
      status: spotEntry.status || 'unavailable',
    };
    ['spot', 'funding', 'openInterest', 'orderbook', 'liquidations'].forEach(function (f) {
      feedStatus[f] = feedSnapshot[f] ? feedSnapshot[f].status : 'unavailable';
    });
    // A live spot that disagrees with the candle close is fine (different
    // venues / times) — but a missing live spot must not kill the snapshot:
    // fall back to the last candle close and say so.
    if (spot.price === null) {
      spot = {
        price: lastClose, fetchedAt: lastTs, ageMs: nowMs - lastTs,
        source: candleSource || 'candles', status: 'cached-candles',
        note: 'live spot unavailable — last candle close used instead',
      };
    }
  } else {
    spot = {
      price: lastClose, fetchedAt: lastTs, ageMs: nowMs - lastTs,
      source: candleSource || 'candles', status: 'cached-candles',
    };
    feedStatus = { spot: 'unavailable', funding: 'unavailable', openInterest: 'unavailable', orderbook: 'unavailable', liquidations: 'unavailable' };
  }

  // ── Regime (canonical classifier, from the same candles) ──
  var regime = null;
  if (candles.close.length >= Regime.THRESHOLDS.minCandles) {
    try {
      var classified = Regime.classifyCandles(candles);
      var return24h = Regime.returnOver(candles.close, 24); // hourly bars: 24 ≈ 24h
      regime = {
        label: classified.regime,
        confidence: Regime.confidenceFor(classified.regime, classified.indicators, return24h),
        indicators: {
          rsi: round6(classified.indicators.rsi),
          atrPercent: round6(classified.indicators.atrPercent),
          sma: round6(classified.indicators.sma),
          trend: round6(classified.indicators.trend),
          price: round6(classified.indicators.price),
        },
        return24hPct: round6(return24h),
        candles: classified.candles,
      };
    } catch (e) {
      regime = { label: null, confidence: null, indicators: null, error: e.message, status: 'unavailable' };
    }
  } else {
    regime = { label: null, confidence: null, indicators: null, status: 'unavailable',
      error: 'need at least ' + Regime.THRESHOLDS.minCandles + ' candles, got ' + candles.close.length };
  }

  // ── Market Force Matrix ──
  var matrix = null;
  if (opts.forceMatrix && typeof opts.forceMatrix.evaluate === 'function') {
    try {
      var evaluated = opts.forceMatrix.evaluate({
        symbol: symbol,
        candles: candles,
        snapshot: feedSnapshot,
        regime: regime && regime.label ? regime.label : undefined,
      });
      matrix = {
        status: evaluated.status,
        regime: evaluated.regime,
        regimeConfidence: evaluated.regimeConfidence,
        detectors: evaluated.detectors || [],
        counts: evaluated.counts || null,
      };
    } catch (e) {
      matrix = { status: 'error', detectors: [], counts: null, error: e.message };
    }
  } else {
    matrix = { status: 'unavailable', detectors: [], counts: null, reason: 'no forceMatrix supplied' };
  }

  // ── Monte Carlo summary (small, seeded, advisory) ──
  var monteCarlo = null;
  if (opts.monteCarloService && typeof opts.monteCarloService.simulateFromCandles === 'function') {
    try {
      var mcOpts = opts.monteCarlo || {};
      var sim = opts.monteCarloService.simulateFromCandles({
        symbol: symbol,
        candles: candles,
        horizonSteps: mcOpts.horizonSteps || MC_DEFAULTS.horizonSteps,
        paths: mcOpts.paths || MC_DEFAULTS.paths,
        stepHours: mcOpts.stepHours || MC_DEFAULTS.stepHours,
        seed: mcOpts.seed || seedFromTimestamp(lastTs),
        scenario: 'base',
      });
      monteCarlo = summariseMonteCarlo(sim);
      if (monteCarlo) {
        monteCarlo.horizonHours = (mcOpts.horizonSteps || MC_DEFAULTS.horizonSteps) *
          (mcOpts.stepHours || MC_DEFAULTS.stepHours);
      }
    } catch (e) {
      monteCarlo = null; // summary unavailable — snapshot stays usable
    }
  }

  var snapshot = {
    version: 1,
    symbol: symbol,
    timestamp: new Date(nowMs).toISOString(),
    timestampMs: nowMs,
    horizonHours: horizonHours,
    spot: spot,
    regime: regime,
    matrix: matrix,
    monteCarlo: monteCarlo,
    candles: {
      count: candles.close.length,
      firstTimestamp: firstTs,
      lastTimestamp: lastTs,
      source: candleSource,
      degraded: !!candles.degraded,
    },
    feeds: feedStatus,
    snapshotHash: null, // filled below
  };

  // Hash over CONTENT only (not timestamp): same market inputs -> same hash.
  var content = {
    symbol: snapshot.symbol,
    spotPrice: round6(snapshot.spot.price),
    spotSource: snapshot.spot.source,
    regime: regime.label,
    regimeConfidence: regime.confidence,
    indicators: regime.indicators,
    return24hPct: regime.return24hPct,
    detectors: (matrix.detectors || []).map(function (d) {
      return { id: d.id, direction: d.direction, magnitude: round6(d.magnitude), confidence: round6(d.confidence) };
    }),
    monteCarlo: monteCarlo,
    candleWindow: { first: firstTs, last: lastTs, count: candles.close.length },
  };
  snapshot.snapshotHash = snapshotHashOf(content);
  return snapshot;
}

module.exports = {
  buildMarketSnapshot: buildMarketSnapshot,
  snapshotHashOf: snapshotHashOf,
  canonicalJson: canonicalJson,
  summariseMonteCarlo: summariseMonteCarlo,
  MC_DEFAULTS: MC_DEFAULTS,
};
