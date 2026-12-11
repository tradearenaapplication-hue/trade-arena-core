/**
 * LabResultsStore — promotes the per-round lab scripts + Markdown docs
 * into a service with a machine-readable results store (audit §8.6 third
 * bullet). The lab scripts (regime-strategy-lab.js, scripts/validate-
 * round*.js) and their ROUND*_RESULTS.md docs stay exactly as they are
 * and keep working; this store only READS them and indexes what they
 * already concluded, so a continuously researching system — the evolution
 * loop — has a read path instead of a human re-reading Markdown.
 *
 * WHAT IT INDEXES
 * Every ROUND*_RESULTS.md under the repo root and scripts/: the round
 * number (from the filename), the title (first `# Round N — …` heading),
 * the verdict ("NO VARIANT PASSED THE GATE" / "GATE FAIL" -> fail,
 * otherwise a "PASSED THE GATE" line -> pass), and the latest cumulative
 * count stated in the file ("… N gated tests, M passes"). Rounds are
 * cumulative, so the totals are the highest cumulative count stated
 * anywhere (the latest round's file does not always restate it).
 *
 * The ROUND files alone undercount the lab: round 17 states no cumulative
 * count (the max stalls at 108), and the quant-lab gate tests R116–R118
 * live outside the repo tree, in the sibling quant-lab directory, where
 * each RESULTS_R*.md states "Cumulative count: **N tests, M passes.**".
 * The store therefore ALSO reads two further real sources, both optional
 * and both skipped silently when absent:
 *   - the blocklist registry (strategies/failed-strategies.json, in-repo):
 *     its totals.labFailures / totals.labPasses (115 / 0);
 *   - the sibling quant-lab directory (../quant-lab, when it exists):
 *     the highest "Cumulative count: **N tests, M passes.**" across its
 *     RESULTS_R*.md files (118 / 0 as of R118).
 * Totals are the max across all sources. A source going missing can only
 * undercount, never invent a pass: passes is likewise the max, so a pass
 * recorded anywhere surfaces. An absent record is not evidence of a pass.
 *
 * WHAT THE EVOLUTION LOOP READS FROM IT
 * The gate summary ({ gatedTests, passes }) is stamped onto every
 * generation event the EvolutionService records, so the "no edge" fact
 * travels with the evolution record and shows in the UI next to any
 * selection. The failed-family list is the blocklist a future signal
 * family must be checked against before it can be proposed as a new
 * strategy — today every indexed family has failed, which is itself the
 * finding. The store never writes to a lab file and never re-scores a
 * round: the verdicts are the lab's own words.
 *
 * If no result files are found (or the store runs somewhere without the
 * repo tree), the summary is empty, not an error — an absent record is
 * not evidence of a pass.
 *
 * Server-side only (reads the filesystem). The UMD wrapper keeps the
 * file loadable anywhere without crashing; scanning simply returns an
 * empty summary where fs is unavailable.
 */

(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.LabResultsStore = factory();
    }
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var fs = null;
    var path = null;
    try {
        if (typeof require === 'function') {
            fs = require('fs');
            path = require('path');
        }
    } catch (e) { /* no fs: scanning returns an empty summary */ }

    var ROUND_FILE = /^ROUND(\d+).*_RESULTS\.md$/i;
    var CUMULATIVE = /(\d+)\s+gated tests,\s*(\d+)\s+pass(?:es)?/gi;
    // Quant-lab result files state the running total as
    // "Cumulative count: **N tests, M passes.**" (no "gated" word).
    var QUANTLAB_FILE = /^RESULTS_R\d+\.md$/i;
    var QUANTLAB_CUMULATIVE = /Cumulative count:\s*\*?\*?(\d+)\s+tests?,\s*(\d+)\s+pass(?:es)?/gi;
    var FAIL_PHRASE = /NO VARIANT PASSED THE GATE|GATE FAILS?/i;
    var PASS_PHRASE = /PASSED THE GATE/i;
    var TITLE_LINE = /^#\s*Round\s+(\d+)\s*[—–-]\s*(.+?)\s*$/im;

    function parseRoundFile(filePath, fileName) {
        var m = ROUND_FILE.exec(fileName);
        if (!m) return null;
        var text = '';
        try {
            text = fs.readFileSync(filePath, 'utf8');
        } catch (e) {
            return null;
        }
        var titleMatch = TITLE_LINE.exec(text);
        var verdict = 'unknown';
        if (FAIL_PHRASE.test(text)) verdict = 'fail';
        else if (PASS_PHRASE.test(text)) verdict = 'pass';

        // Latest cumulative count stated in the file (rounds restate the
        // running total as they go; the last statement is the newest).
        var gatedTests = 0;
        var passes = 0;
        var cm;
        CUMULATIVE.lastIndex = 0;
        while ((cm = CUMULATIVE.exec(text)) !== null) {
            gatedTests = parseInt(cm[1], 10);
            passes = parseInt(cm[2], 10);
        }
        return {
            round: parseInt(m[1], 10),
            file: fileName,
            title: titleMatch ? titleMatch[2].trim() : ('Round ' + m[1]),
            verdict: verdict,
            gatedTests: gatedTests,
            passes: passes
        };
    }

    function LabResultsStore(opts) {
        opts = opts || {};
        this.rootDir = opts.rootDir || process.cwd();
        this._summary = null;
    }

    LabResultsStore.prototype.scan = function () {
        var rounds = [];
        if (!fs || !path) {
            this._summary = { scannedAt: new Date().toISOString(), files: 0, rounds: rounds, totals: { gatedTests: 0, passes: 0 }, failedFamilies: [], passedFamilies: [], registry: null, quantLab: null };
            return this._summary;
        }
        var dirs = [this.rootDir, path.join(this.rootDir, 'scripts')];
        var self = this;
        dirs.forEach(function (dir) {
            var names = [];
            try {
                names = fs.readdirSync(dir);
            } catch (e) { return; }
            names.forEach(function (name) {
                if (!ROUND_FILE.test(name)) return;
                var parsed = parseRoundFile(path.join(dir, name), name);
                if (parsed) rounds.push(parsed);
            });
        });
        // Deduplicate by round number BEFORE sorting (a round doc in both
        // root and scripts/ counts once — the root copy wins because the
        // root directory is scanned first).
        var seen = {};
        rounds = rounds.filter(function (r) {
            if (seen[r.round]) return false;
            seen[r.round] = true;
            return true;
        });
        rounds.sort(function (a, b) { return a.round - b.round; });

        // Totals: the highest cumulative count stated anywhere. Rounds
        // restate the running total, but the latest round's file does not
        // always restate it, so the max across files is the totals — not
        // the latest file's numbers (which may be 0/0 when unstated).
        var totals = { gatedTests: 0, passes: 0 };
        rounds.forEach(function (r) {
            if (r.gatedTests > totals.gatedTests) totals = { gatedTests: r.gatedTests, passes: r.passes };
        });

        // Extra sources (see header): the blocklist registry and the
        // sibling quant-lab directory. Both optional; a missing source
        // is skipped, never an error, and can only undercount.
        var registryTotals = null;
        try {
            var reg = JSON.parse(fs.readFileSync(path.join(self.rootDir, 'strategies', 'failed-strategies.json'), 'utf8'));
            if (reg && reg.totals && typeof reg.totals.labFailures === 'number') {
                registryTotals = {
                    gatedTests: reg.totals.labFailures,
                    passes: typeof reg.totals.labPasses === 'number' ? reg.totals.labPasses : 0
                };
            }
        } catch (e) { /* registry absent/unreadable: ROUND files are the floor */ }

        var quantLab = null;
        try {
            var qlDir = path.join(self.rootDir, '..', 'quant-lab');
            var qlNames = fs.readdirSync(qlDir);
            var qlGated = 0, qlPasses = 0, qlFiles = 0;
            qlNames.forEach(function (name) {
                if (!QUANTLAB_FILE.test(name)) return;
                var text = '';
                try { text = fs.readFileSync(path.join(qlDir, name), 'utf8'); } catch (e) { return; }
                qlFiles++;
                var qm;
                QUANTLAB_CUMULATIVE.lastIndex = 0;
                while ((qm = QUANTLAB_CUMULATIVE.exec(text)) !== null) {
                    var g = parseInt(qm[1], 10), p = parseInt(qm[2], 10);
                    if (g > qlGated) { qlGated = g; qlPasses = p; }
                    else if (g === qlGated && p > qlPasses) qlPasses = p;
                }
            });
            if (qlFiles > 0) quantLab = { files: qlFiles, gatedTests: qlGated, passes: qlPasses };
        } catch (e) { /* no sibling quant-lab: registry/ROUND files are the floor */ }

        [registryTotals, quantLab].forEach(function (c) {
            if (!c) return;
            if (c.gatedTests > totals.gatedTests) totals = { gatedTests: c.gatedTests, passes: c.passes };
            else if (c.gatedTests === totals.gatedTests && c.passes > totals.passes) totals.passes = c.passes;
        });

        var failedFamilies = rounds.filter(function (r) { return r.verdict === 'fail'; }).map(function (r) { return r.title; });
        var passedFamilies = rounds.filter(function (r) { return r.verdict === 'pass'; }).map(function (r) { return r.title; });

        this._summary = {
            scannedAt: new Date().toISOString(),
            files: rounds.length,
            rounds: rounds,
            totals: totals,
            failedFamilies: failedFamilies,
            passedFamilies: passedFamilies,
            registry: registryTotals,
            quantLab: quantLab
        };
        return this._summary;
    };

    LabResultsStore.prototype.getSummary = function () {
        if (!this._summary) return this.scan();
        return this._summary;
    };

    LabResultsStore.prototype.refresh = function () {
        this._summary = null;
        return this.scan();
    };

    return {
        LabResultsStore: LabResultsStore,
        parseRoundFile: parseRoundFile
    };
});
