/**
 * AIProviderClient — Phase 5 (audit §8.5): the multi-AI arena's provider layer.
 *
 * Engine 13, reframed: the configs for a second provider existed in
 * multi-ai-arena.js (endpoints + LM Arena ELOs) but there were ZERO API
 * calls. This module is the first live call path beyond Groq — and it is
 * measurement infrastructure, not a trading input.
 *
 * ONE common interface for every provider:
 *
 *   forecast({ provider, snapshot, horizonHours, fetchImpl, timeoutMs })
 *     -> { provider, model, status, direction, confidence, reasoning,
 *          uncertainty, contradictions, timestamp, snapshotHash,
 *          snapshotTimestamp, horizonHours }
 *
 *   direction: 'LONG' | 'SHORT' | 'HOLD' (the model's call over the horizon)
 *   confidence: 0..1, the model's stated probability its direction is right
 *   status: 'ok' | 'not_configured' | 'provider_error' | 'invalid_response'
 *           | 'unknown_provider'
 *
 * RULES (hard, by design):
 *   - A provider whose key env var is unset reports status 'not_configured'
 *     and NEVER returns a fake forecast. There is no fallback text, no
 *     heuristic forecast, no cached answer. Unconfigured means silent.
 *   - The module produces forecasts ONLY. It takes no trading action, calls
 *     no trade endpoint, and cannot bypass the risk engine — there is
 *     nothing here for a caller to wire into a trade path.
 *   - THERE IS DELIBERATELY NO ENSEMBLE / COMBINE FUNCTION in this module.
 *     Engine 13: no ensemble decision from a second provider until its
 *     forecasting performance has been measured (audit §8.5). The harness
 *     in this file exposes measurement only (resolveForecast /
 *     scoreForecasts). When — and only when — a provider has a measured
 *     record, an ensemble belongs in a separate module that consumes these
 *     measurements. Do not add combineForecasts() here.
 *
 * Providers (configs from multi-ai-arena.js LM_ARENA_MODELS, March 2026
 * ELOs — the model names are that registry's, not verified live here):
 *   groq      openai/gpt-oss-120b   GROQ_API_KEY       LIVE (the P1 path)
 *   openai    gpt-5-turbo           OPENAI_API_KEY     key slot EMPTY
 *   anthropic claude-3.5-sonnet     ANTHROPIC_API_KEY  key slot EMPTY
 *   xai       grok-3                XAI_API_KEY        key slot EMPTY
 *
 * Groq goes through the existing proxy translation (groq-proxy.js: build
 * an Anthropic-shaped body, translate to Groq chat completions, translate
 * the reply back) — the same translation POST /api/claude uses, so the
 * server path and this client can never drift apart on model or cap.
 * OpenAI and xAI are OpenAI-compatible chat completions; Anthropic is its
 * own Messages API. All calls are temperature 0 (measurement wants the
 * model's modal answer, not a sample) and capped at MAX_TOKENS.
 *
 * Keys are read from process.env at call time, never logged, never stored.
 * Tests inject fetchImpl (a fake fetch) and never touch the live API.
 */

'use strict';

var groqProxy = null;
try {
  groqProxy = require('../groq-proxy.js');
} catch (_) {
  try { groqProxy = require('./groq-proxy.js'); } catch (_) { groqProxy = null; }
}

var GROQ_MODEL = 'openai/gpt-oss-120b';
var MAX_TOKENS = 600; // forecast JSON is small; the proxy caps at 1000 anyway
var DEFAULT_TIMEOUT_MS = 30000;
var DIRECTIONS = ['LONG', 'SHORT', 'HOLD'];

// Model names / endpoints are copied from multi-ai-arena.js
// (LM_ARENA_MODELS, March 2026 ELOs). lmArenaElo is provenance, not a
// quality claim for forecasting — the harness measures that instead.
var PROVIDERS = {
  groq: {
    provider: 'groq',
    model: GROQ_MODEL,
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    envVar: 'GROQ_API_KEY',
    apiStyle: 'groq-proxy', // via groq-proxy.js translation (same as /api/claude)
    lmArenaElo: null, // Groq hosts gpt-oss-120b; not an LM Arena entry
    live: true,
  },
  openai: {
    provider: 'openai',
    model: 'gpt-5-turbo',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    envVar: 'OPENAI_API_KEY',
    apiStyle: 'openai-chat',
    lmArenaElo: 1400,
    live: false, // key slot EMPTY — set OPENAI_API_KEY to enable
  },
  anthropic: {
    provider: 'anthropic',
    model: 'claude-3.5-sonnet',
    endpoint: 'https://api.anthropic.com/v1/messages',
    envVar: 'ANTHROPIC_API_KEY',
    apiStyle: 'anthropic-messages',
    lmArenaElo: 1390,
    live: false, // key slot EMPTY — set ANTHROPIC_API_KEY to enable
  },
  xai: {
    provider: 'xai',
    model: 'grok-3',
    endpoint: 'https://api.x.ai/v1/chat/completions',
    envVar: 'XAI_API_KEY',
    apiStyle: 'openai-chat',
    lmArenaElo: 1380,
    live: false, // key slot EMPTY — set XAI_API_KEY to enable
  },
};

function providerNames() { return Object.keys(PROVIDERS); }

function getApiKey(cfg) {
  if (typeof process === 'undefined' || !process.env) return '';
  var v = process.env[cfg.envVar];
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * Status of one provider, without calling anything and without exposing
 * the key: { provider, model, endpoint, envVar, configured, status,
 * lmArenaElo }. `configured` is key-presence only — it does not prove the
 * key works; the first real forecast proves that.
 */
function getProviderStatus(name) {
  var cfg = PROVIDERS[String(name || '').toLowerCase()];
  if (!cfg) return { provider: String(name), status: 'unknown_provider', configured: false };
  var configured = getApiKey(cfg).length > 0;
  return {
    provider: cfg.provider,
    model: cfg.model,
    endpoint: cfg.endpoint,
    envVar: cfg.envVar,
    lmArenaElo: cfg.lmArenaElo,
    configured: configured,
    status: configured ? 'configured' : 'not_configured',
  };
}

function listProviders() {
  return providerNames().map(function (n) { return getProviderStatus(n); });
}

// ── Prompt ─────────────────────────────────────────────────────────────────
// Deterministic text built from ONE snapshot, so every model sees the same
// market. The snapshot is the common input (Engine 13); the prompt is the
// serialisation of it, nothing more. No model gets extra data.

function buildForecastPrompt(snapshot, horizonHours) {
  var s = snapshot || {};
  var h = Number(horizonHours) || 4;
  var lines = [];
  lines.push('You are a crypto market forecaster. Forecast the direction of ' + (s.symbol || 'BTC') +
    ' over the next ' + h + ' hour(s) from the market snapshot below.');
  lines.push('Answer with JSON ONLY, no other text, in exactly this shape:');
  lines.push('{"direction":"LONG"|"SHORT"|"HOLD","confidence":0.0-1.0,' +
    '"reasoning":"one or two sentences","uncertainty":"what could make this wrong",' +
    '"contradictions":"evidence in the snapshot that points the other way, or none"}');
  lines.push('confidence is your probability (0 to 1) that the direction is right over the horizon. ' +
    'HOLD means you expect no tradeable move. Do not hedge with a middle confidence on a directional call.');
  lines.push('');
  lines.push('SNAPSHOT (timestamp ' + (s.timestamp || 'unknown') + ', hash ' + (s.snapshotHash || 'none') + '):');
  var spot = s.spot || {};
  lines.push('- symbol: ' + (s.symbol || 'unknown'));
  lines.push('- spot price: ' + (typeof spot.price === 'number' ? spot.price : 'unknown') +
    ' USD (source: ' + (spot.source || 'unknown') + ', status: ' + (spot.status || 'unknown') +
    ', ageMs: ' + (spot.ageMs == null ? 'unknown' : spot.ageMs) + ')');
  var regime = s.regime || {};
  lines.push('- regime: ' + (regime.label || regime.regime || 'unknown') +
    ' (confidence ' + (regime.confidence == null ? 'unknown' : regime.confidence) + ')' +
    (regime.indicators ? ' | RSI(14) ' + round2(regime.indicators.rsi) +
      ', ATR% ' + round2(regime.indicators.atrPercent) +
      ', price vs SMA(20) ' + round2(regime.indicators.trend) + '%' : ''));
  var matrix = s.matrix || {};
  var firing = Array.isArray(matrix.detectors) ? matrix.detectors : [];
  lines.push('- market-force detectors firing: ' + firing.length + ' of ' + (matrix.counts ? matrix.counts.total : 'unknown'));
  firing.slice(0, 12).forEach(function (d) {
    lines.push('  * ' + d.id + ' [' + d.category + '] ' + d.direction +
      ' magnitude ' + round2(d.magnitude) + ' confidence ' + round2(d.confidence));
  });
  var mc = s.monteCarlo || null;
  if (mc) {
    lines.push('- Monte Carlo (' + (mc.horizonSteps || '?') + ' x 4h steps, ' + (mc.paths || '?') + ' paths): ' +
      'P(up) ' + round2(mc.upsideProb) + ', P(down) ' + round2(mc.downsideProb) +
      ', median terminal return ' + roundPct(mc.medianTerminalReturn) +
      ', p5 ' + roundPct(mc.p5TerminalReturn) + ', p95 ' + roundPct(mc.p95TerminalReturn) +
      ', expected shortfall (95%) ' + roundPct(mc.expectedShortfall95));
  } else {
    lines.push('- Monte Carlo: unavailable for this snapshot');
  }
  var candles = s.candles || {};
  lines.push('- candle window: ' + (candles.count || 'unknown') + ' bars, ' +
    'last bar ' + (candles.lastTimestamp ? new Date(candles.lastTimestamp).toISOString() : 'unknown') +
    (candles.degraded ? ' (degraded — reconstructed from closes)' : ''));
  return lines.join('\n');
}

function round2(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : v;
}
function roundPct(v) {
  return typeof v === 'number' && Number.isFinite(v) ? (Math.round(v * 10000) / 100) + '%' : 'unknown';
}

// ── Response parsing ───────────────────────────────────────────────────────
// Tolerant of prose around the JSON (models wrap answers despite "JSON
// ONLY"), strict about the fields: direction must map to LONG/SHORT/HOLD,
// confidence must be a finite 0..1 number. Anything else is
// invalid_response — never a guessed forecast.

var DIRECTION_ALIASES = {
  LONG: 'LONG', BUY: 'LONG', UP: 'LONG', BULLISH: 'LONG',
  SHORT: 'SHORT', SELL: 'SHORT', DOWN: 'SHORT', BEARISH: 'SHORT',
  HOLD: 'HOLD', NEUTRAL: 'HOLD', FLAT: 'HOLD', NONE: 'HOLD',
};

function extractJsonObject(text) {
  if (typeof text !== 'string') return null;
  var start = text.indexOf('{');
  var end = text.lastIndexOf('}');
  if (start < 0 || end < 0 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch (_) { return null; }
}

function parseForecastText(text) {
  var obj = extractJsonObject(text);
  if (!obj || typeof obj !== 'object') {
    return { ok: false, error: 'no JSON object in model response' };
  }
  var dirRaw = String(obj.direction || '').toUpperCase().trim();
  var direction = DIRECTION_ALIASES[dirRaw];
  if (!direction) {
    return { ok: false, error: 'direction not LONG/SHORT/HOLD (got "' + String(obj.direction || '') + '")' };
  }
  var conf = Number(obj.confidence);
  if (!Number.isFinite(conf)) {
    return { ok: false, error: 'confidence missing or not a number' };
  }
  conf = Math.max(0, Math.min(1, conf));
  return {
    ok: true,
    forecast: {
      direction: direction,
      confidence: conf,
      reasoning: typeof obj.reasoning === 'string' ? obj.reasoning.slice(0, 1000) : '',
      uncertainty: typeof obj.uncertainty === 'string' ? obj.uncertainty.slice(0, 1000) : '',
      contradictions: typeof obj.contradictions === 'string' ? obj.contradictions.slice(0, 1000) : '',
    },
  };
}

// ── Provider calls ─────────────────────────────────────────────────────────

function fetchWithTimeout(fetchImpl, url, opts, timeoutMs) {
  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort(); }, timeoutMs);
  var p = fetchImpl(url, Object.assign({}, opts, { signal: controller.signal }));
  return p.then(
    function (res) { clearTimeout(timer); return res; },
    function (err) { clearTimeout(timer); throw err; }
  );
}

async function callGroq(prompt, apiKey, fetchImpl, timeoutMs, maxTokens) {
  // Same translation as POST /api/claude (groq-proxy.js): Anthropic-shaped
  // body in, Groq chat completions out, Anthropic shape back.
  if (!groqProxy) throw new Error('groq-proxy.js unavailable');
  var translated = groqProxy.translateAnthropicToGroq({
    messages: [{ role: 'user', content: prompt }],
    max_tokens: Math.min(maxTokens, 1000),
  });
  if (!translated.ok) throw new Error('groq proxy translation failed: ' + translated.error);
  var res = await fetchWithTimeout(fetchImpl, groqProxy.GROQ_CHAT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
    body: JSON.stringify(translated.body),
  }, timeoutMs);
  var data = await res.json().catch(function () { return null; });
  var out = groqProxy.translateGroqToAnthropic(data, res.status);
  if (out.status >= 400) {
    var msg = out.body && out.body.error ? out.body.error.message : 'Groq request failed';
    throw new Error('Groq HTTP ' + out.status + ': ' + String(msg).slice(0, 300));
  }
  var text = out.body && out.body.content && out.body.content[0] ? out.body.content[0].text : '';
  return text;
}

async function callOpenAiChat(cfg, prompt, apiKey, fetchImpl, timeoutMs, maxTokens) {
  var res = await fetchWithTimeout(fetchImpl, cfg.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
    body: JSON.stringify({
      model: cfg.model,
      messages: [
        { role: 'system', content: 'You are a crypto market forecaster. Answer with JSON only.' },
        { role: 'user', content: prompt },
      ],
      temperature: 0,
      max_tokens: maxTokens,
    }),
  }, timeoutMs);
  var data = await res.json().catch(function () { return null; });
  if (!res.ok || !data) {
    var msg = data && data.error ? (data.error.message || JSON.stringify(data.error)) : 'HTTP ' + res.status;
    throw new Error(cfg.provider + ' HTTP ' + res.status + ': ' + String(msg).slice(0, 300));
  }
  var text = data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content : '';
  return typeof text === 'string' ? text : '';
}

async function callAnthropic(prompt, apiKey, fetchImpl, timeoutMs, maxTokens) {
  var cfg = PROVIDERS.anthropic;
  var res = await fetchWithTimeout(fetchImpl, cfg.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: prompt }],
    }),
  }, timeoutMs);
  var data = await res.json().catch(function () { return null; });
  if (!res.ok || !data) {
    var msg = data && data.error ? (data.error.message || JSON.stringify(data.error)) : 'HTTP ' + res.status;
    throw new Error('anthropic HTTP ' + res.status + ': ' + String(msg).slice(0, 300));
  }
  var text = data.content && data.content[0] && typeof data.content[0].text === 'string'
    ? data.content[0].text : '';
  return text;
}

/**
 * One forecast from one provider for one snapshot.
 *
 * opts: { provider, snapshot, horizonHours=4, fetchImpl (default global
 *   fetch), timeoutMs=30000, maxTokens=600 }
 *
 * Returns a result object — never throws for a provider-side problem:
 *   not_configured: key env var unset — forecast is null, never faked.
 *   provider_error: HTTP / network / timeout talking to the provider.
 *   invalid_response: the model answered but the JSON did not parse or
 *     failed validation (direction/confidence). Raw text is kept (truncated)
 *     so the failure is auditable.
 *   ok: the forecast fields, plus snapshotHash/snapshotTimestamp so the
 *     forecast is comparable across models on the same snapshot.
 */
async function forecast(opts) {
  opts = opts || {};
  var name = String(opts.provider || '').toLowerCase();
  var cfg = PROVIDERS[name];
  var snapshot = opts.snapshot || null;
  var horizonHours = Number(opts.horizonHours) || 4;
  if (!cfg) {
    return { provider: name, model: null, status: 'unknown_provider', forecast: null,
      error: 'unknown provider "' + name + '" (known: ' + providerNames().join(', ') + ')' };
  }
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.snapshotHash) {
    return { provider: cfg.provider, model: cfg.model, status: 'invalid_snapshot', forecast: null,
      error: 'forecast needs a snapshot built by MarketSnapshot (with snapshotHash)' };
  }
  var apiKey = getApiKey(cfg);
  if (!apiKey) {
    return {
      provider: cfg.provider, model: cfg.model, status: 'not_configured', forecast: null,
      error: cfg.envVar + ' is not set — provider not configured, no forecast returned',
      envVar: cfg.envVar,
    };
  }
  var fetchImpl = opts.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl) {
    return { provider: cfg.provider, model: cfg.model, status: 'provider_error', forecast: null,
      error: 'no fetch implementation available' };
  }
  var timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
  var maxTokens = Math.max(1, Math.min(Number(opts.maxTokens) || MAX_TOKENS, 1000));
  var prompt = buildForecastPrompt(snapshot, horizonHours);
  var startedAt = Date.now();
  var rawText = '';
  try {
    if (cfg.apiStyle === 'groq-proxy') rawText = await callGroq(prompt, apiKey, fetchImpl, timeoutMs, maxTokens);
    else if (cfg.apiStyle === 'openai-chat') rawText = await callOpenAiChat(cfg, prompt, apiKey, fetchImpl, timeoutMs, maxTokens);
    else if (cfg.apiStyle === 'anthropic-messages') rawText = await callAnthropic(prompt, apiKey, fetchImpl, timeoutMs, maxTokens);
    else throw new Error('unknown apiStyle ' + cfg.apiStyle);
  } catch (e) {
    return {
      provider: cfg.provider, model: cfg.model, status: 'provider_error', forecast: null,
      error: e && e.message ? String(e.message).slice(0, 500) : String(e),
      snapshotHash: snapshot.snapshotHash, snapshotTimestamp: snapshot.timestamp,
      horizonHours: horizonHours, latencyMs: Date.now() - startedAt,
    };
  }
  var parsed = parseForecastText(rawText);
  if (!parsed.ok) {
    return {
      provider: cfg.provider, model: cfg.model, status: 'invalid_response', forecast: null,
      error: parsed.error, rawText: String(rawText).slice(0, 2000),
      snapshotHash: snapshot.snapshotHash, snapshotTimestamp: snapshot.timestamp,
      horizonHours: horizonHours, latencyMs: Date.now() - startedAt,
    };
  }
  return Object.assign({
    provider: cfg.provider,
    model: cfg.model,
    status: 'ok',
    timestamp: new Date().toISOString(),
    snapshotHash: snapshot.snapshotHash,
    snapshotTimestamp: snapshot.timestamp,
    horizonHours: horizonHours,
    latencyMs: Date.now() - startedAt,
    rawText: String(rawText).slice(0, 2000),
  }, parsed.forecast);
}

/**
 * Run the same snapshot past every listed provider (default: all four).
 * Unconfigured providers report not_configured; nothing is combined —
 * this is a measurement fan-out, not an ensemble. See the header note.
 */
async function forecastAll(opts) {
  opts = opts || {};
  var names = Array.isArray(opts.providers) && opts.providers.length ? opts.providers : providerNames();
  var out = [];
  for (var i = 0; i < names.length; i++) {
    out.push(await forecast(Object.assign({}, opts, { provider: names[i] })));
  }
  return out;
}

// ── Measurement harness (pure functions — no I/O, no keys) ────────────────
// resolveForecast: settle one forecast against the realised price move.
//   forecast: { direction, confidence } (from forecast(), status 'ok')
//   priceAtSnapshot, priceAtHorizon: real traded prices (cached candles /
//     lab data for determinism; live feed only for the forward leg).
//   Returns { outcomeUp, movePct, hit, pUp, brier }:
//     outcomeUp: true when price rose over the horizon (strictly; a flat
//       move counts as down — a LONG call needs an actual rise to be right).
//     hit: true/false for LONG/SHORT calls, null for HOLD (a HOLD makes no
//       directional claim, so it is neither right nor wrong).
//     pUp: the forecast's implied P(price up) — confidence for LONG,
//       1-confidence for SHORT, 0.5 for HOLD.
//     brier: (pUp - outcomeUp)^2, the proper scoring rule for the stated
//       probability. A confident wrong call is punished quadratically.

function resolveForecast(forecast, priceAtSnapshot, priceAtHorizon) {
  if (!forecast || DIRECTIONS.indexOf(forecast.direction) === -1) {
    throw new Error('resolveForecast: forecast needs direction LONG/SHORT/HOLD');
  }
  var p0 = Number(priceAtSnapshot);
  var p1 = Number(priceAtHorizon);
  if (!Number.isFinite(p0) || p0 <= 0 || !Number.isFinite(p1) || p1 <= 0) {
    throw new Error('resolveForecast: need two positive prices');
  }
  var conf = Math.max(0, Math.min(1, Number(forecast.confidence)));
  var outcomeUp = p1 > p0;
  var movePct = ((p1 - p0) / p0) * 100;
  var pUp = forecast.direction === 'LONG' ? conf : forecast.direction === 'SHORT' ? 1 - conf : 0.5;
  var hit = null;
  if (forecast.direction === 'LONG') hit = outcomeUp;
  if (forecast.direction === 'SHORT') hit = !outcomeUp;
  return {
    direction: forecast.direction,
    confidence: conf,
    outcomeUp: outcomeUp,
    movePct: movePct,
    hit: hit,
    pUp: pUp,
    brier: Math.pow(pUp - (outcomeUp ? 1 : 0), 2),
  };
}

// scoreForecasts: aggregate resolved forecasts into the headline numbers.
//   records: array of resolveForecast() outputs.
//   Returns { n, nDirectional, nHold, hits, hitRate (null when no
//   directional calls), brier (mean Brier score), meanConfidence,
//   meanConfidenceDirectional, calibrationGap }.
//   calibrationGap = mean stated confidence on directional calls minus the
//   hit rate: positive means the model is overconfident on average.
//   With n <= 10 these numbers are a first read, not a verdict — the
//   summary must say so.

function scoreForecasts(records) {
  var rows = Array.isArray(records) ? records : [];
  var directional = rows.filter(function (r) { return r.hit !== null && r.hit !== undefined; });
  var holds = rows.length - directional.length;
  var hits = directional.filter(function (r) { return r.hit === true; }).length;
  var brierSum = 0;
  var confSum = 0;
  var confDirSum = 0;
  rows.forEach(function (r) {
    brierSum += typeof r.brier === 'number' ? r.brier : 0;
    confSum += typeof r.confidence === 'number' ? r.confidence : 0;
  });
  directional.forEach(function (r) { confDirSum += typeof r.confidence === 'number' ? r.confidence : 0; });
  var hitRate = directional.length ? hits / directional.length : null;
  var meanConfDir = directional.length ? confDirSum / directional.length : null;
  return {
    n: rows.length,
    nDirectional: directional.length,
    nHold: holds,
    hits: hits,
    hitRate: hitRate,
    brier: rows.length ? brierSum / rows.length : null,
    meanConfidence: rows.length ? confSum / rows.length : null,
    meanConfidenceDirectional: meanConfDir,
    calibrationGap: (hitRate === null || meanConfDir === null) ? null : meanConfDir - hitRate,
  };
}

module.exports = {
  PROVIDERS: PROVIDERS,
  DIRECTIONS: DIRECTIONS,
  GROQ_MODEL: GROQ_MODEL,
  MAX_TOKENS: MAX_TOKENS,
  providerNames: providerNames,
  getProviderStatus: getProviderStatus,
  listProviders: listProviders,
  buildForecastPrompt: buildForecastPrompt,
  parseForecastText: parseForecastText,
  extractJsonObject: extractJsonObject,
  forecast: forecast,
  forecastAll: forecastAll,
  resolveForecast: resolveForecast,
  scoreForecasts: scoreForecasts,
  // NOTE: no combineForecasts / ensemble function exists on purpose.
  // See the header — ensemble only after measured performance.
};
