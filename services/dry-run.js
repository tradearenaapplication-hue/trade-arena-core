'use strict';

/**
 * Shared fail-safe DRY_RUN check (Phase 7, 2026-11-30).
 *
 * The app is demo/paper-only unless DRY_RUN is EXPLICITLY set to 'false'.
 * An unset DRY_RUN must mean DRY_RUN everywhere — it used to mean DRY_RUN
 * in server.js (/api/version) and LIVE in services/OnchainExecutionEngine.js
 * (line ~862: `DRY_RUN === 'true' || !TRADING_PRIVATE_KEY`), so the same
 * flag meant opposite things in two places. Every module that branches on
 * DRY_RUN must require this helper instead of re-implementing the test.
 *
 * server.js used to define this inline; it now requires this module, and
 * the engine requires it too, so there is exactly one definition.
 */
function isDryRunMode() {
    return process.env.DRY_RUN !== 'false';
}

module.exports = { isDryRunMode };
