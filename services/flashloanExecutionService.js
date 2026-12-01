/**
 * flashloanExecutionService.js
 *
 * Bridges ArbitrageEngine's off-chain opportunity detection to a single
 * on-chain flashloan arbitrage transaction, signed and submitted via the
 * MetaMask Agent Wallet CLI (`mm`).
 *
 * IMPORTANT: flashloans are atomic. Borrow -> swap -> repay must all happen
 * inside ONE transaction, executed by TradeArenaEngine.sol. This service does
 * NOT attempt multi-step arbitrage via sequential `mm` calls (quote, then
 * swap, then repay) -- that would not be a flashloan and would leave you
 * exposed between steps. Its only job is:
 *   1. Validate an opportunity is genuinely profitable after gas/fees.
 *   2. Encode ONE call to TradeArenaEngine's arbitrage entrypoint.
 *   3. Submit that single transaction via `mm wallet send-transaction`.
 *
 * Requires TradeArenaEngine.sol to already be deployed with a callable
 * arbitrage function (e.g. executeArbitrage(...)). If it isn't deployed yet,
 * this module has nothing to call -- deploy it first (same pattern as your
 * PayoutManager Foundry deploy script).
 */

const { execFile } = require('child_process');
const util = require('util');
const execFileAsync = util.promisify(execFile);
const fs = require('fs');
const path = require('path');

const ENABLE_LIVE_EXECUTION = process.env.ENABLE_LIVE_EXECUTION === 'true';
const TRADE_ARENA_ENGINE_ADDRESS = process.env.TRADE_ARENA_ENGINE_ADDRESS;
const MIN_PROFIT_USD = Number(process.env.ARB_MIN_PROFIT_USD || '5');
const MAX_GAS_USD = Number(process.env.ARB_MAX_GAS_USD || '2');

// Phase 7: the independent risk service (services/RiskManagementService.js).
// Lazily created so requiring this module never touches the state file, and
// injectable (setRiskService) so tests and the server can share one
// instance. The halt provider reads the kill-switch state file directly:
// this service runs in the ArbitrageEngine process, not the server process,
// so it cannot see the server's in-memory flag. A missing file means never
// halted; a corrupt file fails closed (halted), matching the kill-switch's
// own CORRUPT_STATE behaviour.
const RiskManagementService = require('./RiskManagementService');
let _riskService = null;

function readKillSwitchEngaged() {
    try {
        const raw = fs.readFileSync(path.join(__dirname, '..', 'data', 'kill-switch.json'), 'utf8');
        return JSON.parse(raw).engaged === true;
    } catch (err) {
        if (err && err.code === 'ENOENT') return false;
        return true;
    }
}

function getRiskService() {
    if (!_riskService) {
        _riskService = new RiskManagementService({ haltProvider: readKillSwitchEngaged });
    }
    return _riskService;
}

function setRiskService(service) {
    _riskService = service || null;
}

// Phase 2: the data-feed service, same lazy/injectable pattern as the risk
// service above. This process (ArbitrageEngine) is separate from the
// server, so it cannot see the server's instance; a standalone one fetches
// the same public feeds. It is only used to read orderbook depth for the
// arb pair before the risk gate runs — no spot provider is needed here.
const { DataFeedService } = require('./DataFeedService');
let _dataFeedService = null;

function getDataFeedService() {
    if (!_dataFeedService) {
        _dataFeedService = new DataFeedService({ coinglassApiKey: process.env.COINGLASS_API_KEY || null });
    }
    return _dataFeedService;
}

function setDataFeedService(service) {
    _dataFeedService = service || null;
}

class FlashloanExecutionError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

// Phase 8: the contract allowlist, read from one place. The risk gate
// enforces it when configured; this helper is the single source for the
// env value so the gate call and the startup warning below cannot drift.
// Exported for tests.
function getArbAllowlist() {
  return (process.env.ARB_ALLOWLISTED_CONTRACTS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
}

// Warn loudly at load when the allowlist is configured but does not
// contain the engine address — every arb would veto, and a silent veto
// looks like "no opportunities" rather than a config mistake.
if (TRADE_ARENA_ENGINE_ADDRESS) {
  const allowlist = getArbAllowlist();
  if (allowlist.length > 0 && !allowlist.some(a => a.toLowerCase() === TRADE_ARENA_ENGINE_ADDRESS.toLowerCase())) {
    console.warn(
      '[flashloanExecutionService] ARB_ALLOWLISTED_CONTRACTS is set but does not contain ' +
      'TRADE_ARENA_ENGINE_ADDRESS — every flashloan arb will be vetoed (CONTRACT_NOT_ALLOWLISTED).'
    );
  }
}

// Phase 8 — pre-broadcast simulation (eth_call) and receipt-based gas
// accounting helpers. Both are best-effort in this process: the on-chain
// engine's provider is used when it is initialised, and the trade falls
// back to the gate's credible simulation / the gas estimate when it is
// not (this service runs in the ArbitrageEngine process, where the engine
// may never have been initialised). Injected options (simulateTx,
// receiptProvider, ethPriceUsd) exist so tests can drive both paths
// without a provider.
async function defaultSimulateTx({ to, data }) {
  try {
    const engine = require('./OnchainExecutionEngine');
    if (!engine.initialized || !engine.provider) return { available: false };
    await engine.provider.call({ to, data, value: 0 });
    return { available: true, ok: true };
  } catch (e) {
    // A CALL_EXCEPTION is a definite revert — abort. Any other failure
    // (network, no provider) is "unavailable", not a revert.
    if (e && e.code === 'CALL_EXCEPTION') return { available: true, ok: false, error: e.message };
    return { available: false, error: e && e.message ? e.message : String(e) };
  }
}

async function getEthPriceUsd(options) {
  if (options && typeof options.ethPriceUsd === 'number') return options.ethPriceUsd;
  try {
    const engine = require('./OnchainExecutionEngine');
    if (!engine.initialized || !engine.provider) return null;
    return await engine.getTokenPriceUSD('ETH');
  } catch (e) {
    return null;
  }
}

async function fetchArbReceipt(txHash, options) {
  // Returns { gasUsd, gasUsed, gasCostEth } from the receipt, or null
  // when no receipt can be fetched (no provider, not indexed yet, or no
  // ETH price to convert with).
  try {
    let provider = (options && options.receiptProvider) || null;
    if (!provider) {
      const engine = require('./OnchainExecutionEngine');
      if (!engine.initialized || !engine.provider) return null;
      provider = engine.provider;
    }
    const receipt = await provider.getTransactionReceipt(txHash);
    if (!receipt) return null;
    const gasPrice = receipt.gasPrice || receipt.effectiveGasPrice || null;
    if (!receipt.gasUsed || !gasPrice) return null;
    const { ethers } = require('ethers');
    const gasEth = Number(ethers.formatEther(receipt.gasUsed * gasPrice));
    const ethPrice = await getEthPriceUsd(options);
    if (ethPrice === null || ethPrice === undefined) return null;
    return { gasUsd: gasEth * ethPrice, gasUsed: receipt.gasUsed.toString(), gasCostEth: gasEth };
  } catch (e) {
    return null;
  }
}

async function mmCommand(args) {
  // MM_CLI_PATH lets an operator point at a specific `mm` binary instead
  // of relying on PATH — e.g. the persistent copy at
  // ~/workspace/tools/mm-cli/node_modules/.bin/mm, which survives VM
  // replacements while the global npm install does not. The test suite
  // MUST set it to a fake binary: the real CLI is authenticated against
  // Dan's server wallet, and a live-execution test against it submits a
  // real transaction (this bit the suite twice on 2026-11-30 — see the
  // Phase 7 report — before the override existed).
  const mmBinary = process.env.MM_CLI_PATH || 'mm';
  try {
    const { stdout } = await execFileAsync(mmBinary, [...args, '--json']);
    const parsed = JSON.parse(stdout);
    if (parsed.ok === false) {
      throw new FlashloanExecutionError(
        parsed.error?.code || 'MM_CLI_ERROR',
        parsed.error?.message || 'mm CLI returned an error',
        parsed.error
      );
    }
    return parsed;
  } catch (err) {
    if (err instanceof FlashloanExecutionError) throw err;
    // A non-zero exit still carries the CLI's JSON error on stdout —
    // surface its code/message instead of a bare exec failure.
    if (err && typeof err.stdout === 'string') {
      try {
        const parsed = JSON.parse(err.stdout.trim() || '{}');
        if (parsed.ok === false) {
          throw new FlashloanExecutionError(
            parsed.error?.code || 'MM_CLI_ERROR',
            parsed.error?.message || 'mm CLI returned an error',
            parsed.error
          );
        }
      } catch (parseErr) {
        if (parseErr instanceof FlashloanExecutionError) throw parseErr;
      }
    }
    throw new FlashloanExecutionError('MM_EXEC_FAILED', err.message);
  }
}

/**
 * Encode the calldata for TradeArenaEngine's flashloan arb entrypoint.
 * Adjust the function signature to match your actual deployed contract ABI.
 *
 * Expected opportunity shape (from ArbitrageEngine):
 * {
 *   chainId: 8453,
 *   assetIn: '0x...',    // token to flashloan
 *   assetOut: '0x...',   // token swapped into and back
 *   flashAmount: '1000000000', // in assetIn's smallest unit
 *   dexRoute: [...],     // whatever route your contract expects
 *   expectedProfitUsd: 12.4,
 *   estimatedGasUsd: 1.1,
 * }
 */
function encodeArbCalldata(opportunity) {
  const { ethers } = require('ethers'); // encoding only, no signing here
  const iface = new ethers.Interface([
    'function executeArbitrage(address assetIn, address assetOut, uint256 flashAmount, bytes calldata routeData)',
  ]);
  const routeData = ethers.AbiCoder.defaultAbiCoder().encode(
    ['address[]'],
    [opportunity.dexRoute]
  );
  return iface.encodeFunctionData('executeArbitrage', [
    opportunity.assetIn,
    opportunity.assetOut,
    opportunity.flashAmount,
    routeData,
  ]);
}

function validateOpportunity(opportunity) {
  if (!TRADE_ARENA_ENGINE_ADDRESS) {
    throw new FlashloanExecutionError(
      'NO_CONTRACT_ADDRESS',
      'TRADE_ARENA_ENGINE_ADDRESS is not set. Deploy TradeArenaEngine.sol first.'
    );
  }
  // Phase 8: the Aave premium is a real cost and must be deducted. The
  // old net was expectedProfit − gas only, so an opportunity could pass
  // this check while the risk gate (which deducts the premium) computed a
  // smaller net. The premium must be supplied; a missing premium fails
  // closed rather than being treated as zero.
  if (opportunity.premiumUsd === undefined || opportunity.premiumUsd === null) {
    throw new FlashloanExecutionError(
      'PREMIUM_NOT_SUPPLIED',
      'premiumUsd is required: net profit cannot be computed without the Aave flashloan premium.'
    );
  }
  const netProfit = opportunity.expectedProfitUsd - opportunity.estimatedGasUsd - opportunity.premiumUsd;
  if (opportunity.estimatedGasUsd > MAX_GAS_USD) {
    throw new FlashloanExecutionError(
      'GAS_TOO_HIGH',
      `Estimated gas $${opportunity.estimatedGasUsd} exceeds cap $${MAX_GAS_USD}`
    );
  }
  if (netProfit < MIN_PROFIT_USD) {
    throw new FlashloanExecutionError(
      'INSUFFICIENT_MARGIN',
      `Net profit $${netProfit.toFixed(2)} below minimum $${MIN_PROFIT_USD}`
    );
  }
}

/**
 * Entry point called by ArbitrageEngine when it finds a candidate opportunity.
 * Returns without submitting anything unless ENABLE_LIVE_EXECUTION=true.
 *
 * Options (second argument): auditLog, plus Phase 8 test hooks —
 * simulateTx (a ({to, data}) => {available, ok, error} function; defaults
 * to an eth_call against the on-chain engine's provider), receiptProvider
 * (a provider for receipt-based gas accounting), ethPriceUsd (to convert
 * receipt gas to USD without a price lookup).
 */
async function tryExecuteArbitrage(opportunity, options = {}) {
  const { auditLog, simulateTx, receiptProvider, ethPriceUsd } = options;
  if (!ENABLE_LIVE_EXECUTION) {
    auditLog?.('arb.skipped.flag_disabled', { opportunity });
    return { executed: false, reason: 'ENABLE_LIVE_EXECUTION is false' };
  }

  // Phase 7 independent risk gate: a flashloan trade needs risk approval
  // before execution, evaluated on its own shape (atomic: profit after the
  // Aave premium + gas, or the whole thing reverts and only gas is lost).
  // The gate refuses approval when the simulation, the cost components or
  // the limits are missing or stale. A veto is a decision, not an error —
  // return it, don't throw — so the caller logs it the same way as the
  // flag-disabled skip above.
  const allowlistedContracts = getArbAllowlist();
  if (allowlistedContracts.length === 0) {
    auditLog?.('arb.allowlist_empty', { warning: 'ARB_ALLOWLISTED_CONTRACTS is unset; the contract allowlist check is skipped.' });
  }

  // Phase 2: orderbook depth for the flashed asset, read live before the
  // gate runs. A stale book vetoes in the gate (STALE_ORDERBOOK); an
  // unavailable book leaves the check skipped (recorded, never silently
  // passed). The fetch is best-effort — a feed failure must not break the
  // arb path, only remove the depth evidence from the decision.
  let orderbook;
  const depthSymbol = opportunity.tokenIn || opportunity.tokenA || null;
  if (depthSymbol) {
    try {
      const feed = options.dataFeedService || getDataFeedService();
      const entry = await feed.refresh('orderbook', depthSymbol);
      if (entry && entry.value) {
        orderbook = {
          depthUsd: entry.value.depth1pctUsd ?? null,
          fetchedAt: entry.fetchedAt,
          fresh: entry.status === 'fresh',
          source: entry.source,
        };
      }
    } catch (e) {
      auditLog?.('arb.orderbook_unavailable', { symbol: depthSymbol, error: e.message });
    }
  }

  const risk = getRiskService();
  const decision = risk.evaluateFlashloanTrade({
    grossProfitUsd: opportunity.expectedProfitUsd,
    premiumUsd: opportunity.premiumUsd,
    gasUsd: opportunity.estimatedGasUsd,
    slippageUsd: opportunity.slippageUsd,
    simulatedAt: opportunity.simulatedAt,
    simulationSource: opportunity.simulationSource,
    contractAddress: TRADE_ARENA_ENGINE_ADDRESS,
    allowlistedContracts,
    botId: opportunity.botId || null,
    orderbook,
  });
  auditLog?.('arb.risk', { decision: { approved: decision.approved, reasons: decision.reasons, netProfitUsd: decision.netProfitUsd } });
  if (!decision.approved) {
    return { executed: false, reason: 'RISK_VETO', vetoReasons: decision.reasons, netProfitUsd: decision.netProfitUsd };
  }

  validateOpportunity(opportunity);

  const calldata = encodeArbCalldata(opportunity);

  // Phase 8 — pre-broadcast simulation (eth_call). A definite revert
  // aborts before anything is submitted; an unavailable simulation (no
  // provider in this process, network error) falls back to the gate's
  // credible simulation, which already approved this trade.
  const sim = await (simulateTx || defaultSimulateTx)({ to: TRADE_ARENA_ENGINE_ADDRESS, data: calldata });
  auditLog?.('arb.simulation', { simulated: sim.available, ok: sim.ok });
  if (sim.available && sim.ok === false) {
    return { executed: false, reason: 'SIMULATION_REVERTED', simulationError: sim.error };
  }

  auditLog?.('arb.attempt', { opportunity, contract: TRADE_ARENA_ENGINE_ADDRESS });

  let result;
  try {
    result = await mmCommand([
      'wallet', 'send-transaction',
      '--chain-id', String(opportunity.chainId),
      '--payload', JSON.stringify({ to: TRADE_ARENA_ENGINE_ADDRESS, data: calldata }),
      '--intent', `flashloan-arb: ${opportunity.assetIn}->${opportunity.assetOut}`,
      '--wait',
    ]);
  } catch (err) {
    // A submitted transaction that reverts still pays gas. Try the
    // receipt first (Phase 8): if the error carries a tx hash and the
    // receipt is available, the ACTUAL gas is charged. Otherwise the
    // estimate is charged, as before. No P&L is recorded here: a revert
    // is a gas loss, and the mm CLI error does not reliably say whether
    // the transaction was submitted at all.
    let gasUsd = opportunity.estimatedGasUsd;
    let gasEstimated = true;
    const errTxHash = err && err.details && (
      err.details.transactionHash || err.details.txHash ||
      (err.details.transaction && err.details.transaction.hash)
    );
    if (errTxHash) {
      const receipt = await fetchArbReceipt(errTxHash, { receiptProvider, ethPriceUsd });
      if (receipt) { gasUsd = receipt.gasUsd; gasEstimated = false; }
    }
    risk.recordArbAttempt({ gasUsd });
    auditLog?.('arb.failed', { opportunity, error: err.message, gasUsd, gasEstimated });
    throw err;
  }

  // Phase 8 — receipt-based gas accounting. The mm result carries the tx
  // hash after --wait, so the actual gas is fetched from the receipt
  // instead of the estimate. When no receipt is available the estimate is
  // kept and the audit log says so. The recorded net profit is the gate's
  // net adjusted for the difference between actual and estimated gas.
  let gasUsd = opportunity.estimatedGasUsd;
  let gasEstimated = true;
  const txHash = result && result.data && result.data.transaction && result.data.transaction.hash;
  if (txHash) {
    const receipt = await fetchArbReceipt(txHash, { receiptProvider, ethPriceUsd });
    if (receipt) { gasUsd = receipt.gasUsd; gasEstimated = false; }
  }
  const netProfitUsd = decision.netProfitUsd - (gasUsd - opportunity.estimatedGasUsd);
  risk.recordArbAttempt({ gasUsd, netProfitUsd });

  auditLog?.('arb.executed', { opportunity, result, gasUsd, gasEstimated, netProfitUsd });
  return { executed: true, result, gasUsd, gasEstimated, netProfitUsd };
}

module.exports = {
  tryExecuteArbitrage,
  FlashloanExecutionError,
  setRiskService,
  getRiskService,
  setDataFeedService,
  getDataFeedService,
  getArbAllowlist,
  _mmCommand: mmCommand,
  _validateOpportunity: validateOpportunity
};
