/**
 * ARBITRAGE ENGINE (Backend)
 * Trade Arena • Autonomous cross-token arbitrage on Base Mainnet using MetaMask Agent Wallet
 */

const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);
const { ethers } = require('ethers');
const tokenManager = require('./TokenManager');
const flashloanService = require('./flashloanExecutionService');

class ArbitrageEngine {
    constructor() {
        this.isRunning = false;
        this.scanInterval = 15000; // 15 seconds
        this.minProfitUsd = 0.50; // Minimum profit to trigger trade
        this.tradeSizeUsd = 10;   // Default trade size in USDC
        // Phase 8: ONE size for the quote and the flash. Previously the
        // quote was for 0.001 of the token while the flash was 0.01 (10x),
        // so profitUsd (measured at 0.001) was passed as the gross profit
        // of a 0.01 flash and the premium was fudged with a *10. Quoting
        // at the flash size makes the profit, the premium and the flash all
        // refer to the same trade.
        this.quoteSize = '0.01';
    }

    // Phase 8: resolve the wallet binary per call so tests can point it at
    // a fake via MM_CLI_PATH (the override the flashloan service and the
    // on-chain engine already honour). MM_PATH is the older name, kept as
    // a fallback. The old module-level `mmPath` was evaluated once at
    // require time and could not be redirected.
    resolveMmBinary() {
        return process.env.MM_CLI_PATH || process.env.MM_PATH || 'mm';
    }

    async runMM(cmd) {
        try {
            const fullCmd = `${this.resolveMmBinary()} ${cmd} --json`;

            const { stdout } = await execPromise(fullCmd, { 
                env: { ...process.env },
                timeout: 15000 // 15s timeout
            });
            return JSON.parse(stdout);
        } catch (e) {
            try {
                return JSON.parse(e.stdout);
            } catch (parseErr) {
                console.error(`[ArbitrageEngine] mm ${cmd} failed:`, e.message);
                return null;
            }
        }
    }

    async start() {
        if (this.isRunning) return;
        this.isRunning = true;
        console.log('[ArbitrageEngine] Starting autonomous arbitrage scanner...');
        this.scanLoop();
    }

    stop() {
        this.isRunning = false;
    }

    async scanLoop() {
        while (this.isRunning) {
            try {
                if (this.isAgentReady) {
                    console.log('[ArbitrageEngine] Starting scan cycle...');
                    await this.findOpportunities();
                    console.log('[ArbitrageEngine] Scan cycle complete.');
                } else {
                    console.log('[ArbitrageEngine] Waiting for agent session to initialize...');
                }
            } catch (e) {
                console.error('[ArbitrageEngine] Scan error:', e.message);
            }
            await new Promise(r => setTimeout(r, this.scanInterval));
        }
    }

    async findOpportunities() {
        console.log('[ArbitrageEngine] Scanning for opportunities on Base...');
        
        // 1. Get prices for whitelisted tokens
        const assetIds = Object.values(tokenManager.whitelist)
            .map(t => `eip155:8453/erc20:${t.address.toLowerCase()}`)
            .concat(['eip155:8453/slip44:60']) // Add ETH
            .join(',');

        const priceResult = await this.runMM(`price spot --asset-ids "${assetIds}"`);
        if (!priceResult || !priceResult.ok) return;

        // 2. Simple Arbitrage Logic: Check if swapping A -> B -> A results in profit
        const tokens = ['ETH', 'USDC', 'cbBTC', 'SOL'];
        
        for (const tokenA of tokens) {
            for (const tokenB of tokens) {
                if (tokenA === tokenB) continue;

                // Check A -> B
                const quote = await this.runMM(`swap quote --from ${tokenA} --to ${tokenB} --amount ${this.quoteSize} --from-chain-id 8453`);
                if (quote && quote.ok) {
                    const priceImpact = parseFloat(quote.data.quote.priceData.priceImpact);
                    const profitUsd = parseFloat(quote.data.quote.priceData.totalToAmountUsd) - parseFloat(quote.data.quote.priceData.totalFromAmountUsd);
                    
                    if (profitUsd > this.minProfitUsd && priceImpact > -1) {
                        console.log(`[ArbitrageEngine] FOUND OPPORTUNITY: ${tokenA} -> ${tokenB} | Profit: $${profitUsd.toFixed(2)}`);
                        
                        // Construct opportunity object for flashloan service
                        const opportunity = {
                            chainId: 8453,
                            assetIn: tokenManager.resolveToken(tokenA)?.address,
                            assetOut: tokenManager.resolveToken(tokenB)?.address,
                            // Phase 2: the symbols the flashloan service
                            // uses to read live orderbook depth for the
                            // flashed asset before the risk gate runs.
                            tokenIn: tokenA,
                            tokenOut: tokenB,
                            flashAmount: ethers.parseUnits(this.quoteSize, tokenManager.resolveToken(tokenA)?.decimals || 18).toString(),
                            dexRoute: [tokenManager.resolveToken(tokenA)?.address, tokenManager.resolveToken(tokenB)?.address],
                            expectedProfitUsd: profitUsd,
                            estimatedGasUsd: 1.5, // Estimated gas for Base
                            // Phase 7: the cost components the risk gate
                            // needs to approve a flashloan trade. The premium
                            // is Aave v3's 0.09% on the flashed amount.
                            // Phase 8: the quote is now taken at the flash
                            // size (this.quoteSize), so the premium is
                            // computed on the from-leg value with no 10x
                            // fudge — the old code quoted 0.001, flashed
                            // 0.01, and multiplied the premium by 10 to
                            // compensate, while passing the 0.001-sized
                            // profit as the gross profit of the 0.01 flash.
                            // The quote is a live mm price, not a full
                            // simulation, so the source is 'mm-quote';
                            // slippage is not measured by the quote path, so
                            // it is left undefined and the gate flags it
                            // rather than vetoing.
                            grossProfitUsd: profitUsd,
                            premiumUsd: (parseFloat(quote.data.quote.priceData.totalFromAmountUsd) || 0) * 0.0009,
                            slippageUsd: undefined,
                            simulatedAt: Date.now(),
                            simulationSource: 'mm-quote',
                        };

                        const auditLog = (event, data) => {
                            console.log(`[Audit] ${event}:`, JSON.stringify(data));
                        };

                        try {
                            const result = await flashloanService.tryExecuteArbitrage(opportunity, { auditLog });
                            if (result.executed) {
                                console.log(`[ArbitrageEngine] Flashloan executed: ${result.result.data.transaction.hash}`);
                            }
                        } catch (err) {
                            console.error(`[ArbitrageEngine] Flashloan execution failed: ${err.message}`);
                        }
                    }
                }
            }
        }
    }

    async executeArbitrage(from, to, amount) {
        // Phase 8: this is a live-swap path (--yes executes). It is dead
        // code today (no callers), and it must never run unless live
        // execution is explicitly enabled — the same flag the flashloan
        // service honours. Without the gate, any future caller could
        // submit a real swap by accident.
        if (process.env.ENABLE_LIVE_EXECUTION !== 'true') {
            console.log('[ArbitrageEngine] Live execution is disabled; refusing to execute arbitrage.');
            return { executed: false, reason: 'LIVE_EXECUTION_DISABLED' };
        }
        console.log(`[ArbitrageEngine] EXECUTING ARBITRAGE: ${from} -> ${to} (${amount})`);
        const result = await this.runMM(`swap quote --from ${from} --to ${to} --amount ${amount} --from-chain-id 8453 --yes`);
        if (result && result.ok) {
            console.log(`[ArbitrageEngine] SUCCESS: Tx Hash ${result.data.transaction.hash}`);
            return { executed: true, result };
        } else {
            console.error('[ArbitrageEngine] EXECUTION FAILED');
            return { executed: false, reason: 'MM_FAILED', result };
        }
    }
}

module.exports = new ArbitrageEngine();
