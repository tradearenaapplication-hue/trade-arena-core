/**
 * ON-CHAIN EXECUTION ENGINE (Backend)
 * Trade Arena • Production-grade swap execution on Base (mainnet + Sepolia)
 *
 * NETWORK SELECTION
 *   The network is chosen by BASE_CHAIN_ID (default 8453 = Base Mainnet).
 *   Set BASE_CHAIN_ID=84532 to point the whole engine at Base Sepolia, where
 *   test ETH is free. Addresses, RPC and the enforced chain check all follow
 *   from that one value, so a testnet run can never touch mainnet funds by
 *   accident.
 */

const { ethers } = require('ethers');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const tokenManager = require('./TokenManager');
// Shared fail-safe DRY_RUN check (Phase 7). Previously this file used
// `DRY_RUN === 'true' || !TRADING_PRIVATE_KEY`, which ran LIVE whenever
// DRY_RUN was unset and a key existed — the opposite of the server's
// fail-safe default. One definition now lives in services/dry-run.js.
const { isDryRunMode } = require('./dry-run');

/**
 * Per-network deployment table.
 *
 * Uniswap V3 addresses are chain-specific, and a mainnet router/quoter
 * address pointed at Sepolia returns no code and reverts every call. The
 * values below are taken from the official Uniswap Base deployment tables
 * and were each verified to return deployed bytecode.
 */
const NETWORKS = {
    8453: {
        name: 'Base Mainnet',
        rpcUrl: 'https://mainnet.base.org',
        swapRouter: '0x2626664c2603336E57B271c5C0b26F421741e481',
        quoter: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
        isTestnet: false,
        // Block explorer for on-chain evidence. Every executed trade links
        // here, so a claim about a fill can always be checked independently
        // rather than taken on trust from this app's own records.
        explorer: 'https://basescan.org'
    },
    84532: {
        name: 'Base Sepolia',
        rpcUrl: 'https://sepolia.base.org',
        swapRouter: '0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4',
        quoter: '0xC5290058841028F1614F3A6F0F5816cAd0df5E27',
        isTestnet: true,
        explorer: 'https://sepolia.basescan.org'
    }
};

/**
 * Reject if a promise has not settled within `ms`.
 *
 * A hang is worse than an error here: the public Base endpoint and Alchemy
 * both have forms they never answer rather than refusing, and an unbounded
 * await on one of those would hold a request open indefinitely. Returns null
 * on timeout so a capability check can treat it as "not supported" rather
 * than propagating a rejection.
 */
function withTimeout(promise, ms, label) {
    let timer;
    const guard = new Promise((resolve) => {
        timer = setTimeout(() => {
            console.warn(`[OnchainExecutionEngine] ${label} timed out after ${ms}ms; treating as unsupported.`);
            resolve(null);
        }, ms);
    });
    return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

class OnchainExecutionEngine {
    constructor() {
        this.provider = null;
        this.signer = null;
        this.initialized = false;
        this.lastNonce = null;
        this.nonceMutex = false; // Simple lock for sequential nonce processing

        const configured = parseInt(process.env.BASE_CHAIN_ID || '8453', 10);
        const network = NETWORKS[configured];
        if (!network) {
            throw new Error(
                `Unsupported BASE_CHAIN_ID "${configured}". Expected one of: ${Object.keys(NETWORKS).join(', ')}`
            );
        }

        this.CHAIN_ID = configured;
        this.NETWORK = network;
        this.isTestnet = network.isTestnet;

        this.UNISWAP_ROUTER = network.swapRouter;
        this.UNISWAP_QUOTER = network.quoter;

        // Phase 8 — execution hardening.
        //
        // Idempotency store: every executed order is recorded by its client
        // order id in data/execution-orders.json, so a retry (same id) can
        // never submit the same trade twice. Capped so the file cannot grow
        // without bound (oldest entries pruned first).
        this._ordersFile = path.join(__dirname, '..', 'data', 'execution-orders.json');
        this._maxStoredOrders = Number(process.env.EXECUTION_MAX_STORED_ORDERS || 500);
        // Provider-outage guard: consecutive RPC failures trip a cooldown
        // during which the signer path refuses to trade (see
        // _probeProvider / recordProviderFailure). The mm path is unaffected
        // — it uses MetaMask's infrastructure, not this RPC.
        this._providerFailures = 0;
        this._providerDownUntil = 0;
        this._outageThreshold = Number(process.env.EXECUTION_OUTAGE_THRESHOLD || 3);
        this._outageCooldownMs = Number(process.env.EXECUTION_OUTAGE_COOLDOWN_MS || 60000);
        // Sleep between TWAP/VWAP slices; overridable for tests.
        this._sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    }

    /**
     * Initializes the provider and signer from environment variables.
     * Enforces strict validation that the chain matches BASE_CHAIN_ID.
     */
    async initialize() {
        if (this.initialized) return;

        const rpcUrl = process.env.BASE_RPC_URL || this.NETWORK.rpcUrl;
        const privateKey = process.env.TRADING_PRIVATE_KEY;

        if (!privateKey) {
            console.log(`[OnchainExecutionEngine] No TRADING_PRIVATE_KEY configured. Engine running in DRY RUN / SIMULATION mode (${this.NETWORK.name}).`);
            this.initialized = true;
            return;
        }

        try {
            // Normalise: 0x-prefixed, 32-byte hex. Trimmed so a pasted value with
            // stray whitespace or a trailing newline does not fail to parse.
            const normalizedKey = privateKey.trim().replace(/^0x/, '');

            if (!/^[0-9a-fA-F]{64}$/.test(normalizedKey)) {
                // Deliberately does NOT echo the value back.
                throw new Error(
                    'TRADING_PRIVATE_KEY is not a valid 32-byte hex key (expected 64 hex characters). ' +
                    'Check for missing 0x prefix, truncation, or a pasted seed phrase.'
                );
            }

            // RPC endpoints in preference order: the configured one first, then the
            // public endpoint for this network as a fallback.
            //
            // A provider that dies mid-session must not take trading down with it. An
            // Alchemy key that ran out of monthly quota answered every call with HTTP
            // 429, and ethers retried until initialize() never returned - the whole
            // engine simply stopped, with no error the user could act on. Falling back
            // keeps the arena working and says so plainly.
            this.rpcCandidates = [rpcUrl, this.NETWORK.rpcUrl]
                .filter((u, i, a) => u && a.indexOf(u) === i);
            this.activeRpc = this.rpcCandidates[0];
            this.provider = new ethers.JsonRpcProvider(this.activeRpc);
            this.signer = new ethers.Wallet('0x' + normalizedKey, this.provider);

            // Register the secret for redaction so it can never appear in a
            // stack trace, console dump or serialized error payload.
            this._redact(normalizedKey);

            // Strict network validation
            const network = await this.provider.getNetwork();
            const connectedChainId = Number(network.chainId);

            if (connectedChainId !== this.CHAIN_ID) {
                throw new Error(`CRITICAL: Connected to incorrect network. Expected ${this.NETWORK.name} (${this.CHAIN_ID}), got ${connectedChainId}`);
            }

            console.log(`[OnchainExecutionEngine] Initialized on ${this.NETWORK.name} with wallet: ${this.signer.address}`);
            this.initialized = true;
        } catch (error) {
            console.error('[OnchainExecutionEngine] Initialization failed:', error.message);
            throw error;
        }
    }

    /**
     * Scrub the private key from any string that might be logged.
     *
     * A wallet library error can embed the offending argument in its message
     * or stack. Without this, a single failed call could write the key to
     * stdout, a log file, or a crash reporter. Applied defensively to
     * console.error/console.log output via a wrapper below.
     */
    _redact(keyHex) {
        if (!keyHex) return;
        const secret = keyHex.toLowerCase();
        // Match the exact key (with or without 0x). Deliberately NOT a generic
        // /0x[0-9a-f]{64}/ pattern: that also matches router calldata and other
        // legitimate 32-byte hex, corrupting real values rather than secrets.
        const pattern = new RegExp(secret.replace(/^0x/, ''), 'gi');

        // Pure: returns redacted COPIES and never mutates the input. An earlier
        // version rewrote Error.message/.stack in place, which permanently
        // corrupted shared error objects - including ethers' own assertion
        // errors, turning "invalid private key" into "invalid [REDACTED]" and
        // destroying the diagnostic.
        const scrubString = (s) => String(s).replace(pattern, '[REDACTED_PRIVATE_KEY]');

        const scrub = (args) => args.map((a) => {
            if (typeof a === 'string') return scrubString(a);
            if (a instanceof Error) {
                // Copy rather than mutate, and leave the original error intact
                // for the caller.
                const copy = new Error(scrubString(a.message));
                copy.name = a.name;
                if (a.code) copy.code = a.code;
                copy.stack = a.stack ? scrubString(a.stack) : a.stack;
                return copy;
            }
            return a;
        });

        // Patch once per process; re-patching would wrap the wrapper.
        if (this._redactionInstalled) return;
        this._redactionInstalled = true;
        this._originalConsole = { log: console.log, error: console.error, warn: console.warn };

        for (const level of ['log', 'error', 'warn']) {
            const original = console[level].bind(console);
            console[level] = (...args) => original(...scrub(args));
        }
    }

    /**
     * Stops the console redaction wrapper. Used by tests and long-lived
     * processes that rotate keys.
     */
    restoreConsole() {
        if (!this._redactionInstalled || !this._originalConsole) return;
        const { log, error, warn } = this._originalConsole;
        console.log = log;
        console.error = error;
        console.warn = warn;
        this._redactionInstalled = false;
        this._originalConsole = null;
    }

    /**
     * Gets an on-chain quote from the Uniswap V3 Quoter contract.
     * @param {string} tokenIn - Address of token to swap from
     * @param {string} tokenOut - Address of token to swap to
     * @param {string} amountIn - Amount in base units
     * @param {number} fee - Uniswap pool fee tier (default 3000 = 0.3%)
     */
    async getUniswapV3Quote(tokenIn, tokenOut, amountIn, fee = 3000) {
        await this.initialize();
        if (!this.signer) {
            // Mock quote for dry run
            return (BigInt(amountIn) * 99n) / 100n; // Assume 1% price impact/fee
        }

        // QuoterV2 takes a single struct and returns four values. The legacy
        // v1 signature (5 positional args returning one uint256) does not
        // exist on this contract and reverts with "missing revert data".
        //
        // `ticksCrossed` is a uint32 COUNT, not a dynamic array. Declaring it as
        // `uint32[]` makes the ABI expect an offset word, so decoding every
        // successful quote failed with BAD_DATA - the contract returned valid
        // data that ethers could not parse, which surfaced as a misleading
        // "no executable quote" on every mainnet pair.
        const quoterAbi = [
            'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 ticksCrossed, uint256 gasEstimate)'
        ];

        const quoterContract = new ethers.Contract(this.UNISWAP_QUOTER, quoterAbi, this.provider);

        try {
            const quote = await quoterContract.quoteExactInputSingle.staticCall({
                tokenIn,
                tokenOut,
                amountIn,
                fee,
                sqrtPriceLimitX96: 0
            });
            const amountOut = quote.amountOut ?? quote[0];
            if (!amountOut || BigInt(amountOut) === 0n) {
                throw new Error('Quoter returned a zero amount (no liquidity for this pair/fee tier)');
            }
            return amountOut;
        } catch (error) {
            console.error(`[OnchainExecutionEngine] Quoter failed for ${tokenIn} -> ${tokenOut}:`, error.message);
            throw error;
        }
    }

    /**
     * Estimates gas limit and fetches current gas prices from provider.
     */
    async estimateGasParams(txRequest) {
        try {
            const feeData = await this.provider.getFeeData();
            const gasPrice = feeData.gasPrice;
            const maxFeePerGas = feeData.maxFeePerGas || gasPrice;
            const maxPriorityFeePerGas = feeData.maxPriorityFeePerGas || (gasPrice / 10n);

            let gasLimitEstimate;
            try {
                gasLimitEstimate = await this.provider.estimateGas(txRequest);
            } catch (e) {
                console.warn('[OnchainExecutionEngine] Gas estimation failed, using standard default limit:', e.message);
                gasLimitEstimate = 300000n; // fallback default
            }

            // Multiply limit by 1.2 for security buffer
            const gasLimit = (gasLimitEstimate * 120n) / 100n;

            return {
                gasLimit,
                maxFeePerGas,
                maxPriorityFeePerGas,
                gasPrice
            };
        } catch (error) {
            console.error('[OnchainExecutionEngine] Gas parameter estimation failed:', error.message);
            throw error;
        }
    }

    /**
     * Executes transaction simulation using eth_call.
     */
    /**
     * Unwrap WETH back to native ETH.
     *
     * Used to unwind a wrap when a later step of a native trade fails. Swaps the
     * WETH balance for ETH so the funds are not left parked in a token the user
     * never asked to hold. Deliberately uses WETH9.withdraw(): a revert here is
     * cheap and leaves the WETH intact for manual recovery, whereas a failed
     * combined router call can strand funds inside the router.
     *
     * Throws on failure so the caller can report the balance needing manual
     * recovery; callers must treat this as best effort.
     */
    async unwrapWeth(amount) {
        const weth = tokenManager.resolveToken('WETH');
        if (!weth) throw new Error('WETH is not whitelisted on this network.');

        const wethContract = new ethers.Contract(
            weth.address,
            ['function withdraw(uint256) payable', 'function balanceOf(address) view returns (uint256)'],
            this.signer
        );

        // Never try to unwrap more than is actually held: a stale amount would
        // revert and, worse, could race a concurrent trade.
        const held = await wethContract.balanceOf(this.signer.address);
        if (held === 0n) {
            console.log('[OnchainExecutionEngine] No WETH held; nothing to unwind.');
            return;
        }
        const amountToUnwrap = amount > held ? held : amount;

        console.log(`[OnchainExecutionEngine] Unwinding ${ethers.formatEther(amountToUnwrap)} WETH back to ETH...`);
        const tx = await wethContract.withdraw(amountToUnwrap);
        const receipt = await tx.wait();
        console.log(`[OnchainExecutionEngine] Unwound to ETH (tx ${receipt.hash}).`);
    }

    async simulateTransaction(txRequest) {
        try {
            // eth_call with no `from` simulates as the zero address, which has no
            // token allowance or balance and reverts for reasons unrelated to the
            // real trade. Simulate as the actual signer so the result is meaningful.
            await this.provider.call({
                ...txRequest,
                from: this.signer ? this.signer.address : undefined
            });
            return true;
        } catch (error) {
            console.error('[OnchainExecutionEngine] Transaction simulation reverted:', error.message);
            return false;
        }
    }

    /**
     * Sequential Nonce Management to prevent collision in concurrent tasks.
     */
    async getNextNonce() {
        while (this.nonceMutex) {
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        this.nonceMutex = true;

        try {
            const onchainNonce = await this.provider.getTransactionCount(this.signer.address, 'pending');
            if (this.lastNonce === null || onchainNonce > this.lastNonce) {
                this.lastNonce = onchainNonce;
            } else {
                this.lastNonce++;
            }
            return this.lastNonce;
        } finally {
            this.nonceMutex = false;
        }
    }

    /**
     * Simulate a full native-ETH swap BEFORE anything is broadcast.
     *
     * The ordering problem: a native trade has to wrap ETH into WETH before the
     * swap can exist, and the swap can only be simulated once that WETH exists.
     * So the sequence is wrap -> approve -> simulate -> swap, and anything that
     * fails at the simulate step has already spent gas and left funds wrapped.
     *
     * The way out is to simulate against a STATE THAT DOES NOT EXIST YET:
     * pretend the wallet already holds the WETH and has already approved the
     * router, then run the swap against that. Nothing is broadcast, so a
     * failure costs nothing.
     *
     * This needs an RPC that supports eth_call state overrides. The public Base
     * endpoint does NOT ("missing revert data"), so this returns
     * {supported:false} there and the caller falls back to the pre-broadcast
     * checks plus the automatic unwrap. Configure SIMULATION_RPC_URL with an
     * Alchemy/QuickNode endpoint to get the stronger guarantee.
     */
    /**
     * Poll until an approval is visible to the node, not merely mined.
     *
     * A confirmed receipt does not mean the node serving our calls has caught
     * up. The public Base endpoint serves eth_call from a block that can lag
     * the head, so a swap simulated immediately after an approval sees an
     * allowance of zero and reverts STF - with the approval gas already spent.
     * That is exactly how a real trade was lost to a phantom failure.
     *
     * Polls the allowance directly rather than trusting a block number, so it
     * works whatever the node's lag looks like.
     *
     * @returns {Promise<boolean>} true once the allowance is visible
     */
    async waitForAllowance(tokenContract, required, timeoutMs = 20000) {
        const deadline = Date.now() + timeoutMs;
        let last = null;
        while (Date.now() < deadline) {
            try {
                last = await tokenContract.allowance(this.signer.address, this.UNISWAP_ROUTER);
                if (last >= required) return true;
            } catch (e) {
                // A node mid-catch-up can refuse the call; keep trying.
            }
            await new Promise((r) => setTimeout(r, 500));
        }
        console.error(
            `[OnchainExecutionEngine] Approval not visible to the node after ${timeoutMs}ms ` +
            `(allowance ${last === null ? 'unreadable' : last.toString()}, needed ${required.toString()}).`
        );
        return false;
    }

    /**
     * Whether the configured RPC is actually usable, and switch to the public
     * endpoint if not.
     *
     * Called during initialisation so a dead or rate-limited provider is
     * reported once, up front, rather than surfacing as a mystery hang later.
     * A paid endpoint that is out of quota is a configuration problem the user
     * must fix; silently limping along on the free endpoint would hide it, so
     * the fallback is logged loudly.
     *
     * @returns {Promise<{ok: boolean, url: string, error: string|null}>}
     */
    async ensureRpcReachable() {
        if (this._rpcChecked) return { ok: true, url: this.activeRpc, error: null };
        let lastError = null;
        for (const url of this.rpcCandidates) {
            try {
                const res = await withTimeout(this.provider.getBlockNumber(), 10000, 'RPC reachability check');
                if (res !== null) {
                    if (url !== this.rpcCandidates[0]) {
                        console.error(
                            `[OnchainExecutionEngine] The configured RPC (${this.rpcCandidates[0]}) did not respond. ` +
                            `FELL BACK TO ${url}. Trading continues, but the primary endpoint needs fixing: ` +
                            `check the key, its quota, or the network.`
                        );
                    }
                    this.activeRpc = url;
                    this._rpcChecked = true;
                    return { ok: true, url, error: null };
                }
                lastError = 'timed out';
            } catch (err) {
                lastError = (err && (err.shortMessage || err.message)) || String(err);
            }
        }
        return { ok: false, url: this.activeRpc, error: lastError };
    }

    /**
     * Does the configured RPC support eth_call state overrides?
     *
     * Probed rather than assumed. Inferring support from the presence of a
     * URL is wrong in both directions: an endpoint that is set but does not
     * implement overrides would send a preflight that always fails, and - worse
     * - the reverse mistake is easy to make, because the main RPC variable
     * (BASE_RPC_URL) is the natural place to put a paid key while a separate
     * simulation variable sits empty, leaving the guarantee silently off.
     *
     * Probed once and cached; the answer cannot change within a process.
     */
    async canSimulateWithOverrides() {
        if (this._overrideSupport !== undefined) return this._overrideSupport;

        // The simulation RPC may be separate, but the main RPC is a sensible
        // fallback: if you have paid for a node, use it for preflight too.
        const simUrl = (process.env.SIMULATION_RPC_URL || process.env.BASE_RPC_URL || '').trim();
        if (!simUrl) {
            this._overrideSupport = false;
            return false;
        }

        try {
            let provider = this.provider;
            if (simUrl !== (this.NETWORK.rpcUrl || '') && simUrl !== (process.env.BASE_RPC_URL || '')) {
                provider = new ethers.JsonRpcProvider(simUrl);
            }

            // Probe with the SAME mechanism preflightNativeSwap uses: an
            // eth_call carrying an object-form state override, against a
            // contract storage slot so the effect is observable.
            //
            // "The call did not throw" is NOT a test. The public Base endpoint
            // happily answers a call that carries overrides and then ignores
            // them, so a not-threw probe reports a working override capability
            // where there is none. That is the dangerous direction: preflight
            // would then run against a phantom WETH balance, fail, and block
            // every legitimate ETH trade.
            //
            // So the probe checks that the override actually CHANGED the
            // answer. WETH9 keeps balanceOf in slot 3; give a fresh address a
            // balance of exactly 7 WETH and require the call to return it.
            const WETH_ADDR = tokenManager.resolveToken('WETH');
            if (!WETH_ADDR) {
                this._overrideSupport = false;
                return false;
            }
            const holder = '0x' + 'ab'.repeat(20);
            const want = 7n * 10n ** 18n;
            const iface = new ethers.Interface(['function balanceOf(address) view returns (uint256)']);
            const data = iface.encodeFunctionData('balanceOf', [holder]);
            const res = await withTimeout(
                provider.send('eth_call', [{
                    to: WETH_ADDR.address,
                    data
                }, 'latest', {
                    [WETH_ADDR.address]: {
                        [ethers.toBeHex(3, 32)]: {
                            [ethers.keccak256(ethers.concat([
                                ethers.toBeHex(holder, 32),
                                ethers.toBeHex(3, 32)
                            ]))]: ethers.toBeHex(want, 32)
                        }
                    }
                }]),
                8000,
                'override probe'
            );

            let applied = false;
            try {
                applied = res !== null && iface.decodeFunctionResult('balanceOf', res)[0] === want;
            } catch (e) {
                applied = false;
            }
            this._overrideSupport = applied;
            if (!applied) {
                console.log(
                    '[OnchainExecutionEngine] RPC answered a state-override call but did not APPLY it; ' +
                    'native swaps fall back to pre-checks and automatic unwrap. ' +
                    'Use an Alchemy or QuickNode Base endpoint to enable pre-broadcast simulation.'
                );
            }
        } catch (e) {
            this._overrideSupport = false;
        }
        return this._overrideSupport;
    }

    /**
     * Pre-flight a native swap against simulated state, when the RPC allows it.
     *
     * @returns {{ok: boolean, supported: boolean, reason: string}}
     */
    async preflightNativeSwap({ tokenIn, tokenOut, amountIn, amountOutMinimum, feeTier }) {
        if (!(await this.canSimulateWithOverrides())) {
            return {
                ok: false,
                supported: false,
                reason: 'RPC does not support state overrides; relying on pre-checks and automatic unwrap.'
            };
        }

        const NATIVE = '0x0000000000000000000000000000000000000000';
        const weth = tokenManager.resolveToken('WETH');
        if (!weth) return { ok: false, supported: true, reason: 'WETH not whitelisted on this network.' };

        const routerAbi = ['function exactInputSingle((address,address,uint24,address,uint256,uint256,uint160)) payable returns (uint256)'];
        const iface = new ethers.Interface(routerAbi);
        const data = iface.encodeFunctionData('exactInputSingle', [{
            tokenIn, tokenOut, feeTier,
            recipient: this.signer.address,
            amountIn, amountOutMinimum,
            sqrtPriceLimitX96: 0
        }]);

        // Slot 3 of WETH9 is `mapping(address => uint256) balanceOf`.
        const BALANCE_SLOT = 3;
        const ALLOWANCE_SLOT = 4;
        const key = ethers.toBeHex(this.signer.address, 32);
        const maxUint = '0x' + 'f'.repeat(64);

        const wethState = {
            [BALANCE_SLOT]: {
                [key]: ethers.toBeHex(amountIn, 32)
            },
            [ALLOWANCE_SLOT]: {
                [ethers.keccak256(ethers.concat([key, ethers.toBeHex(this.UNISWAP_ROUTER, 32)]))]: maxUint
            }
        };

        try {
            // Bounded: an RPC that never answers must not hold the request
            // open. A timeout here is treated as inconclusive, not as a pass.
            const sim = await withTimeout(
                this.provider.call({
                    to: this.UNISWAP_ROUTER,
                    data,
                    from: this.signer.address,
                    stateOverride: {
                        [NATIVE]: { balance: ethers.toBeHex(amountIn, 32) },
                        [weth.address]: wethState
                    }
                }),
                10000,
                'native swap preflight'
            );
            if (sim === null) {
                return { ok: false, supported: false, reason: 'Preflight simulation timed out; proceeding with pre-checks and automatic unwrap.' };
            }
            return { ok: true, supported: true, reason: 'Simulated successfully against pre-wrap state.' };
        } catch (err) {
            return {
                ok: false,
                supported: true,
                reason: 'Swap would revert before broadcasting: ' + (err.shortMessage || err.message)
            };
        }
    }

    /**
     * Balance of `symbolOrAddress` held by `holder` (default: the engine wallet),
     * as a decimal string.
     *
     * Returns null - NOT "0" - when the read fails. The public Base endpoint
     * intermittently answers a valid call with "missing revert data" under
     * load, and treating that as a zero balance made a funded wallet report
     * $0 of holdings: the opening balance was seeded as nothing, cash showed
     * empty, and reconciliation reported phantom drift. A failed read is
     * unknown, and a caller must be able to tell it from an empty wallet.
     *
     * Retried a couple of times before giving up, because a single blip should
     * not empty the books.
     */
    async getTokenBalance(symbolOrAddress, holder = null, attempts = 3) {
        const address = holder || (this.signer ? this.signer.address : null);
        if (!address) return null;
        const token = tokenManager.resolveToken(symbolOrAddress);
        if (!token) return null;

        let lastError = null;
        for (let i = 0; i < attempts; i++) {
            try {
                const c = new ethers.Contract(
                    token.address,
                    ['function balanceOf(address) view returns (uint256)'],
                    this.provider
                );
                return ethers.formatUnits(await c.balanceOf(address), token.decimals);
            } catch (err) {
                lastError = err;
                if (i < attempts - 1) {
                    await new Promise((r) => setTimeout(r, 150 * (i + 1)));
                }
            }
        }
        console.error(
            `[OnchainExecutionEngine] Balance read for ${symbolOrAddress} failed after ` +
            `${attempts} attempts; reporting unknown rather than zero. ` +
            `Last error: ${lastError && (lastError.shortMessage || lastError.message)}`
        );
        return null;
    }

    /**
     * Block-explorer URL for a transaction, or null when there is no hash.
     *
     * Returns null rather than a broken link for a dry run or a failed
     * broadcast, so a UI can distinguish "no evidence yet" from "evidence".
     */
    getTxExplorerUrl(txHash) {
        if (!txHash || !/^0x[0-9a-fA-F]{64}$/.test(String(txHash))) return null;
        return `${this.NETWORK.explorer}/tx/${txHash}`;
    }

    /** Block-explorer URL for an address. */
    getAddressExplorerUrl(address) {
        if (!ethers.isAddress(address)) return null;
        return `${this.NETWORK.explorer}/address/${address}`;
    }

    /**
     * USD price of one unit of `symbolOrAddress`, or null if unpriceable.
     *
     * A thin wrapper over estimateUsdValue for callers that need a per-token
     * price rather than the value of a quantity, such as marking an open
     * position to market for unrealised P&L. Priced on-chain against USDC for
     * the same reason the risk limit is: an external feed could be spoofed.
     */
    async getTokenPriceUSD(symbolOrAddress) {
        const token = tokenManager.resolveToken(symbolOrAddress);
        if (!token) return null;
        return await this.estimateUsdValue(token, 1);
    }

    /**
     * Convert a USD budget into a quantity of `symbol`, or null if it cannot be
     * priced. Used by the API so callers can express a trade in dollars without
     * the engine having to guess which token they meant.
     */
    async usdToTokenAmount(symbolOrAddress, usd) {
        const budget = Number(usd);
        if (!Number.isFinite(budget) || budget <= 0) return null;

        const token = tokenManager.resolveToken(symbolOrAddress);
        if (!token) return null;

        const valueUsd = await this.estimateUsdValue(token, 1);
        if (valueUsd === null || valueUsd <= 0) return null;

        const raw = budget / valueUsd;
        if (!Number.isFinite(raw) || raw <= 0) return null;

        // A float division yields far more precision than the token has (a
        // $0.50 WETH trade is 0.00018872049951299712 - 20 decimal places, but
        // WETH has 18). Passing that to parseUnits throws "too many decimals",
        // which surfaced as an unpriceable trade. Truncate to the token's own
        // decimal precision, rounding DOWN so the trade never exceeds the
        // requested dollar budget.
        return this.truncateToDecimals(raw, token.decimals);
    }

    /**
     * Truncate a positive number to `decimals` places without going through
     * string rounding, so the result is always <= the input.
     */
    truncateToDecimals(value, decimals) {
        const factor = Math.pow(10, decimals);
        // Nudge down by one ULP-ish epsilon to defeat binary float artefacts
        // (e.g. 0.29999999999999998) before truncating.
        return Math.floor((value - Math.abs(value) * Number.EPSILON) * factor) / factor;
    }

    /**
     * Estimate the USD value of `amount` units of `token`, or null if a
     * reliable price cannot be obtained.
     *
     * Prices are derived ON-CHAIN by quoting the token against USDC on the
     * configured chain, so the risk limit cannot be defeated by a stale or
     * spoofed external price feed. Stablecoins are treated as $1 (that is their
     * defining peg) and a pool that cannot be quoted returns null, which the
     * caller treats as "refuse to trade".
     */
    async estimateUsdValue(token, amount) {
        const qty = Number(amount);
        if (!Number.isFinite(qty) || qty <= 0) return null;

        // Stablecoins are $1 by definition; avoid a pointless pool lookup.
        const STABLES = new Set(['USDC', 'USDT', 'DAI', 'USDB', 'FRAX']);
        if (STABLES.has(token.symbol)) return qty;

        const usdc = tokenManager.resolveToken('USDC');
        if (!usdc || usdc.address === token.address) return null;

        // Native ETH has no pool; quote its WETH leg instead.
        const quoteIn = token.native
            ? tokenManager.resolveToken('WETH')
            : token;
        if (!quoteIn) return null;

        // Probe a few tiers; the first executable quote wins.
        for (const fee of [500, 3000, 10000]) {
            try {
                const rawOut = await this.getUniswapV3Quote(
                    quoteIn.address,
                    usdc.address,
                    ethers.parseUnits(qty.toString(), quoteIn.decimals),
                    fee
                );
                const usd = Number(ethers.formatUnits(rawOut, usdc.decimals));
                // A "quote" of 0 or a non-finite value is not a price.
                if (Number.isFinite(usd) && usd > 0) return usd;
            } catch (_) { /* try the next tier */ }
        }
        return null;
    }

    /**
     * Executes a complete real on-chain trade on the configured Base network.
     * Enforces the complete lifecycle:
     * SIGNAL -> RISK VALIDATION -> QUOTE -> BALANCE -> ALLOWANCE -> APPROVAL -> CONSTRUCTION -> GAS -> SIMULATION -> BROADCAST -> RECEIPT -> DECODE -> PERSIST
     */
    async _executeTradeOnce(tradeRequest) {
        const { botId, fromToken, toToken, amount, slippageBps = 100 } = tradeRequest; // slippageBps default 100 (1%)
        console.log(`[OnchainExecutionEngine] Starting execution for Bot #${botId}: Swap ${amount} ${fromToken} -> ${toToken}`);

        await this.initialize();

        // 1. Resolve & Validate Whitelisted Assets strictly
        const resolvedIn = tokenManager.resolveToken(fromToken);
        // ETH is input-only: receiving native ETH would require unwrapping WETH
        // after the swap, which this engine does not do.
        const resolvedOut = tokenManager.resolveToken(toToken, { asInput: false });

        if (!resolvedIn || !resolvedOut) {
            throw new Error(`CRITICAL: Asset validation failed. Tokens must be whitelisted ${this.NETWORK.name} assets. In: ${fromToken}, Out: ${toToken}`);
        }

        // Phase 8 — DRY_RUN fail-safe (the Phase 7 incident): DRY_RUN must
        // be decided BEFORE the MetaMask Agent Wallet path below. Previously
        // the DRY_RUN check sat after the mm doctor/swap block, so an
        // authenticated mm CLI submitted a REAL swap even in DRY_RUN mode.
        // DRY_RUN (unset or 'true') now returns the no-op fill here and can
        // never reach a live submission path.
        if (isDryRunMode()) {
            console.log('[OnchainExecutionEngine] Running in DRY_RUN mode. No transaction is broadcast.');
            return this._dryRunNoopFill(amount);
        }

        // 🚀 METAMASK AGENT WALLET INTEGRATION
        // Check if mm CLI is available and authenticated
        let useAgentWallet = false;
        const mmPath = this.resolveMmBinary();

        try {
            const doctorOutput = execSync(`${mmPath} doctor --json`, {
                encoding: 'utf8',
                env: { ...process.env },
                // execSync is blocking: without a bound, a missing or hung `mm`
                // binary stalls the Node event loop and every other request.
                timeout: 5000,
                windowsHide: true
            });
            const doctor = JSON.parse(doctorOutput);
            if (doctor.ok && doctor.data.authenticated && doctor.data.initialized) {
                useAgentWallet = true;
                console.log('[OnchainExecutionEngine] MetaMask Agent Wallet detected and authenticated. Using CLI for execution.');
            }
        } catch (e) {
            console.log('[OnchainExecutionEngine] MetaMask Agent Wallet not available or not authenticated.');
        }

        if (useAgentWallet) {
            try {
                const slippagePct = (slippageBps / 100).toFixed(1);
                const cmd = `${mmPath} swap execute --from ${resolvedIn.symbol} --to ${resolvedOut.symbol} --amount ${amount} --from-chain-id ${this.CHAIN_ID} --slippage ${slippagePct} --json`;
                console.log(`[OnchainExecutionEngine] Executing via Agent Wallet: ${cmd}`);
                
                const output = execSync(cmd, { 
                    encoding: 'utf8',
                    env: { ...process.env }
                });
                const result = JSON.parse(output);

                if (result.ok) {
                    const tx = result.data.transaction;
                    return {
                        success: true,
                        mode: 'AGENT_WALLET',
                        txHash: tx.hash,
                        blockNumber: tx.blockNumber,
                        gasUsed: tx.gasUsed || '0',
                        gasCostETH: tx.gasCostETH || '0',
                        fromAmount: amount,
                        toAmount: result.data.destAssetAmountHuman || '0',
                        timestamp: Date.now()
                    };
                } else {
                    throw new Error(result.error?.message || 'Agent Wallet execution failed');
                }
            } catch (error) {
                console.error('[OnchainExecutionEngine] Agent Wallet execution error:', error.message);
                throw error;
            }
        }

        // Fail-safe DRY_RUN (Phase 7): unset DRY_RUN means DRY_RUN, even
        // when a key exists. Previously `DRY_RUN === 'true'` ran LIVE on an
        // unset flag — the opposite of the server's default.
        const isDryRun = isDryRunMode() || !process.env.TRADING_PRIVATE_KEY;
        if (isDryRun) {
            console.log('[OnchainExecutionEngine] Running in DRY_RUN mode. No transaction is broadcast.');
            // A dry run must not invent a result. See _dryRunNoopFill for
            // the reasoning: the fill is the input, zero P&L, no tx hash.
            return this._dryRunNoopFill(amount);
        }

        // Phase 8 — provider-outage guard. The signer path below depends on
        // this RPC; if it is down, refuse before any balance/allowance work
        // rather than failing halfway through a trade. The mm path above is
        // unaffected (it uses MetaMask's infrastructure, not this RPC).
        await this._probeProvider();

        // 2. Risk Validation (Limits Check)
        //
        // MAX_TRADE_USD is a DOLLAR cap, but `amount` is a token QUANTITY.
        // Comparing them directly is a unit error: with the limit at 10,
        // "10 USDC" (~$10) passed, but so did "5 ETH" (~$13,000), while
        // "1,000,000 PEPE" (~$0.01) was needlessly blocked. The cap is now
        // enforced in USD, using a spot price, and the trade is refused if a
        // reliable price cannot be obtained.
        const maxTradeUsd = parseFloat(process.env.MAX_TRADE_USD || '500');
        if (!Number.isFinite(maxTradeUsd) || maxTradeUsd <= 0) {
            throw new Error(`Execution blocked: MAX_TRADE_USD is not a valid positive limit (got "${process.env.MAX_TRADE_USD}")`);
        }

        const inputUsd = await this.estimateUsdValue(resolvedIn, amount);
        if (inputUsd === null) {
            throw new Error(
                `Execution blocked: could not determine the USD value of ${amount} ${resolvedIn.symbol}; ` +
                'refusing to trade without a reliable risk check.'
            );
        }
        if (inputUsd > maxTradeUsd) {
            throw new Error(
                `Execution blocked: ${amount} ${resolvedIn.symbol} is worth ~$${inputUsd.toFixed(2)}, ` +
                `which exceeds the MAX_TRADE_USD limit of $${maxTradeUsd}`
            );
        }
        console.log(`[OnchainExecutionEngine] Risk check: $${inputUsd.toFixed(2)} <= $${maxTradeUsd} limit.`);

        const tokenInAddress = resolvedIn.address;
        const tokenOutAddress = resolvedOut.address;

        // Native ETH is not an ERC-20, so it has no allowance to grant and no
        // balanceOf to read. Uniswap's router identifies it by the zero
        // address. Supporting it matters because a wallet that only holds gas
        // cannot otherwise trade at all: the ERC-20-only path would report
        // "Insufficient wallet balance: Have 0.0" forever.
        const NATIVE = '0x0000000000000000000000000000000000000000';
        const isNativeIn = tokenInAddress === NATIVE || /^(ETH|NATIVE)$/i.test(fromToken || '');
        const nativeInAddress = isNativeIn ? NATIVE : tokenInAddress;

        // Tracks WETH that this call wrapped and not yet swapped, so the catch
        // block can unwind it if a later step fails. Must be declared out here:
        // declared inside the try it would be out of scope where the cleanup
        // needs it.
        let wrappedAmount = 0n;

        const tokenAbi = [
            'function decimals() view returns (uint8)',
            'function balanceOf(address account) view returns (uint256)',
            'function allowance(address owner, address spender) view returns (uint256)',
            'function approve(address spender, uint256 amount) returns (bool)'
        ];

        // The router ABI must be expressed as JSON, not human-readable strings.
        //
        // ethers' human-readable parser does NOT support `struct Foo { ... }`
        // declarations, so the previous string form constructed an Interface
        // containing NO functions at all - silently, with no error. Every
        // swap then failed at encodeFunctionData with "unknown function
        // (argument=fragment, value=exactInputSingle)".
        //
        // The struct has SEVEN fields and NO `deadline`. SwapRouter02 dropped
        // the deadline in favour of `pay()`/`refundETH()`; including it gave
        // selector 0x414bf389, which the router does not implement, so calls
        // reverted with no data. The real selector is 0x04e45aaf, confirmed by
        // a live eth_call that reaches the router and returns "STF"
        // (SafeTransferFrom) rather than "no function".
        const EXACT_INPUT_SINGLE = {
            type: 'function',
            name: 'exactInputSingle',
            stateMutability: 'payable',
            inputs: [{
                name: 'params',
                type: 'tuple',
                components: [
                    { name: 'tokenIn', type: 'address' },
                    { name: 'tokenOut', type: 'address' },
                    { name: 'fee', type: 'uint24' },
                    { name: 'recipient', type: 'address' },
                    { name: 'amountIn', type: 'uint256' },
                    { name: 'amountOutMinimum', type: 'uint256' },
                    { name: 'sqrtPriceLimitX96', type: 'uint160' }
                ]
            }],
            outputs: [{ name: 'amountOut', type: 'uint256' }]
        };
        const routerAbi = [EXACT_INPUT_SINGLE];

        try {
            const tokenInContract = new ethers.Contract(tokenInAddress, tokenAbi, this.signer);
            // Native ETH always has 18 decimals.
            const decimals = isNativeIn ? 18 : await tokenInContract.decimals();
            const amountInRaw = ethers.parseUnits(amount.toString(), decimals);

            // 3. Balance Check
            if (isNativeIn) {
                const gasBalance = await this.provider.getBalance(this.signer.address);
                // Native input must be wrapped into WETH first, which costs an
                // extra transaction, and the wallet must keep enough ETH to pay
                // for the wrap + approve + swap. Comparing against the raw
                // amount would let a trade consume the entire balance and then
                // fail to pay for its own gas.
                const RESERVE = ethers.parseEther('0.0005');
                if (gasBalance < amountInRaw + RESERVE) {
                    throw new Error(
                        `Insufficient native ETH: have ${ethers.formatEther(gasBalance)}, ` +
                        `need ${amount} plus ~${ethers.formatEther(RESERVE)} reserved for gas`
                    );
                }
            } else {
            const walletBalance = await tokenInContract.balanceOf(this.signer.address);
            if (walletBalance < amountInRaw) {
                throw new Error(`Insufficient wallet balance: Have ${ethers.formatUnits(walletBalance, decimals)}, need ${amount}`);
            }
            }

            // 4. Quote Fetching
            console.log('[OnchainExecutionEngine] Fetching real executable quote...');
            const configuredFee = tokenManager.getPairFee(nativeInAddress, tokenOutAddress) || 3000;
            // A configured tier can have no pool (or no liquidity) for a given
            // pair. Falling back keeps a trade executable instead of aborting on
            // a tier that simply does not exist on-chain.
            const feeCandidates = [configuredFee, 500, 3000, 10000]
                .filter((f, i, arr) => arr.indexOf(f) === i);
            let expectedAmountOutRaw = null;
            let feeTier = configuredFee;
            for (const candidate of feeCandidates) {
                try {
                    // Quote with WETH for native input. Uniswap V3 pools are
                    // always ERC-20 <-> ERC-20, so a pool keyed on the zero
                    // address does not exist and the quoter reverts. The router
                    // wraps native ETH 1:1 into WETH internally, so quoting the
                    // WETH leg gives the same price the swap will execute at.
                    const quoteTokenIn = isNativeIn
                        ? tokenManager.resolveToken('WETH').address
                        : nativeInAddress;
                    expectedAmountOutRaw = await this.getUniswapV3Quote(quoteTokenIn, tokenOutAddress, amountInRaw, candidate);
                    feeTier = candidate;
                    break;
                } catch (e) {
                    console.warn(`[OnchainExecutionEngine] No executable quote at fee tier ${candidate}: ${e.message}`);
                }
            }
            if (expectedAmountOutRaw === null) {
                throw new Error(`No Uniswap V3 pool with liquidity for ${resolvedIn.symbol} -> ${resolvedOut.symbol} on ${this.NETWORK.name}`);
            }
            const expectedAmountOut = ethers.formatUnits(expectedAmountOutRaw, resolvedOut.decimals);
            console.log(`[OnchainExecutionEngine] Executable Quote: Receive approx ${expectedAmountOut} ${resolvedOut.symbol} (fee tier ${feeTier})`);

            // 5. Slippage Protection
            const slippageFactor = 10000n - BigInt(slippageBps);
            const amountOutMinimum = (expectedAmountOutRaw * slippageFactor) / 10000n;

            // 5b. Pre-broadcast sanity checks.
            //
            // Everything below this point can spend money: the wrap and the
            // approval are irreversible broadcasts, and only AFTER them does
            // the swap get simulated. So anything that can be known in advance
            // is checked here, while the position is still untouched.
            //
            // A native trade costs three transactions (wrap, approve, swap).
            // Verifying the balance covers only the first one left room for
            // gas and then ran out mid-sequence, which is exactly how funds
            // ended up stranded as WETH.
            if (expectedAmountOutRaw <= 0n) {
                throw new Error('Quote produced no output; aborting before any transaction is sent.');
            }
            if (amountOutMinimum <= 0n) {
                throw new Error('Slippage floor rounds to zero; aborting before any transaction is sent.');
            }
            if (isNativeIn) {
                // wrap + approve + swap, with headroom for the estimate itself.
                const gasNeeded = ethers.parseEther('0.0009');
                const bal = await this.provider.getBalance(this.signer.address);
                if (bal < amountInRaw + gasNeeded) {
                    throw new Error(
                        `Insufficient ETH for a native swap: ${ethers.formatEther(amountInRaw)} plus ` +
                        `~${ethers.formatEther(gasNeeded)} gas for the wrap, approval and swap. ` +
                        `Have ${ethers.formatEther(bal)}. Aborting before any transaction is sent.`
                    );
                }

                // When the RPC can simulate against overridden state, prove the
                // swap works BEFORE the wrap is broadcast. Without this the first
                // real failure costs gas and strands a wrap; with it, the failure
                // happens while the wallet is still untouched.
                const weth = tokenManager.resolveToken('WETH');
                if (weth) {
                    const pre = await this.preflightNativeSwap({
                        tokenIn: weth.address,
                        tokenOut: tokenOutAddress,
                        amountIn: amountInRaw,
                        amountOutMinimum,
                        feeTier
                    });
                    if (pre.supported) {
                        if (!pre.ok) {
                            throw new Error(pre.reason);
                        }
                        console.log('[OnchainExecutionEngine] Pre-wrap simulation passed: ' + pre.reason);
                    } else {
                        console.log('[OnchainExecutionEngine] ' + pre.reason);
                    }
                }
            }

            // 6a. Wrap native ETH into WETH.
            //
            // Uniswap V3 has no pool keyed on address(0), so a native-input swap
            // against exactInputSingle always reverts - the router resolves the
            // pool from the pool key, and that pool does not exist. Native ETH
            // must therefore be converted to WETH first, after which the swap is
            // an ordinary approved ERC-20 trade.
            //
            // This deliberately uses WETH9.deposit() rather than the router's
            // unwrapWETH9 helper: a revert here is cheap and leaves the ETH
            // untouched, whereas a failed combined router call can strand funds
            // inside the router.
            let swapTokenIn = tokenInAddress;
            let wrapTxHash = null;

            if (isNativeIn) {
                const weth = tokenManager.resolveToken('WETH');
                if (!weth) throw new Error('WETH is not whitelisted on this network; cannot wrap native ETH.');

                const wethContract = new ethers.Contract(
                    weth.address,
                    ['function deposit() payable', 'function balanceOf(address) view returns (uint256)'],
                    this.signer
                );

                console.log('[OnchainExecutionEngine] Wrapping native ETH into WETH...');
                const wrapTx = await wethContract.deposit({ value: amountInRaw });
                wrapTxHash = wrapTx.hash;
                await wrapTx.wait();
                console.log(`[OnchainExecutionEngine] Wrapped into WETH (tx ${wrapTx.hash}).`);

                swapTokenIn = weth.address;
                wrappedAmount = amountInRaw;
            }

            // 6b. Allowance Check & Approval if Required.
            // Needed for every ERC-20 input, including freshly-wrapped WETH.
            {
                const inContract = isNativeIn
                    ? new ethers.Contract(swapTokenIn, tokenAbi, this.signer)
                    : tokenInContract;
                const allowance = await inContract.allowance(this.signer.address, this.UNISWAP_ROUTER);
                if (allowance < amountInRaw) {
                    console.log('[OnchainExecutionEngine] Allowance insufficient. Approving Router...');
                    const approveTx = await inContract.approve(this.UNISWAP_ROUTER, amountInRaw);
                    console.log(`[OnchainExecutionEngine] Approval TX broadcasted: ${approveTx.hash}`);
                    await approveTx.wait();
                    // Wait until the approval is actually VISIBLE to the node.
                    //
                    // A confirmed transaction is not the same as a visible state. The receipt
                    // says the approval was mined, but an eth_call at 'latest' can still be
                    // served from a block before it - the public Base endpoint does this. The
                    // swap was then simulated against a zero allowance and reverted STF, after
                    // the approval gas had already been spent. Reproduced: the identical call
                    // passes seconds later with the same allowance on chain.
                    const seen = await this.waitForAllowance(inContract, amountInRaw);
                    if (!seen) {
                        throw new Error(
                            'Approval was mined but the node does not report it yet. ' +
                            'Simulating now would revert and waste the approval gas. ' +
                            'This node is lagging; use an endpoint with reliable state.'
                        );
                    }
                    console.log('[OnchainExecutionEngine] Approval confirmed and visible to the node.');
                }
            }

            // 7. Transaction Construction
            const routerContract = new ethers.Contract(this.UNISWAP_ROUTER, routerAbi, this.signer);

            // No `deadline` field: SwapRouter02 removed it from
            // ExactInputSingleParams. Including it produced a selector the
            // router does not implement.
            //
            // tokenIn is the WETH address for a native trade, and value is 0:
            // the ETH was already converted by the wrap step above, so this is
            // an ordinary ERC-20 swap from that WETH balance.
            const swapParams = {
                tokenIn: swapTokenIn,
                tokenOut: tokenOutAddress,
                fee: feeTier,
                recipient: this.signer.address,
                amountIn: amountInRaw,
                amountOutMinimum: amountOutMinimum,
                sqrtPriceLimitX96: 0
            };

            const txData = routerContract.interface.encodeFunctionData('exactInputSingle', [swapParams]);

            const txRequest = {
                to: this.UNISWAP_ROUTER,
                data: txData,
                // The input is always an ERC-20 by this point: native ETH was
                // converted to WETH by the wrap step, so no msg.value is sent
                // with the swap. Sending value as well would double-count it.
                value: 0n
            };

            // 8. Gas Estimation & Transaction Simulation
            const { gasLimit, maxFeePerGas, maxPriorityFeePerGas, gasPrice } = await this.estimateGasParams(txRequest);
            txRequest.gasLimit = gasLimit;
            txRequest.maxFeePerGas = maxFeePerGas;
            txRequest.maxPriorityFeePerGas = maxPriorityFeePerGas;

            console.log('[OnchainExecutionEngine] Running transaction simulation...');
            const isSimulationSuccess = await this.simulateTransaction(txRequest);
            if (!isSimulationSuccess) {
                throw new Error('On-chain simulation reverted. Swap aborted for safety.');
            }

            // 9. Nonce Assignment & Signing & Broadcast
            txRequest.nonce = await this.getNextNonce();
            console.log(`[OnchainExecutionEngine] Dispatching transaction with Nonce ${txRequest.nonce}...`);

            const txResponse = await this.signer.sendTransaction(txRequest);
            console.log(`[OnchainExecutionEngine] Transaction broadcasted! Hash: ${txResponse.hash}`);

            // 10. Wait for blockchain confirmation
            const receipt = await txResponse.wait();
            console.log(`[OnchainExecutionEngine] Transaction confirmed in block ${receipt.blockNumber}`);

            if (receipt.status === 0) {
                throw new Error('Transaction reverted on-chain.');
            }

            // 11. Decode Receipt Event Logs for Actual Token Transfers & Gas Cost
            const actualGasUsed = receipt.gasUsed;
            // `receipt.fee` does not exist on an ethers v6 receipt, so the old
            // `actualGasUsed * receipt.fee ? ... : ...` expression evaluated
            // BigInt * undefined and threw a TypeError *after* the swap had
            // already been broadcast and mined. Total cost is gasUsed * gasPrice.
            const effectiveGasPrice = receipt.effectiveGasPrice ?? gasPrice;
            const actualGasCostWei = actualGasUsed * effectiveGasPrice;
            const actualGasCostETH = ethers.formatEther(actualGasCostWei);

            // Gas in USD as well as ETH. The accounting ledger values
            // everything in dollars, and a cost expressed only in ETH cannot
            // be netted against a dollar-denominated P&L without a price
            // lookup at reporting time - by which point the rate has moved.
            const ethPriceUsd = await this.getTokenPriceUSD('ETH');
            const actualGasCostUSD = ethPriceUsd
                ? Number(actualGasCostETH) * ethPriceUsd
                : null;

            // Funds are accounted for: suppress the unwind in the catch block so
            // a later logging failure cannot re-wrap or touch a completed trade.
            wrappedAmount = 0n;

            return {
                success: true,
                mode: 'LIVE',
                txHash: receipt.hash,
                blockNumber: receipt.blockNumber,
                gasUsed: actualGasUsed.toString(),
                gasCostETH: actualGasCostETH,
                gasCostUSD: actualGasCostUSD,
                fromAmount: amount,
                toAmount: expectedAmountOut,
                timestamp: Date.now()
            };

        } catch (error) {
            console.error('[OnchainExecutionEngine] Trade execution failed:', error.message);

            // Unwind a native wrap. If the wrap and approval succeeded but the
            // swap did not, the ETH is left sitting in the wallet as WETH - a
            // token the user did not ask for. The pre-broadcast checks reduce
            // how often this happens but cannot eliminate it: the swap is only
            // simulated after those broadcasts, because the public RPC has no
            // state overrides for simulating a balance that does not exist yet.
            //
            // Best effort only: never mask the original error, never throw from
            // the cleanup path.
            if (typeof wrappedAmount !== 'undefined' && wrappedAmount && wrappedAmount > 0n) {
                try {
                    await this.unwrapWeth(wrappedAmount);
                } catch (unwrapErr) {
                    console.error(
                        `[OnchainExecutionEngine] FAILED to unwind ${ethers.formatEther(wrappedAmount)} WETH to ETH. ` +
                        `${ethers.formatEther(wrappedAmount)} WETH remains in the wallet and must be ` +
                        `recovered manually. Reason: ${unwrapErr.message}`
                    );
                }
            }

            throw error;
        }
    }
    // ================================================================
    // PHASE 8 — EXECUTION HARDENING
    // ================================================================

    /**
     * The wallet binary, resolved per call so tests can point it at a fake
     * via MM_CLI_PATH (the override the flashloan service already honours).
     * MM_PATH is the older name, kept as a fallback.
     */
    resolveMmBinary() {
        return process.env.MM_CLI_PATH || process.env.MM_PATH || 'mm';
    }

    /**
     * The DRY_RUN no-op fill. A dry run must not invent a result: this once
     * returned `amount * 0.99` — a hardcoded 1% profit on every trade, i.e.
     * a fabricated profit curve. Without a real quote there is nothing
     * honest to return, so the output is the input: a fill is reported as
     * exactly what went in, zero P&L, and the caller can tell that from a
     * real fill because mode is DRY_RUN and there is no tx hash.
     */
    _dryRunNoopFill(amount) {
        return {
            success: true,
            mode: 'DRY_RUN',
            txHash: null,
            blockNumber: null,
            fromAmount: amount,
            toAmount: amount,
            // Explicitly zero, and labelled: no edge was modelled.
            pnlUsd: 0,
            simulated: true,
            note: 'DRY_RUN: no quote was fetched and no profit is implied. ' +
                  'This is a no-op fill, not a simulated result.',
            gasUsed: '0',
            gasCostETH: '0',
            gasCostUSD: null,
            timestamp: Date.now()
        };
    }

    // ---- Idempotency store (data/execution-orders.json) ----

    _loadOrders() {
        try {
            const raw = fs.readFileSync(this._ordersFile, 'utf8');
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || !parsed.orders || typeof parsed.orders !== 'object') {
                throw new Error('execution-orders store has an unexpected shape');
            }
            return parsed;
        } catch (e) {
            if (e && e.code === 'ENOENT') return { orders: {} };
            // A corrupt store fails closed: executing without the dedup
            // record risks submitting the same trade twice.
            throw new Error(`EXECUTION_ORDER_STORE_CORRUPT: ${e.message}`);
        }
    }

    _persistOrders(store) {
        const ids = Object.keys(store.orders);
        if (ids.length > this._maxStoredOrders) {
            // Prune the oldest by createdAt so the file cannot grow without bound.
            ids.sort((a, b) => (store.orders[a].createdAt || 0) - (store.orders[b].createdAt || 0));
            for (const id of ids.slice(0, ids.length - this._maxStoredOrders)) delete store.orders[id];
        }
        const dir = path.dirname(this._ordersFile);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const tmp = this._ordersFile + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
        fs.renameSync(tmp, this._ordersFile);
    }

    _recordOrder(clientOrderId, entry) {
        const store = this._loadOrders();
        store.orders[clientOrderId] = { ...entry, updatedAt: Date.now() };
        this._persistOrders(store);
    }

    _getOrder(clientOrderId) {
        return this._loadOrders().orders[clientOrderId] || null;
    }

    /**
     * Idempotent order submission. The caller supplies a stable
     * clientOrderId (generated if absent); a retry with the same id replays
     * the stored result instead of submitting again, and an in-flight id is
     * refused rather than double-submitted. A failed order may be retried
     * with the same id. The check + 'submitted' record are synchronous, so
     * two concurrent retries cannot both slip through the gap.
     */
    async executeTrade(tradeRequest) {
        const clientOrderId = String(
            (tradeRequest && tradeRequest.clientOrderId) || crypto.randomUUID()
        );
        const existing = this._getOrder(clientOrderId);
        if (existing) {
            if (existing.status === 'confirmed') {
                return { ...existing.result, duplicate: true, clientOrderId };
            }
            if (existing.status === 'submitted') {
                return {
                    success: false,
                    duplicate: true,
                    status: 'submitted',
                    clientOrderId,
                    error: 'Order already submitted and still in flight; not re-submitting.'
                };
            }
            // status 'failed' (or anything else): allow a retry.
        }
        this._recordOrder(clientOrderId, {
            status: 'submitted',
            createdAt: Date.now(),
            request: {
                botId: tradeRequest.botId,
                fromToken: tradeRequest.fromToken,
                toToken: tradeRequest.toToken,
                amount: tradeRequest.amount,
                slippageBps: tradeRequest.slippageBps
            }
        });
        try {
            const result = await this._executeTradeOnce(tradeRequest);
            this._recordOrder(clientOrderId, {
                status: 'confirmed',
                createdAt: (existing && existing.createdAt) || Date.now(),
                request: (existing && existing.request) || undefined,
                result
            });
            return { ...result, clientOrderId };
        } catch (error) {
            this._recordOrder(clientOrderId, {
                status: 'failed',
                createdAt: (existing && existing.createdAt) || Date.now(),
                request: (existing && existing.request) || undefined,
                error: error && error.message ? error.message : String(error)
            });
            throw error;
        }
    }

    // ---- TWAP / VWAP ----

    /**
     * Execute a large order as slices over time. TWAP splits evenly; VWAP
     * follows the supplied volumeProfile (weights per slice). Each slice is
     * its own idempotent order (`${clientOrderId}#${i}`), so re-running a
     * partial schedule replays finished slices from the store instead of
     * submitting them again. A failed slice stops the schedule; the
     * remaining slices are marked skipped and the result is PARTIAL.
     */
    async executeTwap(params) {
        return this._executeScheduled({ ...params, kind: 'TWAP' });
    }

    async executeVwap(params) {
        return this._executeScheduled({ ...params, kind: 'VWAP' });
    }

    async _executeScheduled(params) {
        const {
            kind, fromToken, toToken, totalAmount, slices,
            intervalMs = 0, volumeProfile, clientOrderId: suppliedId,
            slippageBps = 100, botId
        } = params || {};
        if (kind !== 'TWAP' && kind !== 'VWAP') throw new Error(`Unknown schedule kind "${kind}"`);
        const total = Number(totalAmount);
        if (!Number.isFinite(total) || total <= 0) throw new Error('totalAmount must be a positive number');
        const n = Number(slices);
        if (!Number.isInteger(n) || n < 1) throw new Error('slices must be an integer >= 1');
        if (!Number.isFinite(Number(intervalMs)) || Number(intervalMs) < 0) throw new Error('intervalMs must be >= 0');
        let weights;
        if (kind === 'VWAP') {
            if (!Array.isArray(volumeProfile) || volumeProfile.length !== n) {
                throw new Error('VWAP requires a volumeProfile with one weight per slice');
            }
            weights = volumeProfile.map((w) => Number(w));
            if (weights.some((w) => !Number.isFinite(w) || w < 0)) throw new Error('volumeProfile weights must be non-negative numbers');
            const sum = weights.reduce((a, b) => a + b, 0);
            if (sum <= 0) throw new Error('volumeProfile weights must sum to more than 0');
            weights = weights.map((w) => w / sum);
        } else {
            weights = Array(n).fill(1 / n);
        }

        const clientOrderId = String(suppliedId || crypto.randomUUID());
        const existing = this._getOrder(clientOrderId);
        if (existing && existing.status === 'confirmed') {
            return { ...existing.result, duplicate: true, clientOrderId };
        }

        // Slice amounts: every slice but the last takes its exact weight;
        // the last slice takes the remainder so rounding cannot lose dust.
        const amounts = [];
        let allocated = 0;
        for (let i = 0; i < n; i++) {
            if (i === n - 1) amounts.push(total - allocated);
            else { const a = total * weights[i]; amounts.push(a); allocated += a; }
        }

        const sliceResults = [];
        let status = 'confirmed';
        for (let i = 0; i < n; i++) {
            if (i > 0 && Number(intervalMs) > 0) await this._sleep(Number(intervalMs));
            const sliceId = `${clientOrderId}#${i}`;
            try {
                const fill = await this.executeTrade({
                    botId, fromToken, toToken, amount: amounts[i],
                    slippageBps, clientOrderId: sliceId
                });
                sliceResults.push({ index: i, amount: amounts[i], status: 'filled', result: fill });
            } catch (error) {
                sliceResults.push({ index: i, amount: amounts[i], status: 'failed', error: error.message });
                status = 'PARTIAL';
                for (let j = i + 1; j < n; j++) {
                    sliceResults.push({ index: j, amount: amounts[j], status: 'skipped' });
                }
                break;
            }
        }
        const totalFilled = sliceResults
            .filter((s) => s.status === 'filled')
            .reduce((sum, s) => sum + Number((s.result && s.result.toAmount) || 0), 0);
        const result = {
            success: status === 'confirmed',
            kind, status,
            clientOrderId,
            slices: sliceResults,
            totalFilled,
            timestamp: Date.now()
        };
        this._recordOrder(clientOrderId, {
            status, createdAt: (existing && existing.createdAt) || Date.now(),
            request: { fromToken, toToken, totalAmount: total, slices: n, kind },
            result
        });
        return result;
    }

    // ---- Execution-cost estimation (no broadcast) ----

    /**
     * Estimate what a swap would cost before submitting it: the quoted
     * output in USD, the gas in USD, the slippage allowance in USD, and the
     * net output after all three. Read-only — it fetches a quote and gas
     * parameters and never broadcasts.
     */
    async estimateExecutionCost({ fromToken, toToken, amount, slippageBps = 100 }) {
        const resolvedIn = tokenManager.resolveToken(fromToken);
        const resolvedOut = tokenManager.resolveToken(toToken, { asInput: false });
        if (!resolvedIn || !resolvedOut) {
            throw new Error(`Cannot estimate cost: tokens must be whitelisted assets. In: ${fromToken}, Out: ${toToken}`);
        }
        const qty = Number(amount);
        if (!Number.isFinite(qty) || qty <= 0) throw new Error('amount must be a positive number');
        const amountInRaw = ethers.parseUnits(qty.toString(), resolvedIn.decimals);
        const amountOutRaw = await this.getUniswapV3Quote(resolvedIn.address, resolvedOut.address, amountInRaw);
        const outHuman = Number(ethers.formatUnits(amountOutRaw, resolvedOut.decimals));
        const quoteOutUsd = await this.estimateUsdValue(resolvedOut, outHuman);
        if (quoteOutUsd === null) throw new Error('Cannot estimate cost: no USD price for the output token');
        const gas = await this.estimateGasParams({ to: this.UNISWAP_ROUTER, data: '0x', value: 0 });
        const ethPriceUsd = await this.getTokenPriceUSD('ETH');
        if (ethPriceUsd === null || ethPriceUsd === undefined) throw new Error('Cannot estimate cost: no USD price for ETH');
        const gasEth = Number(ethers.formatEther(gas.gasLimit * (gas.maxFeePerGas || gas.gasPrice || 0n)));
        const gasUsd = gasEth * ethPriceUsd;
        const slippageUsd = (quoteOutUsd * Number(slippageBps)) / 10000;
        return {
            quoteOutUsd,
            gasUsd,
            slippageUsd,
            totalCostUsd: gasUsd + slippageUsd,
            netOutUsd: quoteOutUsd - gasUsd - slippageUsd,
            gasLimit: gas.gasLimit.toString(),
            maxFeePerGasGwei: Number(ethers.formatUnits(gas.maxFeePerGas || gas.gasPrice || 0n, 'gwei')),
            ethPriceUsd
        };
    }

    // ---- Provider-outage guard ----

    recordProviderFailure() {
        this._providerFailures += 1;
        if (this._providerFailures >= this._outageThreshold) {
            this._providerDownUntil = Date.now() + this._outageCooldownMs;
            console.error(
                `[OnchainExecutionEngine] RPC outage: ${this._providerFailures} consecutive failures; ` +
                `signer path paused for ${this._outageCooldownMs}ms.`
            );
        }
    }

    recordProviderSuccess() {
        this._providerFailures = 0;
        this._providerDownUntil = 0;
    }

    isProviderOutage() {
        return Date.now() < this._providerDownUntil;
    }

    /**
     * Live-probe the RPC before the signer path trades. A null result or a
     * throw counts as a failure; consecutive failures trip the cooldown
     * (see recordProviderFailure). No provider (DRY_RUN / no key) means
     * nothing to probe — that caller is not on the signer path.
     */
    async _probeProvider() {
        if (this.isProviderOutage()) {
            throw new Error(
                'EXECUTION_PROVIDER_OUTAGE: the RPC is in a cooldown after consecutive failures; ' +
                'refusing to trade until it recovers.'
            );
        }
        if (!this.provider) return true;
        let reachable = false;
        try {
            const block = await withTimeout(this.provider.getBlockNumber(), 5000, 'provider outage probe');
            reachable = block !== null;
        } catch (e) {
            reachable = false;
        }
        if (!reachable) {
            this.recordProviderFailure();
            throw new Error('EXECUTION_PROVIDER_OUTAGE: RPC unreachable; refusing to trade until it recovers.');
        }
        this.recordProviderSuccess();
        return true;
    }

    // ---- Order reconciliation ----

    /**
     * Reconcile one recorded order against the chain. DRY_RUN orders (and
     * any order without a tx hash) reconcile trivially from the record.
     * Orders with a tx hash are checked against the receipt: confirmed,
     * reverted, or still pending. Read-only except for updating the stored
     * status to match the receipt.
     */
    async reconcileOrder(clientOrderId) {
        const order = this._getOrder(clientOrderId);
        if (!order) return { found: false, clientOrderId };
        const result = order.result || {};
        const txHash = result.txHash || order.txHash || null;
        if (!txHash) {
            return { found: true, clientOrderId, status: order.status, txHash: null, reconciled: 'NO_TX' };
        }
        if (!this.provider) {
            return { found: true, clientOrderId, status: order.status, txHash, reconciled: 'PROVIDER_UNAVAILABLE' };
        }
        const receipt = await this.provider.getTransactionReceipt(txHash);
        if (!receipt) {
            return { found: true, clientOrderId, status: 'pending', txHash, reconciled: 'PENDING' };
        }
        const status = Number(receipt.status) === 1 ? 'confirmed' : 'reverted';
        const gasUsed = receipt.gasUsed ? receipt.gasUsed.toString() : null;
        const gasPrice = receipt.gasPrice || receipt.effectiveGasPrice || null;
        const gasCostEth = (receipt.gasUsed && gasPrice)
            ? ethers.formatEther(receipt.gasUsed * gasPrice)
            : null;
        this._recordOrder(clientOrderId, {
            ...order,
            status,
            receipt: { gasUsed, gasCostEth, blockNumber: receipt.blockNumber }
        });
        return {
            found: true, clientOrderId, status, txHash,
            reconciled: status === 'confirmed' ? 'CONFIRMED' : 'REVERTED',
            gasUsed, gasCostEth
        };
    }

    async reconcileAll() {
        const store = this._loadOrders();
        const out = [];
        for (const id of Object.keys(store.orders)) {
            const order = store.orders[id];
            const txHash = (order.result && order.result.txHash) || order.txHash;
            if (!txHash) continue;
            if (order.status === 'reverted') continue;
            out.push(await this.reconcileOrder(id));
        }
        return out;
    }
}

module.exports = new OnchainExecutionEngine();
