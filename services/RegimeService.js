/**
 * RegimeService — THE canonical market-regime classification for Trade Arena.
 *
 * Phase 3 (audit §8.3): regime detection existed in FOUR unconnected places
 * that could disagree about the same market:
 *
 *   1. crucible-test.js — classifyRegime(rsi, atrPercent, price, sma) +
 *      buildIndicators(candles): BULL / BEAR / CHOP / HIGH_VOL from RSI(14),
 *      ATR%(14), SMA(20). The implementation the tests pin.
 *   2. crucible-regime.js — classifyCandles() + its own local indicator
 *      fallbacks + CoinGecko candle fetching + a backtest harness.
 *   3. regime-strategy-lab.js — regimeSeries(): the SAME rules applied per
 *      bar, but with a DIFFERENT ATR (Wilder-smoothed) than (1)'s windowed
 *      average, so the lab and the panel could disagree on ATR% > 5.
 *   4. src/validation/regime.ts — a THIRD taxonomy (BULL/BEAR/CHOP only, no
 *      HIGH_VOL) from 4h/24h return thresholds. Dead code: nothing imports
 *      it, and the app has no TypeScript toolchain. Deleted in Phase 3; its
 *      one distinct idea (24h-return agreement as a confidence input) is
 *      folded into confidenceFor() below, and its taxonomy is NOT adopted —
 *      one taxonomy means one taxonomy.
 *   5. index.html — classifyRegime(coin): a FIFTH, liquidity-based
 *      TREND / CHOP / THIN from 24h move + volume/market-cap ratio. This one
 *      is NOT merged: it answers a different question (is this coin liquid
 *      enough to trade?) than the trend/volatility taxonomy, and it runs on
 *      data the client already has. It stays as the client-side fallback for
 *      the adaptive context when the server regime is unavailable, and it no
 *      longer keys the learned strategy/regime matrix (see below).
 *
 * This file is the single home for: the taxonomy, the thresholds, the
 * indicator maths, the classifier, the per-bar series, the candle fetching,
 * the confidence heuristic, transition tracking, and the strategy/regime
 * gate tables. The other three files delegate to it (Node: require;
 * browser: window.RegimeService, loaded before them). Nothing else in the
 * repo classifies a regime.
 *
 * TAXONOMY (audit §8.3: start with the existing 4; add the brief's 11 only
 * when each is measurable — none of the 11 is added here, see the report):
 *
 *   HIGH_VOL  ATR%(14) > 5
 *   BULL      RSI(14) > 60 AND price > SMA(20)
 *   BEAR      RSI(14) < 40 AND price < SMA(20)
 *   CHOP      everything else
 *
 * Threshold values are taken verbatim from crucible-test.js (the
 * implementation the suite pins) — they are NOT re-derived here, and no
 * threshold was tuned in this phase. There is no evidence any of these
 * thresholds predicts anything tradeable (quant lab: 115 tests, 0 passes);
 * they are a classification convention, not an edge.
 *
 * CONFIDENCE is a margin heuristic, not a measured probability: how far the
 * deciding input sits past its threshold, normalised to [0, 1], mapped to
 * [0.5, 0.9], plus a +0.05 bonus when the 24h return agrees with the regime
 * direction (the idea ported from the deleted regime.ts). A CHOP confidence
 * measures distance from the nearest regime boundary. Never present it as a
 * calibrated probability — it is not one.
 *
 * STALENESS (Phase 2 pattern): classifySymbol() refuses to classify when
 * the spot feed is not fresh (fail-closed, regime null, status 'stale').
 * The regime label itself comes from candles (RSI/ATR/SMA need a price
 * series); the Phase 2 derivatives feeds (funding, OI, orderbook,
 * liquidations) feed the Market Force Matrix, not the label — no rule in
 * this codebase maps a funding rate to a regime, and inventing one would be
 * exactly the fabrication Phase 2 removed.
 *
 * Works in the browser (fetch) and in Node >= 18 (global fetch). No imports
 * at the top level: Node-only modules (fs/path) are lazily required inside
 * functions, exactly as crucible-regime.js did, so the file stays loadable
 * from a <script> tag.
 */

(function (root, factory) {
  'use strict';
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.RegimeService = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ── TAXONOMY + THRESHOLDS ──────────────────────────────────────────────
  // Values verbatim from crucible-test.js (the suite-pinned implementation).

  var REGIMES = ['BULL', 'BEAR', 'CHOP', 'HIGH_VOL'];

  var THRESHOLDS = {
    rsiPeriod: 14,
    atrPeriod: 14,
    smaPeriod: 20,
    minCandles: 30,      // below this a regime read is not trustworthy
    atrHighVolPct: 5,    // ATR%(14) above this is HIGH_VOL
    rsiBull: 60,         // BULL needs RSI above this AND price above SMA
    rsiBear: 40,         // BEAR needs RSI below this AND price below SMA
    resultCacheMs: 60000, // classifySymbol() memoisation per symbol
    candleDays: 30,      // hourly candles: ~720 bars
  };

  // CoinGecko ids. Deliberately small: only symbols the app actually trades
  // (worker tokens + snapshot symbols). An unmapped symbol throws instead of
  // guessing an id — a wrong id would classify the wrong asset.
  var SYMBOL_TO_COINGECKO_ID = {
    BTC: 'bitcoin',
    ETH: 'ethereum',
    WETH: 'ethereum',
    WBTC: 'bitcoin',
    cbBTC: 'bitcoin',
    SOL: 'solana',
    PEPE: 'pepe',
  };

  // ── STRATEGY / REGIME GATE ─────────────────────────────────────────────
  // Audit §8.3: "wire regime into the vote path as a *gate* (a regime can
  // veto a strategy, never force one)". The tables below are the gate.
  //
  // Provenance: the lab's own allowedRegimes (regime-strategy-lab.js).
  // rsiReversion is CHOP-only ("fading a trend is how mean reversion blows
  // up"); pullbackInTrend is BULL/BEAR-only. The loader strategies map onto
  // those families by what they compute:
  //   rsi-strategy    — RSI mean reversion  → CHOP only
  //   sma-crossover   — trend (MA crossover) → BULL / BEAR
  //   validated-trend — trend               → BULL / BEAR
  //
  // The client methods map the same way: directional methods (SPOT/PERP
  // LONG/SHORT) are trend methods, allowed in BULL/BEAR, vetoed in CHOP
  // (no persistent direction) and HIGH_VOL (no tradeable direction, stops
  // are meaningless). YIELD FARM is not directional, so it is allowed in
  // every regime. HOLD is always allowed.
  //
  // Deliberate scope limit: the gate is at method-family level, not
  // direction level. A LONG in a BEAR regime is NOT vetoed here — direction
  // is the agents' job, and the vote path already demands extra conviction
  // for fading the trend. The stricter direction-level gate (LONG only in
  // BULL, SHORT only in BEAR) is listed as an open option in the Phase 3
  // report, not silently implemented.

  var STRATEGY_GATE = {
    'rsi-strategy': ['CHOP'],
    'sma-crossover': ['BULL', 'BEAR'],
    'validated-trend': ['BULL', 'BEAR'],
  };

  var METHOD_GATE = {
    'SPOT LONG': ['BULL', 'BEAR'],
    'SPOT SHORT': ['BULL', 'BEAR'],
    'PERP LONG': ['BULL', 'BEAR'],
    'PERP SHORT': ['BULL', 'BEAR'],
    'YIELD FARM': ['BULL', 'BEAR', 'CHOP', 'HIGH_VOL'],
    'HOLD': ['BULL', 'BEAR', 'CHOP', 'HIGH_VOL'],
  };

  function gateStrategy(strategyId, regime) {
    if (!regime || REGIMES.indexOf(regime) === -1) {
      return { allowed: true, skipped: true, reason: 'regime unknown — gate skipped, not passed' };
    }
    var allowed = STRATEGY_GATE[String(strategyId)];
    if (!allowed) {
      return { allowed: true, skipped: true, reason: 'strategy ' + strategyId + ' has no gate entry — gate skipped, not passed' };
    }
    if (allowed.indexOf(regime) !== -1) {
      return { allowed: true, skipped: false, reason: strategyId + ' allowed in ' + regime };
    }
    return { allowed: false, skipped: false, reason: strategyId + ' not allowed in ' + regime + ' (allowed: ' + allowed.join('/') + ')' };
  }

  function gateMethod(method, regime) {
    if (!regime || REGIMES.indexOf(regime) === -1) {
      return { allowed: true, skipped: true, reason: 'regime unknown — gate skipped, not passed' };
    }
    var allowed = METHOD_GATE[String(method)];
    if (!allowed) {
      return { allowed: true, skipped: true, reason: 'method ' + method + ' has no gate entry — gate skipped, not passed' };
    }
    if (allowed.indexOf(regime) !== -1) {
      return { allowed: true, skipped: false, reason: method + ' allowed in ' + regime };
    }
    return { allowed: false, skipped: false, reason: method + ' not allowed in ' + regime + ' (allowed: ' + allowed.join('/') + ')' };
  }

  function allowedMethods(regime) {
    if (!regime || REGIMES.indexOf(regime) === -1) return Object.keys(METHOD_GATE);
    return Object.keys(METHOD_GATE).filter(function (m) { return METHOD_GATE[m].indexOf(regime) !== -1; });
  }

  // ── INDICATORS (verbatim from crucible-test.js) ─────────────────────────
  // Moved here so there is ONE implementation. crucible-test.js re-exports
  // these exact functions; the suite's regression guards still pass because
  // the maths is byte-for-byte the same, including the windowed-ATR fix
  // (ATR averages over the last `period` candles, not the whole array).

  function calculateRSI(prices, period) {
    period = period || 14;
    var len = prices.length;
    if (len < period + 1) return 50;
    var gains = 0;
    var losses = 0;
    var i;
    for (i = 1; i <= period; i++) {
      var change = prices[i] - prices[i - 1];
      if (change > 0) gains += change;
      else losses -= change;
    }
    var avgGain = gains / period;
    var avgLoss = losses / period;
    for (i = period + 1; i < len; i++) {
      var ch = prices[i] - prices[i - 1];
      var gain = ch > 0 ? ch : 0;
      var loss = ch < 0 ? -ch : 0;
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
    if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
    var rs = avgGain / avgLoss;
    return 100 - 100 / (1 + rs);
  }

  function calculateATR(highs, lows, closes, period) {
    period = period || 14;
    var len = closes.length;
    if (len < 2 || period < 1) return 0;
    var window = Math.min(period, len - 1);
    var start = len - window;
    var trSum = 0;
    var i;
    for (i = start; i < len; i++) {
      var high = highs[i];
      var low = lows[i];
      var prevClose = closes[i - 1];
      var tr1 = high - low;
      var tr2 = high > prevClose ? high - prevClose : prevClose - high;
      var tr3 = low > prevClose ? low - prevClose : prevClose - low;
      var tr = tr1;
      if (tr2 > tr) tr = tr2;
      if (tr3 > tr) tr = tr3;
      trSum += tr;
    }
    var atr = trSum / window;
    var lastClose = closes[len - 1];
    if (!(lastClose > 0)) return 0;
    return (atr / lastClose) * 100;
  }

  function calculateSMA(prices, period) {
    period = period || 20;
    var len = prices.length;
    if (len < period) return prices[len - 1];
    var sum = 0;
    var start = len - period;
    for (var i = start; i < len; i++) sum += prices[i];
    return sum / period;
  }

  // Causal series versions (ported from regime-strategy-lab.js, with ONE
  // change: the lab's atrPercentSeries used Wilder-smoothed ATR while the
  // canonical classifier uses the windowed average above. The two disagreed
  // on ATR% > 5 at the boundary, so the series now uses the windowed ATR
  // per bar — value at bar i uses only bars <= i, same as the lab's, but
  // the same ATR definition as classifyFromIndicators. classifySeries' last
  // bar therefore always agrees with classifyCandles on the same candles
  // (pinned by test).
  function smaSeries(values, period) {
    var out = new Array(values.length).fill(null);
    var sum = 0;
    for (var i = 0; i < values.length; i++) {
      sum += values[i];
      if (i >= period) sum -= values[i - period];
      if (i >= period - 1) out[i] = sum / period;
    }
    return out;
  }

  function rsiSeries(values, period) {
    period = period || 14;
    var out = new Array(values.length).fill(null);
    if (values.length <= period) return out;
    var gains = 0;
    var losses = 0;
    var i;
    for (i = 1; i <= period; i++) {
      var ch = values[i] - values[i - 1];
      if (ch > 0) gains += ch;
      else losses -= ch;
    }
    var avgGain = gains / period;
    var avgLoss = losses / period;
    out[period] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);
    for (i = period + 1; i < values.length; i++) {
      var c = values[i] - values[i - 1];
      avgGain = (avgGain * (period - 1) + (c > 0 ? c : 0)) / period;
      avgLoss = (avgLoss * (period - 1) + (c < 0 ? -c : 0)) / period;
      out[i] = avgLoss === 0 ? (avgGain === 0 ? 50 : 100) : 100 - 100 / (1 + avgGain / avgLoss);
    }
    return out;
  }

  // Windowed ATR% per bar: for bar i, the mean true range over the last
  // `period` bars ending at i, as a percentage of close[i]. Causal.
  function atrPercentSeries(high, low, close, period) {
    period = period || 14;
    var out = new Array(close.length).fill(null);
    for (var i = 0; i < close.length; i++) {
      if (i < 1) continue;
      var window = Math.min(period, i);
      var trSum = 0;
      for (var j = i - window + 1; j <= i; j++) {
        var tr1 = high[j] - low[j];
        var tr2 = Math.abs(high[j] - close[j - 1]);
        var tr3 = Math.abs(low[j] - close[j - 1]);
        trSum += Math.max(tr1, tr2, tr3);
      }
      if (close[i] > 0) out[i] = ((trSum / window) / close[i]) * 100;
    }
    return out;
  }

  // ── CLASSIFIER ───────────────────────────────────────────────────────────

  function classifyFromIndicators(rsi, atrPercent, price, sma) {
    if (atrPercent > THRESHOLDS.atrHighVolPct) return 'HIGH_VOL';
    if (rsi > THRESHOLDS.rsiBull && price > sma) return 'BULL';
    if (rsi < THRESHOLDS.rsiBear && price < sma) return 'BEAR';
    return 'CHOP';
  }

  function buildIndicators(candles, opts) {
    opts = opts || {};
    var rsiPeriod = opts.rsiPeriod || THRESHOLDS.rsiPeriod;
    var atrPeriod = opts.atrPeriod || THRESHOLDS.atrPeriod;
    var smaPeriod = opts.smaPeriod || THRESHOLDS.smaPeriod;
    var close = candles && candles.close;
    var high = candles && candles.high;
    var low = candles && candles.low;
    if (!Array.isArray(close) || !Array.isArray(high) || !Array.isArray(low)) return null;
    if (close.length < 2) return null;
    var price = close[close.length - 1];
    if (!(price > 0)) return null;
    var sma = calculateSMA(close, smaPeriod);
    return {
      price: price,
      rsi: calculateRSI(close, rsiPeriod),
      atrPercent: calculateATR(high, low, close, atrPeriod),
      sma: sma,
      trend: ((price - sma) / price) * 100,
    };
  }

  function classifyCandles(candles, opts) {
    var ind = buildIndicators(candles, opts);
    if (!ind) throw new Error('Not enough candles to classify a regime');
    var regime = classifyFromIndicators(ind.rsi, ind.atrPercent, ind.price, ind.sma);
    return {
      regime: regime,
      indicators: ind,
      candles: candles.close.length,
      firstTimestamp: candles.timestamp ? candles.timestamp[0] || null : null,
      lastTimestamp: candles.timestamp ? candles.timestamp[candles.timestamp.length - 1] || null : null,
    };
  }

  // Per-bar labels for the lab: value at bar i uses only bars <= i.
  function classifySeries(candles, opts) {
    opts = opts || {};
    var close = candles.close;
    var high = candles.high;
    var low = candles.low;
    var rsiPeriod = opts.rsiPeriod || THRESHOLDS.rsiPeriod;
    var atrPeriod = opts.atrPeriod || THRESHOLDS.atrPeriod;
    var smaPeriod = opts.smaPeriod || THRESHOLDS.smaPeriod;
    var rsi = rsiSeries(close, rsiPeriod);
    var atrPct = atrPercentSeries(high, low, close, atrPeriod);
    var sma = smaSeries(close, smaPeriod);
    var out = new Array(close.length).fill(null);
    for (var i = 0; i < close.length; i++) {
      if (rsi[i] == null || atrPct[i] == null || sma[i] == null) continue;
      out[i] = classifyFromIndicators(rsi[i], atrPct[i], close[i], sma[i]);
    }
    return { regime: out, rsi: rsi, atrPct: atrPct, sma: sma };
  }

  // ── CONFIDENCE (margin heuristic, NOT a calibrated probability) ─────────
  // How far the deciding input sits past its threshold, normalised to [0,1],
  // mapped to [0.5, 0.9]. CHOP measures distance from the nearest boundary.
  // The +0.05 return-agreement bonus is the idea ported from the deleted
  // src/validation/regime.ts (its 4h/24h return thresholds): when the 24h
  // return agrees with the regime direction, the call is a little more
  // confident. It never changes the label.

  function clamp01(x) { return Math.max(0, Math.min(1, x)); }

  function confidenceFor(regime, ind, return24hPct) {
    var margin = 0;
    var trend = ind && typeof ind.trend === 'number' ? ind.trend : 0;
    if (regime === 'HIGH_VOL') {
      margin = clamp01((ind.atrPercent - THRESHOLDS.atrHighVolPct) / THRESHOLDS.atrHighVolPct);
    } else if (regime === 'BULL') {
      margin = Math.min(
        clamp01((ind.rsi - THRESHOLDS.rsiBull) / (100 - THRESHOLDS.rsiBull)),
        clamp01(Math.max(0, trend) / 5),
      );
    } else if (regime === 'BEAR') {
      margin = Math.min(
        clamp01((THRESHOLDS.rsiBear - ind.rsi) / THRESHOLDS.rsiBear),
        clamp01(Math.max(0, -trend) / 5),
      );
    } else {
      // CHOP: distance from the nearest boundary that would flip the label.
      var atrGap = clamp01((THRESHOLDS.atrHighVolPct - ind.atrPercent) / THRESHOLDS.atrHighVolPct);
      var bullGap = clamp01((THRESHOLDS.rsiBull - ind.rsi) / (100 - THRESHOLDS.rsiBull));
      var bearGap = clamp01((ind.rsi - THRESHOLDS.rsiBear) / THRESHOLDS.rsiBear);
      var priceGap = clamp01(Math.abs(trend) / 5);
      margin = Math.min(atrGap, bullGap, bearGap, priceGap);
    }
    var conf = 0.5 + 0.4 * margin;
    if (typeof return24hPct === 'number' && Number.isFinite(return24hPct)) {
      if ((regime === 'BULL' && return24hPct > 0) || (regime === 'BEAR' && return24hPct < 0)) conf += 0.05;
    }
    return Math.min(0.9, Math.max(0.5, conf));
  }

  // ── CANDLES (ported from crucible-regime.js) ─────────────────────────────
  // CoinGecko /ohlc first (true high/low bars); on 429 or any failure,
  // degrade to /market_chart (closes only, conservative bars: high/low
  // reconstructed from neighbouring closes, which UNDERSTATES intrabar
  // range, so ATR from it is conservative — it will not manufacture a
  // HIGH_VOL reading out of nothing). Every bar is still a real traded
  // price. Cached on disk in data/candle-cache so a retry storm does not
  // turn rate-limiting into "no data".

  var CG_BASE = 'https://api.coingecko.com/api/v3';

  function cacheDir() {
    if (typeof process !== 'undefined' && process.env && process.env.TA_CACHE_DIR) return process.env.TA_CACHE_DIR;
    if (typeof require === 'function') {
      try { return require('path').join(__dirname, 'data', 'candle-cache'); } catch (_) { /* browser */ }
    }
    return null;
  }

  var memoryCache = new Map();

  function cacheKey(id, days) { return id + '_' + days + 'd'; }

  function readCache(id, days) {
    var key = cacheKey(id, days);
    if (memoryCache.has(key)) return memoryCache.get(key);
    var dir = cacheDir();
    if (dir && typeof require === 'function') {
      try {
        var fs = require('fs');
        var path = require('path');
        var file = path.join(dir, key + '.json');
        if (fs.existsSync(file)) {
          var parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (parsed && parsed.candles) { memoryCache.set(key, parsed); return parsed; }
        }
      } catch (_) { /* cache is best-effort */ }
    }
    return null;
  }

  function writeCache(id, days, entry) {
    var key = cacheKey(id, days);
    memoryCache.set(key, entry);
    var dir = cacheDir();
    if (!dir || typeof require !== 'function') return;
    try {
      var fs = require('fs');
      var path = require('path');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, key + '.json'), JSON.stringify(entry));
    } catch (_) { /* cache is best-effort */ }
  }

  function cgHeaders() {
    var key = (typeof process !== 'undefined' && process.env && process.env.COIN_GECKO_API_KEY) || '';
    return key ? { 'x-cg-pro-api-key': key } : {};
  }

  function candlesFromCloses(points) {
    var rows = (points || [])
      .map(function (p) { return { t: Number(p[0]), c: Number(p[1]) }; })
      .filter(function (r) { return Number.isFinite(r.t) && Number.isFinite(r.c) && r.c > 0; })
      .sort(function (a, b) { return a.t - b.t; });
    var close = [];
    var high = [];
    var low = [];
    var timestamp = [];
    for (var i = 0; i < rows.length; i++) {
      var c = rows[i].c;
      var prev = i > 0 ? rows[i - 1].c : c;
      close.push(c);
      high.push(Math.max(c, prev));
      low.push(Math.min(c, prev));
      timestamp.push(rows[i].t);
    }
    return { open: close.slice(), high: high, low: low, close: close, timestamp: timestamp };
  }

  function candlesFromOhlc(rows) {
    var clean = (rows || []).filter(function (r) {
      return Array.isArray(r) && Number.isFinite(Number(r[4])) && Number(r[4]) > 0;
    });
    return {
      open: clean.map(function (r) { return Number(r[1]); }),
      high: clean.map(function (r) { return Number(r[2]); }),
      low: clean.map(function (r) { return Number(r[3]); }),
      close: clean.map(function (r) { return Number(r[4]); }),
      timestamp: clean.map(function (r) { return Number(r[0]); }),
    };
  }

  function volumesFromMarketChart(data) {
    if (!data || !Array.isArray(data.total_volumes)) return null;
    var vols = data.total_volumes
      .map(function (p) { return { t: Number(p[0]), v: Number(p[1]) }; })
      .filter(function (r) { return Number.isFinite(r.t) && Number.isFinite(r.v) && r.v >= 0; })
      .sort(function (a, b) { return a.t - b.t; });
    if (!vols.length) return null;
    return vols.map(function (r) { return r.v; });
  }

  async function fetchCandles(id, opts) {
    opts = opts || {};
    var days = opts.days || THRESHOLDS.candleDays;
    var doFetch = opts.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
    if (!doFetch) throw new Error('No fetch implementation available');
    var min = opts.minCandles || THRESHOLDS.minCandles;
    if (opts.fresh !== true) {
      var hit = readCache(id, days);
      if (hit) return Object.assign({}, hit, { fromCache: true });
    }
    var headers = cgHeaders();
    try {
      var res = await doFetch(CG_BASE + '/coins/' + id + '/ohlc?vs_currency=usd&days=' + days, { headers: headers });
      if (res.ok) {
        var rows = await res.json();
        var candles = Array.isArray(rows) ? candlesFromOhlc(rows) : null;
        if (candles && candles.close.length >= min) {
          var entry = { candles: candles, source: 'coingecko:ohlc', degraded: false, fromCache: false };
          writeCache(id, days, entry);
          return entry;
        }
      }
    } catch (_) { /* fall through to market_chart */ }
    try {
      var res2 = await doFetch(CG_BASE + '/coins/' + id + '/market_chart?vs_currency=usd&days=' + days, { headers: headers });
      if (res2.ok) {
        var data = await res2.json();
        var candles2 = data && Array.isArray(data.prices) ? candlesFromCloses(data.prices) : null;
        if (candles2 && candles2.close.length >= min) {
          var vols = volumesFromMarketChart(data);
          if (vols && vols.length === candles2.close.length) candles2.volume = vols;
          var entry2 = { candles: candles2, source: 'coingecko:market_chart', degraded: true, fromCache: false };
          writeCache(id, days, entry2);
          return entry2;
        }
      }
    } catch (_) { /* fall through to the throw below */ }
    throw new Error(
      'Could not fetch real market data for "' + id + '". CoinGecko may be ' +
      'rate limiting; retry shortly or configure a COIN_GECKO_API_KEY.',
    );
  }

  function returnOver(closes, barsBack) {
    var len = closes.length;
    if (len <= barsBack) return null;
    var start = closes[len - 1 - barsBack];
    var end = closes[len - 1];
    if (!(start > 0)) return null;
    return ((end - start) / start) * 100;
  }

  function normaliseSymbol(symbol) {
    return String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
  }

  // ── SERVICE (stateful: transitions + memoised results) ───────────────────

  function RegimeService(opts) {
    opts = opts || {};
    this.dataFeedService = opts.dataFeedService || null;
    this.fetchImpl = opts.fetchImpl || null;
    this._now = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };
    this.cacheMs = opts.cacheMs != null ? opts.cacheMs : THRESHOLDS.resultCacheMs;
    this._results = new Map(); // symbol -> last classifySymbol result
    this._last = new Map();    // symbol -> last regime
    this._history = new Map(); // symbol -> [{from, to, at}]
  }

  RegimeService.prototype.getLast = function (symbol) {
    var sym = normaliseSymbol(symbol);
    return this._last.has(sym) ? this._last.get(sym) : null;
  };

  RegimeService.prototype.getHistory = function (symbol) {
    var sym = normaliseSymbol(symbol);
    return (this._history.get(sym) || []).slice();
  };

  RegimeService.prototype._record = function (symbol, regime, at) {
    var prev = this._last.has(symbol) ? this._last.get(symbol) : null;
    if (prev !== null && prev !== regime) {
      var hist = this._history.get(symbol) || [];
      hist.push({ from: prev, to: regime, at: at });
      if (hist.length > 100) hist = hist.slice(-100);
      this._history.set(symbol, hist);
    }
    this._last.set(symbol, regime);
  };

  /**
   * Fetch real candles for a symbol (CoinGecko id lookup + fetchCandles).
   * Shared by classifySymbol() and the /api/market/matrix endpoint so the
   * matrix does not fetch candles twice. Throws on an unmapped symbol or
   * when candles cannot be sourced at all.
   */
  RegimeService.prototype.getCandles = async function (symbol, opts) {
    opts = opts || {};
    var sym = normaliseSymbol(symbol);
    var id = SYMBOL_TO_COINGECKO_ID[sym];
    if (!id) throw new Error('RegimeService: no CoinGecko id mapped for symbol "' + sym + '" — refusing to classify the wrong asset');
    return fetchCandles(id, {
      days: opts.days || THRESHOLDS.candleDays,
      fetchImpl: opts.fetchImpl || this.fetchImpl,
      fresh: opts.fresh === true,
    });
  };

  /**
   * Classify one symbol end to end, fail-closed:
   *  1. If a DataFeedService is injected, the spot feed must be fresh —
   *     otherwise { status: 'stale', regime: null } and no classification
   *     is attempted on old data. (Without a feed service — browser lab
   *     use — this step is skipped and the caller owns freshness.)
   *  2. Real CoinGecko candles (30d hourly, cached on disk + memoised
   *     in memory for cacheMs).
   *  3. The canonical classifier + margin confidence (+24h-return
   *     agreement bonus). The transition is recorded.
   * Never throws for a stale feed; throws only when candles cannot be
   * sourced at all (the caller turns that into a 503 / unavailable).
   */
  RegimeService.prototype.classifySymbol = async function (symbol, opts) {
    opts = opts || {};
    var sym = normaliseSymbol(symbol);
    var now = this._now();
    var feedService = opts.dataFeedService || this.dataFeedService;

    if (feedService && typeof feedService.requireFresh === 'function') {
      var check = feedService.requireFresh(['spot'], sym);
      if (!check.ok) {
        return {
          status: 'stale', symbol: sym, regime: null, confidence: null,
          indicators: null, return24hPct: null, candles: 0, window: null,
          source: null, degraded: false, feedHealth: check, at: now,
          allowedMethods: Object.keys(METHOD_GATE),
          reason: check.detail,
        };
      }
    }

    var cached = this._results.get(sym);
    if (cached && (now - cached.at) < this.cacheMs) {
      return Object.assign({}, cached, { fromCache: true });
    }

    var fetched = await this.getCandles(sym, opts);
    var classified = classifyCandles(fetched.candles);
    var return24h = returnOver(fetched.candles.close, 24); // hourly bars: last 24 ≈ 24h
    var confidence = confidenceFor(classified.regime, classified.indicators, return24h);
    var result = {
      status: 'fresh',
      symbol: sym,
      regime: classified.regime,
      confidence: confidence,
      indicators: classified.indicators,
      return24hPct: return24h,
      candles: classified.candles,
      window: { from: classified.firstTimestamp, to: classified.lastTimestamp },
      source: fetched.source,
      degraded: fetched.degraded,
      feedHealth: feedService && typeof feedService.requireFresh === 'function'
        ? feedService.requireFresh(['spot'], sym) : null,
      at: now,
      allowedMethods: allowedMethods(classified.regime),
    };
    this._record(sym, classified.regime, now);
    this._results.set(sym, result);
    return result;
  };

  return {
    RegimeService: RegimeService,
    REGIMES: REGIMES,
    THRESHOLDS: THRESHOLDS,
    SYMBOL_TO_COINGECKO_ID: SYMBOL_TO_COINGECKO_ID,
    STRATEGY_GATE: STRATEGY_GATE,
    METHOD_GATE: METHOD_GATE,
    gateStrategy: gateStrategy,
    gateMethod: gateMethod,
    allowedMethods: allowedMethods,
    calculateRSI: calculateRSI,
    calculateATR: calculateATR,
    calculateSMA: calculateSMA,
    smaSeries: smaSeries,
    rsiSeries: rsiSeries,
    atrPercentSeries: atrPercentSeries,
    classifyFromIndicators: classifyFromIndicators,
    classifyRegime: classifyFromIndicators,
    buildIndicators: buildIndicators,
    classifyCandles: classifyCandles,
    classifySeries: classifySeries,
    confidenceFor: confidenceFor,
    candlesFromCloses: candlesFromCloses,
    candlesFromOhlc: candlesFromOhlc,
    fetchCandles: fetchCandles,
    returnOver: returnOver,
    normaliseSymbol: normaliseSymbol,
  };
});
