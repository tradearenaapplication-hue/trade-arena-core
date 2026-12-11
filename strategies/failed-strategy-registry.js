/**
 * Failed-Strategy Registry — Phase 4 blocklist
 * ============================================================================
 * Machine-readable enforcement for strategies/failed-strategies.json.
 *
 * A renamed reintroduction is caught by FINGERPRINT, not by exact name:
 * a strategy is matched on (a) known blocked ids/names, (b) its parameter
 * signature, or (c) the indicator/shape tokens present in its name,
 * description, parameter keys and code. Any ONE rule firing is a block.
 *
 * The matcher is deliberately conservative in one direction only: a
 * fingerprint rule fires only when ALL of its tokens are present, so a
 * strategy that merely shares one component (e.g. bare SMA crossover, or
 * bare RSI) does NOT match. The tested combination is what is blocked.
 *
 * Paper/demo only. This module never touches a wallet, the network, or
 * live execution; it only reads the local JSON file.
 */

const fs = require("fs");
const path = require("path");

const REGISTRY_PATH = path.join(__dirname, "failed-strategies.json");

let cached = null;

function loadRegistry() {
  if (cached) return cached;
  const raw = fs.readFileSync(REGISTRY_PATH, "utf8");
  cached = JSON.parse(raw);
  return cached;
}

/** Reload from disk (tests / registry edits). */
function reloadRegistry() {
  cached = null;
  return loadRegistry();
}

/**
 * Normalise text for token matching: lowercase, non-alphanumerics become
 * single spaces, padded with one space on each side so whole-word and
 * whole-phrase matching is a plain substring test.
 */
function normalise(text) {
  return (
    " " +
    String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim() +
    " "
  );
}

/** Whole-word / whole-phrase presence test on already-normalised text. */
function tokenPresent(normalisedText, token) {
  const t = normalise(token).trim();
  if (!t) return false;
  return normalisedText.includes(" " + t + " ");
}

/**
 * Build the feature text for a strategy module: name, description,
 * parameter keys, and the source of every exported function (so a rename
 * that keeps the logic still matches). `sourceText` is the file contents
 * when the strategy was loaded from disk — the strongest signal.
 */
function featureText(strategyModule, sourceText) {
  const parts = [];
  if (strategyModule && strategyModule.info) {
    parts.push(strategyModule.info.name || "");
    parts.push(strategyModule.info.description || "");
    if (strategyModule.info.parameters) {
      parts.push(Object.keys(strategyModule.info.parameters).join(" "));
    }
  }
  if (strategyModule) {
    for (const key of Object.keys(strategyModule)) {
      const value = strategyModule[key];
      if (typeof value === "function") {
        try {
          parts.push(value.toString());
        } catch (e) {
          // A function that refuses toString contributes nothing; ignore.
        }
      }
    }
  }
  if (sourceText) parts.push(sourceText);
  return normalise(parts.join(" "));
}

/** Parameter keys declared by a strategy module (info.parameters). */
function parameterKeys(strategyModule) {
  if (!strategyModule || !strategyModule.info || !strategyModule.info.parameters) {
    return [];
  }
  return Object.keys(strategyModule.info.parameters);
}

/**
 * Check one family against a strategy. Returns a reason string when the
 * family matches, or null. Rules, in order:
 *   1. known blocked id / name (exact, case-insensitive, separators ignored)
 *   2. parameter signature (every OR-group has at least one key present)
 *   3. token groups (at least one group fully present in the feature text)
 */
function matchFamily(family, strategyModule, strategyId, text) {
  const match = family.match || {};

  // 1. Known ids / names.
  const candidates = [];
  if (strategyId) candidates.push(strategyId);
  if (strategyModule && strategyModule.info && strategyModule.info.name) {
    candidates.push(strategyModule.info.name);
  }
  const wanted = (match.ids || []).map((id) => normalise(id).trim());
  for (const candidate of candidates) {
    if (wanted.includes(normalise(candidate).trim())) {
      return `known blocked id/name "${candidate}"`;
    }
  }

  // 2. Parameter signature.
  const groups = match.params || [];
  if (groups.length > 0) {
    const keys = parameterKeys(strategyModule);
    const allGroupsHit = groups.every((orGroup) =>
      orGroup.some((key) => keys.includes(key)),
    );
    if (allGroupsHit) {
      return (
        `parameter signature matches (${groups
          .map((g) => g.join("/"))
          .join(", ")})`
      );
    }
  }

  // 3. Indicator / shape token groups.
  for (const group of match.groups || []) {
    if (group.length > 0 && group.every((token) => tokenPresent(text, token))) {
      return `fingerprint tokens present (${group.join(" + ")})`;
    }
  }

  return null;
}

/**
 * Check a strategy module against the whole blocklist.
 * @param {Object} strategyModule - the required strategy module (info + execute)
 * @param {string} [strategyId] - id under which it would be loaded
 * @param {string} [sourceText] - file contents when loaded from disk
 * @returns {Object|null} { familyId, familyName, reason } when blocked, else null
 */
function checkStrategy(strategyModule, strategyId, sourceText) {
  if (!strategyModule || typeof strategyModule !== "object") return null;
  const registry = loadRegistry();
  const text = featureText(strategyModule, sourceText);
  for (const family of registry.families) {
    const reason = matchFamily(family, strategyModule, strategyId, text);
    if (reason) {
      return { familyId: family.id, familyName: family.name, reason };
    }
  }
  return null;
}

/** Exact-id check (used by the execute-time backstop and by tests). */
function isBlockedId(strategyId) {
  if (!strategyId) return false;
  const registry = loadRegistry();
  const wanted = normalise(strategyId).trim();
  for (const family of registry.families) {
    for (const id of family.match.ids || []) {
      if (normalise(id).trim() === wanted) return true;
    }
  }
  return false;
}

function getFamilies() {
  return loadRegistry().families;
}

function getLabFailures() {
  return loadRegistry().labFailures;
}

function getProvenance(strategyId) {
  const registry = loadRegistry();
  return (registry.provenance && registry.provenance[strategyId]) || null;
}

function getNonLoaderCode() {
  return loadRegistry().nonLoaderCode || [];
}

module.exports = {
  REGISTRY_PATH,
  loadRegistry,
  reloadRegistry,
  normalise,
  tokenPresent,
  featureText,
  parameterKeys,
  matchFamily,
  checkStrategy,
  isBlockedId,
  getFamilies,
  getLabFailures,
  getProvenance,
  getNonLoaderCode,
};
