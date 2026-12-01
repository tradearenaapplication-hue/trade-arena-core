/**
 * MoonPay Fiat On-Ramp Integration
 * Converts fiat → USDC on Base without user seeing blockchain complexity
 *
 * Setup:
 * 1. Sign up at https://www.moonpay.com
 * 2. Get API keys from dashboard
 * 3. Configure webhook for deposit notifications
 *
 * Deposit flow (UI fixes, 2026-12-01):
 *   openDepositFlow(amount)  — the $50/$100 buttons + retry path. Shows the
 *   fee breakdown, then opens the widget (SDK) or the buy page (fallback).
 *   retryDeposit()           — re-opens the last attempted amount.
 *
 * Honesty rules for this demo/paper build:
 *   - SANDBOX ONLY. The widget is opened only with a pk_test_ publishable
 *     key (server key from /api/config, else the bundled test key below).
 *     A pk_live_ key is refused outright — live deposits are disabled.
 *   - The widget's 'complete' event means the user finished checkout, NOT
 *     that USDC arrived. It only starts confirmation polling against the
 *     server's deployment events (fed by the MoonPay webhook). Nothing
 *     credits a balance and no bot is deployed until the server confirms.
 *   - If no key is configured anywhere, the buttons say so and open
 *     nothing. Nothing in this file ever fakes a successful deposit.
 */

// MoonPay test key for development (sandbox only — no real money moves
// with a pk_test_ key). A real key belongs in MOONPAY_API_KEY on the
// server; /api/config exposes it to the client as moonpayPublishableKey.
const MOONPAY_CONFIG = {
    apiKey: 'pk_test_5rdSBYM23wRwK1L3icX9RqYdypJ6jGEC',
    // TODO: Replace with your secret key for webhooks
    secretKey: 'YOUR_MOONPAY_SECRET_KEY',
    // Base mainnet
    network: 'base',
    // USDC on Base
    cryptoCurrency: 'usdc',
    // USD fiat
    fiatCurrency: 'usd',
    // Default deposit amount
    defaultAmount: 50,
    // Network fee (transparent to user)
    networkFee: 1.50,
};

// MoonPay state
let moonpaySession = null;
let pendingDeposit = null;
let lastDepositAmount = 50;

// Server key resolution (cached). The publishable key is public by design;
// the client asks the server for it so a real key never has to be baked
// into this file. Until the fetch settles, the bundled test key is the
// fallback — sandbox only, so the fallback can never move real money.
let moonpayServerKey = null;
let moonpayConfigPromise = null;

function resolveMoonPayApiKey(serverKey, bundledKey) {
    const s = typeof serverKey === 'string' ? serverKey.trim() : '';
    if (s.startsWith('pk_test_')) return { key: s, source: 'server', sandbox: true, liveBlocked: false };
    if (s.startsWith('pk_live_')) return { key: null, source: 'server', sandbox: false, liveBlocked: true };
    const b = typeof bundledKey === 'string' ? bundledKey.trim() : '';
    if (b.startsWith('pk_test_')) return { key: b, source: 'bundled', sandbox: true, liveBlocked: false };
    return { key: null, source: null, sandbox: false, liveBlocked: false };
}

// Fetch the server's publishable key once (3s timeout; on any failure the
// bundled sandbox test key is used). Resolves to the same shape as
// resolveMoonPayApiKey.
function ensureMoonPayConfig() {
    if (moonpayConfigPromise) return moonpayConfigPromise;
    moonpayConfigPromise = (async () => {
        let serverKey = null;
        try {
            if (typeof fetch === 'function') {
                const res = await Promise.race([
                    fetch('/api/config'),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('config timeout')), 3000))
                ]);
                if (res && res.ok) {
                    const cfg = await res.json();
                    if (cfg && typeof cfg.moonpayPublishableKey === 'string') {
                        serverKey = cfg.moonpayPublishableKey;
                    }
                }
            }
        } catch (e) {
            // Unreachable server or bad response: fall through to the
            // bundled sandbox key. The widget still cannot move real money.
            serverKey = null;
        }
        moonpayServerKey = serverKey;
        return resolveMoonPayApiKey(serverKey, MOONPAY_CONFIG.apiKey);
    })();
    return moonpayConfigPromise;
}

/**
 * Initialize MoonPay. Called once at app init (DOMContentLoaded, next to
 * privyInit). Loads the widget SDK and resolves the publishable key from
 * the server. Returns { isConfigured, isSandbox, mode, source } where
 * mode is 'sandbox' | 'live-blocked' | 'unconfigured'.
 */
async function moonpayInit() {
    console.log('[MoonPay] Initializing...');

    // Load MoonPay SDK if available
    loadMoonPayScript();

    const cfg = await ensureMoonPayConfig();
    updateMoonPayModeNote(cfg);

    return {
        isConfigured: !!cfg.key,
        isSandbox: cfg.sandbox,
        mode: cfg.liveBlocked ? 'live-blocked' : (cfg.key ? 'sandbox' : 'unconfigured'),
        source: cfg.source,
        defaultAmount: MOONPAY_CONFIG.defaultAmount,
        networkFee: MOONPAY_CONFIG.networkFee,
    };
}

// Honest one-line mode note in the deposit section, so the user can see
// whether deposits are sandbox, blocked, or unconfigured.
function updateMoonPayModeNote(cfg) {
    const note = (typeof document !== 'undefined') ? document.getElementById('moonpayModeNote') : null;
    if (!note) return;
    if (cfg.liveBlocked) {
        note.textContent = '⚠️ Live MoonPay deposits are disabled in this demo build.';
    } else if (cfg.key && cfg.source === 'server') {
        note.textContent = '🧪 MoonPay sandbox — test mode, no real money moves.';
    } else if (cfg.key) {
        note.textContent = '🧪 MoonPay sandbox (built-in test key) — test mode, no real money moves.';
    } else {
        note.textContent = '⚠️ MoonPay deposits are not configured yet.';
    }
}

/**
 * Load MoonPay widget script
 */
async function loadMoonPayScript() {
    return new Promise((resolve) => {
        if (window.MoonPayWidget) {
            resolve();
            return;
        }

        const script = document.createElement('script');
        script.src = 'https://cdn.moonpay.com/widget/v2.js';
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => {
            console.warn('[MoonPay] Failed to load widget SDK');
            resolve();
        };
        document.head.appendChild(script);
    });
}

/**
 * Show the fee breakdown box for the chosen amount.
 */
function showFeeBreakdown(amount) {
    const fees = getFeeBreakdown(amount);
    const set = (id, text) => {
        const el = (typeof document !== 'undefined') ? document.getElementById(id) : null;
        if (el) el.textContent = text;
    };
    set('depositAmountDisplay', '$' + fees.baseAmount.toFixed(2));
    set('moonpayFeeDisplay', '$' + fees.moonPayFee.toFixed(2));
    set('networkFeeDisplay', '$' + fees.networkFee.toFixed(2));
    set('totalAmountDisplay', '$' + fees.total.toFixed(2));
    const box = (typeof document !== 'undefined') ? document.getElementById('feeBreakdown') : null;
    if (box) box.style.display = 'block';
}

/**
 * Show the deposit error box (with the Retry button) and hide it again.
 */
function showDepositError(message) {
    const msg = (typeof document !== 'undefined') ? document.getElementById('errorMessage') : null;
    if (msg) msg.textContent = message;
    const box = (typeof document !== 'undefined') ? document.getElementById('depositError') : null;
    if (box) box.style.display = 'block';
}

function hideDepositError() {
    const box = (typeof document !== 'undefined') ? document.getElementById('depositError') : null;
    if (box) box.style.display = 'none';
}

function setDepositStatus(text) {
    const statusEl = (typeof document !== 'undefined') ? document.getElementById('cStatus') : null;
    if (statusEl) statusEl.innerHTML = text;
}

/**
 * Open the MoonPay deposit flow for an amount in USD.
 * Wired to the "Deposit $50" / "Deposit $100" buttons in index.html
 * (onclick="openDepositFlow(50/100)"). Previously this function did not
 * exist anywhere, so the buttons threw ReferenceError.
 *
 * Fail-closed: invalid amount, no signed-in wallet, a live key, or no
 * configured key all show an honest message and open nothing. Returns a
 * result object ({ success, ... }) so callers and tests can tell what
 * happened; the widget itself is async.
 */
async function openDepositFlow(amount) {
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0 || amt > 10000) {
        showDepositError('Enter a valid deposit amount.');
        return { success: false, error: 'Invalid amount' };
    }

    showFeeBreakdown(amt);
    hideDepositError();

    const cfg = await ensureMoonPayConfig();
    if (cfg.liveBlocked) {
        showDepositError('Live MoonPay deposits are disabled in this demo build.');
        return { success: false, error: 'Live deposits disabled' };
    }
    if (!cfg.key) {
        showDepositError('MoonPay deposits are not configured yet. Add a MoonPay publishable key (MOONPAY_API_KEY) on the server to enable deposits.');
        return { success: false, error: 'Not configured' };
    }

    const addr = (typeof getPrivyAddress === 'function' && getPrivyAddress())
        || (typeof window !== 'undefined' && window.currentUserAddress)
        || null;
    if (!addr) {
        showToast('Please sign in first', 'error');
        return { success: false, error: 'No wallet' };
    }

    const externalTransactionId = generateTransactionId();
    pendingDeposit = {
        walletAddress: addr,
        amount: amt,
        externalTransactionId: externalTransactionId,
        timestamp: Date.now(),
        status: 'pending',
    };
    lastDepositAmount = amt;
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('ta_lastDeposit', JSON.stringify({ amount: amt, externalTransactionId: externalTransactionId, timestamp: Date.now() }));
        }
    } catch (e) { /* storage unavailable: retry falls back to the default */ }

    moonpayBuyCrypto(addr, amt, externalTransactionId);
    return { success: true, amount: amt, externalTransactionId: externalTransactionId };
}

/**
 * Re-open the deposit flow with the last attempted amount (or $50 if
 * there is none). Wired to the "Retry Deposit" button in index.html
 * (onclick="retryDeposit()"). Previously this function did not exist
 * anywhere, so the button threw ReferenceError.
 */
async function retryDeposit() {
    let amt = 50;
    if (pendingDeposit && pendingDeposit.amount) {
        amt = pendingDeposit.amount;
    } else {
        try {
            if (typeof localStorage !== 'undefined') {
                const saved = JSON.parse(localStorage.getItem('ta_lastDeposit') || 'null');
                if (saved && Number(saved.amount) > 0) amt = Number(saved.amount);
            }
        } catch (e) { /* fall through to the default */ }
    }
    lastDepositAmount = amt;
    return openDepositFlow(amt);
}

/**
 * Open MoonPay buy widget
 * Pre-configured for USDC on Base
 */
function moonpayBuyCrypto(walletAddress, amount, externalTransactionId) {
    console.log('[MoonPay] Opening buy widget...', { walletAddress, amount });

    const addr = walletAddress || getPrivyAddress();
    if (!addr) {
        console.error('[MoonPay] No wallet address');
        showToast('Please sign in first', 'error');
        return;
    }

    const buyAmount = amount || MOONPAY_CONFIG.defaultAmount;
    const extId = externalTransactionId || generateTransactionId();

    // Fail-closed on the direct path too: a live server key is never used
    // in this demo build, and with no key at all nothing opens.
    const cfg = resolveMoonPayApiKey(moonpayServerKey, MOONPAY_CONFIG.apiKey);
    if (cfg.liveBlocked) {
        showToast('Live MoonPay deposits are disabled in this demo build.', 'error');
        return;
    }
    if (!cfg.key) {
        showToast('MoonPay deposits are not configured yet.', 'error');
        return;
    }

    // If MoonPay widget SDK is available, use it
    if (window.MoonPayWidget) {
        // openMoonPayWidget(amount, currency) — amount FIRST. Passing the
        // wallet address here used to make the widget treat the address as
        // the USD amount.
        openMoonPayWidget(buyAmount, 'usdc', extId);
    } else {
        // Fallback: open MoonPay directly
        openMoonPayDirect(addr, buyAmount, extId);
    }
}

/**
 * Entry point wired to the "💳 DEPOSIT USDC" button in index.html
 * (onclick="window.openMoonpay && window.openMoonpay()"). Previously this
 * function did not exist anywhere, so the button silently did nothing.
 * Delegates to moonpayBuyCrypto, which resolves the signed-in wallet
 * (Privy embedded wallet) and opens the MoonPay widget / buy page.
 * Fails safe — moonpayBuyCrypto toasts "Please sign in first" and returns
 * without opening anything when no wallet is connected.
 */
function openMoonpay(amount) {
    return moonpayBuyCrypto(null, amount);
}

/**
 * Open MoonPay widget with SDK
 * @param {number} amount - Amount in USD
 * @param {string} currency - Crypto currency (default: 'usdc')
 * @param {string} externalTransactionId - Merchant id, echoed back by the
 *   webhook so the client can poll for its own confirmed deposit.
 */
function openMoonPayWidget(amount, currency = 'usdc', externalTransactionId) {
    const walletAddress = getPrivyAddress();
    if (!walletAddress) {
        console.error('[MoonPay] No wallet address');
        showToast('Please sign in first', 'error');
        return;
    }
    const extId = externalTransactionId || generateTransactionId();
    const widget = new window.MoonPayWidget({
        apiKey: resolveMoonPayApiKey(moonpayServerKey, MOONPAY_CONFIG.apiKey).key,
        currency: currency,
        network: MOONPAY_CONFIG.network,
        amount: amount,
        walletAddress: walletAddress,
        externalTransactionId: extId,
        // Hide blockchain complexity from user
        showWalletAddress: false,
        showNetworkSelector: false,
        redirectURL: window.location.origin,
    });

    widget.on('complete', (transaction) => {
        // 'complete' means checkout finished in the widget — NOT that USDC
        // arrived. Confirmation comes from the server webhook; poll for it.
        console.log('[MoonPay] Widget flow complete (awaiting confirmation):', transaction);
        handleDepositSubmitted(extId);
    });

    widget.on('failed', (error) => {
        console.error('[MoonPay] Transaction failed:', error);
        handleDepositFailed(error);
    });

    widget.show();
}

/**
 * Open MoonPay directly (fallback)
 */
function openMoonPayDirect(walletAddress, amount, externalTransactionId) {
    // Build MoonPay URL with pre-filled params
    const extId = externalTransactionId || generateTransactionId();
    const baseUrl = 'https://buy.moonpay.com';
    const params = new URLSearchParams({
        apiKey: resolveMoonPayApiKey(moonpayServerKey, MOONPAY_CONFIG.apiKey).key,
        currency: MOONPAY_CONFIG.cryptoCurrency,
        network: MOONPAY_CONFIG.network,
        walletAddress: walletAddress,
        amount: amount,
        externalTransactionId: extId,
        // Hide complexity
        showBuy: 'true',
        showCheckoutNavigation: 'false',
    });

    const url = `${baseUrl}?${params.toString()}`;

    // Open in new tab
    window.open(url, '_blank');

    // Show pending status and poll for the webhook confirmation.
    showPendingDeposit(walletAddress, amount, extId);
    pollDepositConfirmation(extId);
}

/**
 * Generate unique transaction ID
 */
function generateTransactionId() {
    return 'tx_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
}

/**
 * Show pending deposit UI
 */
function showPendingDeposit(walletAddress, amount, externalTransactionId) {
    pendingDeposit = {
        walletAddress,
        amount,
        externalTransactionId: externalTransactionId || (pendingDeposit && pendingDeposit.externalTransactionId) || null,
        timestamp: Date.now(),
        status: 'pending',
    };

    // Show toast
    showToast(`Deposit ${amount} USDC initiated. Wallet: ${walletAddress.slice(0, 6)}...`, 'info');

    // Update UI to show pending
    setDepositStatus(`💳 Deposit pending... <span style="font-size:9px;color:var(--dim)">Funds will arrive in 5-10 minutes</span>`);
}

// Confirmation polling: the widget cannot confirm a deposit — only the
// server webhook can (see handleMoonPayDepositWebhook in server.js, which
// records confirmed deposits as deployment events). Poll the server for
// our own externalTransactionId until it appears or we give up.
let depositPollTimer = null;

function stopDepositPoll() {
    if (depositPollTimer) {
        clearTimeout(depositPollTimer);
        depositPollTimer = null;
    }
}

function pollDepositConfirmation(externalTransactionId, opts) {
    const intervalMs = (opts && opts.intervalMs) || 5000;
    const maxAttempts = (opts && opts.maxAttempts) || 60;
    stopDepositPoll();
    let attempts = 0;
    const check = async () => {
        attempts++;
        try {
            const res = await fetch('/api/deployments?externalTransactionId=' + encodeURIComponent(externalTransactionId));
            const data = await res.json();
            if (data && data.success && Array.isArray(data.deployments) && data.deployments.length > 0) {
                handleDepositConfirmed(data.deployments[0]);
                return;
            }
        } catch (e) {
            // Transient (server down, network blip): keep polling until
            // attempts run out. A failed fetch is never a confirmation.
        }
        if (attempts >= maxAttempts) {
            pendingDeposit = null;
            setDepositStatus('💳 Deposit still pending — confirmation arrives via webhook once MoonPay processes it. It will appear under Deployments.');
            showToast('Deposit still pending confirmation. Check back shortly.', 'info');
            return;
        }
        depositPollTimer = setTimeout(check, intervalMs);
    };
    depositPollTimer = setTimeout(check, intervalMs);
}

/**
 * The widget flow finished: the user completed checkout. This is NOT a
 * confirmed deposit — USDC has not necessarily arrived. Show "submitted,
 * awaiting confirmation" and poll the server for the webhook confirmation.
 */
function handleDepositSubmitted(externalTransactionId) {
    setDepositStatus('💳 Deposit submitted — waiting for confirmation... <span style="font-size:9px;color:var(--dim)">Do not close this page; confirmation arrives via webhook.</span>');
    showToast('Deposit submitted. Waiting for confirmation...', 'info');
    pollDepositConfirmation(externalTransactionId);
}

/**
 * The server confirmed the deposit (webhook → deployment event). Only
 * now is it honest to call the deposit a success. Deliberately does NOT
 * touch the trading balance and does NOT deploy bots or start AUTO: the
 * deposit is real fiat → USDC in the user's wallet, not paper balance,
 * and the server already queued the bot deployment from the webhook.
 * The old behaviour (credit the paper balance + auto-start bots on
 * widget 'complete') faked a success before any confirmation and is gone.
 */
function handleDepositConfirmed(deployment) {
    const deposit = (deployment && deployment.deposit) || {};
    const amount = Number(deposit.amount) || (pendingDeposit && pendingDeposit.amount) || MOONPAY_CONFIG.defaultAmount;
    const addr = deposit.destination || (pendingDeposit && pendingDeposit.walletAddress) || '';
    pendingDeposit = null;
    stopDepositPoll();
    hideDepositError();
    showToast(`✅ ${amount} USDC deposited!`, 'success');
    setDepositStatus(`✅ ${amount} USDC deposit confirmed${addr ? ' to ' + String(addr).slice(0, 6) + '...' : ''}!`);
}

/**
 * The widget reported a failure. Show the error box (with Retry) and
 * keep the fee breakdown visible so the user can retry the same amount.
 */
function handleDepositFailed(error) {
    const detail = (error && (error.message || error.error || error.code)) || '';
    showDepositError('Deposit failed. Please try again.' + (detail ? ' (' + detail + ')' : ''));
}

/**
 * Get fee breakdown for a given amount
 * @param {number} amount - Deposit amount in USD
 * @returns {Object} Fee breakdown
 */
function getFeeBreakdown(amount) {
    const moonPayFee = amount * 0.035; // 3.5% average
    const networkFee = MOONPAY_CONFIG.networkFee;
    const total = amount + moonPayFee + networkFee;

    return {
        baseAmount: amount,
        moonPayFee: moonPayFee,
        networkFee: networkFee,
        total: total,
        moonPayFeePercent: (moonPayFee / amount) * 100
    };
}

/**
 * Handle webhook from MoonPay
 * POST from MoonPay server when transaction confirms
 */
async function handleMoonPayWebhook(req, res) {
    const body = req.body;
    const signature = req.headers['x-moonpay-signature'];

    // Verify webhook signature
    if (!verifyMoonPaySignature(body, signature)) {
        console.error('[MoonPay] Invalid webhook signature');
        res.status(401).json({ error: 'Invalid signature' });
        return;
    }

    const { status, cryptoTransactionHash, amount, walletAddress } = body;

    if (status === 'completed' || status === 'confirmed') {
        console.log('[MoonPay] Webhook: deposit confirmed', { amount, walletAddress });
        onMoonPayDepositSuccess({ amount, walletAddress, hash: cryptoTransactionHash });
        res.json({ success: true });
    } else if (status === 'failed') {
        console.log('[MoonPay] Webhook: deposit failed');
        showToast('Deposit failed. Please contact support.', 'error');
        res.json({ success: false });
    } else {
        res.json({ received: true });
    }
}

/**
 * Verify MoonPay webhook signature (client-side stub — FAILS CLOSED).
 *
 * Webhook signatures are verified server-side only (server.js), where the
 * webhook secret lives. A browser bundle must never hold that secret, so
 * this client helper cannot verify anything. It previously returned `true`
 * for any signature while the placeholder secret was set, and called
 * `require('crypto')`, which does not exist in browsers. It now always
 * returns false so a legacy caller fails loudly instead of trusting a stub.
 */
function verifyMoonPaySignature(body, signature) {
    return false;
}

/**
 * Get network fee display
 * Transparent to user (not "gas")
 */
function getNetworkFeeDisplay() {
    return '$' + MOONPAY_CONFIG.networkFee.toFixed(2);
}

/**
 * Sell USDC (MoonPay sell widget)
 */
function moonpaySellCrypto(walletAddress, amount) {
    console.log('[MoonPay] Opening sell widget...');

    const addr = walletAddress || getPrivyAddress();
    if (!addr) {
        showToast('Please connect wallet first', 'error');
        return;
    }

    // Same fail-closed rule as the buy path: live keys are never used in
    // this demo build, and with no key nothing opens.
    const cfg = resolveMoonPayApiKey(moonpayServerKey, MOONPAY_CONFIG.apiKey);
    if (cfg.liveBlocked || !cfg.key) {
        showToast(cfg.liveBlocked ? 'Live MoonPay is disabled in this demo build.' : 'MoonPay is not configured yet.', 'error');
        return;
    }

    const baseUrl = 'https://sell.moonpay.com';
    const params = new URLSearchParams({
        apiKey: resolveMoonPayApiKey(moonpayServerKey, MOONPAY_CONFIG.apiKey).key,
        currency: MOONPAY_CONFIG.cryptoCurrency,
        network: MOONPAY_CONFIG.network,
        walletAddress: addr,
        amount: amount,
    });

    window.open(`${baseUrl}?${params.toString()}`, '_blank');
}

// Export functions
window.moonpayInit = moonpayInit;
window.moonpayBuyCrypto = moonpayBuyCrypto;
window.openMoonpay = openMoonpay;
window.openDepositFlow = openDepositFlow;
window.retryDeposit = retryDeposit;
window.moonpayResolveApiKey = resolveMoonPayApiKey;
window.moonpayPollDeposit = pollDepositConfirmation;
window.moonpayCancelPoll = stopDepositPoll;
window.handleDepositConfirmed = handleDepositConfirmed;
window.moonpaySellCrypto = moonpaySellCrypto;
window.getNetworkFeeDisplay = getNetworkFeeDisplay;
window.handleMoonPayWebhook = handleMoonPayWebhook;
