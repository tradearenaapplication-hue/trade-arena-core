/**
 * MarketForceMatrix — the brief's Engine 2, Phase 3 (audit §8.3).
 *
 * A detector registry: named market observations, each emitting the brief's
 * 8-field signal schema (name, asset, direction, magnitude, confidence,
 * timestamp, provenance, horizon, reliability). The audit's instruction was
 * to "start with the ~20 detectors the existing code already computes
 * implicitly (RSI, MACD, MA, ATR, Bollinger, structure, volume, funding/OI
 * once Phase 2 lands)" and to NOT claim "100 detectors" until 100 exist and
 * emit. This file defines 28 detectors; on any given snapshot only the ones
 * whose condition fires emit. The registry lists every detector and whether
 * it fired, so the count is auditable — the matrix never claims more than
 * the registry shows.
 *
 * WHAT A DETECTOR IS (and is not):
 *  - A detector is a transparent computation over real inputs: candles
 *    (CoinGecko, via RegimeService) and the Phase 2 snapshot (funding, OI,
 *    orderbook, liquidations). A detector whose required input is missing,
 *    stale or unavailable does NOT emit — it is listed as not firing, with
 *    the reason in the registry entry. Nothing is fabricated.
 *  - `reliability` is INPUT QUALITY ONLY (1.0 fresh complete inputs, 0.7
 *    candles reconstructed from closes, detector absent when inputs are
 *    missing). It is NOT predictive validity: no detector in this file has
 *    passed the lab gate, and none is presented as an edge. The quant lab
 *    stands at 115 tests, 0 passes; this matrix is observation
 *    infrastructure, not a signal. Phase 4 (research) is where any detector
 *    would have to earn a predictive claim through a prereg.
 *  - `confidence` is a margin heuristic (how far past the detector's
 *    threshold the value sits), mapped to [0.5, 0.9]. It is not a calibrated
 *    probability.
 *  - `direction` is LONG / SHORT / NEUTRAL. NEUTRAL is used for
 *    non-directional observations (volatility events, OI moves without a
 *    price direction). A detector never invents a direction it cannot see.
 *
 * CATEGORIES NOT IMPLEMENTED (no feed exists for them — documented, not
 * faked): whale/on-chain (no exchange-flow feed), sentiment (no social/news
 * feed), arbitrage (no second venue price to diverge from), macro/network
 * (no ETF-flow, rate or hash-rate feed). The brief lists ~100 observations
 * across 10 categories; this phase implements the 28 that are computable
 * from the inputs that actually exist. The rest wait for feeds.
 *
 * OI surge/collapse need a baseline: the matrix keeps the last fresh OI
 * per symbol in memory. The first evaluation for a symbol stores the
 * baseline and those two detectors do not fire. A restart resets baselines.
 *
 * UMD like RegimeService: Node requires RegimeService; the browser uses
 * window.RegimeService (loaded first). The matrix is used server-side by
 * the /api/market/matrix/:symbol endpoint; the client reads it from there.
 */

(function (root, factory) {
  'use strict';
  var dep = null;
  if (typeof module !== 'undefined' && module.exports) dep = require('./RegimeService.js');
  else if (root && root.RegimeService) dep = root.RegimeService;
  if (typeof module !== 'undefined' && module.exports) module.exports = factory(dep);
  else root.MarketForceMatrix = factory(dep);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Regime) {
  'use strict';

  if (!Regime) throw new Error('MarketForceMatrix requires RegimeService (window.RegimeService in the browser)');

  // ── helpers ──────────────────────────────────────────────────────────────

  function median(arr) {
    var xs = (arr || []).filter(function (x) { return typeof x === 'number' && Number.isFinite(x); }).sort(function (a, b) { return a - b; });
    if (!xs.length) return null;
    var m = Math.floor(xs.length / 2);
    return xs.length % 2 ? xs[m] : (xs[m - 1] + xs[m]) / 2;
  }

  function percentile(arr, p) {
    var xs = (arr || []).filter(function (x) { return typeof x === 'number' && Number.isFinite(x); }).sort(function (a, b) { return a - b; });
    if (!xs.length) return null;
    var idx = Math.min(xs.length - 1, Math.max(0, Math.floor((p / 100) * xs.length)));
    return xs[idx];
  }

  function clamp01(x) { return Math.max(0, Math.min(1, x)); }

  function confFromExcess(excess) { return Math.min(0.9, 0.5 + 0.4 * clamp01(excess)); }

  function emaSeries(values, period) {
    var out = new Array(values.length).fill(null);
    if (values.length < period) return out;
    var k = 2 / (period + 1);
    var sum = 0;
    var i;
    for (i = 0; i < period; i++) sum += values[i];
    out[period - 1] = sum / period;
    for (i = period; i < values.length; i++) out[i] = values[i] * k + out[i - 1] * (1 - k);
    return out;
  }

  function macdLast(closes) {
    var ema12 = emaSeries(closes, 12);
    var ema26 = emaSeries(closes, 26);
    var line = [];
    for (var i = 0; i < closes.length; i++) {
      line.push(ema12[i] == null || ema26[i] == null ? null : ema12[i] - ema26[i]);
    }
    var sigInput = line.map(function (v) { return v == null ? 0 : v; });
    var sig = emaSeries(sigInput, 9);
    var n = closes.length - 1;
    if (line[n] == null || sig[n] == null) return null;
    return { line: line[n], signal: sig[n], histogram: line[n] - sig[n], price: closes[n] };
  }

  function bollingerLast(closes, period, mult) {
    period = period || 20;
    mult = mult || 2;
    if (closes.length < period) return null;
    var win = closes.slice(-period);
    var mean = win.reduce(function (s, x) { return s + x; }, 0) / period;
    var variance = win.reduce(function (s, x) { return s + Math.pow(x - mean, 2); }, 0) / period;
    var sd = Math.sqrt(variance);
    return { middle: mean, upper: mean + mult * sd, lower: mean - mult * sd, bandwidth: sd > 0 ? ((mean + mult * sd) - (mean - mult * sd)) / mean : 0, price: closes[closes.length - 1] };
  }

  function bollingerBandwidthSeries(closes, period, mult, count) {
    period = period || 20;
    mult = mult || 2;
    var out = [];
    for (var end = period; end <= closes.length; end++) {
      var b = bollingerLast(closes.slice(0, end), period, mult);
      if (b) out.push(b.bandwidth);
    }
    return out.slice(-count);
  }

  // Fresh feed value or null. A stale/unavailable feed never feeds a detector.
  function freshValue(snapshot, feed) {
    if (!snapshot) return null;
    var entry = snapshot[feed];
    if (!entry || entry.status !== 'fresh' || entry.value == null) return null;
    return entry.value;
  }

  // ── detector registry ────────────────────────────────────────────────────
  // Each compute(ctx) returns null (not firing) or { direction, magnitude,
  // confidence }. ctx: { symbol, candles, indicators, snapshot, now,
  // oiBaseline, reliability }.
  // Thresholds are documented per detector. None is tuned: each is the
  // standard textbook level for that observation, and the report says so.

  var DETECTORS = [
    // Price structure — from candles.
    {
      id: 'higher_highs', name: 'Higher Highs', category: 'Price structure', horizon: '24h',
      description: 'Closes rising over the last 10 bars (close now > 5 bars ago > 10 bars ago).',
      compute: function (ctx) {
        var c = ctx.candles.close;
        if (c.length < 11) return null;
        var now = c[c.length - 1], mid = c[c.length - 6], old = c[c.length - 11];
        if (!(now > mid && mid > old)) return null;
        return { direction: 'LONG', magnitude: ((now / old) - 1) * 100, confidence: confFromExcess(((now / old) - 1) * 100 / 5) };
      },
    },
    {
      id: 'lower_lows', name: 'Lower Lows', category: 'Price structure', horizon: '24h',
      description: 'Closes falling over the last 10 bars.',
      compute: function (ctx) {
        var c = ctx.candles.close;
        if (c.length < 11) return null;
        var now = c[c.length - 1], mid = c[c.length - 6], old = c[c.length - 11];
        if (!(now < mid && mid < old)) return null;
        return { direction: 'SHORT', magnitude: ((old / now) - 1) * 100, confidence: confFromExcess(((old / now) - 1) * 100 / 5) };
      },
    },
    {
      id: 'break_of_structure', name: 'Break of Structure', category: 'Price structure', horizon: '24h',
      description: 'Close breaks above the prior 20-bar high or below the prior 20-bar low.',
      compute: function (ctx) {
        var c = ctx.candles.close;
        var h = ctx.candles.high;
        var l = ctx.candles.low;
        if (c.length < 21) return null;
        var priorHigh = Math.max.apply(null, h.slice(-21, -1));
        var priorLow = Math.min.apply(null, l.slice(-21, -1));
        var now = c[c.length - 1];
        if (now > priorHigh) return { direction: 'LONG', magnitude: ((now / priorHigh) - 1) * 100, confidence: confFromExcess(((now / priorHigh) - 1) * 100 / 2) };
        if (now < priorLow) return { direction: 'SHORT', magnitude: ((priorLow / now) - 1) * 100, confidence: confFromExcess(((priorLow / now) - 1) * 100 / 2) };
        return null;
      },
    },
    {
      id: 'range_expansion', name: 'Range Expansion', category: 'Price structure', horizon: '24h',
      description: 'ATR% now above 1.5x its 20-bar median — the range is expanding.',
      compute: function (ctx) {
        var atr = ctx.atrSeries;
        if (!atr || atr.length < 20) return null;
        var now = atr[atr.length - 1];
        var med = median(atr.slice(-20));
        if (now == null || med == null || med <= 0) return null;
        if (now <= 1.5 * med) return null;
        return { direction: 'NEUTRAL', magnitude: now / med, confidence: confFromExcess((now / med - 1.5) / 1.5) };
      },
    },
    {
      id: 'range_compression', name: 'Range Compression', category: 'Price structure', horizon: '24h',
      description: 'ATR% now below 0.6x its 20-bar median — the range is compressing.',
      compute: function (ctx) {
        var atr = ctx.atrSeries;
        if (!atr || atr.length < 20) return null;
        var now = atr[atr.length - 1];
        var med = median(atr.slice(-20));
        if (now == null || med == null || med <= 0) return null;
        if (now >= 0.6 * med) return null;
        return { direction: 'NEUTRAL', magnitude: med / now, confidence: confFromExcess((0.6 - now / med) / 0.6) };
      },
    },

    // Momentum — from candles.
    {
      id: 'rsi_overbought', name: 'RSI Overbought', category: 'Momentum', horizon: '24h',
      description: 'RSI(14) above 70 (standard overbought level).',
      compute: function (ctx) {
        var rsi = ctx.indicators.rsi;
        if (!(rsi > 70)) return null;
        return { direction: 'SHORT', magnitude: rsi - 70, confidence: confFromExcess((rsi - 70) / 30) };
      },
    },
    {
      id: 'rsi_oversold', name: 'RSI Oversold', category: 'Momentum', horizon: '24h',
      description: 'RSI(14) below 30 (standard oversold level).',
      compute: function (ctx) {
        var rsi = ctx.indicators.rsi;
        if (!(rsi < 30)) return null;
        return { direction: 'LONG', magnitude: 30 - rsi, confidence: confFromExcess((30 - rsi) / 30) };
      },
    },
    {
      id: 'rsi_bullish', name: 'RSI Bullish', category: 'Momentum', horizon: '24h',
      description: 'RSI(14) above 60 with price above SMA(20) — the BULL rule firing as a detector.',
      compute: function (ctx) {
        var ind = ctx.indicators;
        if (!(ind.rsi > 60 && ind.price > ind.sma)) return null;
        return { direction: 'LONG', magnitude: ind.rsi - 60, confidence: confFromExcess((ind.rsi - 60) / 40) };
      },
    },
    {
      id: 'rsi_bearish', name: 'RSI Bearish', category: 'Momentum', horizon: '24h',
      description: 'RSI(14) below 40 with price below SMA(20) — the BEAR rule firing as a detector.',
      compute: function (ctx) {
        var ind = ctx.indicators;
        if (!(ind.rsi < 40 && ind.price < ind.sma)) return null;
        return { direction: 'SHORT', magnitude: 40 - ind.rsi, confidence: confFromExcess((40 - ind.rsi) / 40) };
      },
    },
    {
      id: 'macd_bullish', name: 'MACD Bullish', category: 'Momentum', horizon: '24h',
      description: 'MACD line (12/26) above its 9-period signal line.',
      compute: function (ctx) {
        var m = ctx.macd;
        if (!m || !(m.line > m.signal)) return null;
        return { direction: 'LONG', magnitude: (m.histogram / m.price) * 100, confidence: confFromExcess(Math.abs(m.histogram) / m.price * 100 / 0.5) };
      },
    },
    {
      id: 'macd_bearish', name: 'MACD Bearish', category: 'Momentum', horizon: '24h',
      description: 'MACD line (12/26) below its 9-period signal line.',
      compute: function (ctx) {
        var m = ctx.macd;
        if (!m || !(m.line < m.signal)) return null;
        return { direction: 'SHORT', magnitude: (Math.abs(m.histogram) / m.price) * 100, confidence: confFromExcess(Math.abs(m.histogram) / m.price * 100 / 0.5) };
      },
    },
    {
      id: 'ma_trend_up', name: 'MA Trend Up', category: 'Momentum', horizon: '24h',
      description: 'Price above SMA(20) and SMA(20) above SMA(50).',
      compute: function (ctx) {
        var c = ctx.candles.close;
        if (c.length < 50) return null;
        var sma20 = Regime.calculateSMA(c, 20);
        var sma50 = Regime.calculateSMA(c, 50);
        var price = c[c.length - 1];
        if (!(price > sma20 && sma20 > sma50)) return null;
        return { direction: 'LONG', magnitude: ((price - sma20) / price) * 100, confidence: confFromExcess(((price - sma20) / price) * 100 / 5) };
      },
    },
    {
      id: 'ma_trend_down', name: 'MA Trend Down', category: 'Momentum', horizon: '24h',
      description: 'Price below SMA(20) and SMA(20) below SMA(50).',
      compute: function (ctx) {
        var c = ctx.candles.close;
        if (c.length < 50) return null;
        var sma20 = Regime.calculateSMA(c, 20);
        var sma50 = Regime.calculateSMA(c, 50);
        var price = c[c.length - 1];
        if (!(price < sma20 && sma20 < sma50)) return null;
        return { direction: 'SHORT', magnitude: ((sma20 - price) / price) * 100, confidence: confFromExcess(((sma20 - price) / price) * 100 / 5) };
      },
    },
    {
      id: 'trend_strength', name: 'Trend Strength', category: 'Momentum', horizon: '24h',
      description: 'Price more than 2% from SMA(20), in the direction of the gap.',
      compute: function (ctx) {
        var t = ctx.indicators.trend;
        if (Math.abs(t) <= 2) return null;
        return { direction: t > 0 ? 'LONG' : 'SHORT', magnitude: Math.abs(t), confidence: confFromExcess((Math.abs(t) - 2) / 5) };
      },
    },

    // Volatility — from candles.
    {
      id: 'atr_expansion', name: 'ATR Expansion', category: 'Volatility', horizon: '24h',
      description: 'ATR% now above 2x its 20-bar median — volatility expanding hard.',
      compute: function (ctx) {
        var atr = ctx.atrSeries;
        if (!atr || atr.length < 20) return null;
        var now = atr[atr.length - 1];
        var med = median(atr.slice(-20));
        if (now == null || med == null || med <= 0) return null;
        if (now <= 2 * med) return null;
        return { direction: 'NEUTRAL', magnitude: now / med, confidence: confFromExcess((now / med - 2) / 2) };
      },
    },
    {
      id: 'atr_contraction', name: 'ATR Contraction', category: 'Volatility', horizon: '24h',
      description: 'ATR% now below 0.5x its 20-bar median — volatility compressing.',
      compute: function (ctx) {
        var atr = ctx.atrSeries;
        if (!atr || atr.length < 20) return null;
        var now = atr[atr.length - 1];
        var med = median(atr.slice(-20));
        if (now == null || med == null || med <= 0) return null;
        if (now >= 0.5 * med) return null;
        return { direction: 'NEUTRAL', magnitude: med / now, confidence: confFromExcess((0.5 - now / med) / 0.5) };
      },
    },
    {
      id: 'bollinger_squeeze', name: 'Bollinger Squeeze', category: 'Volatility', horizon: '24h',
      description: 'Bollinger bandwidth (20, 2σ) below the 20th percentile of the last 20 bandwidths.',
      compute: function (ctx) {
        var c = ctx.candles.close;
        if (c.length < 40) return null;
        var series = bollingerBandwidthSeries(c, 20, 2, 20);
        if (series.length < 20) return null;
        var now = series[series.length - 1];
        var p20 = percentile(series, 20);
        if (now == null || p20 == null || !(now <= p20)) return null;
        return { direction: 'NEUTRAL', magnitude: p20 > 0 ? p20 / now : 1, confidence: confFromExcess(p20 > 0 ? (p20 - now) / p20 : 0) };
      },
    },
    {
      id: 'volatility_breakout', name: 'Volatility Breakout', category: 'Volatility', horizon: '24h',
      description: 'ATR%(14) above 5% — the same threshold as the HIGH_VOL regime rule.',
      compute: function (ctx) {
        var a = ctx.indicators.atrPercent;
        if (!(a > 5)) return null;
        return { direction: 'NEUTRAL', magnitude: a, confidence: confFromExcess((a - 5) / 5) };
      },
    },

    // Liquidity — from the Phase 2 orderbook feed (fresh only).
    {
      id: 'orderbook_imbalance', name: 'Orderbook Imbalance', category: 'Liquidity', horizon: 'live',
      description: 'Bid vs ask depth within 1% of mid differs by more than 20% (top 20 levels).',
      compute: function (ctx) {
        var book = freshValue(ctx.snapshot, 'orderbook');
        if (!book || !book.bids || !book.asks) return null;
        var mid = book.mid;
        var bidDepth = 0;
        var askDepth = 0;
        book.bids.forEach(function (l) { if (l[0] >= mid * 0.99) bidDepth += l[0] * l[1]; });
        book.asks.forEach(function (l) { if (l[0] <= mid * 1.01) askDepth += l[0] * l[1]; });
        var total = bidDepth + askDepth;
        if (total <= 0) return null;
        var imb = (bidDepth - askDepth) / total;
        if (Math.abs(imb) <= 0.2) return null;
        return { direction: imb > 0 ? 'LONG' : 'SHORT', magnitude: Math.abs(imb) * 100, confidence: confFromExcess((Math.abs(imb) - 0.2) / 0.8) };
      },
    },
    {
      id: 'spread_expansion', name: 'Spread Expansion', category: 'Liquidity', horizon: 'live',
      description: 'Best bid/ask spread above 10 bps (0.1%).',
      compute: function (ctx) {
        var book = freshValue(ctx.snapshot, 'orderbook');
        if (!book || typeof book.spreadBps !== 'number') return null;
        if (!(book.spreadBps > 10)) return null;
        return { direction: 'NEUTRAL', magnitude: book.spreadBps, confidence: confFromExcess((book.spreadBps - 10) / 40) };
      },
    },
    {
      id: 'bid_wall', name: 'Bid Wall', category: 'Liquidity', horizon: 'live',
      description: 'One bid level within 2% of mid holds more than 25% of the bid depth there.',
      compute: function (ctx) {
        var book = freshValue(ctx.snapshot, 'orderbook');
        if (!book || !book.bids) return null;
        var mid = book.mid;
        var levels = book.bids.filter(function (l) { return l[0] >= mid * 0.98; });
        var total = levels.reduce(function (s, l) { return s + l[0] * l[1]; }, 0);
        if (total <= 0) return null;
        var biggest = Math.max.apply(null, levels.map(function (l) { return l[0] * l[1]; }));
        if (biggest / total <= 0.25) return null;
        return { direction: 'LONG', magnitude: (biggest / total) * 100, confidence: confFromExcess(((biggest / total) - 0.25) / 0.75) };
      },
    },
    {
      id: 'ask_wall', name: 'Ask Wall', category: 'Liquidity', horizon: 'live',
      description: 'One ask level within 2% of mid holds more than 25% of the ask depth there.',
      compute: function (ctx) {
        var book = freshValue(ctx.snapshot, 'orderbook');
        if (!book || !book.asks) return null;
        var mid = book.mid;
        var levels = book.asks.filter(function (l) { return l[0] <= mid * 1.02; });
        var total = levels.reduce(function (s, l) { return s + l[0] * l[1]; }, 0);
        if (total <= 0) return null;
        var biggest = Math.max.apply(null, levels.map(function (l) { return l[0] * l[1]; }));
        if (biggest / total <= 0.25) return null;
        return { direction: 'SHORT', magnitude: (biggest / total) * 100, confidence: confFromExcess(((biggest / total) - 0.25) / 0.75) };
      },
    },

    // Order flow — needs volumes (only present on the market_chart candle path).
    {
      id: 'volume_spike', name: 'Volume Spike', category: 'Order flow', horizon: '24h',
      description: 'Latest bar volume above 2x its 20-bar average (direction follows the bar).',
      compute: function (ctx) {
        var vols = ctx.candles.volume;
        var closes = ctx.candles.close;
        if (!vols || vols.length < 21 || closes.length < 2) return null;
        var recent = vols.slice(-21, -1);
        var avg = recent.reduce(function (s, x) { return s + x; }, 0) / recent.length;
        var now = vols[vols.length - 1];
        if (!(avg > 0) || now <= 2 * avg) return null;
        var up = closes[closes.length - 1] >= closes[closes.length - 2];
        return { direction: up ? 'LONG' : 'SHORT', magnitude: now / avg, confidence: confFromExcess((now / avg - 2) / 3) };
      },
    },

    // Derivatives — from the Phase 2 feeds (fresh only).
    {
      id: 'funding_extreme', name: 'Funding Extreme', category: 'Derivatives', horizon: '8h',
      description: 'Funding rate above 0.1% per 8h in magnitude (Hyperliquid 1h rates scaled x8). Positive funding = longs paying shorts = crowded long.',
      compute: function (ctx) {
        var f = freshValue(ctx.snapshot, 'funding');
        if (!f || typeof f.rate !== 'number') return null;
        var rate8h = f.per === '1h' ? f.rate * 8 : f.rate;
        if (Math.abs(rate8h) <= 0.001) return null;
        return { direction: rate8h > 0 ? 'SHORT' : 'LONG', magnitude: Math.abs(rate8h) * 100, confidence: confFromExcess((Math.abs(rate8h) - 0.001) / 0.004) };
      },
    },
    {
      id: 'oi_surge', name: 'Open Interest Surge', category: 'Derivatives', horizon: 'live',
      description: 'Open interest up more than 10% since the last fresh read (needs a baseline — first read stores it and does not fire).',
      compute: function (ctx) {
        var oi = freshValue(ctx.snapshot, 'openInterest');
        if (!oi || typeof oi.oiUsd !== 'number') return null;
        var base = ctx.oiBaseline;
        if (base == null) return null;
        if (oi.oiUsd <= 1.10 * base) return null;
        return { direction: 'NEUTRAL', magnitude: ((oi.oiUsd / base) - 1) * 100, confidence: confFromExcess(((oi.oiUsd / base) - 1.10) / 0.4) };
      },
    },
    {
      id: 'oi_collapse', name: 'Open Interest Collapse', category: 'Derivatives', horizon: 'live',
      description: 'Open interest down more than 10% since the last fresh read (needs a baseline).',
      compute: function (ctx) {
        var oi = freshValue(ctx.snapshot, 'openInterest');
        if (!oi || typeof oi.oiUsd !== 'number') return null;
        var base = ctx.oiBaseline;
        if (base == null) return null;
        if (oi.oiUsd >= 0.90 * base) return null;
        return { direction: 'NEUTRAL', magnitude: (1 - (oi.oiUsd / base)) * 100, confidence: confFromExcess((0.90 - (oi.oiUsd / base)) / 0.4) };
      },
    },
    {
      id: 'liquidation_cluster_long', name: 'Long Liquidation Cluster', category: 'Derivatives', horizon: 'recent',
      description: 'At least 10 recent filled liquidations, over 60% of them longs being wiped.',
      compute: function (ctx) {
        var liq = freshValue(ctx.snapshot, 'liquidations');
        if (!liq || typeof liq.count !== 'number' || liq.count < 10) return null;
        var total = liq.totalUsd;
        if (!(total > 0)) return null;
        var share = liq.longUsd / total;
        if (share <= 0.6) return null;
        return { direction: 'SHORT', magnitude: share * 100, confidence: confFromExcess((share - 0.6) / 0.4) };
      },
    },
    {
      id: 'liquidation_cluster_short', name: 'Short Liquidation Cluster', category: 'Derivatives', horizon: 'recent',
      description: 'At least 10 recent filled liquidations, over 60% of them shorts being wiped.',
      compute: function (ctx) {
        var liq = freshValue(ctx.snapshot, 'liquidations');
        if (!liq || typeof liq.count !== 'number' || liq.count < 10) return null;
        var total = liq.totalUsd;
        if (!(total > 0)) return null;
        var share = liq.shortUsd / total;
        if (share <= 0.6) return null;
        return { direction: 'LONG', magnitude: share * 100, confidence: confFromExcess((share - 0.6) / 0.4) };
      },
    },
  ];

  // ── matrix ─────────────────────────────────────────────────────────────────

  function MarketForceMatrix(opts) {
    opts = opts || {};
    this._now = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };
    this._oiBaseline = new Map(); // symbol -> last fresh oiUsd
  }

  MarketForceMatrix.prototype.getOiBaseline = function (symbol) {
    return this._oiBaseline.has(symbol) ? this._oiBaseline.get(symbol) : null;
  };

  /**
   * Evaluate the matrix for one symbol.
   * input: { symbol, candles, snapshot (Phase 2 getSnapshot result or null),
   *          regime (optional — classified from candles when omitted) }
   * Returns { symbol, at, status, regime, regimeConfidence, inputs,
   *   detectors: [firing, 8-field schema], registry: [{id,name,category,fired}],
   *   counts }. status is 'fresh' when candles were classified; 'unavailable'
   * when there are not enough candles to classify at all. A missing snapshot
   * only removes the feed detectors — candle detectors still run.
   */
  MarketForceMatrix.prototype.evaluate = function (input) {
    input = input || {};
    var symbol = Regime.normaliseSymbol(input.symbol || '');
    var now = this._now();
    var candles = input.candles || null;

    var indicators = null;
    var regime = null;
    var regimeConfidence = null;
    var status = 'unavailable';
    if (candles && candles.close && candles.close.length >= Regime.THRESHOLDS.minCandles) {
      try {
        var classified = Regime.classifyCandles(candles);
        indicators = classified.indicators;
        regime = input.regime || classified.regime;
        regimeConfidence = Regime.confidenceFor(classified.regime, indicators, null);
        status = 'fresh';
      } catch (_) {
        status = 'unavailable';
      }
    }

    var snapshot = input.snapshot || null;
    var feedStatus = {};
    ['spot', 'funding', 'openInterest', 'orderbook', 'liquidations'].forEach(function (feed) {
      var entry = snapshot ? snapshot[feed] : null;
      feedStatus[feed] = entry ? entry.status : 'unavailable';
    });

    // Reliability is input quality only: 1.0 fresh OHLC candles, 0.7 candles
    // reconstructed from closes (degraded), null when unclassifiable.
    var reliability = null;
    if (status === 'fresh') reliability = candles && candles.degraded ? 0.7 : 1.0;

    var ctx = {
      symbol: symbol,
      candles: candles,
      indicators: indicators,
      snapshot: snapshot,
      now: now,
      oiBaseline: this.getOiBaseline(symbol),
      reliability: reliability,
      atrSeries: null,
      macd: null,
    };
    if (candles && indicators) {
      ctx.atrSeries = Regime.atrPercentSeries(candles.high, candles.low, candles.close, 14)
        .filter(function (v) { return v != null; });
      ctx.macd = macdLast(candles.close);
    }

    var detectors = [];
    var registry = [];
    var self = this;
    DETECTORS.forEach(function (det) {
      var fired = false;
      var error = null;
      if (status === 'fresh') {
        try {
          var out = det.compute(ctx);
          if (out) {
            fired = true;
            detectors.push({
              id: det.id,
              name: det.name,
              asset: symbol,
              direction: out.direction,
              magnitude: out.magnitude,
              confidence: out.confidence,
              timestamp: now,
              provenance: 'trade-arena:matrix:' + det.id,
              horizon: det.horizon,
              reliability: reliability,
              category: det.category,
            });
          }
        } catch (e) {
          error = e.message;
        }
      }
      registry.push({ id: det.id, name: det.name, category: det.category, fired: fired, error: error });
    });

    // Update the OI baseline from a fresh read (only after evaluating, so
    // the current read is compared against the previous baseline).
    var oi = freshValue(snapshot, 'openInterest');
    if (oi && typeof oi.oiUsd === 'number') this._oiBaseline.set(symbol, oi.oiUsd);

    var counts = { total: DETECTORS.length, firing: detectors.length, byCategory: {} };
    detectors.forEach(function (d) {
      counts.byCategory[d.category] = (counts.byCategory[d.category] || 0) + 1;
    });

    return {
      symbol: symbol,
      at: now,
      status: status,
      regime: regime,
      regimeConfidence: regimeConfidence,
      inputs: {
        candles: candles ? { count: candles.close.length, degraded: !!candles.degraded, source: candles.source || null } : null,
        feeds: feedStatus,
      },
      detectors: detectors,
      registry: registry,
      counts: counts,
    };
  };

  return {
    MarketForceMatrix: MarketForceMatrix,
    DETECTORS: DETECTORS,
    DETECTOR_COUNT: DETECTORS.length,
  };
});
