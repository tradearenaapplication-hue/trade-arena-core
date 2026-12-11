#!/usr/bin/env node
/**
 * measure-groq-forecasts.js — Phase 5 Groq forecasting measurement.
 *
 * Measures Groq's (openai/gpt-oss-120b) forecasting performance FIRST,
 * before any ensemble use — audit §8.5. Small by design: 10 timestamped
 * snapshots, one model, one symbol (BTC), 4h horizon, to bound cost.
 *
 * Method (deterministic where it matters):
 *   - Snapshots are built from CACHED Binance US 1h candles
 *     (data/market-data/binance-us_BTCUSDT_1h.json, through 2026-11-19),
 *     one per day over the last 10 days of cached data, each from the
 *     preceding 720 bars (30d). The snapshot timestamp is the bar time,
 *     so the snapshot is exactly what was knowable at that moment — no
 *     look-ahead: the forecast only ever sees bars <= the snapshot bar.
 *   - Each snapshot goes through the common builder (MarketSnapshot) and
 *     the common provider interface (AIProviderClient.forecast, Groq).
 *   - Resolution is the realised 4h move: close at snapshot bar + 4h vs
 *     the snapshot close, from the same cached candles. No live feed is
 *     needed for the back leg; the forward leg is history, not a live bet.
 *   - Scoring: directional hit rate (LONG/SHORT only; HOLD makes no
 *     directional claim) + Brier score on the implied P(up), via
 *     AIProviderClient.resolveForecast / scoreForecasts.
 *
 * Cost: 10 Groq calls, temperature 0, max_tokens 600. Demo/paper only —
 * no trading action anywhere in this script.
 *
 * Output: ~/workspace/quant-lab/ai-forecast-measurements/
 *   groq-btc-4h-<date>.json   (full snapshots, forecasts, resolutions, score)
 *   groq-btc-4h-<date>-summary.md
 *
 * Usage: node scripts/measure-groq-forecasts.js
 * Requires GROQ_API_KEY in the environment or the repo .env. If the key
 * is absent the script aborts without writing anything — it never
 * fabricates a measurement.
 */

'use strict';

const fs = require('fs');
const path = require('path');

try { require('dotenv').config(); } catch (_) { /* dotenv optional */ }

const { buildMarketSnapshot } = require('../services/MarketSnapshot.js');
const { MarketForceMatrix } = require('../services/MarketForceMatrix.js');
const { MonteCarloService } = require('../services/MonteCarloService.js');
const client = require('../services/AIProviderClient.js');

const SNAPSHOTS = 10;
const CONTEXT_BARS = 720; // 30d of hourly bars, matches RegimeService
const HORIZON_BARS = 4; // 4h horizon on 1h candles
const SYMBOL = 'BTC';
const OUT_DIR = path.join(__dirname, '..', '..', 'quant-lab', 'ai-forecast-measurements');
const CANDLE_FILE = path.join(__dirname, '..', 'data', 'market-data', 'binance-us_BTCUSDT_1h.json');

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function sliceCandles(all, endIdx, count) {
  var start = endIdx - count + 1;
  if (start < 0) throw new Error('not enough candles before index ' + endIdx);
  return {
    open: all.open.slice(start, endIdx + 1),
    high: all.high.slice(start, endIdx + 1),
    low: all.low.slice(start, endIdx + 1),
    close: all.close.slice(start, endIdx + 1),
    timestamp: all.timestamp.slice(start, endIdx + 1),
    source: 'binance.us:klines:1h (cached)',
  };
}

async function main() {
  var dateStamp = new Date().toISOString().slice(0, 10);
  var keyStatus = client.getProviderStatus('groq');
  if (!keyStatus.configured) {
    console.error('ABORT: GROQ_API_KEY is not set (env or repo .env). No measurement run — nothing written.');
    process.exitCode = 2;
    return;
  }

  var raw = JSON.parse(fs.readFileSync(CANDLE_FILE, 'utf8'));
  var all = raw.candles;
  var n = all.close.length;
  console.log('Loaded ' + n + ' BTC 1h bars, ' +
    new Date(all.timestamp[0]).toISOString() + ' .. ' + new Date(all.timestamp[n - 1]).toISOString());

  // Most recent snapshot must leave 4 bars for resolution.
  var latestIdx = n - 1 - HORIZON_BARS;
  var indices = [];
  for (var i = 0; i < SNAPSHOTS; i++) indices.push(latestIdx - i * 24);
  indices.reverse(); // chronological

  var forceMatrix = new MarketForceMatrix();
  var mcService = new MonteCarloService();
  var records = [];
  var failures = [];

  for (var k = 0; k < indices.length; k++) {
    var idx = indices[k];
    var barTs = all.timestamp[idx];
    var price0 = all.close[idx];
    var price1 = all.close[idx + HORIZON_BARS];
    var snapshot = await buildMarketSnapshot({
      symbol: SYMBOL,
      candles: sliceCandles(all, idx, CONTEXT_BARS),
      forceMatrix: forceMatrix,
      monteCarloService: mcService,
      horizonHours: 4,
      now: barTs,
    });
    var promptChars = client.buildForecastPrompt(snapshot, 4).length;
    var fc = await client.forecast({ provider: 'groq', snapshot: snapshot, horizonHours: 4 });
    var rec = {
      index: k + 1,
      snapshotIndex: idx,
      snapshotTimestamp: snapshot.timestamp,
      snapshotHash: snapshot.snapshotHash,
      priceAtSnapshot: price0,
      priceAtHorizon: price1,
      snapshot: snapshot,
      forecast: fc,
      promptChars: promptChars,
      resolved: null,
    };
    if (fc.status === 'ok') {
      rec.resolved = client.resolveForecast(
        { direction: fc.direction, confidence: fc.confidence }, price0, price1);
    } else {
      failures.push({ index: k + 1, status: fc.status, error: fc.error || null });
    }
    records.push(rec);
    console.log('[' + rec.index + '/' + SNAPSHOTS + '] ' + snapshot.timestamp +
      ' price ' + price0 + ' -> ' + price1 + ' (' + (rec.resolved ? rec.resolved.movePct.toFixed(2) + '%' : 'n/a') + ')' +
      ' | Groq: ' + (fc.status === 'ok' ? fc.direction + ' ' + fc.confidence : fc.status) +
      (rec.resolved && rec.resolved.hit !== null ? ' | hit=' + rec.resolved.hit : ''));
    if (k < indices.length - 1) await sleep(500);
  }

  var resolved = records.filter(function (r) { return r.resolved; }).map(function (r) { return r.resolved; });
  var score = client.scoreForecasts(resolved);

  var result = {
    kind: 'groq-forecast-measurement',
    version: 1,
    generatedAt: new Date().toISOString(),
    provider: 'groq',
    model: client.GROQ_MODEL,
    symbol: SYMBOL,
    horizonHours: 4,
    horizonBars: HORIZON_BARS,
    snapshotCount: SNAPSHOTS,
    contextBars: CONTEXT_BARS,
    candleSource: 'binance.us:klines:1h (cached, data/market-data/binance-us_BTCUSDT_1h.json)',
    candleRange: {
      first: new Date(all.timestamp[0]).toISOString(),
      last: new Date(all.timestamp[n - 1]).toISOString(),
    },
    method: 'Snapshots built from cached candles only (no look-ahead: each forecast sees bars <= its snapshot bar). ' +
      'Resolution is the realised 4h close-to-close move from the same cached candles. ' +
      'Hit rate counts LONG/SHORT calls only; HOLD makes no directional claim. ' +
      'Brier is on the implied P(up): confidence for LONG, 1-confidence for SHORT, 0.5 for HOLD.',
    score: score,
    failures: failures,
    records: records,
  };

  fs.mkdirSync(OUT_DIR, { recursive: true });
  var jsonPath = path.join(OUT_DIR, 'groq-btc-4h-' + dateStamp + '.json');
  var mdPath = path.join(OUT_DIR, 'groq-btc-4h-' + dateStamp + '-summary.md');
  fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2));

  var pct = function (v) { return v === null || v === undefined ? 'n/a' : (v * 100).toFixed(1) + '%'; };
  var lines = [];
  lines.push('# Groq forecasting measurement — BTC, 4h horizon');
  lines.push('');
  lines.push('Generated: ' + result.generatedAt);
  lines.push('Provider: groq / ' + client.GROQ_MODEL + ' · Symbol: BTC · Horizon: 4h');
  lines.push('Snapshots: ' + SNAPSHOTS + ' (one per day, ' +
    records[0].snapshotTimestamp.slice(0, 10) + ' .. ' + records[records.length - 1].snapshotTimestamp.slice(0, 10) +
    ', from cached Binance US 1h candles through ' + result.candleRange.last.slice(0, 10) + ')');
  lines.push('Context per snapshot: ' + CONTEXT_BARS + ' hourly bars (30d). Resolution: realised 4h close-to-close move from the same cached candles.');
  lines.push('');
  lines.push('## Score');
  lines.push('');
  lines.push('- Forecasts resolved: ' + score.n + ' of ' + SNAPSHOTS + (failures.length ? ' (' + failures.length + ' call failure(s): ' + failures.map(function (f) { return f.status; }).join(', ') + ')' : ''));
  lines.push('- Directional calls (LONG/SHORT): ' + score.nDirectional + ' · HOLDs: ' + score.nHold);
  lines.push('- Directional hit rate: ' + pct(score.hitRate) + ' (' + score.hits + '/' + score.nDirectional + ')');
  lines.push('- Brier score (mean, lower is better; 0.25 = coin-flip at P=0.5): ' + (score.brier === null ? 'n/a' : score.brier.toFixed(3)));
  lines.push('- Mean stated confidence: ' + pct(score.meanConfidence) + (score.meanConfidenceDirectional !== null ? ' (directional calls: ' + pct(score.meanConfidenceDirectional) + ')' : ''));
  lines.push('- Calibration gap (mean directional confidence − hit rate; positive = overconfident): ' + (score.calibrationGap === null ? 'n/a' : (score.calibrationGap * 100).toFixed(1) + ' pts'));
  lines.push('');
  lines.push('## Per-snapshot');
  lines.push('');
  lines.push('| # | Snapshot (UTC) | Price → +4h | Move | Groq call | Conf | Hit | Brier |');
  lines.push('|---|----------------|---------------|------|-----------|------|-----|-------|');
  records.forEach(function (r) {
    var res = r.resolved;
    lines.push('| ' + r.index + ' | ' + r.snapshotTimestamp.replace('T', ' ').slice(0, 19) + ' | ' +
      r.priceAtSnapshot + ' → ' + r.priceAtHorizon + ' | ' +
      (res ? res.movePct.toFixed(2) + '%' : 'n/a') + ' | ' +
      (r.forecast.status === 'ok' ? r.forecast.direction : r.forecast.status) + ' | ' +
      (r.forecast.status === 'ok' ? r.forecast.confidence : '—') + ' | ' +
      (res && res.hit !== null ? (res.hit ? '✓' : '✗') : '—') + ' | ' +
      (res ? res.brier.toFixed(3) : '—') + ' |');
  });
  lines.push('');
  lines.push('## Reading this honestly');
  lines.push('');
  lines.push('- n = ' + score.n + ' is a first read, not a verdict. A hit rate on ' + score.nDirectional +
    ' directional calls has a very wide confidence interval; do not use it to justify an ensemble or any trading use.');
  lines.push('- These snapshots are historical (cached candles through 2026-11-19). The model forecasts from a snapshot only; it never sees the future bars.');
  lines.push('- No ensemble decision uses this yet — by design there is no combine function until a second provider is measured the same way.');
  lines.push('- Full detail (snapshots, prompts, raw model text, resolutions): `groq-btc-4h-' + dateStamp + '.json` in this directory.');
  lines.push('');
  fs.writeFileSync(mdPath, lines.join('\n'));

  console.log('\nScore: ' + JSON.stringify(score));
  console.log('Wrote ' + jsonPath);
  console.log('Wrote ' + mdPath);
}

main().catch(function (e) {
  console.error('Measurement failed:', e);
  process.exitCode = 1;
});
