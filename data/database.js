const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DB_FILE = path.join(__dirname, 'trade_arena.json');

class FileDatabase {
  constructor() {
    this.dbFile = DB_FILE;
    this.data = {
      users: {},
      sessions: {},
      tradeLogs: [],
      userState: {},
      taskClaims: {},
      elo: {},
      evolution: {},
      safety: {},
      bots: {}
};
    this.init();
  }

  init() {
    try {
      if (fs.existsSync(this.dbFile)) {
        const fileContent = fs.readFileSync(this.dbFile, 'utf8');
        if (fileContent.trim()) {
          this.data = JSON.parse(fileContent);
          // Ensure all required fields exist (for backward compatibility)
          if (!this.data.userState) this.data.userState = {};
          if (!this.data.tradeLogs) this.data.tradeLogs = [];
          if (!this.data.users) this.data.users = {};
          if (!this.data.sessions) this.data.sessions = {};
          if (!this.data.taskClaims) this.data.taskClaims = {};
          if (!this.data.elo) this.data.elo = {};
          if (!this.data.evolution) this.data.evolution = {};
          if (!this.data.safety) this.data.safety = {};
          if (!this.data.bots) this.data.bots = {};
        }
      } else {
        this.save();
      }
    } catch (err) {
      console.warn('Database initialization warning:', err.message);
      this.data = {
        users: {},
        sessions: {},
        tradeLogs: [],
        userState: {},
      taskClaims: {},
      elo: {},
      evolution: {},
      safety: {},
      bots: {}
};
    }
  }

  // Debounced async save. Mutations call save() constantly (every trade
  // open/close, ELO and balance update); writing the whole database
  // synchronously on each one blocked the event loop and hung the app
  // under load. Now save() just marks dirty and coalesces writes: at
  // most one flush per SAVE_DEBOUNCE_MS, written async via tmp+rename
  // so a crash mid-write can't corrupt the database. flushSync() is
  // for graceful shutdown, where losing the last debounce window of
  // state would matter.
  save() {
    this._dirty = true;
    if (this._saveTimer || this._flushing) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._flush();
    }, FileDatabase.SAVE_DEBOUNCE_MS);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  _flush() {
    if (!this._dirty || this._flushing) return;
    this._dirty = false;
    this._flushing = true;
    let payload;
    try {
      payload = JSON.stringify(this.data, null, 2);
    } catch (err) {
      this._flushing = false;
      console.error('Failed to serialise database:', err.message);
      return;
    }
    const tmp = this.dbFile + '.tmp';
    fs.writeFile(tmp, payload, 'utf8', (writeErr) => {
      if (writeErr) {
        this._flushing = false;
        console.error('Failed to write database file:', writeErr.message);
        return;
      }
      fs.rename(tmp, this.dbFile, (renameErr) => {
        this._flushing = false;
        if (renameErr) {
          console.error('Failed to replace database file:', renameErr.message);
          return;
        }
        // Mutations that landed during the write need another flush.
        if (this._dirty) this.save();
      });
    });
  }

  flushSync() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (!this._dirty && !this._flushing) return;
    this._dirty = false;
    try {
      const tmp = this.dbFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.dbFile);
    } catch (err) {
      console.error('Failed to write database file:', err.message);
    }
  }

  upsertUser(address, provider, name, holdings, sessionData) {
    if (!address || typeof address !== 'string') return null;
    const cleanAddr = address.toLowerCase();
    const existing = this.data.users[cleanAddr] || {};

    const updatedUser = {
      ...existing,
      address: cleanAddr,
      provider: typeof provider === 'string' ? provider : (existing.provider || 'unknown'),
      name: typeof name === 'string' ? name : (existing.name || cleanAddr),
      holdings: Array.isArray(holdings) ? holdings : (existing.holdings || []),
      lastLogin: new Date().toISOString(),
      sessionData: (sessionData && typeof sessionData === 'object') ? sessionData : (existing.sessionData || {})
    };

    this.data.users[cleanAddr] = updatedUser;
    this.save();
    return updatedUser;
  }

  getUser(address) {
    if (!address || typeof address !== 'string') return null;
    return this.data.users[address.toLowerCase()] || null;
  }

  // ===== Bot registry (preconditions, 2026-11-30) =====
  //
  // Bots used to live in a second user store, root users.json, read via
  // user_persistence.js. That file is retired: the bot registry is now the
  // `bots` collection in trade_arena.json, keyed by lowercase owner
  // address, each entry { id, bots: [...], trades: [] }. The
  // AutonomousWorker and the /api/bot/* + /api/wallet/tokens endpoints
  // read/write it through these methods. getAllBots() returns the live
  // collection object (the same load-mutate-save pattern
  // user_persistence.js had); call saveAllBots() after mutating it.
  getAllBots() {
    if (!this.data.bots) this.data.bots = {};
    return this.data.bots;
  }

  saveAllBots() {
    this.save();
  }

  createSession(address, initialBalance = 0) {
    if (!address || typeof address !== 'string') return null;
    const cleanAddr = address.toLowerCase();
    const sessionId = 'session_' + Date.now() + '_' + crypto.randomBytes(8).toString('hex');

    const session = {
      id: sessionId,
      address: cleanAddr,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      balance: typeof initialBalance === 'number' && !isNaN(initialBalance) ? initialBalance : 0,
      status: 'ACTIVE'
    };

    this.data.sessions[sessionId] = session;
    this.save();
    return session;
  }

  getSession(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') return null;
    return this.data.sessions[sessionId] || null;
  }

  addTradeLog(tradeData) {
    if (!tradeData || typeof tradeData !== 'object') return null;
    const { address, agentId, botName, action, symbol, amount, pnl, details } = tradeData;
    if (!address || typeof address !== 'string') return null;

    const tradeLog = {
      id: 'trade_' + Date.now() + '_' + crypto.randomBytes(8).toString('hex'),
      address: address.toLowerCase(),
      agentId: typeof agentId === 'string' ? agentId : 'agent-default',
      botName: typeof botName === 'string' ? botName : 'Trade Bot',
      action: typeof action === 'string' ? action : 'TRADE',
      symbol: typeof symbol === 'string' ? symbol : 'ETH/USD',
      amount: typeof amount === 'number' && !isNaN(amount) ? amount : 0,
      pnl: typeof pnl === 'number' && !isNaN(pnl) ? pnl : 0,
      details: (details && typeof details === 'object') ? details : {},
      timestamp: new Date().toISOString()
    };

    this.data.tradeLogs.push(tradeLog);
    this.save();
    return tradeLog;
  }

  /**
   * Insert a trade, or update the existing record for the same position.
   *
   * A trade has two moments worth recording - when it opens and when it closes
   * - and they must be ONE record, not two. Writing a second row on close would
   * double both the trade count and the traded volume, which corrupts the
   * accounting ledger and the task eligibility checks that count trades.
   * Keying on positionId makes the close an update of the row the open created.
   *
   * openedAt is preserved across the update: it is the real age of the trade
   * and feeds the short/long-term CGT split, so a close must not reset it to
   * the moment of closing.
   */
  upsertTradeLog(tradeData) {
    if (!tradeData || typeof tradeData !== 'object') return null;
    const { address, positionId, details } = tradeData;
    if (!address || typeof address !== 'string') return null;
    if (!positionId) return this.addTradeLog(tradeData);

    const cleanAddr = address.toLowerCase();
    const existing = this.data.tradeLogs.find(
      (t) => t && t.positionId === positionId && t.address === cleanAddr
    );

    if (!existing) {
      const created = this.addTradeLog(tradeData);
      if (created) {
        created.positionId = positionId;
        created.status = (details && details.status) || 'OPEN';
        created.openedAt = (details && details.openedAt) || created.timestamp;
        this.save();
      }
      return created;
    }

    // Merge rather than replace: a close knows the exit and has no reason to
    // restate the entry, and replacing would blank the fields the open filled in.
    existing.agentId = tradeData.agentId || existing.agentId;
    existing.botName = tradeData.botName || existing.botName;
    existing.action = tradeData.action || existing.action;
    existing.symbol = tradeData.symbol || existing.symbol;
    if (typeof tradeData.amount === 'number' && !isNaN(tradeData.amount)) existing.amount = tradeData.amount;
    if (typeof tradeData.pnl === 'number' && !isNaN(tradeData.pnl)) existing.pnl = tradeData.pnl;
    existing.details = {
      ...(existing.details || {}),
      ...(details && typeof details === 'object' ? details : {})
    };
    existing.status = (details && details.status) || existing.status || 'OPEN';
    existing.openedAt = existing.openedAt || (details && details.openedAt) || existing.timestamp;
    existing.closedAt = (details && details.closedAt) || existing.closedAt || null;
    existing.updatedAt = new Date().toISOString();

    this.save();
    return existing;
  }

  // Clear stale orphaned OPEN paper rows: positions/timers are
  // in-memory, so a reload/redeploy strands persisted OPEN rows with
  // no live position/reserved stake. Paper only — on-chain rows and
  // caller-supplied live position ids are never touched. Rows are
  // marked ORPHANED (not deleted) so history stays auditable.
  reconcileOrphanedOpenLogs(address, livePositionIds) {
    if (!address || typeof address !== 'string') return { cleared: 0, skippedOnchain: 0 };
    const cleanAddr = address.toLowerCase();
    const live = new Set((Array.isArray(livePositionIds) ? livePositionIds : []).map(String));
    let cleared = 0, skippedOnchain = 0;
    for (const log of this.data.tradeLogs) {
      if (!log || log.address !== cleanAddr) continue;
      const status = String(log.status || (log.details && log.details.status) || '').toUpperCase();
      if (status !== 'OPEN') continue;
      if (live.has(String(log.positionId || log.id))) continue;
      if (log.details && log.details.onchain) { skippedOnchain++; continue; }
      log.status = 'ORPHANED';
      log.details = { ...(log.details || {}), status: 'ORPHANED',
        orphanedAt: new Date().toISOString(),
        orphanReason: 'session ended before close; no live position/reserved stake' };
      log.closedAt = log.closedAt || new Date().toISOString();
      cleared++;
    }
    if (cleared) this.save();
    return { cleared, skippedOnchain };
  }

  getTradeLogs(address, limit = 100) {
    if (!address || typeof address !== 'string') return [];
    const cleanAddr = address.toLowerCase();
    const safeLimit = typeof limit === 'number' && limit > 0 ? limit : 100;
    return this.data.tradeLogs
      .filter(log => log && log.address === cleanAddr)
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
      .slice(0, safeLimit);
  }

  saveUserState(address, state) {
    if (!address || typeof address !== 'string') return null;
    const cleanAddr = address.toLowerCase();
    this.data.userState[cleanAddr] = {
      address: cleanAddr,
      state: (state && typeof state === 'object') ? state : {},
      updatedAt: new Date().toISOString()
    };
    this.save();
    return this.data.userState[cleanAddr];
  }

  getUserState(address) {
    if (!address || typeof address !== 'string') return null;
    const cleanAddr = address.toLowerCase();
    return this.data.userState[cleanAddr] || null;
  }

  // ===== ELO tournament state (server-side, per address) =====
  //
  // The browser engine used to keep ELO in localStorage only, so every
  // device ran a separate tournament and a cleared browser reset it. These
  // methods persist the FULL ELO state (ratings, matches, wins/losses,
  // generation, history) in trade_arena.json, keyed by lowercase address,
  // so the tournament survives reloads, restarts and device switches.
  // NOTE: same per-address pattern as userState — no auth. Anyone who knows
  // an address can read or overwrite that address's ELO. See ROUND-ELO-BUILD.md.

  saveEloState(address, eloState) {
    if (!address || typeof address !== 'string') return null;
    if (!eloState || typeof eloState !== 'object') return null;
    const cleanAddr = address.toLowerCase();
    if (!this.data.elo) this.data.elo = {};
    this.data.elo[cleanAddr] = {
      address: cleanAddr,
      elo: eloState,
      updatedAt: new Date().toISOString()
    };
    this.save();
    return this.data.elo[cleanAddr];
  }

  getEloState(address) {
    if (!address || typeof address !== 'string') return null;
    if (!this.data.elo) return null;
    return this.data.elo[address.toLowerCase()] || null;
  }

  getAllEloStates() {
    if (!this.data.elo) return [];
    return Object.values(this.data.elo);
  }

  // ===== Evolution state (audit §8.6, Phase 6 evolution half) =====
  //
  // Per-address evolution state: strategy versions + genomes, ancestry,
  // generation events, open PIPs, retired versions. Same per-address
  // pattern as ELO. This is the evolution loop's store: the
  // EvolutionService is pure and returns a new state; these methods are
  // the only persistence. Retired versions are archived here and never
  // deleted by any method in this file.
  saveEvolutionState(address, evoState) {
    if (!address || typeof address !== 'string') return null;
    if (!evoState || typeof evoState !== 'object') return null;
    const cleanAddr = address.toLowerCase();
    if (!this.data.evolution) this.data.evolution = {};
    this.data.evolution[cleanAddr] = {
      address: cleanAddr,
      evolution: evoState,
      updatedAt: new Date().toISOString()
    };
    this.save();
    return this.data.evolution[cleanAddr];
  }

  getEvolutionState(address) {
    if (!address || typeof address !== 'string') return null;
    if (!this.data.evolution) return null;
    return this.data.evolution[address.toLowerCase()] || null;
  }

  // ===== Safety Controls state (UI fixes, 2026-12-01) =====
  //
  // Per-address Safety Controls state: daily loss limit (+ pending
  // increase with its 24h effective time), daily-loss hit timestamps,
  // cooling-off lockout (until / reason / escalated flag). Same
  // per-address pattern as ELO/evolution: persisted in trade_arena.json
  // under the `safety` collection, keyed by lowercase address, so a
  // take-a-break or self-exclusion survives reloads, restarts and device
  // switches. The client Safety Controls panel reads/writes this through
  // the session-authenticated /api/user/safety/:address endpoints; the
  // swap path consults it too (see handleSwapRequest). The old global,
  // in-memory serverSafetyState (admin-only endpoint) is untouched.
  saveSafetyState(address, safetyState) {
    if (!address || typeof address !== 'string') return null;
    if (!safetyState || typeof safetyState !== 'object') return null;
    const cleanAddr = address.toLowerCase();
    if (!this.data.safety) this.data.safety = {};
    this.data.safety[cleanAddr] = {
      address: cleanAddr,
      safety: safetyState,
      updatedAt: new Date().toISOString()
    };
    this.save();
    return this.data.safety[cleanAddr];
  }

  getSafetyState(address) {
    if (!address || typeof address !== 'string') return null;
    if (!this.data.safety) return null;
    return this.data.safety[address.toLowerCase()] || null;
  }

  // ===== Earn / task module =====
  //
  // Server-side and durable. The previous implementation kept task progress in
  // localStorage, which meant clearing a browser reset every claim and two
  // browsers disagreed about the same wallet. Rewards are recorded with an
  // explicit payout status so an unpaid reward can never be displayed as
  // money received.
  //
  // Keyed `${address}:${taskId}` so one record per wallet per task, which is
  // also what makes a repeat claim impossible rather than merely discouraged.

  getTaskRecord(address, taskId) {
    if (!address || !taskId) return null;
    return this.data.taskClaims[`${String(address).toLowerCase()}:${taskId}`] || null;
  }

  /**
   * Create or update a task claim.
   *
   * `payoutStatus` is one of:
   *   ELIGIBLE             verified, awaiting payout
   *   PAID                 tokens sent; txHash holds the evidence
   *   PENDING_CONFIGURATION verified, but the server cannot pay yet
   *   REJECTED             failed verification
   */
  recordTaskClaim(address, taskId, record) {
    if (!address || !taskId) return null;
    const key = `${String(address).toLowerCase()}:${taskId}`;
    const existing = this.data.taskClaims[key] || {};
    const entry = {
      ...existing,
      ...record,
      taskId,
      address: String(address).toLowerCase(),
      updatedAt: new Date().toISOString(),
      // createdAt is immutable once set, so re-saving a claim does not reset
      // the record's age or any holding-period arithmetic built on it.
      createdAt: existing.createdAt || record.createdAt || new Date().toISOString()
    };
    this.data.taskClaims[key] = entry;
    this.save();
    return entry;
  }

  getTaskClaims(address) {
    if (!address) return [];
    const clean = String(address).toLowerCase();
    return Object.values(this.data.taskClaims).filter(r => r && r.address === clean);
  }

  getAllTaskClaims() {
    return Object.values(this.data.taskClaims);
  }

  /**
   * Mark historical records that predate the onchain flag.
   *
   * Records written before the flag existed carry no way to tell a simulated
   * position from a real fill, so the ledger treated dozens of paper trades as
   * on-chain disposals of ETH and emitted a "no cost basis" warning for each.
   * A record with no tx hash was never a real fill: the swap handler always
   * stores one. Backfilling the flag removes the noise without touching rows
   * that carry real on-chain evidence.
   *
   * Returns the number of rows changed so a caller can report it rather than
   * silently mutating history.
   */
  backfillOnchainFlag() {
    let changed = 0;
    for (const t of this.data.tradeLogs) {
      if (!t || typeof t !== 'object') continue;
      const d = t.details || {};
      if (d.onchain !== undefined) continue;
      if (t.action === 'DEPOSIT') { d.onchain = true; t.details = d; changed++; continue; }
      if (d.txHash) { d.onchain = true; t.details = d; changed++; continue; }
      // No hash and not a deposit: a simulated position.
      d.onchain = false;
      t.details = d;
      changed++;
    }
    if (changed) this.save();
    return changed;
  }
}

FileDatabase.SAVE_DEBOUNCE_MS = 1500;

const db = new FileDatabase();
module.exports = db;
