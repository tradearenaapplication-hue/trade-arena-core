/**
 * Phase9VoteDisplay — Phase 9 Worker B (slot-machine integration).
 *
 * The multi-model voting display, the AI battle / market scanning state
 * machine, and the Groq forecast-record label — as pure functions, so the
 * browser UI and the Node test suite share exactly one implementation.
 *
 * UMD (same shape as services/RegimeService.js): Node `require` in tests,
 * `window.Phase9VoteDisplay` in index.html.
 *
 * HARD RULES (this module enforces them, the browser glue just calls it):
 *   - The breakdown renders ONLY the votes in the decision object it is
 *     handed (decision.ensemble — the same object the reels land on).
 *     A missing agent renders "no vote". A vote that is not
 *     LONG/SHORT/HOLD/VETO renders "no vote". Nothing is guessed,
 *     re-derived, or re-rolled. There is no random source anywhere here
 *     (no random-number calls, no Date-based pick).
 *   - The scan state machine is active ONLY between a real decision-start
 *     event and the real decision landing. `land()` returns the decision
 *     object it was handed, same reference, untransformed — the reveal
 *     payload IS the decision payload.
 *   - The Groq forecast record is a labelled first read from the Phase 5
 *     measurement file (quant-lab/ai-forecast-measurements/
 *     groq-btc-4h-2026-12-05.json): BTC 4h, 10 snapshots 9-18 Nov 2026,
 *     7 directional calls, 5 hits (71.4%), Brier 0.238 vs a 0.25
 *     coin-flip baseline, in a single downtrend regime. It is a
 *     measurement of the Groq forecasting harness — NOT a claim about
 *     the 5 agents' skill, and it is never shown as one. Only Groq has
 *     a measurement; openai / anthropic / xai have no key and no
 *     measurement, so getForecastRecord() returns null for them and
 *     nothing is rendered for them.
 *   - Demo/paper only. This module takes no trading action, touches no
 *     wallet, and calls no API. It only formats what it is handed.
 */

(function (root, factory) {
  'use strict';
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.Phase9VoteDisplay = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ── The 5 agents ───────────────────────────────────────────────────────
  // Keys are the decision.ensemble keys (callAI in index.html builds
  // allResults = { mom, vol, pol, sen, risk }). The first four are the
  // voters (VOTER_COUNT = 4); Risk is veto-only and never in the tally.
  var P9_AGENT_ORDER = [
    { key: 'mom',  name: 'Momentum',   short: 'MOM',  icon: '🔥' },
    { key: 'vol',  name: 'Volatility', short: 'VOL',  icon: '🌀' },
    { key: 'pol',  name: 'Politician', short: 'POL',  icon: '🏛️' },
    { key: 'sen',  name: 'Sentiment',  short: 'SEN',  icon: '📊' },
    { key: 'risk', name: 'Risk',       short: 'RISK', icon: '🛡️', vetoOnly: true },
  ];
  var P9_VOTER_KEYS = ['mom', 'vol', 'pol', 'sen'];
  var P9_VOTES = ['LONG', 'SHORT', 'HOLD', 'VETO'];
  var P9_NO_VOTE = 'NO VOTE';

  // ── Groq forecast record (first read, n=7) ────────────────────────────
  // Copied verbatim from the Phase 5 measurement JSON — hitRate 5/7,
  // Brier 0.23765, mean directional confidence 0.6157. If a re-measurement
  // supersedes it, update these numbers from the new file; never edit
  // them by hand to look better.
  var GROQ_FORECAST_RECORD = {
    provider: 'groq',
    model: 'openai/gpt-oss-120b',
    symbol: 'BTC',
    horizonHours: 4,
    n: 10,
    nDirectional: 7,
    hits: 5,
    hitRate: 5 / 7,
    brier: 0.23765,
    meanConfidenceDirectional: 0.6157,
    window: '9–18 Nov 2026',
    source: 'quant-lab/ai-forecast-measurements/groq-btc-4h-2026-12-05.json',
  };

  // The only measured provider is Groq. Every other provider returns
  // null: no measurement exists for it, so nothing is shown for it.
  function getForecastRecord(provider) {
    return String(provider || '').toLowerCase() === 'groq' ? GROQ_FORECAST_RECORD : null;
  }

  // ── Helpers ────────────────────────────────────────────────────────────
  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function validVote(v) {
    var s = typeof v === 'string' ? v.toUpperCase().trim() : '';
    return P9_VOTES.indexOf(s) !== -1 ? s : null;
  }

  // Conviction is shown only when the decision object actually carries a
  // finite number. Anything else (missing, NaN, a string) shows no
  // percentage — never a default like 50%.
  function validConviction(c) {
    var n = Number(c);
    return Number.isFinite(n) ? n : null;
  }

  // Consensus direction implied by the decision method (the same mapping
  // animateReels uses for reel 3): HOLD -> HOLD, *SHORT* -> SHORT,
  // otherwise LONG. A decision with no method has no consensus line.
  function consensusDirection(decision) {
    var m = decision && typeof decision.method === 'string' ? decision.method : '';
    if (!m) return null;
    if (m === 'HOLD') return 'HOLD';
    if (m.indexOf('SHORT') !== -1) return 'SHORT';
    return 'LONG';
  }

  // ── Vote breakdown ─────────────────────────────────────────────────────
  // normalizeVoteBreakdown(decision) -> { rows, consensus, token }.
  // rows: one per agent, in P9_AGENT_ORDER, each
  //   { key, name, short, icon, vetoOnly, vote, hasVote, conviction,
  //     reasoning }.
  // `vote` is the agent's vote from decision.ensemble, or 'NO VOTE' when
  // the agent is absent or its vote is not a known direction.
  function normalizeVoteBreakdown(decision) {
    var ensemble = decision && decision.ensemble && typeof decision.ensemble === 'object'
      ? decision.ensemble : {};
    var rows = P9_AGENT_ORDER.map(function (a) {
      var raw = ensemble[a.key] && typeof ensemble[a.key] === 'object' ? ensemble[a.key] : null;
      var vote = raw ? validVote(raw.vote) : null;
      return {
        key: a.key,
        name: a.name,
        short: a.short,
        icon: a.icon,
        vetoOnly: !!a.vetoOnly,
        vote: vote || P9_NO_VOTE,
        hasVote: vote !== null,
        conviction: raw ? validConviction(raw.conviction) : null,
        reasoning: raw && typeof raw.reasoning === 'string' ? raw.reasoning.slice(0, 120) : '',
      };
    });
    var dir = consensusDirection(decision);
    var consensus = null;
    if (dir) {
      var agree = 0;
      rows.forEach(function (r) {
        if (P9_VOTER_KEYS.indexOf(r.key) !== -1 && r.vote === dir) agree++;
      });
      consensus = { direction: dir, agree: agree, voters: P9_VOTER_KEYS.length };
    }
    return {
      rows: rows,
      consensus: consensus,
      token: decision && typeof decision.token === 'string' ? decision.token : null,
    };
  }

  // renderVoteBreakdownHTML(decision) -> HTML string for the
  // .vote-breakdown element. Pure string building, no DOM, no I/O.
  // One chip per agent (vote + conviction where carried, "no vote"
  // where not), a consensus line from the same decision object, and the
  // labelled Groq forecast record. No record line is rendered for any
  // unmeasured provider — only Groq has one.
  function renderVoteBreakdownHTML(decision) {
    var b = normalizeVoteBreakdown(decision);
    var voteClass = { LONG: 'vb-long', SHORT: 'vb-short', HOLD: 'vb-hold', VETO: 'vb-veto' };
    var chips = b.rows.map(function (r) {
      var cls = r.hasVote ? (voteClass[r.vote] || 'vb-hold') : 'vb-none';
      var label = r.hasVote
        ? r.vote + (r.conviction !== null ? ' ' + Math.round(r.conviction * 100) + '%' : '')
        : 'no vote';
      var title = r.name + (r.vetoOnly ? ' — veto only, not in the tally' : '') +
        (r.reasoning ? ': ' + r.reasoning : '');
      return '<span class="vb-chip ' + cls + '" title="' + escapeHtml(title) + '">' +
        escapeHtml(r.icon) + ' ' + escapeHtml(r.short) + ' · ' + escapeHtml(label) + '</span>';
    }).join('');
    var consensusLine = '';
    if (b.consensus) {
      consensusLine = '<div class="vb-consensus">Consensus ' + escapeHtml(b.consensus.direction) +
        ' — ' + b.consensus.agree + '/' + b.consensus.voters + ' voting agents agree' +
        (b.token ? ' · ' + escapeHtml(b.token) : '') + '</div>';
    }
    var rec = GROQ_FORECAST_RECORD;
    var recordLine = '<div class="vb-record" title="Phase 5 Groq measurement, ' +
      escapeHtml(rec.source) + '. First read only — single downtrend regime; not a verdict on agent skill.">' +
      'Groq forecast record (first read, n=7): ' + rec.hits + '/' + rec.nDirectional +
      ' directional hits (' + Math.round(rec.hitRate * 1000) / 10 + '%), Brier ' +
      rec.brier.toFixed(3) + ' · ' + escapeHtml(rec.symbol) + ' ' + rec.horizonHours +
      'h, ' + escapeHtml(rec.window) + '</div>';
    return '<div class="vb-chips">' + chips + '</div>' + consensusLine + recordLine;
  }

  // ── Decision scan state machine ────────────────────────────────────────
  // States: 'idle' -> 'scanning' -> 'landed' -> (reset) -> 'idle'.
  // start() only fires from idle; land() only fires from scanning and
  // returns the decision object it was handed, same reference, with no
  // transformation — the reveal payload IS the decision payload. Any
  // out-of-order call is a no-op (land returns null) so a stray event can
  // never fake a decision into existence or resurrect a finished one.
  function createDecisionScanState() {
    var state = 'idle';
    return {
      get state() { return state; },
      isScanning: function () { return state === 'scanning'; },
      start: function () {
        if (state !== 'idle') return false;
        state = 'scanning';
        return true;
      },
      land: function (decision) {
        if (state !== 'scanning') return null;
        state = 'landed';
        return decision;
      },
      reset: function () { state = 'idle'; },
    };
  }

  return {
    P9_AGENT_ORDER: P9_AGENT_ORDER,
    P9_VOTER_KEYS: P9_VOTER_KEYS,
    P9_VOTES: P9_VOTES,
    P9_NO_VOTE: P9_NO_VOTE,
    GROQ_FORECAST_RECORD: GROQ_FORECAST_RECORD,
    getForecastRecord: getForecastRecord,
    escapeHtml: escapeHtml,
    consensusDirection: consensusDirection,
    normalizeVoteBreakdown: normalizeVoteBreakdown,
    renderVoteBreakdownHTML: renderVoteBreakdownHTML,
    createDecisionScanState: createDecisionScanState,
  };
});
