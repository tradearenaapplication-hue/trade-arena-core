/**
 * EvolutionService — recursive self-learning: real generational selection,
 * PIPs, strategy retirement, ancestry/version tracking, genetic framework
 * (audit §8.6, evolution half). Phase 6 built the Monte Carlo half only;
 * this file is the evolution half.
 *
 * WHAT THIS IS
 * A server-side, deterministic, paper-trades-only evolution loop that runs
 * on the ELO tournament state. A generation fires every 50 matches (10
 * closed paper trades) in the ELO engine; when the server sees the ELO
 * state cross a generation boundary, this service processes that crossing:
 *   1. Real generational selection — the worst voter WITHOUT an open
 *      PIP is replaced by arithmetic crossover of the selected parent's
 *      and the bottom's genomes, plus bounded mutation. The superseded
 *      version is archived, never deleted. PIPs run first (below), so a
 *      plan gets its chance before selection can touch its agent. A
 *      version that RECOVERS in a generation is also protected from
 *      selection that generation: recovery just demonstrated the restored
 *      genome can win, and replacing it in the same breath would make
 *      the recovery meaningless.
 *   2. PIPs that actually change parameters — a voter whose windowed win
 *      rate is below 40% (the app's existing audit notice threshold) with
 *      >= 5 window matches gets a Performance Improvement Plan: weight
 *      capped at 0.40 (the existing audit notice cap), conviction floor
 *      moved halfway toward the leader's, learn rate +0.05. The plan, its
 *      trigger and its effect are recorded on the version.
 *   3. Strategy retirement — a version under PIP for 2 consecutive
 *      generation reviews without recovery (windowed win rate still < 40%)
 *      is retired: archived with its genome, ancestry and match record,
 *      and replaced by a fresh version spawned from the leader with
 *      heavier mutation. Population stays fixed at 5 slots.
 *   4. Ancestry/version tracking — every version records its parent,
 *      generation, mutation applied, and the matches that produced it.
 *   5. Genetic framework — explicit bounded genome per agent, bounded
 *      seeded mutation, arithmetic crossover, fixed population of 5.
 *
 * THE GENOME (per agent — every gene is a parameter the app actually
 * consumes; nothing here is decorative):
 *   weight          [0.2, 2.0]  learned vote weight (agentWeights in
 *                                index.html; multiplied into the vote in
 *                                getWeightedConsensus). Default 1.0.
 *   convictionFloor [0.5, 0.9]  minimum conviction for a LONG/SHORT vote
 *                                to count in consensus. Default 0.5, which
 *                                is neutral: directional votes in the app
 *                                carry conviction >= 0.55, so a floor of
 *                                0.5 changes nothing until evolution moves
 *                                it. Consumed by getWeightedConsensus via
 *                                its optional third argument.
 *   learnRate       [0.05, 0.30] per-agent learning rate for the Bayesian
 *                                weight update in updateAgentWeights.
 *                                Default 0.15, exactly LEARNING_RATE.
 * There are NO risk genes. Evolution never touches risk limits, ETH caps,
 * the kill-switch, or anything that gates a trade. PIPs change strategy
 * parameters only.
 *
 * THE RISK AGENT IS EXEMPT. The 5th agent (risk) is the safety veto, not
 * a voter — it never votes in getWeightedConsensus. It still carries an
 * ELO rating (the ELO engine tracks all five), but evolution never
 * selects, PIPs, or retires it. Retiring the veto would remove a safety
 * function. Its genome exists for population uniformity and is inert.
 *
 * HONESTY — NO EDGE IS CLAIMED, AND NONE EXISTS (lab gate: 0/115).
 * A generation is 10 closed paper trades, ~10 matches per agent. At that
 * sample size a leader's rating lead is almost always noise: with K=32 an
 * agent's rating random-walks about +/-16 per match, so the 1-sigma band
 * after n window matches is 16*sqrt(n) — about 50 points after one
 * generation. Every generation event therefore records:
 *   separation: { gap (leader minus second), noiseBand, label }
 * where label is 'noise' (gap < noiseBand), 'weak' (gap < 2*noiseBand)
 * or 'meaningful' (gap >= 2*noiseBand). Selections made on a 'noise'
 * separation are labelled as such in the record and in the UI; a leader
 * that flips on noise is visible as noise, not presented as a discovery.
 * Selection still runs on noise — the generation event must DO something —
 * but the record says so, the mutation is small, and crossover blends the
 * bottom agent halfway toward the leader instead of cloning it.
 *
 * GENERATIONS ARE NEVER FABRICATED. This service never increments a
 * generation counter. It only processes crossings it OBSERVES in ELO
 * state synced from the client (saved.generation > lastProcessed). If
 * the first sync it ever sees already has generation > 0, it establishes
 * a baseline from that state and records that no selection ran — no
 * history is invented, no generation count is backfilled.
 *
 * DETERMINISM. Mutation uses mulberry32, seeded per (address, generation)
 * by default, or an explicit seed passed to the constructor (tests use
 * explicit seeds). Same seed + same inputs = same genomes out.
 *
 * PAPER TRADES ONLY. Evolution fires on ELO state, and ELO matches are
 * recorded only when a paper/demo trade closes (recordEloMatch in the
 * ELO engine, called from the paper-trade close path). This service
 * imports no execution, wallet, or on-chain module, touches no trade
 * path, and cannot enable live trading. Mode 5 autonomous stays OFF.
 *
 * Works in Node and the browser (UMD, no top-level imports — same pattern
 * as RegimeService / MarketForceMatrix / MonteCarloService).
 */

(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.EvolutionService = factory();
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // ── Constants (all documented, none tuned to data) ──────────────────
    var VOTERS = ['mom', 'vol', 'pol', 'sen'];       // agents that vote
    var ALL_AGENTS = ['mom', 'vol', 'pol', 'sen', 'risk'];
    var POPULATION_SIZE = 5;                          // fixed population
    var GENERATION_MATCHES = 50;                      // matches per generation (ELO engine)
    var PIP_WINDOW_MIN_MATCHES = 5;                   // need >= 5 window matches to judge (mirrors runAudit)
    var PIP_TRIGGER_WR = 0.40;                        // windowed WR below this opens a PIP (app's audit notice threshold)
    var PIP_RECOVERY_WR = 0.45;                       // windowed WR at/above this clears a PIP (threshold + 0.05, mirrors runAudit)
    var PIP_MAX_FAILURES = 2;                         // consecutive failed reviews before retirement
    var PIP_WEIGHT_CAP = 0.40;                        // weight cap while on PIP (existing audit notice cap)
    var PIP_LEARN_BUMP = 0.05;                        // learn-rate increase on a PIP
    var K_SWING = 16;                                 // max ELO swing per match at K=32, expected ~0.5
    var MAX_EVENTS = 200;                             // generation events retained per address
    var MAX_RETIRED = 200;                            // retired versions retained per address

    // Gene bounds. Defaults equal the app's current constants, so a fresh
    // genome behaves exactly like the app does today.
    var GENES = {
        weight: { min: 0.2, max: 2.0, def: 1.0 },
        convictionFloor: { min: 0.5, max: 0.9, def: 0.5 },
        learnRate: { min: 0.05, max: 0.30, def: 0.15 }
    };
    // Mutation scales (standard deviations of the Gaussian-ish perturbation).
    var MUTATION_SIGMA = { weight: 0.05, convictionFloor: 0.02, learnRate: 0.01 };
    var RETIREMENT_MUTATION_SCALE = 2;                // retirement replacements mutate twice as hard

    // ── Seeded PRNG (mulberry32) ────────────────────────────────────────
    function mulberry32(seed) {
        var a = seed >>> 0;
        return function () {
            a |= 0; a = (a + 0x6D2B79F5) | 0;
            var t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    function hashSeed(str) {
        var h = 2166136261;
        for (var i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return h >>> 0;
    }

    // Approximately standard-normal from three uniform draws (Irwin–Hall).
    function gauss(rng) {
        return (rng() + rng() + rng() - 1.5) / 0.8660254037844386;
    }

    function clamp(v, min, max) {
        return Math.max(min, Math.min(max, v));
    }

    function round3(v) {
        return Math.round(v * 1000) / 1000;
    }

    function clone(obj) {
        return JSON.parse(JSON.stringify(obj));
    }

    // ── Genome ──────────────────────────────────────────────────────────
    function createGenome(partial) {
        var g = {};
        for (var gene in GENES) {
            var v = partial && typeof partial[gene] === 'number' ? partial[gene] : GENES[gene].def;
            g[gene] = round3(clamp(v, GENES[gene].min, GENES[gene].max));
        }
        return g;
    }

    // Returns { ok, errors[] }. A genome is valid only if it has exactly
    // the known genes, all numbers, all inside bounds. Anything else is
    // rejected, never silently clamped into validity by a caller that
    // matters — createGenome clamps, validateGenome judges.
    function validateGenome(g) {
        var errors = [];
        if (!g || typeof g !== 'object' || Array.isArray(g)) {
            return { ok: false, errors: ['genome must be an object'] };
        }
        for (var gene in GENES) {
            var v = g[gene];
            if (typeof v !== 'number' || !Number.isFinite(v)) {
                errors.push(gene + ': must be a finite number');
            } else if (v < GENES[gene].min || v > GENES[gene].max) {
                errors.push(gene + ': ' + v + ' outside [' + GENES[gene].min + ', ' + GENES[gene].max + ']');
            }
        }
        for (var key in g) {
            if (!GENES[key]) errors.push('unknown gene: ' + key);
            // A genome must never carry risk parameters. If a future caller
            // tries to smuggle a cap, limit, or kill-switch field through
            // the genome, validation rejects it by name.
            if (/risk|cap|limit|kill|switch|leverage|exposure/i.test(key)) {
                errors.push('forbidden gene (risk parameter): ' + key);
            }
        }
        return { ok: errors.length === 0, errors: errors };
    }

    // Bounded Gaussian mutation. Returns { genome, deltas } where deltas
    // lists every gene that moved, { gene, from, to }, for the ancestry
    // record. Genes that would leave bounds are clamped, and the clamped
    // value is what is recorded.
    function mutateGenome(genome, rng, scale) {
        scale = scale || 1;
        var out = {};
        var deltas = [];
        for (var gene in GENES) {
            var sigma = MUTATION_SIGMA[gene] * scale;
            var next = round3(clamp(genome[gene] + gauss(rng) * sigma, GENES[gene].min, GENES[gene].max));
            out[gene] = next;
            if (next !== genome[gene]) deltas.push({ gene: gene, from: genome[gene], to: next });
        }
        return { genome: out, deltas: deltas };
    }

    // Arithmetic crossover: the child starts at the midpoint of the two
    // parents' genes, then mutates. A child of identical parents is the
    // parent plus mutation only. Returns { genome, deltas }.
    function crossoverGenomes(a, b, rng, scale) {
        var mid = {};
        for (var gene in GENES) {
            mid[gene] = round3((a[gene] + b[gene]) / 2);
        }
        return mutateGenome(mid, rng, scale);
    }

    // ── Separation / noise assessment ───────────────────────────────────
    // gap: leader rating minus second-place rating.
    // noiseBand: 1-sigma random-walk band for the window, 16*sqrt(n),
    // where n is the window matches per agent and 16 is the max per-match
    // ELO swing at K=32 with an expected score near 0.5.
    //   gap < noiseBand        -> 'noise'      (separation is within random walk)
    //   gap < 2 * noiseBand    -> 'weak'        (suggestive, not evidence)
    //   gap >= 2 * noiseBand   -> 'meaningful'  (beyond 2 sigma)
    // At one generation (~10 matches/agent) the band is ~50 points, so a
    // one-generation leader is 'noise' unless its lead is very large. That
    // is the honest read, and the label travels with the event.
    function assessSeparation(ratings, windowMatchesPerAgent) {
        var sorted = VOTERS.map(function (k) { return { key: k, rating: ratings[k] || 1200 }; })
            .sort(function (a, b) { return b.rating - a.rating; });
        var leader = sorted[0];
        var second = sorted[1];
        var gap = leader.rating - second.rating;
        var n = Math.max(1, windowMatchesPerAgent || 1);
        var noiseBand = Math.round(K_SWING * Math.sqrt(n) * 10) / 10;
        var label = gap < noiseBand ? 'noise' : (gap < 2 * noiseBand ? 'weak' : 'meaningful');
        return {
            leader: leader.key, second: second.key, bottom: sorted[sorted.length - 1].key,
            gap: gap, noiseBand: noiseBand, label: label,
            windowMatchesPerAgent: n
        };
    }

    // ── Versions / ancestry ─────────────────────────────────────────────
    function versionId(agent, version) {
        return agent + '@v' + version;
    }

    function newVersion(agent, version, genome, parent, generation, source, mutationDeltas, matchesAtCreation) {
        return {
            id: versionId(agent, version),
            agent: agent,
            version: version,
            parentId: parent ? parent.id : null,
            parentAgent: parent ? parent.agent : null,
            source: source,                       // 'initial' | 'crossover' | 'retirement-replacement'
            generationCreated: generation,
            genome: clone(genome),
            mutation: mutationDeltas || null,      // [{ gene, from, to }] applied at creation, null for initial
            status: 'ACTIVE',                     // ACTIVE | ON_PIP | RETIRED
            pip: null,
            matchesAtCreation: matchesAtCreation || 0,
            createdAt: new Date().toISOString()
        };
    }

    function createInitialState(address) {
        var versions = {};
        ALL_AGENTS.forEach(function (key) {
            versions[key] = newVersion(key, 1, createGenome(), null, 0, 'initial', null, 0);
        });
        return {
            address: address || null,
            lastProcessedGeneration: 0,
            lastSnapshot: null,
            versions: versions,
            retired: [],
            retiredLineages: [],
            events: [],
            baselineNote: null,
            updatedAt: new Date().toISOString()
        };
    }

    function snapshotOf(eloState) {
        var agents = {};
        ALL_AGENTS.forEach(function (key) {
            var a = (eloState.agents && eloState.agents[key]) || {};
            agents[key] = {
                rating: Number(a.rating) || 1200,
                matches: Number(a.matches) || 0,
                wins: Number(a.wins) || 0,
                losses: Number(a.losses) || 0
            };
        });
        return { generation: Number(eloState.generation) || 0, agents: agents };
    }

    function windowDeltas(prevSnap, curSnap) {
        var matches = {}, wins = {}, winRate = {};
        ALL_AGENTS.forEach(function (key) {
            var m = Math.max(0, curSnap.agents[key].matches - prevSnap.agents[key].matches);
            var w = Math.max(0, curSnap.agents[key].wins - prevSnap.agents[key].wins);
            matches[key] = m;
            wins[key] = w;
            winRate[key] = m > 0 ? round3(w / m) : null;
        });
        return { matches: matches, wins: wins, winRate: winRate };
    }

    // ── Service ─────────────────────────────────────────────────────────
    function EvolutionService(opts) {
        opts = opts || {};
        this.seed = typeof opts.seed === 'number' ? opts.seed : 20261201;
        // Lab store is read-only input: its gate summary is stamped onto
        // every generation event so the "no edge" fact travels with the
        // evolution record. The store never writes and is never written to.
        this.labStore = opts.labStore || null;
    }

    EvolutionService.prototype.labGateSnapshot = function () {
        try {
            if (this.labStore && typeof this.labStore.getSummary === 'function') {
                var s = this.labStore.getSummary();
                return s && s.totals ? { gatedTests: s.totals.gatedTests, passes: s.totals.passes } : { gatedTests: 0, passes: 0 };
            }
        } catch (e) { /* lab store unavailable: snapshot zeros, never fatal */ }
        return { gatedTests: 0, passes: 0 };
    };

    // Parent selection for a replacement: the leader's version, unless
    // that lineage was retired for underperformance, in which case the
    // second-ranked voter's version parents instead. A retired lineage is
    // never re-spawned.
    EvolutionService.prototype.selectParent = function (rankedVoters, state) {
        var retired = state.retiredLineages || [];
        for (var i = 0; i < rankedVoters.length; i++) {
            var v = state.versions[rankedVoters[i].key];
            if (v && retired.indexOf(v.id) === -1) return v;
        }
        return state.versions[rankedVoters[0].key];
    };

    // Process one observed ELO sync. Pure w.r.t. its inputs: takes the
    // normalised ELO state and the prior evolution state (or null), returns
    // { state, events, summary }. The caller persists state. The service
    // NEVER increments a generation itself — it only processes crossings
    // where eloState.generation exceeds lastProcessedGeneration.
    EvolutionService.prototype.processEloSync = function (eloState, priorState, address) {
        var self = this;
        var state = priorState ? clone(priorState) : createInitialState(address);
        var cur = snapshotOf(eloState || {});
        var events = [];
        var gen = cur.generation;

        // Backwards generation (client reset or stale sync): ignore, never rewind.
        if (gen < state.lastProcessedGeneration) {
            return { state: state, events: events, summary: { processed: 0, note: 'generation went backwards; ignored, never rewound' } };
        }

        // First sight with no snapshot: establish the baseline. No
        // selection runs — there is no window to judge — and no history is
        // invented. The crossing is recorded as a note, not an event.
        if (!state.lastSnapshot) {
            state.lastSnapshot = cur;
            state.lastProcessedGeneration = gen;
            state.baselineNote = gen > 0
                ? 'Baseline established at generation ' + gen + ': no prior snapshot, so no selection ran for generations 1-' + gen + '. No history invented.'
                : 'Baseline established at generation 0.';
            state.updatedAt = new Date().toISOString();
            return { state: state, events: events, summary: { processed: 0, note: state.baselineNote } };
        }

        // No crossing: nothing to do (still refresh the snapshot so the
        // next window measures from the latest state).
        if (gen <= state.lastProcessedGeneration) {
            state.lastSnapshot = cur;
            state.updatedAt = new Date().toISOString();
            return { state: state, events: events, summary: { processed: 0, note: 'no generation crossed' } };
        }

        var crossed = [];
        for (var g = state.lastProcessedGeneration + 1; g <= gen; g++) crossed.push(g);
        var deltas = windowDeltas(state.lastSnapshot, cur);
        var labGate = self.labGateSnapshot();

        // If several generations crossed in one sync (offline trades),
        // only the latest gets a full evaluation; earlier ones are
        // recorded as coalesced — same window, no separate data.
        crossed.forEach(function (generation, idx) {
            var isLatest = idx === crossed.length - 1;
            var rng = mulberry32((self.seed ^ hashSeed((state.address || 'addr') + ':' + generation)) >>> 0);
            var ev = self.processGeneration(state, cur, deltas, generation, rng, labGate, isLatest);
            if (ev) events.push(ev);
        });

        state.lastSnapshot = cur;
        state.lastProcessedGeneration = gen;
        state.updatedAt = new Date().toISOString();
        state.events = (state.events || []).concat(events).slice(-MAX_EVENTS);

        var last = events[events.length - 1] || null;
        return {
            state: state,
            events: events,
            summary: {
                processed: events.length,
                generations: crossed,
                lastEvent: last ? { generation: last.generation, leader: last.leader, significance: last.separation.label } : null,
                genomes: self.genomesForClient(state),
                applied: events.length > 0
            }
        };
    };

    // One generation's evaluation. Mutates `state` (versions, retired,
    // retiredLineages) and returns the event record.
    EvolutionService.prototype.processGeneration = function (state, curSnap, deltas, generation, rng, labGate, isLatest) {
        var ratings = {};
        ALL_AGENTS.forEach(function (k) { ratings[k] = curSnap.agents[k].rating; });
        var windowPerAgent = 0;
        VOTERS.forEach(function (k) { windowPerAgent = Math.max(windowPerAgent, deltas.matches[k] || 0); });
        var separation = assessSeparation(ratings, windowPerAgent);

        var rankedVoters = VOTERS.map(function (k) { return { key: k, rating: ratings[k] }; })
            .sort(function (a, b) { return b.rating - a.rating; });
        var leaderKey = rankedVoters[0].key;
        var bottomKey = rankedVoters[rankedVoters.length - 1].key;

        var event = {
            generation: generation,
            timestamp: new Date().toISOString(),
            leader: leaderKey,
            second: separation.second,
            bottom: bottomKey,
            ratings: clone(ratings),
            window: clone(deltas),
            separation: separation,
            selection: null,
            pips: [],
            retirements: [],
            labGate: labGate,
            coalesced: !isLatest,
            notes: []
        };
        if (!isLatest) {
            event.notes.push('Coalesced: several generations crossed in one sync; this event shares the window of generation ' + generation + ' and was not separately evaluated.');
        }

        // Order matters, and it is PIPs first, selection second.
        //
        // A PIP is the improvement path: an agent that opens one is
        // protected from selection while the plan runs, so the plan gets
        // its two-generation chance. Selection then acts on the worst
        // voter WITHOUT an open PIP. If selection ran first, the worst
        // agent would be replaced every generation before a PIP could ever
        // open on it, and the PIP/retirement path would be unreachable.
        // The risk agent is never judged at all: it is the safety veto.

        // ── 1. PIP review / opening, and retirement ──
        // Every voter with >= 5 window matches is judged on its windowed
        // win rate. Review open PIPs first (recovery / still failing /
        // retirement), then open new PIPs for failing agents that have
        // none. A retirement here already spawns its replacement, so the
        // agent is done for this generation.
        var self = this;
        var retiredThisGeneration = {};
        // A version that recovers this generation is protected from
        // selection this generation: recovery just demonstrated the
        // restored genome can win, and replacing it in the same breath
        // would make the recovery meaningless.
        var recoveredThisGeneration = {};
        VOTERS.forEach(function (key) {
            var version = state.versions[key];
            if (!version) return;
            var wr = deltas.winRate[key];
            var m = deltas.matches[key] || 0;
            if (m < PIP_WINDOW_MIN_MATCHES || wr === null || wr === undefined) return;

            if (version.pip) {
                var pip = version.pip;
                if (wr >= PIP_RECOVERY_WR) {
                    // Recovered: restore the pre-PIP genome, close the plan.
                    version.genome = clone(pip.prePipGenome);
                    version.status = 'ACTIVE';
                    event.pips.push({ agent: key, action: 'recovered', generation: generation, windowWr: wr, windowMatches: m, trigger: pip.trigger, restoredGenome: clone(pip.prePipGenome) });
                    version.pip = null;
                    recoveredThisGeneration[key] = true;
                } else if (wr < PIP_TRIGGER_WR) {
                    pip.consecutiveFailures += 1;
                    pip.lastReviewGeneration = generation;
                    if (pip.consecutiveFailures >= PIP_MAX_FAILURES) {
                        // Retire: archive the version, spawn a fresh one
                        // from the selected parent with heavier mutation.
                        var retiredVersion = clone(version);
                        retiredVersion.status = 'RETIRED';
                        retiredVersion.retiredAt = new Date().toISOString();
                        retiredVersion.retiredReason = 'PIP failed ' + pip.consecutiveFailures + ' consecutive generation reviews (windowed WR ' + (wr * 100).toFixed(1) + '% < ' + (PIP_TRIGGER_WR * 100) + '%)';
                        state.retired.push(retiredVersion);
                        if (state.retired.length > MAX_RETIRED) state.retired = state.retired.slice(-MAX_RETIRED);
                        state.retiredLineages.push(retiredVersion.id);
                        var rParent = self.selectParent(rankedVoters, state);
                        var rCross = crossoverGenomes(rParent.genome, retiredVersion.genome, rng, RETIREMENT_MUTATION_SCALE);
                        var replacement = newVersion(key, retiredVersion.version + 1, rCross.genome, rParent, generation, 'retirement-replacement', rCross.deltas, curSnap.agents[key].matches);
                        state.versions[key] = replacement;
                        retiredThisGeneration[key] = true;
                        event.retirements.push({ agent: key, versionId: retiredVersion.id, reason: retiredVersion.retiredReason, replacementId: replacement.id, parentVersionId: rParent.id });
                        event.pips.push({ agent: key, action: 'retired', generation: generation, windowWr: wr, windowMatches: m, consecutiveFailures: pip.consecutiveFailures });
                    } else {
                        event.pips.push({ agent: key, action: 'still-failing', generation: generation, windowWr: wr, windowMatches: m, consecutiveFailures: pip.consecutiveFailures });
                    }
                } else {
                    // Between trigger and recovery: holding. No change.
                    event.pips.push({ agent: key, action: 'holding', generation: generation, windowWr: wr, windowMatches: m, consecutiveFailures: pip.consecutiveFailures });
                }
            } else if (wr < PIP_TRIGGER_WR) {
                // Open a new PIP: cap the weight, move the conviction
                // floor halfway toward the leader's, bump the learn rate.
                // Every change is recorded with from/to.
                var leaderGenome = state.versions[leaderKey].genome;
                var prePip = clone(version.genome);
                var changes = [];
                var capped = Math.min(version.genome.weight, PIP_WEIGHT_CAP);
                if (capped !== version.genome.weight) {
                    changes.push({ gene: 'weight', from: version.genome.weight, to: capped });
                    version.genome.weight = capped;
                }
                var floorTarget = leaderGenome.convictionFloor;
                var floorNext = round3(clamp(version.genome.convictionFloor + (floorTarget - version.genome.convictionFloor) / 2, GENES.convictionFloor.min, GENES.convictionFloor.max));
                if (floorNext !== version.genome.convictionFloor) {
                    changes.push({ gene: 'convictionFloor', from: version.genome.convictionFloor, to: floorNext });
                    version.genome.convictionFloor = floorNext;
                }
                var lrNext = round3(clamp(version.genome.learnRate + PIP_LEARN_BUMP, GENES.learnRate.min, GENES.learnRate.max));
                if (lrNext !== version.genome.learnRate) {
                    changes.push({ gene: 'learnRate', from: version.genome.learnRate, to: lrNext });
                    version.genome.learnRate = lrNext;
                }
                version.status = 'ON_PIP';
                version.pip = {
                    openedGeneration: generation,
                    lastReviewGeneration: generation,
                    consecutiveFailures: 0,
                    trigger: { windowWr: wr, windowMatches: m, threshold: PIP_TRIGGER_WR, minMatches: PIP_WINDOW_MIN_MATCHES },
                    changes: changes,
                    prePipGenome: prePip
                };
                event.pips.push({ agent: key, action: 'opened', generation: generation, windowWr: wr, windowMatches: m, trigger: version.pip.trigger, changes: changes });
            }
        });

        // ── 2. Generational selection (latest crossing only) ──
        // The worst voter WITHOUT an open PIP (and not just retired by one)
        // is replaced by crossover of the selected parent's and the
        // bottom's genomes, plus bounded mutation. The superseded version
        // is archived, never deleted. On a 'noise' separation the record
        // says so — the replacement still runs (a generation must DO
        // something) but it is labelled noise, and crossover blends
        // halfway toward the parent rather than cloning it.
        if (isLatest) {
            var eligible = rankedVoters.filter(function (rv) {
                var v = state.versions[rv.key];
                return v && !v.pip && !retiredThisGeneration[rv.key] && !recoveredThisGeneration[rv.key];
            });
            if (eligible.length === 0) {
                event.notes.push('No selection this generation: every voter is on a PIP or was just retired by one.');
            } else {
                var selBottom = eligible[eligible.length - 1].key;
                var parent = this.selectParent(rankedVoters, state);
                var bottomVersion = state.versions[selBottom];
                var cross = crossoverGenomes(parent.genome, bottomVersion.genome, rng, 1);
                var replacementVersion = newVersion(
                    selBottom,
                    bottomVersion.version + 1,
                    cross.genome,
                    parent,
                    generation,
                    'crossover',
                    cross.deltas,
                    curSnap.agents[selBottom].matches
                );
                // The superseded version is archived. It cannot have an
                // open PIP (selection only picks agents without one).
                var archived = clone(bottomVersion);
                archived.status = 'RETIRED';
                archived.retiredAt = new Date().toISOString();
                archived.retiredReason = 'superseded at generation ' + generation + ' by ' + replacementVersion.id;
                state.retired.push(archived);
                if (state.retired.length > MAX_RETIRED) state.retired = state.retired.slice(-MAX_RETIRED);
                state.versions[selBottom] = replacementVersion;
                event.selection = {
                    replacedAgent: selBottom,
                    oldVersionId: archived.id,
                    newVersionId: replacementVersion.id,
                    parentVersionId: parent.id,
                    parentAgent: parent.agent,
                    mutation: cross.deltas,
                    significance: separation.label
                };
                if (separation.label === 'noise') {
                    event.notes.push('Selection on noise: leader lead of ' + separation.gap + ' is inside the ' + separation.noiseBand + '-point random-walk band. No evidence the leader is better.');
                }
            }
        }

        return event;
    };

    // Genomes for the client to apply (voters only; risk is inert).
    EvolutionService.prototype.genomesForClient = function (state) {
        var out = {};
        VOTERS.forEach(function (key) {
            var v = state.versions && state.versions[key];
            if (v) out[key] = clone(v.genome);
        });
        return out;
    };

    // Trace a version's ancestry back to its initial version.
    EvolutionService.prototype.ancestryOf = function (state, agent) {
        var chain = [];
        var byId = {};
        (state.retired || []).forEach(function (v) { byId[v.id] = v; });
        Object.keys(state.versions || {}).forEach(function (k) { byId[state.versions[k].id] = state.versions[k]; });
        var cur = state.versions && state.versions[agent];
        var guard = 0;
        while (cur && guard < 1000) {
            chain.push({ id: cur.id, agent: cur.agent, generationCreated: cur.generationCreated, source: cur.source, status: cur.status });
            if (!cur.parentId || !byId[cur.parentId]) break;
            cur = byId[cur.parentId];
            guard++;
        }
        return chain;
    };

    return {
        EvolutionService: EvolutionService,
        VOTERS: VOTERS,
        ALL_AGENTS: ALL_AGENTS,
        POPULATION_SIZE: POPULATION_SIZE,
        GENERATION_MATCHES: GENERATION_MATCHES,
        PIP_TRIGGER_WR: PIP_TRIGGER_WR,
        PIP_RECOVERY_WR: PIP_RECOVERY_WR,
        PIP_MAX_FAILURES: PIP_MAX_FAILURES,
        PIP_WEIGHT_CAP: PIP_WEIGHT_CAP,
        GENES: GENES,
        MUTATION_SIGMA: MUTATION_SIGMA,
        mulberry32: mulberry32,
        hashSeed: hashSeed,
        createGenome: createGenome,
        validateGenome: validateGenome,
        mutateGenome: mutateGenome,
        crossoverGenomes: crossoverGenomes,
        assessSeparation: assessSeparation,
        createInitialState: createInitialState,
        snapshotOf: snapshotOf,
        versionId: versionId
    };
});
