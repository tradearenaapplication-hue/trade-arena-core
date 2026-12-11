/**
 * Phase9GameLayer — Phase 9 Worker C (slot-machine integration).
 *
 * Three display-only pieces, as pure functions, so the browser UI and the
 * Node test suite share exactly one implementation. UMD (same shape as
 * services/Phase9VoteDisplay.js): Node `require` in tests,
 * `window.Phase9GameLayer` in index.html.
 *
 *   1. Evolution events feed — renders ONLY the generation events the
 *      EvolutionService actually recorded (state.events from
 *      /api/evolution/:address): generational selection, PIP changes
 *      (opened / recovered / still-failing / holding), retirements, and
 *      ancestry via the parent version ids the service records. Every
 *      entry carries its timestamp and is labelled with its source.
 *      An event type the service does not record cannot appear: the
 *      renderer only reads the fields the service writes (selection,
 *      pips[], retirements[], separation, notes). No events -> the honest
 *      empty state, never a fabricated event.
 *   2. Signal discovery display — honest empty state ONLY. The lab gate
 *      has never passed a signal (0 passes). The renderer takes the live
 *      gate state ({ gatedTests, passes, passedFamilies }) from
 *      /api/lab-results: with 0 passes it shows only the empty state
 *      ("No validated signals yet — N tested, 0 passed"). If a signal
 *      ever passes the gate, its family name — supplied by the gate
 *      state, never invented here — is listed, plainly, with no
 *      celebration, no "rare signal" animation, no leaderboard entry.
 *      Exploratory screen hits are NOT validated signals and are never
 *      listed as discoveries.
 *   3. Game achievements — a game layer ONLY, clearly separated from
 *      paper balances and from real money. Stored under its own browser
 *      storage key, never in the trade ledger, never sent to the server.
 *      Achievements unlock ONLY for real milestones (viewing an SSIE
 *      assessment, observing paper decisions, seeing a real evolution
 *      event). No achievement implies trading skill, profit, predictive
 *      ability, or a streak: no P&L, no balance, no win rate anywhere
 *      in this module. Each achievement states its trigger in plain text.
 *
 * HARD RULES (this module enforces them, the browser glue just calls it):
 *   - No network, no wallet, no trade path, no random source anywhere
 *     here. This module only formats what it is handed.
 *   - The feed renders exactly the events it is handed, newest first,
 *     capped at `opts.maxEntries` (default 20). Unknown fields on an
 *     event object are ignored, never rendered.
 *   - The discovery display never names a passed signal the gate state
 *     did not name. If passes > 0 but no family name was returned, it
 *     says so instead of inventing one.
 *   - Achievement state lives under GAME_STORAGE_KEY only. Nothing in
 *     this module reads or writes any other storage key, the trade
 *     ledger, or any server endpoint.
 */

(function (root, factory) {
  'use strict';
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.Phase9GameLayer = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ── Small helpers ────────────────────────────────────────────────────

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function agentLabel(key) {
    return String(key || '?').toUpperCase();
  }

  function fmtTime(iso) {
    if (!iso) return 'time unknown';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return esc(iso);
    return esc(d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z'));
  }

  function fmtWr(wr) {
    if (typeof wr !== 'number' || !isFinite(wr)) return '?';
    return (wr * 100).toFixed(1) + '%';
  }

  // Gene changes recorded on a PIP opening, [{ gene, from, to }].
  function fmtChanges(changes) {
    if (!changes || !changes.length) return 'no parameter moved';
    return changes.map(function (c) {
      return esc(c.gene) + ' ' + esc(c.from) + ' → ' + esc(c.to);
    }).join(' · ');
  }

  // Mutation deltas recorded on a selection/retirement replacement.
  function fmtMutation(deltas) {
    if (!deltas || !deltas.length) return '';
    return ' · mutation: ' + deltas.map(function (d) {
      return esc(d.gene) + ' ' + esc(d.from) + ' → ' + esc(d.to);
    }).join(', ');
  }

  // ── 1. Evolution events feed ─────────────────────────────────────────
  //
  // Event types the EvolutionService actually records (see
  // services/EvolutionService.js processGeneration): one event per
  // generation crossed, with:
  //   selection   — { replacedAgent, oldVersionId, newVersionId,
  //                   parentVersionId, parentAgent, mutation,
  //                   significance } or null (no selection that gen)
  //   pips[]      — { agent, action: 'opened' | 'recovered' |
  //                   'still-failing' | 'holding' | 'retired', ... }
  //   retirements[] — { agent, versionId, reason, replacementId,
  //                   parentVersionId }
  //   separation  — { label: 'noise' | 'weak' | 'meaningful', gap,
  //                   noiseBand }
  //   notes[]     — annotations (coalesced, noise, no-selection), not events
  //   labGate     — { gatedTests, passes } stamped at event time
  // A pip entry with action 'retired' duplicates the matching
  // retirements[] entry, so the feed renders the retirement once, from
  // retirements[], and skips the duplicate pip row.
  // Ancestry is shown through the parent version ids the service
  // records on every replacement (selection parentVersionId,
  // retirement parentVersionId) and on the current-versions table in
  // the Evolution section — the feed never invents a lineage.

  var FEED_SOURCE = 'EvolutionService · /api/evolution';

  function pipRowText(pip) {
    var agent = agentLabel(pip.agent);
    var wr = fmtWr(pip.windowWr);
    var m = typeof pip.windowMatches === 'number' ? pip.windowMatches : '?';
    switch (pip.action) {
      case 'opened':
        return 'PIP OPENED — ' + agent + ': window win rate ' + wr +
          ' &lt; 40% (' + esc(m) + ' matches) · ' + fmtChanges(pip.changes);
      case 'recovered':
        return 'PIP RECOVERED — ' + agent + ': window win rate ' + wr +
          ' ≥ 45% — pre-PIP genome restored';
      case 'still-failing':
        return 'PIP STILL FAILING — ' + agent + ': window win rate ' + wr +
          ' &lt; 40% · ' + esc(pip.consecutiveFailures || 0) +
          ' consecutive failed review(s)';
      case 'holding':
        return 'PIP HOLDING — ' + agent + ': window win rate ' + wr +
          ' — between trigger and recovery, no change';
      default:
        return null; // 'retired' is rendered from retirements[]; unknown actions are never shown
    }
  }

  function evolutionFeedHTML(events, opts) {
    opts = opts || {};
    var maxEntries = typeof opts.maxEntries === 'number' ? opts.maxEntries : 20;

    if (opts.unavailable) {
      return '<div class="p9c-feed-empty" data-state="unavailable">' +
        'Evolution events unavailable — the feed could not be loaded. No events are shown.</div>';
    }
    if (!Array.isArray(events) || events.length === 0) {
      return '<div class="p9c-feed-empty" data-state="empty">' +
        'No evolution events yet — generations fire every 50 ELO matches (10 closed paper trades). ' +
        'Nothing has been selected, PIP&rsquo;d or retired yet.</div>' +
        '<div style="color:var(--dim);margin-top:3px">Source: ' + esc(FEED_SOURCE) + ' — only recorded events appear here.</div>';
    }

    var newestFirst = events.slice().reverse();
    var shown = newestFirst.slice(0, maxEntries);
    var rows = [];
    var latestGate = null;

    shown.forEach(function (ev) {
      if (!ev || typeof ev !== 'object') return;
      if (!latestGate && ev.labGate && typeof ev.labGate.gatedTests === 'number') latestGate = ev.labGate;
      var gen = typeof ev.generation === 'number' ? ev.generation : '?';
      var sep = ev.separation || {};
      var header = 'Gen ' + esc(gen) + ' · ' + fmtTime(ev.timestamp) +
        ' — leader ' + agentLabel(ev.leader) +
        ' · separation ' + esc(sep.label || '?') +
        ' (gap ' + esc(sep.gap == null ? '?' : sep.gap) +
        ' vs ' + esc(sep.noiseBand == null ? '?' : sep.noiseBand) + '-pt noise band)' +
        (ev.coalesced ? ' · coalesced — shares this generation&rsquo;s window' : '');
      rows.push('<div class="p9c-feed-row" data-kind="generation">' + header + '</div>');

      if (ev.selection) {
        var sel = ev.selection;
        rows.push('<div class="p9c-feed-row" data-kind="selection">SELECTION — ' +
          agentLabel(sel.replacedAgent) + ' ' + esc(sel.oldVersionId) + ' → ' + esc(sel.newVersionId) +
          ' (parent ' + esc(sel.parentVersionId) + ')' +
          ' · ' + esc(sel.significance || '?') + fmtMutation(sel.mutation) + '</div>');
      }
      (ev.pips || []).forEach(function (pip) {
        if (!pip || pip.action === 'retired') return; // rendered once, from retirements[]
        var text = pipRowText(pip);
        if (text) rows.push('<div class="p9c-feed-row" data-kind="pip">' + text + '</div>');
      });
      (ev.retirements || []).forEach(function (r) {
        rows.push('<div class="p9c-feed-row" data-kind="retirement">RETIREMENT — ' +
          agentLabel(r.agent) + ' ' + esc(r.versionId) + ' retired: ' + esc(r.reason || '') +
          ' → ' + esc(r.replacementId) + ' (parent ' + esc(r.parentVersionId) + ')</div>');
      });
      (ev.notes || []).forEach(function (note) {
        rows.push('<div class="p9c-feed-row" data-kind="note" style="color:var(--dim)">' + esc(note) + '</div>');
      });
    });

    var html = rows.join('');
    html += '<div style="color:var(--dim);margin-top:3px">Showing ' + shown.length +
      ' of ' + events.length + ' recorded event' + (events.length === 1 ? '' : 's') +
      ' · source: ' + esc(FEED_SOURCE);
    if (latestGate) {
      html += ' · lab gate at latest event: ' + esc(latestGate.gatedTests) +
        ' tested, ' + esc(latestGate.passes) + ' passed';
    }
    html += '</div>';
    return html;
  }

  // ── 2. Signal discovery display ──────────────────────────────────────
  //
  // gate: { gatedTests, passes, passedFamilies } from /api/lab-results
  // (LabResultsStore totals + passedFamilies). passedFamilies are the
  // names the lab itself recorded as passing — today that list is empty.
  // The Phase 4 exploratory screen (quant-lab/PHASE4_DISCOVERY_SCREEN.md)
  // is explicitly NOT a gate test: its hits are candidates for a future
  // preregistered gate test, never validated signals, so they are never
  // listed here.

  function signalDiscoveryHTML(gate) {
    if (!gate || typeof gate !== 'object' ||
        typeof gate.passes !== 'number' || typeof gate.gatedTests !== 'number') {
      return '<div class="p9c-disc-empty" data-state="unavailable">' +
        'Signal discovery unavailable — the lab gate state could not be loaded. No signal is shown.</div>';
    }
    var tested = gate.gatedTests;
    var passes = gate.passes;
    var families = Array.isArray(gate.passedFamilies) ? gate.passedFamilies : [];

    if (passes === 0 && families.length === 0) {
      return '<div class="p9c-disc-empty" data-state="empty">' +
        'No validated signals yet — ' + esc(tested) + ' tested, 0 passed.</div>' +
        '<div style="color:var(--dim);margin-top:3px">Every signal family tested so far has failed the lab gate. ' +
        'Exploratory screen hits are candidates for a future preregistered gate test — not validated signals, and never traded on. ' +
        'If a signal ever passes the gate, it will be listed here by name.</div>';
    }
    if (families.length > 0) {
      var items = families.map(function (name) {
        return '<div class="p9c-disc-pass" data-kind="passed-signal">' + esc(name) +
          ' — Passed the lab gate (see lab records)</div>';
      }).join('');
      return '<div data-state="passed">' + esc(passes) + ' validated signal' +
        (passes === 1 ? '' : 's') + ' — ' + esc(tested) + ' tested.</div>' + items;
    }
    return '<div class="p9c-disc-empty" data-state="passed-unnamed">' +
      esc(passes) + ' gate pass(es) recorded in the lab totals, but no passed family name was returned — see the lab records. ' +
      'Nothing is listed here that the gate did not name.</div>';
  }

  // ── 3. Game achievements ─────────────────────────────────────────────
  //
  // Definitions only — no P&L, no balance, no win rate, no streak, no
  // skill, no prediction. A `counter` names the counter in the game
  // state; `threshold` is the count that unlocks it. The trigger text
  // is shown verbatim in the UI next to every achievement.

  var GAME_STORAGE_KEY = 'tradeArena.gameAchievements.v1';

  var GAME_ACHIEVEMENT_DEFS = [
    {
      id: 'first-ssie-view',
      title: 'First look',
      trigger: 'View the Super Signal assessment once.',
      counter: 'ssieViews',
      threshold: 1
    },
    {
      id: 'ten-decisions',
      title: 'Ten decisions watched',
      trigger: 'Watch 10 paper decisions in the arena.',
      counter: 'decisionsObserved',
      threshold: 10
    },
    {
      id: 'first-evolution-event',
      title: 'First evolution',
      trigger: 'See a real evolution event in the feed.',
      counter: 'evolutionEventsSeen',
      threshold: 1
    }
  ];

  function createGameState() {
    return {
      counters: { ssieViews: 0, decisionsObserved: 0, evolutionEventsSeen: 0 },
      unlocked: {}
    };
  }

  function cloneGameState(state) {
    var s = createGameState();
    if (state && state.counters) {
      s.counters.ssieViews = Number(state.counters.ssieViews) || 0;
      s.counters.decisionsObserved = Number(state.counters.decisionsObserved) || 0;
      s.counters.evolutionEventsSeen = Number(state.counters.evolutionEventsSeen) || 0;
    }
    if (state && state.unlocked) {
      Object.keys(state.unlocked).forEach(function (id) {
        if (typeof state.unlocked[id] === 'string') s.unlocked[id] = state.unlocked[id];
      });
    }
    return s;
  }

  // Which achievements does this counter state unlock that are not
  // already unlocked? Pure: reads counters + unlocked, returns ids.
  function checkGameAchievements(counters, unlocked) {
    var done = unlocked || {};
    var newly = [];
    GAME_ACHIEVEMENT_DEFS.forEach(function (def) {
      if (done[def.id]) return;
      var value = counters ? (Number(counters[def.counter]) || 0) : 0;
      if (value >= def.threshold) newly.push(def.id);
    });
    return newly;
  }

  // Record one real game event. kind is one of:
  //   'ssie-viewed'           — a Super Signal assessment was rendered
  //   'decision-observed'     — a paper decision was recorded (paper only)
  //   'evolution-event-seen'  — the feed rendered with N real events
  //     (value = number of events seen; the counter keeps the max seen)
  // Returns { state, newlyUnlocked }. Never mutates the input state.
  function recordGameEvent(state, kind, value) {
    var next = cloneGameState(state);
    if (kind === 'ssie-viewed') next.counters.ssieViews += 1;
    else if (kind === 'decision-observed') next.counters.decisionsObserved += 1;
    else if (kind === 'evolution-event-seen') {
      var seen = typeof value === 'number' ? value : 1;
      if (seen > next.counters.evolutionEventsSeen) next.counters.evolutionEventsSeen = seen;
    } else {
      return { state: next, newlyUnlocked: [] };
    }
    var newly = checkGameAchievements(next.counters, next.unlocked);
    var now = new Date().toISOString();
    newly.forEach(function (id) { next.unlocked[id] = now; });
    return { state: next, newlyUnlocked: newly };
  }

  // Storage adapter: `storage` is a localStorage-like { getItem, setItem }
  // or null (Node / unavailable) — then an in-memory fallback holds the
  // state for the page/session only. Only GAME_STORAGE_KEY is ever read
  // or written. A corrupt or wrong-shaped stored value is discarded.
  var __memFallback = null;

  function loadGameState(storage) {
    var raw = null;
    try {
      if (storage && typeof storage.getItem === 'function') raw = storage.getItem(GAME_STORAGE_KEY);
    } catch (e) { raw = null; }
    if (raw == null && __memFallback) return cloneGameState(__memFallback);
    if (typeof raw !== 'string') return createGameState();
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !parsed.counters || !parsed.unlocked) return createGameState();
      return cloneGameState(parsed);
    } catch (e) {
      return createGameState();
    }
  }

  function saveGameState(storage, state) {
    var clean = cloneGameState(state);
    __memFallback = clean;
    try {
      if (storage && typeof storage.setItem === 'function') {
        storage.setItem(GAME_STORAGE_KEY, JSON.stringify(clean));
      }
    } catch (e) { /* storage unavailable: memory fallback holds it */ }
    return clean;
  }

  function achievementsHTML(unlocked) {
    var done = unlocked || {};
    var rows = GAME_ACHIEVEMENT_DEFS.map(function (def) {
      var ts = done[def.id];
      if (ts) {
        return '<div class="p9c-ach" data-state="unlocked" data-id="' + esc(def.id) + '">' +
          '&#10003; ' + esc(def.title) + ' — unlocked ' + esc(ts) +
          '<br><span style="color:var(--dim)">' + esc(def.trigger) + '</span></div>';
      }
      return '<div class="p9c-ach" data-state="locked" data-id="' + esc(def.id) + '">' +
        '&#9675; ' + esc(def.title) + ' — locked' +
        '<br><span style="color:var(--dim)">' + esc(def.trigger) + '</span></div>';
    }).join('');
    return '<div style="color:var(--dim);margin-bottom:4px">Game achievements only — they track what you looked at, ' +
      'not how anything traded. No P&amp;L, no balance, no money, no skill implied.</div>' + rows;
  }

  return {
    esc: esc,
    evolutionFeedHTML: evolutionFeedHTML,
    signalDiscoveryHTML: signalDiscoveryHTML,
    GAME_STORAGE_KEY: GAME_STORAGE_KEY,
    GAME_ACHIEVEMENT_DEFS: GAME_ACHIEVEMENT_DEFS,
    createGameState: createGameState,
    cloneGameState: cloneGameState,
    checkGameAchievements: checkGameAchievements,
    recordGameEvent: recordGameEvent,
    loadGameState: loadGameState,
    saveGameState: saveGameState,
    achievementsHTML: achievementsHTML
  };
});
