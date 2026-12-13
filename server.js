// ===== TRADE ARENA SERVER - FIXED & OPTIMIZED =====
// This server provides complete MetaMask wallet integration with real funds trading
// Enhanced security, validation, error handling, and performance optimizations
// Lighthouse optimized for better performance scores

// Load .env before anything reads process.env. This must come first.
//
// dotenv never overwrites variables that are already set, so on Railway (where
// PRIVY_CLIENT_ID is configured in the service dashboard) the real environment
// variable wins and the local .env file is simply not present. It only fills
// in values on a developer's machine.
try {
    require('dotenv').config();
} catch (e) {
    // dotenv is optional - production injects real env vars instead.
    console.warn('[Config] dotenv not loaded:', e.message);
}

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const axios = require('axios');
const db = require('./data/database');
const { GROQ_CHAT_URL, translateAnthropicToGroq, translateGroqToAnthropic } = require('./groq-proxy');
const ethers = require('ethers');
const rateLimit = require('express-rate-limit');
const WebSocket = require('websocket').w3cwebsocket;
const onchainEngine = require('./services/OnchainExecutionEngine');
const accounting = require('./services/portfolio-accounting');
const helmet = require('helmet');
// compression is optional: Railway builds with --omit=dev but compression is a
// runtime dep (added to package.json). If it is ever missing, the server must
// still boot - just without gzip.
let compression = null;
try {
    compression = require('compression');
} catch (e) {
    console.warn('[Performance] compression module not available, skipping gzip:', e.message);
}

// Single Express instance for the whole server. (A duplicate `const app`
// further below previously made this file unparseable - `Identifier 'app'
// has already been declared` - so the server could not boot at all.)
const app = express();

// Fail-safe DRY_RUN default (preconditions, 2026-11-30; shared helper,
// Phase 7): the app is demo/paper-only unless DRY_RUN is EXPLICITLY set
// to 'false'. Every endpoint that reports a mode must use this helper, so
// an unset DRY_RUN can never report LIVE in one place and DRY_RUN in
// another (it used to: /api/version defaulted to DRY_RUN while
// /api/bot/autonomous-status defaulted to LIVE, and the on-chain engine
// defaulted to LIVE when a key existed). One definition, in
// services/dry-run.js, required here and by the engine.
const { isDryRunMode } = require('./services/dry-run');

// Security headers via helmet. The canonical hand-tuned CSP (wallet RPC hosts,
// Privy, hCaptcha, CoinGecko, 0x, frankfurter, AI APIs...) is passed INTO
// helmet (fixes CodeQL js/insecure-helmet-configuration #650 which flags
// contentSecurityPolicy:false) so exactly ONE CSP header is ever sent.
// Keep connect-src in sync with NETWORKS in wallet-core.js.
app.use(helmet({
    // Canonical policy served through helmet = exactly ONE CSP header.
    // `useDefaults:false` keeps helmet from merging its own defaults.
    contentSecurityPolicy: { useDefaults: false, directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'", "'unsafe-inline'", "'unsafe-eval'", 'https://cdnjs.cloudflare.com', 'https://accounts.google.com', 'https://cdn.jsdelivr.net', 'https://js.hcaptcha.com', 'https://hcaptcha.com'],
        'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        'font-src': ["'self'", 'https://fonts.gstatic.com'],
        'img-src': ["'self'", 'data:', 'https:'],
        'connect-src': ["'self'", 'https://api.frankfurter.app', 'https://api.frankfurter.dev', 'https://api.openai.com', 'https://generativelanguage.googleapis.com', 'https://api.coingecko.com', 'https://api.0x.org', 'https://mainnet.base.org', 'https://base-rpc.publicnode.com', 'https://base.drpc.org', 'https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://1rpc.io', 'https://arb1.arbitrum.io', 'https://arbitrum-one-rpc.publicnode.com', 'https://arbitrum.drpc.org', 'https://mainnet.optimism.io', 'https://optimism-rpc.publicnode.com', 'https://optimism.drpc.org', 'https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org', 'https://bsc-dataseed.binance.org', 'https://bsc-rpc.publicnode.com', 'https://bsc.drpc.org', 'https://*.alchemyapi.io', 'https://cdn.jsdelivr.net', 'https://auth.privy.io', 'https://explorer-api.walletconnect.com', 'https://9cc5aa622a7b.w.hcaptcha.com', 'https://js.hcaptcha.com', 'https://hcaptcha.com'],
        'frame-src': ["'self'", 'https://auth.privy.io', 'https://newassets.hcaptcha.com', 'https://js.hcaptcha.com', 'https://hcaptcha.com'],
        'child-src': ["'self'", 'https://auth.privy.io', 'https://newassets.hcaptcha.com', 'https://js.hcaptcha.com', 'https://hcaptcha.com']
    } },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    crossOriginEmbedderPolicy: false, // Required for some cross-origin resources
    crossOriginOpenerPolicy: { policy: 'same-origin' },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    dnsPrefetchControl: { allow: true },
    frameguard: { action: 'deny' },
    hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
    ieNoOpen: true,
    noSniff: true,
    permittedCrossDomainPolicies: { permittedPolicies: 'by-content-type' },
    xssFilter: true
}));

// Gzip/deflate compression. Level 6 is the throughput sweet spot; level 9
// burns CPU on Railway's small instances for ~1% extra savings.
if (compression) {
    app.use(compression({
        filter: (req, res) => {
            if (req.headers['x-no-compression']) {
                return false;
            }
            return compression.filter(req, res);
        },
        threshold: 1024, // Only compress responses > 1KB
        level: 6
    }));
}

// Cache control for static assets. Runs before express.static (defined further
// below), so it applies to every static file served from the repo root.
// Versioned images/fonts are immutable for a year; JS/CSS/JSON get 1 hour so a
// new deploy is picked up quickly; HTML is never cached here (SW + explicit
// no-cache on document responses handle that).
app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    if (req.path.startsWith('/api/')) return next();
    if (req.path.match(/\.(png|jpg|jpeg|gif|svg|ico|webp|avif|woff|woff2|ttf|otf|mp3|wav|ogg)$/i)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (req.path.match(/\.(js|css|json|webmanifest)$/i)) {
        res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
    }
    next();
});

// Performance monitoring: log slow requests. (Previously this tried to set an
// X-Response-Time header inside the 'finish' event, after headers were already
// sent - which throws ERR_HTTP_HEADERS_SENT on every slow request.)
app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
        const duration = Number(process.hrtime.bigint() - start) / 1e6;
        if (duration > 1000) {
            console.warn(`[Performance] Slow request: ${req.method} ${req.path} - ${duration.toFixed(2)}ms`);
        }
    });
    next();
});

// Short-lived cache for SAFE, public, read-only GET endpoints only.
// NEVER cache account state (/api/accounting, /api/wallet/*, /api/user/*,
// /api/tasks, /api/config, /api/safety-controls, /api/bot/* ...): serving one
// of those from cache shows a stale balance/P&L after a deposit, trade or
// withdrawal, which looks authoritative but is wrong. Market/network status
// endpoints are safe because they are public and already time-bounded.
const apiCache = new Map();
const API_CACHE_TTL = 5000; // 5 seconds
const API_CACHE_ALLOWLIST = new Set([
    '/api/status/connections',
    '/api/market/prices',
    '/api/market/batch-prices'
]);

app.use('/api/', (req, res, next) => {
    // njsscan node_ssrf #649 is a false positive: req.originalUrl is used ONLY
    // as an in-memory cache key (Map.get) below - never passed to fetch/axios.
    // No outbound request is built from user input here.
    // Only cache allowlisted GET requests. NOTE: inside a mounted middleware
    // Express strips the mount point, so req.path is '/status/connections'
    // while req.baseUrl is '/api' - compare against the recombined full path.
    const fullPath = (req.baseUrl || '') + (req.path || '');
    if (req.method !== 'GET' || !API_CACHE_ALLOWLIST.has(fullPath)) {
        return next();
    }

    const cacheKey = req.originalUrl;
    const cached = apiCache.get(cacheKey);

    if (cached && Date.now() - cached.timestamp < API_CACHE_TTL) {
        res.setHeader('X-Cache', 'HIT');
        return res.json(cached.data);
    }

    // Override res.json to cache the response (header set BEFORE body sent)
    const originalJson = res.json.bind(res);
    res.json = (data) => {
        if (res.statusCode === 200) {
            apiCache.set(cacheKey, {
                data,
                timestamp: Date.now()
            });
            // Bound the map so it cannot grow without limit
            if (apiCache.size > 100) {
                const oldest = apiCache.keys().next().value;
                apiCache.delete(oldest);
            }
        }
        res.setHeader('X-Cache', 'MISS');
        return originalJson(data);
    };
    next();
});

// Periodic cache cleanup (unref'd so it never keeps the process alive in tests)
const apiCacheSweeper = setInterval(() => {
    const now = Date.now();
    for (const [key, value] of apiCache.entries()) {
        if (now - value.timestamp > API_CACHE_TTL) {
            apiCache.delete(key);
        }
    }
}, 30000);
if (apiCacheSweeper.unref) apiCacheSweeper.unref();

/**
 * The arena's actual holdings, read from the chain.
 *
 * Read live rather than trusted, and used to seed the ledger's opening lots.
 * Without an acquisition record for the ETH and USDC the wallet already held,
 * the first disposal of them has no cost basis and the reported P&L describes
 * trading costs rather than returns on capital.
 */
const SEED_SYMBOLS = ['USDC', 'WETH', 'WBTC', 'CBBTC', 'PEPE', 'SOL'];

async function readChainBalances() {
    // The engine initialises asynchronously at startup, so on the very first
    // request provider and signer can still be null. Without this await the
    // balance read throws and the whole accounting endpoint 500s.
    if (!onchainEngine.initialized || !onchainEngine.provider) {
        await onchainEngine.initialize();
    }
    // Paper/demo deployments have no oracle key, so initialize() can leave
    // provider/signer null permanently. That is "balances unknown", not a
    // crash: return nulls so callers report unknown instead of the whole
    // accounting endpoint 500ing for every demo user.
    if (!onchainEngine.provider || !onchainEngine.signer) {
        const unknown = {};
        for (const s of SEED_SYMBOLS) unknown[s] = null;
        unknown.ETH = null;
        return unknown;
    }
    const out = {};
    for (const s of SEED_SYMBOLS) {
        try {
            out[s] = await onchainEngine.getTokenBalance(s);
        } catch (e) {
            out[s] = null;
        }
    }
    try {
        out.ETH = ethers.formatEther(await onchainEngine.provider.getBalance(onchainEngine.signer.address));
    } catch (e) {
        out.ETH = null;
    }
    return out;
}

const priceCache = new Map();
async function priceOf(symbol) {
    if (priceCache.has(symbol)) return priceCache.get(symbol);
    // The engine initialises asynchronously at startup. Without this await a
    // price lookup can run before the provider exists, throw, and cache 0 for
    // the token - which then reports the holding as worthless for the rest of
    // the process. A silent 0 is worse than a slow answer.
    if (!onchainEngine.initialized || !onchainEngine.provider) {
        await onchainEngine.initialize();
    }
    let p = 0;
    try {
        p = (await onchainEngine.getTokenPriceUSD(symbol)) || 0;
    } catch (e) {
        console.error(`[accounting] Could not price ${symbol}: ${e.message}`);
    }
    // Only cache a real price. Caching a failure turns a transient RPC blip
    // into a permanently wrong valuation.
    if (p > 0) priceCache.set(symbol, p);
    return p;
}

/**
 * Price a token that is known to be held, retrying before giving up.
 *
 * getTokenPriceUSD answers null when the quoter call fails, and the public Base
 * endpoint fails intermittently under load. Accepting that first null would
 * value a real holding at $0 - which is worse than reporting nothing, because
 * the number looks authoritative. A holding that cannot be priced after
 * retrying is reported as unknown, never as worthless.
 *
 * @returns {number|null} USD price, or null if it could not be established
 */
async function priceHeldToken(symbol, attempts = 3) {
    for (let i = 0; i < attempts; i++) {
        const p = await priceOf(symbol);
        if (p > 0) return p;
        await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    }
    console.warn(`[accounting] Could not establish a USD price for ${symbol} after ${attempts} attempts.`);
    return null;
}

/**
 * Record a one-time DEPOSIT record capturing the wallet's opening balances.
 *
 * Written as a normal trade-log row with action DEPOSIT so it sorts into the
 * ledger chronologically and is rebuilt like everything else - no separate
 * state to keep in sync. Idempotent: a wallet is only seeded once, because
 * re-seeding would book the same capital twice and inflate the basis.
 */
async function ensureOpeningBalance(address) {
    const existing = db.getTradeLogs(address, 10000).find((t) => t.action === 'DEPOSIT');
    if (existing) return null;

        const balances = await readChainBalances();
        const seeded = [];
        for (const [symbol, amount] of Object.entries(balances)) {
            // null means the chain read failed, which is not the same as an
            // empty balance. Seeding a deposit of 0 - or skipping a holding
            // that was never read - would quietly understate the capital.
            if (amount === null || amount === undefined) {
                console.warn(`[accounting] Skipping ${symbol} in the opening balance: balance read failed.`);
                continue;
            }
            // Price with retries: valuing a real holding at $0 because the
            // quoter blipped would understate the capital silently.
            const p = await priceHeldToken(symbol);
            if (p === null) {
                if (Number(amount) > 0) {
                    console.warn(`[accounting] Skipping ${symbol} in the opening balance: no reliable price.`);
                }
                continue;
            }
            const usd = Number(amount) * p;
            // Skip dust: a fraction of a cent is not capital and would only add
            // noise to the lot table.
            if (!Number.isFinite(usd) || usd < 0.01) continue;
        db.addTradeLog({
            address,
            agentId: 'wallet',
            botName: 'Opening Balance',
            action: 'DEPOSIT',
            symbol: `DEPOSIT/${symbol}`,
            amount: Number(amount),
            pnl: 0,
            details: {
                fromToken: null,
                toToken: symbol,
                toAmount: String(amount),
                toUsd: usd,
                action: 'DEPOSIT',
                onchain: true,
                depositedAt: new Date().toISOString(),
                note: 'Opening balance read from the chain. Establishes the cost basis for capital already held.'
            }
        });
        seeded.push({ symbol, amount, usd });
    }
    if (seeded.length) {
        console.log('[accounting] Seeded opening balance for ' + address + ': ' +
            seeded.map((s) => `${s.symbol}=${s.usd.toFixed(2)}`).join(', '));
    }
    return seeded;
}

const PORT = process.env.PORT || process.env.SERVER_PORT || 3001;

// ===== EXTRA HARDENING HEADERS (CSP itself is served by helmet above) =====
// Helmet already sets X-Content-Type-Options / X-Frame-Options / HSTS /
// Referrer-Policy. This keeps the legacy extras only (no second CSP header:
// two CSP headers would be enforced as their intersection and break RPCs).
app.use((req, res, next) => {
    res.setHeader('X-XSS-Protection', '1; mode=block');
    next();
});

// ===== REQUEST VALIDATION =====
function validateRequest(req, res, next) {
    try {
        const contentLength = JSON.stringify(req.body).length;
        if (contentLength > 100 * 1024) {
            return res.status(413).json({
                success: false,
                error: 'Payload Too Large',
                message: 'Request body exceeds maximum size limit'
            });
        }
        
        if (req.path.startsWith('/api/')) {
            if (!req.headers['user-agent']) {
                return res.status(400).json({
                    success: false,
                    error: 'Bad Request',
                    message: 'User-Agent header required'
                });
            }
        }
        
        if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
            // Sanitize strings, but PRESERVE non-string values.
            //
            // This previously rebuilt the body from string fields only, so every
            // number, boolean, null, array and nested object was silently
            // dropped. Read-only endpoints were unaffected, which is why wallet
            // balance sync looked healthy while trades failed: `amount` and
            // `slippage` arrived as `undefined` and validation rejected the
            // request as "Invalid swap parameters".
            const sanitizedBody = {};
            for (const key in req.body) {
                const value = req.body[key];
                if (typeof value === 'string') {
                    const sqlChars = [';', '--', '/*', '*/', 'xp_'];
                    if (sqlChars.some(char => value.includes(char))) {
                        return res.status(400).json({
                            success: false,
                            error: 'Bad Request',
                            message: 'Invalid characters in request data'
                        });
                    }
                    sanitizedBody[key] = value;
                } else if (typeof value === 'number') {
                    if (!Number.isFinite(value)) {
                        return res.status(400).json({
                            success: false,
                            error: 'Bad Request',
                            message: `Invalid numeric value for "${key}"`
                        });
                    }
                    sanitizedBody[key] = value;
                } else {
                    // Booleans, null, arrays and nested objects pass through
                    // untouched; individual handlers validate their own shape.
                    sanitizedBody[key] = value;
                }
            }
            req.body = sanitizedBody;
        }
        
        next();
    } catch (validationError) {
        console.error('Request validation error:', validationError);
        return res.status(400).json({
            success: false,
            error: 'Validation Error',
            message: 'Invalid request format'
        });
    }
}

// ===== ERROR HANDLING =====
function errorHandler(err, req, res, next) {
    const timestamp = new Date().toISOString();
    const errorId = crypto.randomBytes(16).toString('hex');
    
    // Defensive: these handlers are also unit-tested with minimal mock req
    // objects that have no `connection`, `get`, `params` or `query`. Reading
    // them unguarded threw inside the error handler, masking the real error.
    const ip = req.ip || (req.connection && req.connection.remoteAddress) || undefined;
    const userAgent = typeof req.get === 'function' ? req.get('User-Agent') : undefined;

    const errorContext = {
        error: err.message,
        stack: err.stack,
        ip,
        userAgent,
        method: req.method,
        path: req.path,
        body: req.method !== 'GET' ? JSON.stringify(req.body, null, 2) : undefined,
        params: req.params,
        query: req.query,
        timestamp
    };
    
    console.error(`[${timestamp}] [ERROR ${errorId}] ${req.method} ${req.path}`, errorContext);
    
    // Handle specific error types
    if (err.name === 'ValidationError') {
        return res.status(400).json({
            success: false,
            error: 'Validation Error',
            message: err.message,
            errorId
        });
    }
    
    if (err.name === 'UnauthorizedError') {
        return res.status(401).json({
            success: false,
            error: 'Unauthorized',
            message: 'Invalid authentication credentials',
            errorId
        });
    }
    
    if (err.status === 404) {
        return res.status(404).json({
            success: false,
            error: 'Not Found',
            message: `Endpoint ${req.method} ${req.path} not found`,
            errorId
        });
    }
    
    // Handle axios/network errors
    if (err.code === 'ECONNABORTED' || err.code === 'ENOTFOUND' || err.code === 'ECONNRESET') {
        return res.status(503).json({
            success: false,
            error: 'Service Unavailable',
            message: 'External service temporarily unavailable',
            errorId
        });
    }
    
    const isDevelopment = process.env.NODE_ENV === 'development';
    const errorResponse = {
        success: false,
        error: isDevelopment ? 'Internal Server Error' : 'Service Unavailable',
        message: isDevelopment ? err.message : 'An unexpected error occurred',
        errorId
    };
    
    if (isDevelopment) {
        errorResponse.stack = err.stack;
        errorResponse.details = {
            path: req.path,
            method: req.method,
            ip: req.ip || (req.connection && req.connection.remoteAddress) || undefined,
            timestamp
        };
    }
    
    res.status(500).json(errorResponse);
}

// ===== MIDDLEWARE =====
app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    credentials: false
}));

app.use(express.json({
    limit: '10mb',
    // Capture the exact raw request bytes before JSON parsing. MoonPay signs
    // the raw body (see verifyMoonPaySignature below); a JSON parser can
    // reorder keys / change whitespace, which would break the HMAC. This
    // only stores the buffer on the request object — parsing is unchanged.
    verify: (req, res, buf) => { req.rawBody = buf; }
}));

// Global API rate limit (CodeQL js/missing-rate-limiting #63/#651):
// sensitive POST routes already carry their own stricter limiters
// (tradeSessionRateLimiter, swapRateLimiter, maintenanceLogLimiter);
// this is the backstop for everything else under /api/.
const globalApiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'Too Many Requests', message: 'Slow down and retry shortly' }
});
app.use('/api/', globalApiLimiter);

// Apply request validation middleware
app.use(validateRequest);

// Earn / task module.
//
// Mounted after validateRequest so these routes inherit the same input
// sanitisation as everything else. Registration and claiming each verify a
// wallet signature, so the routes are not an open door onto the reward record
// even though the catalogue and a wallet's own status are readable.
app.use('/api/tasks', require('./routes/taskRoutes'));

// Apply error handling middleware
app.use(errorHandler);

// Serve the root app.
//
// Explicit route for "/" so the canonical root index.html is always served.
// express.static() alone would fall back to ./public/index.html if the root
// file were ever missing, which silently deploys the wrong app.
const path = require('path');
const fs = require('fs');

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Extension + sensitive-path allowlist FIRST (CodeQL js/exposure-of-private-files
// #64/#653): never serve anything that is not a browser asset, and never
// serve data/contract/user files even with an allowed extension.
app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    if (req.path === '/') return next();
    if (req.path === '/health') return next();
    if (req.path === '/manifest.json') return next();
    if (req.path.startsWith('/api/')) return next();
    if (!/\.(js|css|html|webmanifest|png|jpg|jpeg|gif|svg|ico|webp|avif|woff|woff2|ttf|otf|mp3|wav|ogg|txt|xml)$/i.test(req.path)) {
        return res.status(403).json({ success: false, error: 'Forbidden' });
    }
    next();
});
// Static assets from the repo root (JS modules, CSS, images, manifests).
// dotfiles denied; sensitive dirs blocked per-file as defense-in-depth.
app.use(express.static(__dirname, {
    index: false,
    dotfiles: 'deny',
    setHeaders: (res, filePath) => {
        if (/\/(users\.json|data\/|contracts\/|node_modules\/|\.git\/|\.env)/i.test(filePath)) {
            res.statusCode = 403;
        }
    }
}));

// Configuration
const RPC_URL = 'https://mainnet.base.org'; // Base network RPC
const AAVE_FLASH_LOAN_ADDRESS = '0x794a61358D6845594F94dc1DB02A252b5b4814aD'; // Base Aave
const UNISWAP_V3_ADDRESS = '0x68b3465833fb72B5A828cCEA02FFAD6bCFB8ACCA'; // Base Swap Router

// Smart Contract ABIs (simplified)
const FLASH_LOAN_ABI = [
    'function flashLoan(address receiver, address token, uint256 amount, bytes calldata params) external',
    'function executeOperation(address asset, uint256 amount, uint256 premium, address initiator, bytes calldata params) external returns (bytes32)'
];

const DEX_ABI = [
    'function getAmountsOut(uint amountIn, address[] memory path) public view returns (uint[] memory amounts)',
    'function swapExactTokensForTokens(uint amountIn, uint amountOutMin, address[] calldata path, address to, uint deadline) external returns (uint[] memory amounts)'
];

/**
 * Constant-time string comparison to prevent timing side-channel attacks
 */
function safeCompare(a, b) {
    if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Raw request body for HMAC verification, as exact bytes.
 * Live requests carry req.rawBody (captured by the express.json verify hook
 * above). Direct handler invocations (tests) have no raw body, so fall back
 * to re-serialising the parsed body — the HMAC is still checked, just over
 * the re-serialised bytes. Never trust a caller-supplied rawBody that is
 * not a Buffer/string.
 */
function getMoonPayRawBody(req) {
    if (req.rawBody) {
        return Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.from(String(req.rawBody));
    }
    if (typeof req.body === 'string') return Buffer.from(req.body);
    if (req.body && typeof req.body === 'object') return Buffer.from(JSON.stringify(req.body));
    return Buffer.alloc(0);
}

/**
 * Verify a MoonPay webhook signature (HMAC-SHA256, hex, constant-time).
 *
 * Accepts the two signature forms MoonPay actually sends, keyed by the
 * webhook API key in MOONPAY_WEBHOOK_SECRET (never the secret itself):
 *
 *  1. Plain hex HMAC of the raw request body:
 *     X-Moonpay-Signature: <hex>
 *  2. MoonPay's current V2 form (docs: dev.moonpay.com, "Verify the
 *     signature"): Moonpay-Signature-V2: t=<unix timestamp>,s=<hex>, where
 *     the signed text is "<timestamp>.<raw request body>".
 *
 * The old code compared the signature directly against the secret
 * (safeCompare(signature, expectedSecret)), so a signature literally equal
 * to the secret passed and a genuine HMAC always failed with 401. That
 * contract is gone: a signature equal to the secret now fails, and only a
 * correct HMAC passes. Returns false when the secret is unconfigured or
 * the signature is missing/malformed.
 *
 * Note: no timestamp freshness window is enforced — MoonPay documents no
 * tolerance, and a replayed "completed" webhook only re-queues an already
 * confirmed deployment. If replay protection is wanted later, enforce it
 * here alongside idempotency on the deployment queue.
 */
function verifyMoonPaySignature(req) {
    const secret = process.env.MOONPAY_WEBHOOK_SECRET || '';
    if (!secret) return false;

    const headers = req.headers || {};
    const header = headers['moonpay-signature-v2'] || headers['moonpay-signature'] || headers['x-moonpay-signature'] || '';
    if (!header || typeof header !== 'string') return false;

    const raw = getMoonPayRawBody(req);
    const rawText = raw.toString('utf8');

    // Form 2: t=<timestamp>,s=<hex> over "<timestamp>.<raw body>"
    const v2 = header.match(/t=([^,]+),s=([0-9a-fA-F]+)/);
    if (v2) {
        const expected = crypto.createHmac('sha256', secret).update(`${v2[1]}.${rawText}`).digest('hex');
        return safeCompare(v2[2].toLowerCase(), expected);
    }

    // Form 1: plain hex HMAC over the raw body
    const expected = crypto.createHmac('sha256', secret).update(raw).digest('hex');
    return safeCompare(header.trim().toLowerCase(), expected);
}

/** Deployment queue for confirmed deposits */
const deploymentEvents = [];

function queueBotDeployment(deposit) {
    const event = {
        id: generateId(),
        type: 'BOT_DEPLOYMENT_TRIGGERED',
        status: 'QUEUED',
        source: 'moonpay',
        created: Date.now(),
        deposit
    };

    deploymentEvents.unshift(event);
    if (deploymentEvents.length > 50) deploymentEvents.pop();
    return event;
}

/**
 * Resilient CoinGecko GET with in-process caching, request coalescing and
 * automatic retry-after handling.
 *
 * Why this exists (2026-10 incident): every price read did a fresh,
 * uncached, unauthenticated request - /api/market/prices loops N symbols
 * sequentially, /api/market/batch-prices fires one, and the ticker + the
 * wallet sync poll every 30s. From one Railway egress IP that is thousands
 * of free-tier calls a day, so CoinGecko answered 429 and BOTH endpoints
 * failed for hours at a time. With no prices the wallet sync valued every
 * non-stable at $0, the trading balance fell back to the $50 default, and
 * the app looked "not synchronised" with the wallet.
 *
 * Behaviour:
 *  - Successful responses are cached `CG_CACHE_TTL_MS` (default 5 min) and
 *    SHARED across endpoints via the URL as key - one upstream call serves
 *    every symbol/endpoint until it expires.
 *  - Concurrent callers for the same URL await ONE upstream request.
 *  - A 429 is retried ONCE after the server's `Retry-After` header
 *    (default 60s wait, capped) instead of burning the burst instantly.
 *  - If upstream still fails but we hold a cached value (even stale), it is
 *    returned with `stale: true` so the app can keep valuing the wallet at
 *    the last known price instead of $0.
 */
const cgServerCache = new Map(); // url -> { at, data, ttlMs }
const cgInflight = new Map();    // url -> Promise
const CG_CACHE_TTL_MS = (() => {
    const raw = Number(process.env.CG_CACHE_TTL_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 5 * 60 * 1000;
})();
const CG_MAX_WAIT_MS = 70 * 1000;

const singlePriceUrl = (coinId) =>
    `https://api.coingecko.com/api/v3/simple/price?ids=${coinId}&vs_currencies=usd`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Optional CoinGecko key (see crucible-regime.js cgHeaders for precedent). */
function coingeckoHeaders() {
    const key = (process.env.COIN_GECKO_API_KEY || '').trim();
    return key ? { 'x-cg-pro-api-key': key } : {};
}

async function coingeckoGet(url, { timeout = 8000, cacheTtlMs = CG_CACHE_TTL_MS, retryOnce = true } = {}) {
    const now = Date.now();
    const cached = cgServerCache.get(url);
    if (cached && now - cached.at < (cached.ttlMs ?? cacheTtlMs)) {
        return { data: cached.data, stale: false, at: cached.at };
    }
    if (cgInflight.has(url)) return cgInflight.get(url);

    const run = (async () => {
        const headers = coingeckoHeaders();
        try {
            const resp = await axios.get(url, { timeout, headers });
            const at = Date.now();
            cgServerCache.set(url, { at, data: resp.data, ttlMs: cacheTtlMs });
            return { data: resp.data, stale: false, at };
        } catch (e) {
            const status = e?.response?.status;
            if (retryOnce && status === 429) {
                // Honour the throttle instead of bursting through it: wait out
                // Retry-After once, then try a single last time.
                const retryAfter = Number(e?.response?.headers?.['retry-after']);
                const waitMs = Math.min(
                    CG_MAX_WAIT_MS,
                    (Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : 60 * 1000)
                );
                console.warn(`[CoinGecko] 429 for ${url} - waiting ${Math.round(waitMs / 1000)}s once before retry`);
                await sleep(waitMs);
                try {
                    const resp = await axios.get(url, { timeout, headers });
                    const at = Date.now();
                    cgServerCache.set(url, { at, data: resp.data, ttlMs: cacheTtlMs });
                    return { data: resp.data, stale: false, at };
                } catch (e2) {
                    console.warn(`[CoinGecko] retry failed for ${url}:`, e2.message);
                }
            } else {
                console.warn(`[CoinGecko] request failed for ${url}:`, e.message);
            }
            // Stale is better than zero: an old price keeps the wallet from
            // being valued at $0 and the trading balance at the $50 default.
            // The `at` is the ORIGINAL fetch time, so callers that need real
            // freshness (the feed service, the risk gate) can measure the age
            // instead of trusting that a served value is current.
            if (cached) {
                console.warn(`[CoinGecko] serving STALE price for ${url} (${Math.round((now - cached.at) / 1000)}s old)`);
                return { data: cached.data, stale: true, at: cached.at };
            }
            throw e;
        } finally {
            cgInflight.delete(url);
        }
    })();
    cgInflight.set(url, run);
    return run;
}

/**
 * Helper: fetch CoinGecko price for a symbol
 */
async function fetchCoinGeckoPrice(symbol) {
    const coinMap = {
        'WETH': 'ethereum',
        'ETH': 'ethereum',
        'USDC': 'usd-coin',
        'ARB': 'arbitrum',
        'OP': 'optimism',
        'BTC': 'bitcoin',
        'SOL': 'solana',
        'ADA': 'cardano',
        'XRP': 'ripple'
    };
    const coinId = coinMap[symbol];
    if (!coinId) return null;

    try {
        const { data, stale } = await coingeckoGet(singlePriceUrl(coinId));
        if (stale) console.warn(`[Price] ${symbol} is stale - wallet valued at last-known price`);
        return data?.[coinId]?.usd || null;
    } catch (e) {
        console.warn(`[Price] Failed to fetch ${symbol}:`, e.message);
        return null;
    }
}

/**
 * Phase 2: the same lookup with freshness attached — the price, the time
 * the underlying data was actually fetched, and whether it is a stale
 * cache serve. The data-feed service uses this as its spot provider, so
 * the risk gate can measure the real age of a price instead of trusting
 * that a served value is current. Wallet-valuation callers keep using
 * fetchCoinGeckoPrice (stale-serving is deliberate there, and labelled).
 */
async function fetchCoinGeckoPriceDetailed(symbol) {
    const coinMap = {
        'WETH': 'ethereum', 'ETH': 'ethereum', 'USDC': 'usd-coin',
        'ARB': 'arbitrum', 'OP': 'optimism', 'BTC': 'bitcoin',
        'SOL': 'solana', 'ADA': 'cardano', 'XRP': 'ripple', 'PEPE': 'pepe',
    };
    const coinId = coinMap[symbol];
    if (!coinId) return { price: null, fetchedAt: null, stale: true };
    try {
        const { data, stale, at } = await coingeckoGet(singlePriceUrl(coinId));
        return { price: data?.[coinId]?.usd ?? null, fetchedAt: at ?? null, stale: !!stale, source: 'coingecko-cache' };
    } catch (e) {
        console.warn(`[Price] Failed to fetch ${symbol}:`, e.message);
        return { price: null, fetchedAt: null, stale: true };
    }
}

/**
 * Tot up a batch price lookup from the shared per-id cache.
 *
 * Each coin's price is resolved through coingeckoGet() on its own single-id
 * URL key, so the ticker and the wallet-pricing route reuse ONE upstream
 * request per coin: ~2 CoinGecko calls per 5 minutes instead of the
 * hundreds a day the old uncached code made - which is what earned the
 * 429s and the permanent 502s in the log.
 *
 * Coins missing from the cache are fetched in a SINGLE combined upstream
 * call (not one call each), then written back into the per-id cache entries
 * so the next caller - on either endpoint - finds them fresh.
 *
 * @param {string[]} ids CoinGecko ids, e.g. ['ethereum','bitcoin']
 * @returns {{ prices: object, stale: boolean, missing: string[] }}
 */
async function batchPricesFromCache(ids) {
    const prices = {};
    let stale = false;
    const missing = [];
    const now = Date.now();
    for (const id of ids) {
        const entry = cgServerCache.get(singlePriceUrl(id));
        if (entry && now - entry.at < (entry.ttlMs ?? CG_CACHE_TTL_MS)) {
            const usd = entry.data?.[id]?.usd;
            if (usd != null) prices[id] = { usd };
            else missing.push(id); // cached entry holds no value for this id
        } else {
            missing.push(id);
        }
    }
    if (missing.length > 0) {
        const combinedUrl =
            `https://api.coingecko.com/api/v3/simple/price?ids=${missing.join(',')}&vs_currencies=usd`;
        try {
            const { data, stale: isStale } = await coingeckoGet(combinedUrl);
            const stillMissing = [];
            for (const id of missing) {
                const usd = data?.[id]?.usd;
                if (usd == null) {
                    stillMissing.push(id);
                    continue;
                }
                prices[id] = { usd };
                if (isStale) stale = true;
                // Write-through: the next caller on EITHER price endpoint
                // finds this coin fresh instead of fetching again.
                cgServerCache.set(singlePriceUrl(id), {
                    at: Date.now(),
                    data: { [id]: { usd } },
                    ttlMs: CG_CACHE_TTL_MS,
                });
            }
            missing.length = 0;
            missing.push(...stillMissing);
        } catch (e) {
            // coingeckoGet already warned and had no stale combined value;
            // per-id stale values (if any) are picked up by the callers'
            // own fallbacks. `missing` stays as-is.
        }
    }
    return { prices, stale, missing };
}

// Phase 2 — the data-feed service (services/DataFeedService.js): one home
// for spot, funding, open interest, orderbook and liquidation feeds, with
// per-feed freshness and fail-closed staleness. Spot is served by the
// existing CoinGecko cache above (one price path, not a second one);
// funding/OI/orderbook/liquidations come from OKX / Hyperliquid / Binance
// US public APIs, with Coinglass as an optional keyed provider. No feed
// here ever invents a value: an unsourceable feed reports unavailable.
const { DataFeedService, FEED_MAX_AGE_MS } = require('./services/DataFeedService.js');
let dataFeedService = new DataFeedService({
    spotProvider: async (sym) => fetchCoinGeckoPriceDetailed(sym),
    coinglassApiKey: process.env.COINGLASS_API_KEY || null,
});
app.dataFeedService = dataFeedService;
// Test seam (same pattern as the worker's setRiskService): lets tests swap
// in a fake feed service so endpoint behaviour can be verified without the
// live network.
app.setDataFeedService = (svc) => {
    dataFeedService = svc || dataFeedService;
    app.dataFeedService = dataFeedService;
};

// Phase 3 — the regime service (services/RegimeService.js): one canonical
// classifier (BULL/BEAR/CHOP/HIGH_VOL) + the strategy/method gate tables,
// fed by the Phase 2 feed service (spot freshness, fail-closed) and real
// CoinGecko candles. The matrix (services/MarketForceMatrix.js) reads the
// same candles + snapshot. Neither invents a value: a stale feed or missing
// candles makes the regime/matrix endpoints 503, never a guessed label.
const { RegimeService } = require('./services/RegimeService.js');
const { MarketForceMatrix } = require('./services/MarketForceMatrix.js');
let regimeService = new RegimeService({ dataFeedService });
let forceMatrix = new MarketForceMatrix();
app.regimeService = regimeService;
app.forceMatrix = forceMatrix;
// Test seams (same pattern as setDataFeedService): lets tests swap in fake
// services so endpoint behaviour can be verified without the live network.
app.setRegimeService = (svc) => {
    regimeService = svc || regimeService;
    app.regimeService = regimeService;
};
app.setForceMatrix = (m) => {
    forceMatrix = m || forceMatrix;
    app.forceMatrix = forceMatrix;
};

// Phase 6 — Monte Carlo simulation (services/MonteCarloService.js, audit
// §8.6): filtered historical simulation over real candles (RegimeService
// candles + per-bar regime labels), exposed as an on-demand endpoint and as
// an ADVISORY record in the risk service (it never vetoes). The service is
// pure computation — no network, no wallet — so it needs no feed service of
// its own; the endpoints enforce the Phase 2/3 staleness rules before it runs.
const { MonteCarloService, logReturns: mcLogReturns } = require('./services/MonteCarloService.js');
let monteCarloService = new MonteCarloService();
app.monteCarloService = monteCarloService;
// Test seam (same pattern as setDataFeedService): lets tests swap in a fake
// service so endpoint behaviour can be verified without real candles.
app.setMonteCarloService = (svc) => {
    monteCarloService = svc || monteCarloService;
    app.monteCarloService = monteCarloService;
};

// Phase 5 — Super Signal Intelligence Engine (services/
// SuperSignalService.js, audit §8.5): the central aggregation layer over
// the 8 brief categories. There is no QuantBrain to integrate — the SSIE
// is new, and the 5-agent voter is ONE input among the 8 (it arrives as an
// optional agentVote inside the simulation/forecasts category, blended
// 50/50 with Monte Carlo). Whale/on-chain, sentiment/news and
// macro/cross-market have no feed, so they are weight 0 and listed as
// unavailable in every output — never faked. Advisory/display only: the
// SSIE never bypasses the risk engine or the REGIME_GATE veto and changes
// no trading decision path. The endpoint below assembles the inputs
// (matrix + Monte Carlo) and the service aggregates them.
const { SuperSignalService } = require('./services/SuperSignalService.js');
let ssieService = new SuperSignalService();
app.ssieService = ssieService;
// Test seam (same pattern as setMonteCarloService): lets tests swap in a
// fresh service (e.g. with fitted calibration) without touching the live one.
app.setSuperSignalService = (svc) => {
    ssieService = svc || ssieService;
    app.ssieService = ssieService;
};

// Phase 6 evolution half — recursive self-learning (services/
// EvolutionService.js + services/LabResultsStore.js, audit §8.6): the
// ELO tournament's generational loop, run server-side when an ELO sync
// crosses a generation boundary. The service is pure computation over
// ELO state — no network, no wallet, no trade path — so it cannot enable
// live trading or touch a risk limit. The lab store is read-only: it
// indexes the repo's ROUND result docs so every generation event carries
// the lab gate snapshot (0 passes) next to any selection.
const { EvolutionService } = require('./services/EvolutionService.js');
const { LabResultsStore } = require('./services/LabResultsStore.js');
let labResultsStore = new LabResultsStore({ rootDir: __dirname });
let evolutionService = new EvolutionService({ labStore: labResultsStore });
app.evolutionService = evolutionService;
app.labResultsStore = labResultsStore;
// Test seam (same pattern as setMonteCarloService).
app.setEvolutionService = (svc) => {
    evolutionService = svc || evolutionService;
    app.evolutionService = evolutionService;
};
app.setLabResultsStore = (store) => {
    labResultsStore = store || labResultsStore;
    app.labResultsStore = labResultsStore;
};

// Initialize provider
const provider = new ethers.JsonRpcProvider(RPC_URL);

/**
 * API Routes
 */

/**
 * GET /api/health - Server health check
 */

/**
 * Maintenance / Sentinel Log Endpoint
 *
 * staff-engine.js POSTs warn/error/SENTINEL events here so they survive a
 * reload. The route only existed in proxy.js, but the root app is served by
 * server.js and proxy.js never runs in production - so every POST returned
 * 404 and the log silently never persisted.
 *
 * Input is validated and the filename is derived from a fixed allow-list of
 * two constants, never from user input, so this cannot write to an arbitrary
 * path.
 */
const maintenanceLogLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 60, // limit maintenance log writes per IP per window
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'Too many maintenance log requests, please try again later.' }
});

app.post('/api/maintenance/log', maintenanceLogLimiter, requireSession, (req, res) => {
    // Phase 8: this endpoint appends to the repo's maintenance log, so it
    // is no longer anonymous — a session is required (rate limit still
    // applies on top). The caller is an agent process, which signs in and
    // sends its session id like any other protected caller.
    try {
        const { agent, message, level } = req.body || {};
        if (typeof agent !== 'string' || !agent || typeof message !== 'string' || !message) {
            return res.status(400).json({ success: false, error: 'Invalid log payload' });
        }
        if (message.length > 2000) {
            return res.status(400).json({ success: false, error: 'Log message too long' });
        }

        // NOTE: the repo tracks this directory as ".Jules" (capital J), but the
        // original proxy.js code used ".jules". On Windows those are the same
        // directory; on Linux/Railway they are not, so the log would be written
        // to a fresh directory that is not the one in version control. Use the
        // capitalised name that the repo actually tracks, and fall back to the
        // old name if it is the one that already exists on disk.
        const logDir = fs.existsSync(path.join(__dirname, '.jules'))
            ? path.join(__dirname, '.jules')
            : path.join(__dirname, '.Jules');
        if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });

        const safeAgent = agent.toUpperCase() === 'SENTINEL' ? 'SENTINEL' : 'MAINTENANCE';
        const logFile = safeAgent === 'SENTINEL' ? 'sentinel.md' : 'maintenance.md';
        const safeLevel = (typeof level === 'string' && level.trim())
            ? level.trim().toUpperCase().slice(0, 16)
            : 'INFO';

        const entry = `\n## ${new Date().toISOString()} - [${safeLevel}] ${safeAgent}\n${message}\n`;
        fs.appendFileSync(path.join(logDir, logFile), entry);

        res.json({ success: true });
    } catch (error) {
        console.error('Maintenance log error:', error.message);
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

/**
 * User Account, Session & Trade Log Database Endpoints
 */

// ===== SESSION AUTH (P1 Groq agents build, 2026-11-29) =====
//
// Until now the per-address endpoints below were unauthenticated: anyone
// who knew (or guessed) an address could read or overwrite that address's
// state, ELO and trade logs, and anyone on the internet could burn the
// server's LLM key through POST /api/claude. That gap is closed here.
//
// The token is the session id minted by POST /api/user/signin (or
// /api/user/login for demo/email logins) and returned as `session.id`.
// The browser stores it in localStorage ('ta_session_id') and sends it as
// the `x-session-id` header (or `sessionId` in a JSON body) on every
// protected call. The id is `session_<ms>_<16 hex>` from
// crypto.randomBytes — unguessable in practice — and the lookup is the
// same db.getSession() the signin flow already uses, so no new auth
// system was invented for this.
//
// requireSessionAddress additionally binds the address in the URL, query
// or body to the session's address, so a session for address A can never
// read or write address B's data. Demo logins use the email as the key,
// so the same binding holds for them.
function requireSession(req, res, next) {
    const supplied = String(
        (req.headers && (req.headers['x-session-id'] || req.headers['X-Session-Id'])) ||
        (req.body && req.body.sessionId) ||
        ''
    ).trim();
    if (!supplied) {
        return res.status(401).json({ success: false, error: 'Session required. Sign in first, then send the session id as the x-session-id header.' });
    }
    let session = null;
    try {
        session = db.getSession(supplied);
    } catch (e) {
        session = null;
    }
    if (!session || session.status !== 'ACTIVE') {
        return res.status(401).json({ success: false, error: 'Unknown or inactive session. Sign in again.' });
    }
    req.session = session;
    return next();
}

function requireSessionAddress(req, res, next) {
    const claimed = String(
        (req.params && req.params.address) ||
        (req.query && req.query.address) ||
        (req.body && req.body.address) ||
        ''
    ).trim().toLowerCase();
    if (!claimed) {
        return res.status(400).json({ success: false, error: 'Address required' });
    }
    if (!req.session || String(req.session.address || '').toLowerCase() !== claimed) {
        return res.status(403).json({ success: false, error: 'This session does not belong to that address.' });
    }
    return next();
}

// Phase 8 (2026-11-30): requireSessionOwnerAddress — the same binding as
// requireSessionAddress, but the claim may live in body.userAddress
// (bot create/register) as well as body.address / params / query. Used for
// the state-changing endpoints the audit (§7.2 #8) flagged as
// unauthenticated, where the caller supplies the owner's address in the
// body rather than the URL.
function requireSessionOwnerAddress(req, res, next) {
    const claimed = String(
        (req.params && req.params.address) ||
        (req.query && req.query.address) ||
        (req.body && (req.body.address || req.body.userAddress)) ||
        ''
    ).trim().toLowerCase();
    if (!claimed) {
        return res.status(400).json({ success: false, error: 'Address required' });
    }
    if (!req.session || String(req.session.address || '').toLowerCase() !== claimed) {
        return res.status(403).json({ success: false, error: 'This session does not belong to that address.' });
    }
    return next();
}

// Phase 8 (2026-11-30): POST /api/user/signin and /api/user/login are the
// auth entry points, so they cannot require a session (chicken-and-egg).
// They stay public by design and are rate-limited instead, so session ids
// cannot be farmed at scale. 100 attempts per IP per 15 minutes is
// generous for real sign-ins and tight enough to blunt automation.
const signinRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100, // limit sign-in attempts per IP per window
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'Too many sign-in attempts, please try again later.' }
});

app.post('/api/user/signin', signinRateLimiter, (req, res) => {
    try {
        const { address, provider, name, holdings, sessionData } = req.body || {};
        if (!address) {
            return res.status(400).json({ success: false, error: 'Wallet address required' });
        }

        const user = db.upsertUser(address, provider, name, holdings, sessionData);
        const session = db.createSession(address, sessionData?.balance || 0);
        const tradeLogs = db.getTradeLogs(address);

        res.json({
            success: true,
            user,
            session,
            tradeLogs
        });
    } catch (err) {
        console.error('Error in /api/user/signin:', err);
        res.status(500).json({ success: false, error: 'Internal server error during sign in' });
    }
});

// Aliases: both frontends POST /api/user/login and /api/user/balance, which
// never existed — every MetaMask/Demo login therefore logged a 404 and fell
// back to local-only state. Alias them to the canonical handlers so logins
// persist server-side.
app.post('/api/user/login', signinRateLimiter, (req, res) => {
    try {
        // Demo logins send { email, provider:'demo' } with no wallet address;
        // use the email as the stable key so the row persists per guest.
        const body = req.body || {};
        const address = body.address || body.email || body.userId;
        if (!address) {
            return res.status(400).json({ success: false, error: 'Wallet address required' });
        }
        const user = db.upsertUser(address, body.provider, body.name, body.holdings, body.sessionData);
        const session = db.createSession(address, body.sessionData?.balance ?? body.balance ?? 0);
        const tradeLogs = db.getTradeLogs(address);
        res.json({ success: true, user, session, tradeLogs });
    } catch (err) {
        console.error('Error in /api/user/login:', err);
        res.status(500).json({ success: false, error: 'Internal server error during login' });
    }
});

app.post('/api/user/balance', requireSession, requireSessionOwnerAddress, function handleUserBalance(req, res) {
    try {
        const { userId, address, balance } = req.body || {};
        const key = address || userId;
        if (!key || typeof balance !== 'number') {
            return res.status(400).json({ success: false, error: 'address/userId and numeric balance required' });
        }
        const user = db.upsertUser(key, undefined, undefined, undefined, { balance });
        res.json({ success: true, user });
    } catch (err) {
        console.error('Error in /api/user/balance:', err);
        res.status(500).json({ success: false, error: 'Internal server error syncing balance' });
    }
});

app.get('/api/user/session', requireSession, requireSessionAddress, (req, res) => {
    try {
        const { address } = req.query;
        if (!address) {
            return res.status(400).json({ success: false, error: 'Address query parameter required' });
        }

        const user = db.getUser(address);
        const tradeLogs = db.getTradeLogs(address);

        res.json({
            success: true,
            user,
            tradeLogs
        });
    } catch (err) {
        console.error('Error in /api/user/session:', err);
        res.status(500).json({ success: false, error: 'Internal server error fetching session' });
    }
});

app.post('/api/user/tradelog', requireSession, requireSessionAddress, (req, res) => {
    try {
        const { address, agentId, botName, action, symbol, amount, pnl, details, positionId, ...extra } = req.body || {};
        if (!address) {
            return res.status(400).json({ success: false, error: 'Wallet address required' });
        }

        // Preserve any additional fields (txHash, blockNumber, mode, network...)
        // into details. Previously only `details` was stored, so a caller that
        // sent the hash as a top-level field had it silently discarded and the
        // trade became untraceable on-chain.
        const mergedDetails = {
            ...(details && typeof details === 'object' && !Array.isArray(details) ? details : {}),
            ...Object.fromEntries(
                Object.entries(extra).filter(([k, v]) => k !== 'traderAddress' && v !== undefined)
            )
        };

        // A trade is written twice: once when it opens, once when it closes.
        // Both writes carry the same positionId so the second UPDATES the
        // first. Appending instead would double the trade count and traded
        // volume, which would corrupt the accounting ledger and the task
        // eligibility checks that count trades.
        const tradeLog = db.upsertTradeLog({
            address, agentId, botName, action, symbol, amount, pnl, positionId,
            details: mergedDetails
        });

        res.json({
            success: true,
            tradeLog
        });
    } catch (err) {
        console.error('Error in /api/user/tradelog:', err);
        res.status(500).json({ success: false, error: 'Internal server error recording trade log' });
    }
});

app.get('/api/user/tradelogs', requireSession, requireSessionAddress, (req, res) => {
    try {
        const { address } = req.query;
        if (!address) {
            return res.status(400).json({ success: false, error: 'Address query parameter required' });
        }

        const tradeLogs = db.getTradeLogs(address);
        res.json({
            success: true,
            tradeLogs
        });
    } catch (err) {
        console.error('Error in /api/user/tradelogs:', err);
        res.status(500).json({ success: false, error: 'Internal server error fetching trade logs' });
    }
});

app.post('/api/user/tradelogs/reconcile-orphans', requireSession, requireSessionAddress, (req, res) => {
    try {
        const { address, livePositionIds } = req.body || {};
        if (!address) return res.status(400).json({ success: false, error: 'Address required' });
        const result = db.reconcileOrphanedOpenLogs(address, livePositionIds);
        res.json({ success: true, ...result });
    } catch (err) {
        console.error('Error reconciling orphaned trade logs:', err);
        res.status(500).json({ success: false, error: 'Internal server error reconciling trade logs' });
    }
});

/**
 * Portfolio accounting for an address.
 *
 * Rebuilds a full ledger from the stored swap records and reports realised,
 * unrealised and CGT-split P&L, optionally reconciling it against the wallet's
 * real on-chain balances.
 *
 * Read-only, and it derives everything from records already written - it never
 * mutates the trade log, so it is safe to call from a UI poll.
 */
app.get('/api/accounting/:address', async (req, res) => {
    try {
        const address = String(req.params.address || '').trim();
        if (!ethers.isAddress(address)) {
            return res.status(400).json({ success: false, error: 'A valid address is required' });
        }
        const requested = String(req.query.method || process.env.COST_BASIS_METHOD || 'FIFO').toUpperCase();
        if (!accounting.COST_BASIS_METHODS.includes(requested)) {
            return res.status(400).json({
                success: false,
                error: `Unknown cost basis method "${requested}". Use one of: ${accounting.COST_BASIS_METHODS.join(', ')}.`
            });
        }

        // Seed the opening balance before building the ledger, so capital the
        // wallet already held has a cost basis. No-op after the first call.
        await ensureOpeningBalance(address);

        const history = db.getTradeLogs(address, 10000);
        const ledger = accounting.buildLedger(history, { method: requested });

        // Mark open positions to market. One on-chain quote per distinct token,
        // not per bot: the price is a property of the token, and asking twice
        // would double the RPC cost for an identical answer.
        const localPrices = new Map();
        const priceFor = async (token) => {
            const sym = String(token).toUpperCase();
            if (localPrices.has(sym)) return localPrices.get(sym);
            const p = await priceOf(sym);
            localPrices.set(sym, p);
            return p;
        };

        // Cash actually held, read from the chain. The ledger tracks positions;
        // the USDC and ETH sitting in the wallet are capital, and reporting them
        // separately is what lets "deposited vs still here" be answered.
        let cash = null;
        try {
            const balances = await readChainBalances();
            cash = { balances: {}, unknown: [] };
            let total = 0;
            for (const [sym, amt] of Object.entries(balances)) {
                // A failed read is reported as unknown, never as $0. Showing a
                // funded wallet as empty because of one RPC blip is worse than
                // admitting the number is missing.
                if (amt === null || amt === undefined) {
                    cash.unknown.push(sym);
                    continue;
                }
                const p = await priceHeldToken(sym);
                if (p === null) {
                    if (Number(amt) > 0) cash.unknown.push(sym);
                    continue;
                }
                const usd = Number(amt) * p;
                cash.balances[sym] = { amount: String(amt), priceUsd: p, usd };
                total += usd;
            }
            cash.totalUsd = total;
        } catch (e) {
            cash = null;
        }

        const open = ledger.unrealized((t) => localPrices.get(String(t).toUpperCase()) || 0);
        // Open positions were computed before any prices were fetched, so fill
        // the valuation in now that the cache is warm.
        for (const pos of open) {
            const price = await priceFor(pos.token);
            const qty = Number(pos.unitsFormatted);
            const value = Number.isFinite(qty) ? qty * price : 0;
            pos.priceUsd = price;
            pos.valueUsd = value;
            pos.unrealizedUsd = value - pos.costBasisUsd;
        }

        const summary = ledger.summary();
        const taxLots = ledger.taxLotSplit();

        let totalUnrealized = 0;
        let totalValue = 0;
        let totalCost = 0;
        for (const p of open) {
            totalUnrealized += p.unrealizedUsd;
            totalValue += p.valueUsd;
            totalCost += p.costBasisUsd;
        }

        res.json({
            success: true,
            address: ethers.getAddress(address),
            costBasisMethod: requested,
            realized: summary.realizedPnlUsd,
            unrealized: totalUnrealized,
            // Total return on closed plus open positions, net of gas. This is
            // the single number that says whether the arena is making money.
            totalPnlUsd: summary.realizedPnlUsd + totalUnrealized,
            gasUsd: summary.gasUsd,
            openPositionValueUsd: totalValue,
            openCostBasisUsd: totalCost,
            // Capital and cash, so "what did I put in, and how much is still
            // here" is answerable. cash is read live from the chain; if that
            // read failed it is null rather than a stale or invented number.
            depositedUsd: Object.values(summary.depositedByToken || {}).reduce((a, b) => a + b, 0),
            depositedByToken: summary.depositedByToken || {},
            cash,
            realizedByToken: summary.realizedByToken,
            realizedByBot: summary.realizedByBot,
            openPositions: open,
            taxLotSplit: taxLots,
            tradeCount: history.length,
            // Paper trades are excluded from the real ledger above; report
            // them separately so a paper-only session's $0.00 real P&L
            // reconciles with the floor instead of looking broken.
            ...accounting.paperSummary(history),
            warnings: summary.warnings
        });
    } catch (err) {
        console.error('Error in /api/accounting/:', err);
        res.status(500).json({ success: false, error: 'Internal server error building the accounting ledger' });
    }
});

/**
 * Reconcile the ledger's expected holdings against the wallet's real balances.
 *
 * Drift here means the ledger and the chain disagree about the same money,
 * which is the signal that something moved that was not recorded as a trade.
 */
app.get('/api/accounting/:address/reconcile', async (req, res) => {
    try {
        const address = String(req.params.address || '').trim();
        if (!ethers.isAddress(address)) {
            return res.status(400).json({ success: false, error: 'A valid address is required' });
        }

        const method = String(req.query.method || process.env.COST_BASIS_METHOD || 'FIFO').toUpperCase();
        if (!accounting.COST_BASIS_METHODS.includes(method)) {
            return res.status(400).json({ success: false, error: `Unknown cost basis method "${method}".` });
        }

        // The engine's wallet is the one that actually holds the positions,
        // since the server signs with it. The address in the path selects whose
        // ledger to rebuild.
        const history = db.getTradeLogs(address, 10000);
        const ledger = accounting.buildLedger(history, { method });

        // Read the real wallet balances for every whitelisted token.
        //
        // WETH is deliberately included: a stranded wrap is exactly the kind of
        // unrecorded movement this is meant to catch, so excluding the token the
        // engine creates by itself would hide the failure it exists to find.
        const SYMBOLS = ['USDC', 'WETH', 'WBTC', 'CBBTC', 'PEPE', 'SOL'];
        const observed = {};
        const prices = {};
        for (const symbol of SYMBOLS) {
            observed[symbol] = await onchainEngine.getTokenBalance(symbol);
            prices[symbol] = (await onchainEngine.getTokenPriceUSD(symbol)) || 0;
        }

        const result = ledger.reconcile(observed, {
            priceOf: (t) => prices[String(t).toUpperCase()] || 0,
            toleranceUsd: 0.01
        });

        res.json({
            success: true,
            address: ethers.getAddress(address),
            method,
            note: 'Compares the ledger derived from the trade log against balances read from the chain. Drift means money moved without a matching recorded trade.',
            prices,
            observed,
            reconciliation: result,
            ledger: ledger.summary()
        });
    } catch (err) {
        console.error('Error in /api/accounting/:address/reconcile:', err);
        res.status(500).json({ success: false, error: 'Internal server error reconciling' });
    }
});


app.get('/api/user/state/:address', requireSession, requireSessionAddress, (req, res) => {
    try {
        const { address } = req.params;
        if (!address) {
            return res.status(400).json({ success: false, error: 'Address parameter required' });
        }
        const userState = db.getUserState(address);
        res.json({
            success: true,
            userState: userState ? userState.state : null
        });
    } catch (err) {
        console.error('Error in /api/user/state:', err);
        res.status(500).json({ success: false, error: 'Internal server error fetching user state' });
    }
});

app.post('/api/user/state/:address', requireSession, requireSessionAddress, (req, res) => {
    try {
        const { address } = req.params;
        const { state } = req.body || {};
        if (!address) {
            return res.status(400).json({ success: false, error: 'Address parameter required' });
        }
        const savedState = db.saveUserState(address, state || {});
        res.json({
            success: true,
            userState: savedState
        });
    } catch (err) {
        console.error('Error in /api/user/state POST:', err);
        res.status(500).json({ success: false, error: 'Internal server error saving user state' });
    }
});

// ===== ELO TOURNAMENT STATE (server-side) =====
//
// The browser ELO engine used to live in localStorage only, so every device
// ran a separate tournament and clearing storage reset it. These endpoints
// persist the full ELO state (ratings, matches, wins/losses, generation,
// history) per address in trade_arena.json, and aggregate it into a shared
// leaderboard. Same per-address pattern as /api/user/state — since the P1
// Groq build (2026-11-29) both routes require a session (requireSession)
// bound to the same address (requireSessionAddress), so one address can no
// longer read or overwrite another's ELO. See ROUND-ELO-BUILD.md and
// ROUND-P1-GROQ.md.

const ELO_AGENTS = ['mom', 'vol', 'pol', 'sen', 'risk'];
const ELO_MIN_RATING = 800;
const ELO_MAX_RATING = 2400;
const ELO_INITIAL_RATING = 1200;

// Clamp and complete an ELO state sent by a client, so a corrupt or partial
// save can never drop agents out of the tournament or smuggle in a rating
// outside the 800–2400 band. Mirrors the browser's normalizeState().
function normalizeEloState(input) {
    const parsed = (input && typeof input === 'object' && !Array.isArray(input)) ? input : {};
    const agents = {};
    for (const key of ELO_AGENTS) {
        const saved = (parsed.agents && typeof parsed.agents[key] === 'object' && parsed.agents[key]) || {};
        const rating = Number(saved.rating);
        const num = (v) => {
            const n = Number(v);
            return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
        };
        const matches = num(saved.matches);
        let wins = num(saved.wins);
        let losses = num(saved.losses);
        if (wins + losses > matches) { wins = 0; losses = 0; }
        agents[key] = {
            rating: Number.isFinite(rating)
                ? Math.max(ELO_MIN_RATING, Math.min(ELO_MAX_RATING, rating))
                : ELO_INITIAL_RATING,
            matches,
            wins,
            losses
        };
    }
    return {
        generation: Number.isFinite(Number(parsed.generation)) ? Math.max(0, Math.floor(Number(parsed.generation))) : 0,
        agents,
        history: Array.isArray(parsed.history) ? parsed.history.filter(h => h && typeof h === 'object').slice(-200) : []
    };
}

app.get('/api/user/elo/:address', requireSession, requireSessionAddress, (req, res) => {
    try {
        const { address } = req.params;
        if (!address) {
            return res.status(400).json({ success: false, error: 'Address parameter required' });
        }
        const record = db.getEloState(address);
        res.json({
            success: true,
            elo: record ? record.elo : null,
            updatedAt: record ? record.updatedAt : null
        });
    } catch (err) {
        console.error('Error in /api/user/elo GET:', err);
        res.status(500).json({ success: false, error: 'Internal server error fetching ELO state' });
    }
});

app.post('/api/user/elo/:address', requireSession, requireSessionAddress, (req, res) => {
    try {
        const { address } = req.params;
        const body = req.body || {};
        const incoming = body.elo || body.state;
        if (!address) {
            return res.status(400).json({ success: false, error: 'Address parameter required' });
        }
        if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
            return res.status(400).json({ success: false, error: 'ELO state object required in body.elo' });
        }
        const saved = db.saveEloState(address, normalizeEloState(incoming));
        // Evolution (audit §8.6): when this sync crosses a generation
        // boundary the evolution loop runs on the saved ELO state — real
        // generational selection, PIPs, retirement, ancestry. It is
        // deliberately fault-isolated: if evolution throws, the ELO save
        // above still stands and the client still gets its 200. Evolution
        // runs on closed PAPER trades only (ELO matches are recorded only
        // when a paper/demo trade closes); it never touches execution.
        let evolution = null;
        try {
            const prior = db.getEvolutionState(address);
            const result = evolutionService.processEloSync(saved.elo, prior ? prior.evolution : null, address);
            if (result && result.state) db.saveEvolutionState(address, result.state);
            evolution = result ? result.summary : null;
        } catch (evoErr) {
            console.error('Evolution processing failed (ELO save unaffected):', evoErr && evoErr.message);
            evolution = { processed: 0, error: 'evolution failed; ELO state saved' };
        }
        res.json({
            success: true,
            elo: saved.elo,
            updatedAt: saved.updatedAt,
            evolution
        });
    } catch (err) {
        console.error('Error in /api/user/elo POST:', err);
        res.status(500).json({ success: false, error: 'Internal server error saving ELO state' });
    }
});

// Evolution state (audit §8.6): the per-address generational record —
// current strategy versions + genomes, generation events (with their
// noise labels), open PIPs, retired versions, ancestry. Same session
// guard as the ELO endpoints: one address reads only its own tournament.
app.get('/api/evolution/:address', requireSession, requireSessionAddress, (req, res) => {
    try {
        const { address } = req.params;
        if (!address) {
            return res.status(400).json({ success: false, error: 'Address parameter required' });
        }
        const record = db.getEvolutionState(address);
        res.json({
            success: true,
            evolution: record ? record.evolution : null,
            labGate: labResultsStore.getSummary().totals,
            updatedAt: record ? record.updatedAt : null
        });
    } catch (err) {
        console.error('Error in /api/evolution GET:', err);
        res.status(500).json({ success: false, error: 'Internal server error fetching evolution state' });
    }
});

// Lab results index (audit §8.6): the machine-readable record of the
// lab's own verdicts — every indexed ROUND result doc, the failed
// families, and the cumulative gate totals. Public: it is a research
// record, the same class of information as the leaderboard. Read-only:
// the store never writes to a lab file.
app.get('/api/lab-results', (req, res) => {
    try {
        res.json({ success: true, ...labResultsStore.getSummary() });
    } catch (err) {
        console.error('Error in /api/lab-results GET:', err);
        res.status(500).json({ success: false, error: 'Internal server error reading lab results' });
    }
});

// Shared leaderboard: every address's tournament, aggregated. Per-agent
// averages across users, plus per-user rows sorted by average rating.
app.get('/api/leaderboard', (req, res) => {
    try {
        const records = db.getAllEloStates();
        const agentAgg = {};
        for (const key of ELO_AGENTS) {
            agentAgg[key] = { ratingSum: 0, matches: 0, wins: 0, losses: 0, users: 0 };
        }
        const users = [];
        for (const rec of records) {
            if (!rec || !rec.elo || !rec.elo.agents) continue;
            let ratingSum = 0;
            let totalMatches = 0;
            let totalWins = 0;
            const agents = {};
            for (const key of ELO_AGENTS) {
                const a = rec.elo.agents[key];
                if (!a) continue;
                ratingSum += a.rating || 0;
                totalMatches += a.matches || 0;
                totalWins += a.wins || 0;
                agents[key] = { rating: a.rating, matches: a.matches || 0, wins: a.wins || 0, losses: a.losses || 0 };
                agentAgg[key].ratingSum += a.rating || 0;
                agentAgg[key].matches += a.matches || 0;
                agentAgg[key].wins += a.wins || 0;
                agentAgg[key].losses += a.losses || 0;
                agentAgg[key].users += 1;
            }
            users.push({
                address: rec.address,
                generation: rec.elo.generation || 0,
                avgRating: Math.round(ratingSum / ELO_AGENTS.length),
                totalMatches,
                totalWins,
                updatedAt: rec.updatedAt,
                agents
            });
        }
        users.sort((a, b) => b.avgRating - a.avgRating || b.totalMatches - a.totalMatches);
        const agents = {};
        for (const key of ELO_AGENTS) {
            const agg = agentAgg[key];
            agents[key] = {
                avgRating: agg.users ? Math.round(agg.ratingSum / agg.users) : ELO_INITIAL_RATING,
                matches: agg.matches,
                wins: agg.wins,
                losses: agg.losses,
                users: agg.users
            };
        }
        res.json({ success: true, users: users.slice(0, 50), agents, totalUsers: users.length });
    } catch (err) {
        console.error('Error in /api/leaderboard:', err);
        res.status(500).json({ success: false, error: 'Internal server error building leaderboard' });
    }
});


app.get('/api/status/connections', (req, res) => {
    res.json({ success: true, status: 'OK', activeConnections: 1, timestamp: Date.now() });
});

// ===== HEALTH CHECK =====
app.get('/health', (req, res) => {
    res.json({
        success: true,
        message: 'Trade Arena server is running',
        timestamp: new Date().toISOString(),
        status: 'healthy',
        version: '4.0.0',
        environment: process.env.NODE_ENV || 'development'
    });
});

app.get('/api/health', (req, res) => {
    res.json({ status: 'OK', timestamp: Date.now() });
});

/**
 * GET /api/version - build identity for the header badge.
 *
 * Answers "which deployment am I looking at?" so local-vs-Railway confusion
 * is impossible: version comes from package.json, commit from the
 * RAILWAY_GIT_COMMIT_SHA env (or local git), mode from DRY_RUN.
 * Public and safe: version + short SHA reveal nothing sensitive.
 */
app.get('/api/version', (req, res) => {
    try {
        let pkgVersion = '4.0.0';
        try { pkgVersion = require('./package.json').version || pkgVersion; } catch (e) {}
        // CodeQL js/command-line-injection: never shell out (execSync) from a
        // request handler. Commit comes from env (Railway) or a precomputed
        // file written at build time - no child_process, no user input.
        let commit = (process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || '').trim();
        if (!commit) {
            try { commit = require('fs').readFileSync(require('path').join(__dirname, '.commit'), 'utf8').trim(); } catch (e) {}
        }
        if (!commit) commit = 'local';
        else commit = commit.slice(0, 7);
        // Fail-safe default: the app is demo/paper-only unless DRY_RUN is
        // EXPLICITLY set to 'false'. Previously an unset DRY_RUN reported
        // LIVE on a demo-only install, so the header badge lied.
        const mode = isDryRunMode() ? 'DRY_RUN' : 'LIVE';
        res.setHeader('Cache-Control', 'no-store');
        res.json({
            success: true,
            version: pkgVersion,
            commit,
            mode,
            // Human-readable mode in the display string: the raw token
            // DRY_RUN is jargon on a badge, and the old display read
            // "LIVE" on a demo-only install. The raw mode field stays for
            // machines; the strip says DEMO · paper when in demo mode.
            display: `v${pkgVersion}-${commit} · ${mode === 'DRY_RUN' ? 'DEMO · paper' : mode}`,
            builtAt: new Date().toISOString()
        });
    } catch (e) {
        res.status(500).json({ success: false, error: 'version unavailable' });
    }
});

/**
 * Flash-loan scan history — READ ONLY.
 *
 * Exposes the recorded scan history so the UI can show what the scanner has
 * actually observed over time. Two deliberate constraints:
 *
 *   1. No endpoint here can START a scan. A scan is hundreds of eth_calls;
 *      letting a browser trigger one on demand would let any page visitor burn
 *      the free RPC budget and, worse, imply the scan is something to poke at
 *      interactively. Scans are run by `npm run scan:flash:record`.
 *
 *   2. The response carries `conclusive` per record, and the UI must not present
 *      a low-coverage run as a market result. A run that could not price most
 *      routes proves nothing about their absence.
 */
app.get('/api/scans/history', (req, res) => {
    try {
        const { loadAll } = require('./scripts/query-scans.js');
        const all = loadAll();
        const limit = Math.min(Number(req.query.limit) || 50, 500);
        const rows = all.slice(-limit).reverse();
        const conclusive = rows.filter((r) => r.conclusive);
        const withEdge = conclusive.filter((r) => (r.viableCount || 0) > 0);

        res.json({
            ok: true,
            total: all.length,
            returned: rows.length,
            conclusive: conclusive.length,
            withEdge: withEdge.length,
            hitRate: conclusive.length ? withEdge.length / conclusive.length : null,
            bestNetProfitUSD: conclusive.reduce(
                (m, r) => (r.bestNetProfitUSD !== null && r.bestNetProfitUSD > m ? r.bestNetProfitUSD : m),
                0,
            ) || null,
            avgCoverage: rows.length
                ? rows.reduce((a, r) => a + (r.coverage || 0), 0) / rows.length
                : null,
            // Stated so the UI can say "not enough data yet" rather than
            // rendering a confident verdict off a single run.
            verdict:
                conclusive.length === 0
                    ? 'NOT_ENOUGH_DATA'
                    : withEdge.length === 0
                        ? 'NO_EDGE_OBSERVED'
                        : 'EDGE_OBSERVED',
            records: rows,
        });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

/**
 * Public client configuration.
 *
 * This endpoint is deliberately an ALLOWLIST, never a dump of process.env.
 * The whole point is that it cannot leak a secret: only the names listed in
 * PUBLIC_CLIENT_CONFIG below can ever leave the server, so adding a new secret
 * to .env can never accidentally publish it.
 *
 * On the values themselves - a Privy App ID and Client ID are public
 * identifiers, not credentials. Privy's own vanilla-JS quickstart puts both
 * directly in browser code, and the App ID here has always been hardcoded in
 * privy-client.js. Publishing the Client ID the same way therefore grants no
 * new access. What must never be served here (and never appear in client code
 * at all) is the Client SECRET, MoonPay webhooks, or any API key: those are
 * omitted from the allowlist and belong only in server-side calls.
 */
const PUBLIC_CLIENT_CONFIG = {
    privyClientId: () => process.env.PRIVY_CLIENT_ID || process.env.PRIVY_APP_ID || '',
    // Legacy alias: public/privy-client.js still reads `privyAppId`. Keep both
    // so old and new clients work during the migration window.
    privyAppId: () => process.env.PRIVY_CLIENT_ID || process.env.PRIVY_APP_ID || '',
    // MoonPay publishable key ONLY (pk_test_ / pk_live_). A publishable key
    // is public by design — the widget needs it in the browser. The webhook
    // secret (MOONPAY_WEBHOOK_SECRET) is never in this allowlist.
    moonpayPublishableKey: () => process.env.MOONPAY_API_KEY || '',
};

app.get('/api/config', (req, res) => {
    // Build the response by walking the allowlist, so a key that is not
    // listed above simply cannot be included.
    const payload = {};
    for (const [key, read] of Object.entries(PUBLIC_CLIENT_CONFIG)) {
        let value = '';
        try {
            value = typeof read === 'function' ? read() : '';
        } catch (e) {
            console.warn(`[Config] could not read ${key}:`, e.message);
        }
        if (typeof value === 'string') value = value.trim();
        if (value) payload[key] = value;
    }

    // Tell caches this can differ per environment/instance, so a CDN cannot
    // serve one deployment's client id to another.
    res.setHeader('Cache-Control', 'no-store');
    res.json(payload);
});

/**
 * Safety Controls Engine State (Server-Side)
 */
let serverSafetyState = {
    dailyLossLimit: 50.00,
    pendingLossLimit: null,
    limitIncreaseEffectiveAt: 0,
    dailyLossHits: [],
    coolingUntil: 0,
    coolingReason: null,
    coolingEscalated: false
};

function getServerEffectiveDailyLossLimit(startingBalance = 10000) {
    if (serverSafetyState.pendingLossLimit !== null && Date.now() >= serverSafetyState.limitIncreaseEffectiveAt) {
        serverSafetyState.dailyLossLimit = serverSafetyState.pendingLossLimit;
        serverSafetyState.pendingLossLimit = null;
    }
    return serverSafetyState.dailyLossLimit;
}

/**
 * Global Kill-Switch & Hardcoded Caps (BACKLOG T-002, Critical).
 *
 * The red EMERGENCY STOP button in index.html used to be browser-only: it
 * stopped paper bots and never reached the server. This is the server-side
 * half. A halt here blocks both swap endpoints at the top of
 * handleSwapRequest, stops the AutonomousWorker, and — per the recommended
 * defaults in KILL_SWITCH_PLAN.md — persists to disk, because railway.json
 * sets restartPolicyType ON_FAILURE: a crash auto-restarts the server, and
 * an in-memory halt would clear on that restart and silently resume trading.
 * Disengage is only possible via the admin endpoint with ADMIN_TOKEN.
 *
 * Caps are hardcoded (not env-overridable): 0.05 ETH per trade, 0.5 ETH
 * aggregate over a 24h sliding window. The worker keeps its own USD caps
 * ($500/trade, $100/day loss); reconciling the two ledgers into one is
 * follow-up work. Per-bot 10% loss halt is a second pass, not built here.
 */
const MAX_TRADE_ETH = 0.05;
const MAX_24H_ETH = 0.5;
const KILL_SWITCH_STATE_FILE = path.join(__dirname, 'data', 'kill-switch.json');

let killSwitchState = {
    engaged: false,
    engagedAt: null,
    engagedBy: null,
    reason: null,
    // 24h sliding-window spend, in ETH. In-memory list, persisted with the
    // halt state so a restart does not silently reset the daily cap.
    spend24h: []
};

function persistKillSwitchState() {
    try {
        fs.mkdirSync(path.dirname(KILL_SWITCH_STATE_FILE), { recursive: true });
        const tmp = KILL_SWITCH_STATE_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(killSwitchState, null, 2));
        fs.renameSync(tmp, KILL_SWITCH_STATE_FILE);
    } catch (err) {
        // A halt that cannot be persisted must not be silently lost: log it
        // loudly. The in-memory flag still blocks swaps for this process.
        console.error('[KillSwitch] FAILED to persist state:', err.message);
    }
}

function loadKillSwitchState() {
    try {
        const raw = fs.readFileSync(KILL_SWITCH_STATE_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        killSwitchState.engaged = parsed.engaged === true;
        killSwitchState.engagedAt = parsed.engagedAt || null;
        killSwitchState.engagedBy = parsed.engagedBy || null;
        killSwitchState.reason = parsed.reason || null;
        killSwitchState.spend24h = Array.isArray(parsed.spend24h)
            ? parsed.spend24h.filter(e => e && Number.isFinite(Number(e.at)) && Number.isFinite(Number(e.eth)))
            : [];
        pruneKillSwitchSpend();
    } catch (err) {
        if (err.code === 'ENOENT') {
            // No state file yet: first boot, disengaged. Nothing to do.
            return;
        }
        // Fail closed: an unreadable/corrupt state file must never be read as
        // "trading is live". Halt until an admin deliberately disengages.
        console.error('[KillSwitch] State file unreadable, failing closed (halted):', err.message);
        killSwitchState.engaged = true;
        killSwitchState.engagedAt = killSwitchState.engagedAt || new Date().toISOString();
        killSwitchState.reason = 'CORRUPT_STATE';
    }
}

function pruneKillSwitchSpend(now = Date.now()) {
    const cutoff = now - 24 * 60 * 60 * 1000;
    killSwitchState.spend24h = killSwitchState.spend24h.filter(e => Number(e.at) > cutoff);
}

function killSwitchSpend24h(now = Date.now()) {
    pruneKillSwitchSpend(now);
    return killSwitchState.spend24h.reduce((sum, e) => sum + Number(e.eth), 0);
}

// Test/support hook: reset in-memory state AND the persisted file. Tests
// must call this to isolate themselves; it is not an admin endpoint.
function resetKillSwitchState() {
    killSwitchState = { engaged: false, engagedAt: null, engagedBy: null, reason: null, spend24h: [] };
    persistKillSwitchState();
}

loadKillSwitchState();

// ===== PHASE 7 — INDEPENDENT RISK SERVICE (brief Engine 14; audit §8.7) =====
//
// One shared RiskManagementService instance for the whole server process.
// It is the independent veto gate: every trade decision (manual swap below,
// AutonomousWorker fills, flashloan arb via the execution service) must
// pass it before execution. Risk used to be a voter/veto INSIDE the
// consensus; this service is separate and cannot be outvoted.
//
// haltProvider wires the kill-switch in: an engaged halt vetoes every new
// approval immediately. The worker gets this same instance injected at boot
// (see the AUTONOMOUS WORKER block) so the server and the worker never
// disagree about daily P&L, halts or drawdown.
//
// Limits come from the worker's legacy env vars where they exist
// (MAX_TRADE_USD etc.) so the shared instance enforces exactly the limits
// the worker was configured with; RISK_* env vars (see .env.example) tune
// the rest. Nothing here enables trading — Mode 5 stays off.
const RiskManagementService = require('./services/RiskManagementService');
const riskService = new RiskManagementService({
    haltProvider: () => killSwitchState.engaged,
    maxTradeUsd: Number(process.env.MAX_TRADE_USD || 500),
    maxPositionUsd: Number(process.env.MAX_POSITION_USD || 1000),
    maxDailySpendUsd: Number(process.env.MAX_DAILY_LOSS_USD || 100),
    maxOpenPositions: Number(process.env.MAX_OPEN_POSITIONS || 5)
});

function isKillSwitchAdmin(req) {
    const configured = (process.env.ADMIN_TOKEN || '').trim();
    if (!configured) return { ok: false, status: 503, error: 'ADMIN_TOKEN_NOT_CONFIGURED' };
    const supplied = String((req.headers && (req.headers['x-admin-token'] || req.headers['X-Admin-Token'])) || '');
    const a = Buffer.from(supplied);
    const b = Buffer.from(configured);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return { ok: false, status: 401, error: 'UNAUTHORISED' };
    }
    return { ok: true };
}

async function handleKillSwitchAdmin(req, res) {
    const auth = isKillSwitchAdmin(req);
    if (!auth.ok) {
        return res.status(auth.status).json({ success: false, error: auth.error });
    }
    try {
        const { action, reason } = req.body || {};
        if (action === 'engage') {
            killSwitchState.engaged = true;
            killSwitchState.engagedAt = new Date().toISOString();
            killSwitchState.engagedBy = 'admin';
            killSwitchState.reason = typeof reason === 'string' && reason ? reason.slice(0, 200) : 'MANUAL_HALT';
            persistKillSwitchState();
            // Stop the worker too. stop() is a no-op when it is not running
            // (it is off by default), so this is safe to call unconditionally.
            // In-flight on-chain swaps cannot be recalled; the flag only
            // blocks new ones, in under a second because the check is
            // synchronous in handleSwapRequest.
            try { require('./services/AutonomousWorker').stop(); } catch (e) {
                console.error('[KillSwitch] AutonomousWorker.stop() failed:', e.message);
            }
            return res.json({ success: true, engaged: true, engagedAt: killSwitchState.engagedAt, reason: killSwitchState.reason });
        }
        if (action === 'disengage') {
            killSwitchState.engaged = false;
            killSwitchState.engagedAt = null;
            killSwitchState.engagedBy = null;
            killSwitchState.reason = null;
            persistKillSwitchState();
            return res.json({ success: true, engaged: false, engagedAt: null, reason: null });
        }
        return res.status(400).json({ success: false, error: 'Unknown action: use "engage" or "disengage"' });
    } catch (err) {
        return res.status(500).json({ success: false, error: 'Internal server error' });
    }
}

function handleKillSwitchStatus(req, res) {
    // Read-only and contains no secret, so it is public: the UI polls it on
    // load so a refresh cannot show trading as live while the server is halted.
    res.json({
        success: true,
        engaged: killSwitchState.engaged,
        engagedAt: killSwitchState.engagedAt,
        reason: killSwitchState.reason
    });
}

// Convert a trade to ETH terms for the hardcoded caps, or fail closed.
// Returns { eth } on success, or { error } when it cannot be priced — the
// caller must refuse the trade rather than guess. ETH/WETH input needs no
// price lookup: the quantity already IS the ETH amount.
async function tradeSizeEth(fromToken, engineAmount, amountUSD) {
    const isEth = /^(ETH|WETH|NATIVE)$/i.test(String(fromToken || '').trim());
    if (!isEth) {
        // Non-ETH input: price the input token, then convert via the ETH price.
        let ethPrice = null;
        try { ethPrice = await onchainEngine.getTokenPriceUSD('ETH'); } catch (e) { ethPrice = null; }
        if (!ethPrice || !Number.isFinite(Number(ethPrice)) || Number(ethPrice) <= 0) {
            return { error: 'Could not price ETH; refusing to trade without a size check.' };
        }
        if (amountUSD !== undefined && amountUSD !== null && amountUSD !== '') {
            return { eth: Number(amountUSD) / Number(ethPrice), ethPriceUsd: Number(ethPrice) };
        }
        let tokenPrice = null;
        try { tokenPrice = await onchainEngine.getTokenPriceUSD(fromToken); } catch (e) { tokenPrice = null; }
        if (!tokenPrice || !Number.isFinite(Number(tokenPrice)) || Number(tokenPrice) <= 0) {
            return { error: `Could not price ${fromToken} in ETH terms; refusing to trade without a size check.` };
        }
        return { eth: Number(engineAmount) * Number(tokenPrice) / Number(ethPrice), ethPriceUsd: Number(ethPrice) };
    }
    if (amountUSD !== undefined && amountUSD !== null && amountUSD !== '') {
        let ethPrice = null;
        try { ethPrice = await onchainEngine.getTokenPriceUSD('ETH'); } catch (e) { ethPrice = null; }
        if (!ethPrice || !Number.isFinite(Number(ethPrice)) || Number(ethPrice) <= 0) {
            return { error: 'Could not price ETH; refusing to trade without a size check.' };
        }
        return { eth: Number(amountUSD) / Number(ethPrice), ethPriceUsd: Number(ethPrice) };
    }
    return { eth: Number(engineAmount), ethPriceUsd: null };
}

app.get('/api/safety-controls', (req, res) => {
    res.json({
        success: true,
        safetyControls: {
            ...serverSafetyState,
            effectiveLimit: getServerEffectiveDailyLossLimit()
        }
    });
});

app.post('/api/safety-controls/update', (req, res) => {
    try {
        // Phase 8: this mutates server-side safety state (daily loss limit,
        // cooling-off), so it is admin-only — same ADMIN_TOKEN check as the
        // kill-switch (isKillSwitchAdmin), no new auth system. No frontend
        // caller exists, so nothing breaks by gating it.
        const auth = isKillSwitchAdmin(req);
        if (!auth.ok) {
            return res.status(auth.status).json({ success: false, error: auth.error });
        }
        const { action, newLimit, durationHours } = req.body || {};
        if (action === 'requestLimitIncrease') {
            const num = Number(newLimit);
            if (isNaN(num) || num <= 0) {
                return res.status(400).json({ success: false, error: 'Invalid limit amount' });
            }
            if (num <= serverSafetyState.dailyLossLimit) {
                serverSafetyState.dailyLossLimit = num;
                serverSafetyState.pendingLossLimit = null;
                return res.json({ success: true, immediate: true, limit: num });
            }
            serverSafetyState.pendingLossLimit = num;
            serverSafetyState.limitIncreaseEffectiveAt = Date.now() + (24 * 60 * 60 * 1000);
            return res.json({
                success: true,
                immediate: false,
                currentLimit: serverSafetyState.dailyLossLimit,
                pendingLimit: num,
                effectiveAt: serverSafetyState.limitIncreaseEffectiveAt
            });
        }

        if (action === 'triggerTakeABreak') {
            const hours = Number(durationHours) || 24;
            const now = Date.now();
            serverSafetyState.coolingUntil = Math.max(serverSafetyState.coolingUntil, now + (hours * 60 * 60 * 1000));
            serverSafetyState.coolingReason = hours >= 168 ? 'SELF_EXCLUSION_7D' : 'USER_TAKE_A_BREAK';
            serverSafetyState.coolingEscalated = false;
            return res.json({ success: true, coolingUntil: serverSafetyState.coolingUntil, reason: serverSafetyState.coolingReason });
        }

        res.status(400).json({ success: false, error: 'Unknown action' });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// ===== PER-ADDRESS SAFETY CONTROLS (UI fixes, 2026-12-01) =====
//
// The Safety Controls panel in the client used to guard on a
// `tradingEngine` global that was never loaded, so the panel did nothing.
// These endpoints are the panel's real backend: per-address safety state
// (daily loss limit, pending increase, cooling-off) persisted in
// trade_arena.json via db.saveSafetyState/getSafetyState, using the
// SafetyControlsService semantics (the same as SafetyControlsEngine in
// trading-engine.js). Session-authenticated + owner-bound (requireSession
// + requireSessionAddress), so a user can only change their own controls.
// This does NOT touch the admin-only global /api/safety-controls/update
// above, the kill-switch admin flow, or any risk cap.
function loadUserSafetyState(address) {
    const svc = require('./services/SafetyControlsService.js');
    const rec = db.getSafetyState(address);
    return { svc, state: svc.normaliseState(rec && rec.safety ? rec.safety : null) };
}

app.get('/api/user/safety/:address', requireSession, requireSessionAddress, (req, res) => {
    const { svc, state } = loadUserSafetyState(req.params.address);
    res.json({ success: true, safety: svc.toPublicState(state) });
});

app.post('/api/user/safety/:address', requireSession, requireSessionAddress, (req, res) => {
    try {
        const { svc, state } = loadUserSafetyState(req.params.address);
        const { action, newLimit, durationHours } = req.body || {};
        let result;
        if (action === 'requestLimitIncrease') {
            result = svc.requestLimitIncrease(state, newLimit);
            if (!result.success) return res.status(400).json({ success: false, error: result.error });
        } else if (action === 'triggerTakeABreak') {
            result = svc.triggerTakeABreak(state, durationHours);
        } else if (action === 'overrideCoolingOff') {
            result = svc.overrideCoolingOff(state);
            if (!result.success) return res.status(403).json({ success: false, error: result.error });
        } else if (action === 'recordLossLimitHit') {
            result = svc.recordDailyLossHit(state);
        } else {
            return res.status(400).json({ success: false, error: 'Unknown action' });
        }
        db.saveSafetyState(req.params.address, state);
        res.json({ success: true, ...result, safety: svc.toPublicState(state) });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

app.post('/api/admin/kill-switch', handleKillSwitchAdmin);
app.get('/api/admin/kill-switch/status', handleKillSwitchStatus);

// ===== PHASE 7 — RISK ADMIN ENDPOINTS =====
//
// GET status is public (read-only, no secret — same as the kill-switch
// status endpoint the UI polls). Resume / drawdown-clear change risk state,
// so they require the same ADMIN_TOKEN flow as the kill-switch admin
// endpoint and fail closed when it is unset.
app.get('/api/admin/risk/status', (req, res) => {
    res.json({ success: true, risk: riskService.getStatus() });
});

app.post('/api/admin/risk/bot/:botId/resume', (req, res) => {
    const auth = isKillSwitchAdmin(req);
    if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });
    const out = riskService.resumeBot(req.params.botId);
    if (!out.resumed) return res.status(404).json({ success: false, error: out.reason });
    res.json({ success: true, ...out });
});

app.post('/api/admin/risk/drawdown-clear', (req, res) => {
    const auth = isKillSwitchAdmin(req);
    if (!auth.ok) return res.status(auth.status).json({ success: false, error: auth.error });
    res.json({ success: true, ...riskService.clearDrawdownReview() });
});

// Per-IP backstop on the shared Groq key. A decision round uses 5 LLM
// calls (4 agents + synthesis) and 5 bots auto-spinning cycle roughly
// every 10-20s, so the old 60/15min cap was exhausted in ~15 seconds of
// auto-spin and every agent fell back to HOLD "No signal" — the floor
// froze. 900/15min (60/min) supports a full 5-bot floor while still
// stopping one client flooding the key; Groq's own quota is the real cap.
const llmProxyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 900,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'Too many AI requests, please try again later.' }
});

/**
 * POST /api/claude — LLM proxy for the arena agents (P1 Groq build).
 *
 * The browser agents used to call Anthropic directly with a client-side
 * key. They now POST the same Anthropic-shaped body here, and the server
 * forwards it to Groq's OpenAI-compatible chat completions endpoint
 * (model openai/gpt-oss-120b, key from GROQ_API_KEY) and translates the
 * reply back to the Anthropic shape the client parses
 * (`data.content[0].text`). See groq-proxy.js for the translation.
 *
 * Auth (P1): a valid session is required (requireSession) so a stranger
 * cannot burn the server's key, and the key is fail-closed — when
 * GROQ_API_KEY is unset the endpoint refuses everything with 503
 * instead of forwarding a call that cannot work.
 */
app.post('/api/claude', requireSession, llmProxyLimiter, async (req, res) => {
    try {
        const apiKey = process.env.GROQ_API_KEY || '';
        if (!apiKey.trim()) {
            return res.status(503).json({ success: false, error: 'GROQ_API_KEY_NOT_CONFIGURED' });
        }
        const translated = translateAnthropicToGroq(req.body || {});
        if (!translated.ok) {
            return res.status(400).json({ success: false, error: translated.error });
        }
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 30000);
        let response;
        try {
            response = await fetch(GROQ_CHAT_URL, {
                method: 'POST',
                signal: controller.signal,
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey.trim()}`
                },
                body: JSON.stringify(translated.body)
            });
        } finally {
            clearTimeout(timeoutId);
        }
        const data = await response.json().catch(() => null);
        const out = translateGroqToAnthropic(data, response.status);
        res.status(out.status).json(out.body);
    } catch (error) {
        if (error && error.name === 'AbortError') {
            return res.status(502).json({ error: { message: 'Groq request timed out' } });
        }
        console.error('Groq API proxy error:', error);
        res.status(500).json({ error: { message: 'Internal server error proxying Groq request' } });
    }
});

/**
 * GET /api/deployments - Recent deposit-triggered deployment events
 */
app.get('/api/deployments', (req, res) => {
    // Optional filter so the deposit client can poll for its own confirmed
    // deposit by the externalTransactionId the widget was opened with.
    const filterId = req.query && typeof req.query.externalTransactionId === 'string'
        ? req.query.externalTransactionId : null;
    const deployments = filterId
        ? deploymentEvents.filter((e) => e && e.deposit && e.deposit.externalTransactionId === filterId)
        : deploymentEvents;
    res.json({
        success: true,
        deployments,
        count: deployments.length
    });
});

/**
 * Shared MoonPay deposit webhook handler for both routes below.
 * Signature is verified with verifyMoonPaySignature (HMAC-SHA256 over the
 * raw body, see above) — never by comparing against the secret itself.
 */
function handleMoonPayDepositWebhook(req, res) {
    try {
        if (!verifyMoonPaySignature(req)) {
            return res.status(401).json({ success: false, error: 'Invalid or unconfigured webhook signature' });
        }

        const payload = req.body || {};
        const status = String(payload.status || payload.state || '').toLowerCase();
        const amount = Number(payload.amount || payload.cryptoAmount || payload.fiatAmount || 0);
        const currency = String(payload.currency || payload.cryptoCurrency || 'USDC').toUpperCase();
        const destination = payload.walletAddress || payload.address || payload.destinationAddress || '';
        const reference = payload.transactionId || payload.id || payload.reference || null;
        // The merchant-side id the widget was opened with. The client polls
        // GET /api/deployments?externalTransactionId=... for its own deposit,
        // so it must be stored on the event (the webhook's own `id` is
        // MoonPay's transaction id, not ours).
        const externalTransactionId = payload.externalTransactionId || payload.external_transaction_id || null;

        const isConfirmed = ['completed', 'complete', 'confirmed', 'succeeded', 'success'].includes(status);

        if (!isConfirmed) {
            return res.json({
                success: true,
                received: true,
                ignored: true,
                reason: 'Deposit not confirmed yet'
            });
        }

        const deployment = queueBotDeployment({
            reference,
            externalTransactionId,
            currency,
            amount,
            destination,
            source: 'moonpay',
            confirmedAt: Date.now()
        });

        res.json({
            success: true,
            received: true,
            deployment,
            message: 'Deposit confirmed and deployment queued'
        });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
}

app.post('/api/deployments/webhook', handleMoonPayDepositWebhook);

// ===== ALIAS: /api/webhooks/moonpay/deposit =====
app.post('/api/webhooks/moonpay/deposit', handleMoonPayDepositWebhook);

/**
 * POST /api/analyze/arbitrage - Detect arbitrage opportunities using real prices
 */
app.post('/api/analyze/arbitrage', async (req, res) => {
    try {
        const { tokens, amount } = req.body;
        if (!tokens || !Array.isArray(tokens) || tokens.length < 2) {
            return res.status(400).json({ success: false, error: 'tokens array required with >= 2 symbols' });
        }

        const opportunities = [];
        const coinMap = { 'WETH': 'ethereum', 'ETH': 'ethereum', 'USDC': 'usd-coin', 'ARB': 'arbitrum', 'OP': 'optimism', 'BTC': 'bitcoin', 'SOL': 'solana', 'ADA': 'cardano', 'XRP': 'ripple' };

        // Phase 2: prices come from the data-feed service (the shared
        // CoinGecko cache), with real freshness attached. If any requested
        // token cannot be priced, the endpoint says so with 503 and returns
        // NO opportunities. The old code fell back to hardcoded mock prices
        // (WETH 2500, BTC 67000, SOL 170, ...) and reported fake
        // "opportunities" computed from them with source 'fallback'. A down
        // feed is an unavailable endpoint, not a reason to invent prices.
        const priceMap = {};
        const unavailable = [];
        for (const tok of tokens) {
            const coinId = coinMap[tok];
            if (!coinId) { unavailable.push(tok); continue; }
            const r = await dataFeedService.getSpotPrice(tok);
            if (r.price === null || r.price === undefined) unavailable.push(tok);
            else priceMap[coinId] = r.price;
        }
        if (unavailable.length > 0) {
            return res.status(503).json({
                success: false,
                error: 'PRICE_FEED_UNAVAILABLE',
                message: `Cannot price ${unavailable.join(', ')} — the price feed is unavailable. No opportunities computed.`,
                unavailable,
                opportunities: [],
            });
        }

        for (let i = 0; i < tokens.length; i++) {
            for (let j = i + 1; j < tokens.length; j++) {
                const tokA = tokens[i];
                const tokB = tokens[j];
                const coinA = coinMap[tokA];
                const coinB = coinMap[tokB];
                if (!coinA || !coinB) continue;

                const priceA = priceMap[coinA];
                const priceB = priceMap[coinB];
                if (!priceA || !priceB) continue;

                const spread = ((Math.max(priceA, priceB) - Math.min(priceA, priceB)) / Math.min(priceA, priceB)) * 100;
                const profit = spread - 0.5;

                if (profit > 0.05) {
                    opportunities.push({
                        tokenA: tokA,
                        tokenB: tokB,
                        priceA,
                        priceB,
                        spread: +spread.toFixed(3),
                        profit: +profit.toFixed(3),
                        buyExchange: priceA < priceB ? 'DEX_A' : 'DEX_B',
                        sellExchange: priceA < priceB ? 'DEX_B' : 'DEX_A',
                        volume: Math.abs(priceA * priceB) * (amount || 1000),
                        riskScore: Math.max(0, Math.min(100, Math.round(100 - spread * 50))),
                        timestamp: Date.now()
                    });
                }
            }
        }

        res.json({
            success: true,
            opportunities: opportunities.sort((a, b) => parseFloat(b.profit) - parseFloat(a.profit)),
            source: 'coingecko',
            prices: priceMap
        });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

/**
 * POST /api/analyze/volatility - Volatility prediction
 */
app.post('/api/analyze/volatility', async (req, res) => {
    try {
        const { priceHistory } = req.body || {};

        if (!priceHistory || !Array.isArray(priceHistory) || priceHistory.length < 2 || priceHistory.some(p => typeof p !== 'number' || isNaN(p))) {
            return res.status(400).json({ success: false, error: 'Invalid price history' });
        }

        // Calculate returns
        const returns = [];
        for (let i = 1; i < priceHistory.length; i++) {
            returns.push((priceHistory[i] - priceHistory[i-1]) / priceHistory[i-1]);
        }

        // Calculate standard deviation
        const mean = returns.reduce((a, b) => a + b) / returns.length;
        const variance = returns.reduce((sq, n) => sq + Math.pow(n - mean, 2)) / returns.length;
        const volatility = Math.sqrt(variance) * Math.sqrt(252) * 100; // Annualized

        // GARCH(1,1) simulation for next period
        const omega = 0.00001;
        const alpha = 0.1;
        const beta = 0.85;
        const lastReturn = returns[returns.length - 1];
        const lastVariance = variance;
        const nextVariance = omega + alpha * (lastReturn ** 2) + beta * lastVariance;
        const garchVol = Math.sqrt(nextVariance) * Math.sqrt(252) * 100;

        res.json({
            success: true,
            current: volatility.toFixed(2),
            forecast24h: (volatility * 1.1).toFixed(2),
            forecast7d: (volatility * 1.3).toFixed(2),
            garchForecast: garchVol.toFixed(2),
            trend: volatility > 5 ? 'HIGH' : volatility > 2 ? 'MEDIUM' : 'LOW'
        });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

/**
 * POST /api/flash-loan/simulate - Simulate flash loan opportunity
 */
app.post('/api/flash-loan/simulate', requireSession, async function handleFlashLoanSimulate(req, res) {
    try {
        const { loanAmount, tokens } = req.body || {};
        const numLoanAmount = Number(loanAmount);

        // Security: Validate loanAmount input to prevent division-by-zero / NaN / negative inputs
        if (loanAmount === undefined || isNaN(numLoanAmount) || numLoanAmount <= 0) {
            return res.status(400).json({ success: false, error: 'Invalid loan amount' });
        }

        // Simulate MEV opportunity detection
        const opportunity = {
            type: 'MEV_SANDWICH',
            loanAmount: numLoanAmount,
            flashFee: (numLoanAmount * 0.0009), // 0.09% Aave fee
            // Phase 8: this endpoint is NOT a credible simulation — there is
            // no live quoting engine behind it, and the old
            // "estimatedProfit" was Math.random()-based. It is now null, and
            // the response says so explicitly (mock: true, simulated:
            // false). The risk gate already refuses this source
            // (ARB_SIMULATION_UNTRUSTED), so nothing downstream can mistake
            // it for a real simulation. A session is also required now.
            estimatedProfit: null,
            strategy: 'Liquidation + Sandwich + Slippage Extraction',
            risk: 'MEDIUM',
            gasEstimate: 500000,
            timestamp: Date.now()
        };

        const roi = null;
        opportunity.roi = roi;
        opportunity.isProfit = false;

        res.json({
            success: true,
            mock: true,
            simulated: false,
            message: 'Mock placeholder only — no live quoting engine is connected, so no profit is estimated. Do not use this for trading decisions.',
            opportunity
        });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// ===== WALLET STATUS =====
app.get('/api/wallet/status', (req, res) => {
    res.json({
        success: true,
        message: 'MetaMask wallet status retrieved successfully',
        wallet: {
            connected: false,
            address: null,
            chainId: '0x64',
            balance: '0',
            network: 'Base Mainnet (8453)',
            timestamp: new Date().toISOString()
        },
        networks: [
            { id: '0x64', name: 'Base Mainnet', chainId: '8453' },
            { id: '0xa4b1', name: 'Arbitrum One', chainId: '42161' },
            { id: '0xa', name: 'Ethereum Mainnet', chainId: '1' }
        ]
    });
});

// ===== WALLET BALANCE =====
// REMOVED (ELO build, 2026-11-20): GET /api/wallet/balance returned a
// hardcoded mock balance (0.5 ETH / $2,450) for ANY address while answering
// success:true. No frontend code called it (verified by repo-wide search),
// so it was deleted rather than implemented. Real wallet balances come from
// the MetaMask/WalletCore client or an on-chain RPC lookup, not this route.

// ===== SWAP TOKENS =====
// Executes through the real on-chain engine (Uniswap V3 on Base Mainnet).
// Previously this route returned a fabricated quote, a random gas number and a
// random tx hash, so it reported success while moving no funds at all.
// ===== TRADE AUTHENTICATION =====
//
// /api/wallet/swap spends the server-held TRADING_PRIVATE_KEY. Without a
// check, any unauthenticated POST would move that wallet's funds, so the
// caller must prove they control the address they are trading as.
//
// /api/user/signin cannot be used for this: it accepts an address with no
// signature, so anyone can claim any address and would inherit its rights.
//
// The caller signs a canonical message binding the address, the amount and a
// server-issued nonce. The signature is verified with ethers, and the nonce
// is single-use so a captured request cannot be replayed.
const TRADE_NONCES = new Map();
const NONCE_TTL_MS = 5 * 60 * 1000;

// Trading sessions: one wallet signature authorises many trades for a
// limited time, instead of one MetaMask popup per bot fill.
//
// Tokens are random 32-byte values held ONLY in server memory - never sent
// to disk, never logged - so a restart invalidates every session (clients
// simply re-sign once). TTL is deliberately short and configurable; a
// stolen token trades as its allowlisted address until it expires.
const TRADE_SESSIONS = new Map(); // token -> { address, issuedAt, expiresAt }
const TRADE_SESSION_TTL_MS = (() => {
    const raw = Number(process.env.TRADE_SESSION_TTL_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 15 * 60 * 1000; // default 15 min
})();

// Who may trade.
//
// The engine signs with a server-held key, so this route spends money that does
// not belong to whoever calls it. Previously ANY address could request a nonce
// and authorise itself, which made the endpoint a public drain: an attacker
// needed nothing but an address and a free signature.
//
// Fails closed. An unset or empty ALLOWED_TRADERS denies everyone rather than
// allowing everyone, because a trading wallet that is accidentally open is
// unrecoverable while one that is accidentally shut is a config fix.
const ALLOWED_TRADERS = new Set(
    (process.env.ALLOWED_TRADERS || '')
        .split(',')
        .map(a => a.trim())
        .filter(a => ethers.isAddress(a))
        .map(a => ethers.getAddress(a))
);

if (ALLOWED_TRADERS.size === 0) {
    console.warn(
        '[SECURITY] ALLOWED_TRADERS is empty or unset: /api/wallet/swap will reject every trader. ' +
        'Set ALLOWED_TRADERS to a comma-separated list of wallet addresses to enable live trading.'
    );
}

function isAllowedTrader(address) {
    if (!address || !ethers.isAddress(address)) return false;
    return ALLOWED_TRADERS.has(ethers.getAddress(address));
}

/**
 * Canonical description of the exact trade being authorised.
 *
 * The signed message commits to a hash of this, so a captured signature can
 * never be replayed against different terms - the single biggest hole in the
 * previous scheme, where the signature covered only the address and nonce and
 * left amount, tokens and slippage completely free for the caller to edit.
 *
 * Both the nonce issuer and the verifier call this, so the two cannot drift.
 * The fields are exactly those the swap handler acts on; anything not listed
 * here is not something a signature can authorise.
 */
function canonicalTradePayload(body) {
    const b = body || {};
    // Normalise numerics so 1.5, "1.5" and 0.005 hash identically after a JSON
    // round trip, while remaining strict about the VALUE.
    const norm = (v) => {
        if (v === undefined || v === null || v === '') return '';
        const n = Number(v);
        return Number.isFinite(n) ? String(n) : String(v);
    };
    return [
        String(b.fromToken || '').trim().toUpperCase(),
        String(b.toToken || '').trim().toUpperCase(),
        norm(b.amount),
        norm(b.amountUSD),
        norm(b.slippage === undefined ? 0.005 : b.slippage),
        String(b.botId || 'manual').trim()
    ].join('|');
}

function tradePayloadHash(body) {
    return ethers.keccak256(ethers.toUtf8Bytes(canonicalTradePayload(body)));
}

function issueTradeNonce(address, payloadHash) {
    const nonce = '0x' + crypto.randomBytes(16).toString('hex');
    TRADE_NONCES.set(`${address.toLowerCase()}:${nonce}`, { issuedAt: Date.now(), payloadHash });
    // Opportunistic cleanup so the map cannot grow without bound.
    const now = Date.now();
    for (const [k, entry] of TRADE_NONCES) {
        if (now - entry.issuedAt > NONCE_TTL_MS) TRADE_NONCES.delete(k);
    }
    return nonce;
}

function tradeMessage(address, nonce, payloadHash) {
    // Normalise to EIP-55 checksum INSIDE the message builder.
    //
    // MetaMask hands the app a LOWERCASE address (eth_accounts /
    // eth_requestAccounts), but the nonce response and the swap request
    // carry the checksummed form (ethers.getAddress). If the message text
    // embeds whichever form arrived, the bytes signed at issuance differ
    // from the bytes rebuilt at verification, verifyMessage recovers a
    // different signer, and every trade dies with
    // "Signature does not match the trading address". Canonicalising here -
    // the single place both call sites go through - makes the message
    // identical regardless of the case the caller used.
    return [
        'Trade Arena trade authorisation',
        '',
        `Address: ${ethers.getAddress(String(address).toLowerCase())}`,
        `Nonce: ${nonce}`,
        `Chain: ${process.env.BASE_CHAIN_ID || '8453'}`,
        `Trade: ${payloadHash}`,
        '',
        'This authorises exactly ONE trade with the terms hashed above.',
        'It cannot be reused, and it does not authorise any transfer of funds to the site.'
    ].join('\n');
}

function verifyTradeAuth(req, res, next) {
    const { traderAddress, nonce, signature, sessionToken } = req.body || {};

    if (!traderAddress || !ethers.isAddress(traderAddress)) {
        return res.status(401).json({ success: false, error: 'Malformed trading address.' });
    }

    // Allowlist BEFORE touching any auth state, so a non-allowlisted caller
    // learns nothing about system state.
    if (!isAllowedTrader(traderAddress)) {
        return res.status(403).json({
            success: false,
            error: 'This address is not authorised to trade. Add it to ALLOWED_TRADERS on the server.'
        });
    }

    // SESSION PATH: a token minted by POST /api/wallet/trade-session after a
    // single wallet signature, accepted in place of a per-trade nonce +
    // signature. Without it every bot fill pops a wallet dialog, which makes
    // auto-trading unusable.
    //
    // The trade-off is explicit: while the session lives, whoever holds the
    // token can authorise trades as this address (still gated by the
    // allowlist and the swap rate limiter) until it expires or the server
    // restarts. Keep TRADE_SESSION_TTL_MS tight.
    if (sessionToken) {
        const key = String(sessionToken);
        const session = TRADE_SESSIONS.get(key);
        if (!session || session.expiresAt <= Date.now()) {
            if (session) TRADE_SESSIONS.delete(key);
            return res.status(401).json({
                success: false,
                error: 'Trading session expired or unknown. Sign a new session authorisation.',
                sessionExpired: true
            });
        }
        if (session.address.toLowerCase() !== String(traderAddress).toLowerCase()) {
            return res.status(401).json({
                success: false,
                error: 'Trading session was issued to a different address.'
            });
        }
        req.traderAddress = ethers.getAddress(traderAddress);
        return next();
    }

    if (!nonce || !signature) {
        return res.status(401).json({
            success: false,
            error: 'Trade authorisation required. Call POST /api/wallet/trade-nonce first, then sign the returned message.'
        });
    }

    const key = `${String(traderAddress).toLowerCase()}:${nonce}`;
    const entry = TRADE_NONCES.get(key);
    if (!entry) {
        return res.status(401).json({ success: false, error: 'Unknown or already-used trade nonce. Request a new one.' });
    }
    if (Date.now() - entry.issuedAt > NONCE_TTL_MS) {
        TRADE_NONCES.delete(key);
        return res.status(401).json({ success: false, error: 'Trade nonce expired. Request a new one.' });
    }

    // The submitted trade must be the one that was authorised.
    //
    // Compared against the STORED hash, not the signature: the signature only
    // proves the signer agreed to SOME payload, and the stored hash is what
    // pins that payload to these exact terms. Without this check a caller could
    // request a nonce for a $0.50 trade and then submit it with a $10,000 one.
    const submittedHash = tradePayloadHash(req.body);
    if (submittedHash !== entry.payloadHash) {
        TRADE_NONCES.delete(key);
        return res.status(401).json({
            success: false,
            error: 'Trade terms do not match the signed authorisation. Request a new nonce for these exact terms.'
        });
    }

    let recovered;
    try {
        recovered = ethers.verifyMessage(
            tradeMessage(traderAddress, nonce, entry.payloadHash),
            signature
        );
    } catch (e) {
        TRADE_NONCES.delete(key);
        return res.status(401).json({ success: false, error: 'Could not verify trade authorisation signature.' });
    }

    if (recovered.toLowerCase() !== String(traderAddress).toLowerCase()) {
        TRADE_NONCES.delete(key);
        return res.status(401).json({ success: false, error: 'Signature does not match the trading address.' });
    }

    // Single use: burn it whether or not the trade then succeeds.
    TRADE_NONCES.delete(key);
    req.traderAddress = ethers.getAddress(traderAddress);
    req.tradePayloadHash = entry.payloadHash;
    next();
}

/**
 * Issue a nonce bound to one specific trade, which the client must sign.
 *
 * POST rather than GET: the trade terms have to travel with the request, since
 * they are what the signature commits to. A GET cannot carry them.
 */
app.post('/api/wallet/trade-nonce', (req, res) => {
    try {
        const address = String(req.body?.address || '').trim();
        if (!ethers.isAddress(address)) {
            return res.status(400).json({ success: false, error: 'A valid address is required' });
        }
        if (!isAllowedTrader(address)) {
            return res.status(403).json({
                success: false,
                error: 'This address is not authorised to trade. Add it to ALLOWED_TRADERS on the server.'
            });
        }

        // Reject a request that could never execute, rather than handing back a
        // nonce the swap would later refuse.
        const { fromToken, toToken, amount, amountUSD } = req.body || {};
        const hasAmount = amount !== undefined && amount !== null && amount !== '';
        const hasUsd = amountUSD !== undefined && amountUSD !== null && amountUSD !== '';
        if (hasAmount === hasUsd) {
            return res.status(400).json({
                success: false,
                error: 'Supply exactly one of "amount" or "amountUSD" so the authorisation can be bound to this trade.'
            });
        }
        if (!fromToken || !toToken) {
            return res.status(400).json({ success: false, error: 'fromToken and toToken are required' });
        }

        const payloadHash = tradePayloadHash(req.body);
        const nonce = issueTradeNonce(address, payloadHash);
        res.json({
            success: true,
            address: ethers.getAddress(address),
            nonce,
            payloadHash,
            message: tradeMessage(address, nonce, payloadHash)
        });
    } catch (error) {
        errorHandler(error, req, res, () => {});
    }
});

// ===== TRADING SESSIONS =====
//
// A session lets an allowlisted wallet sign ONE message and then trade
// without a per-fill MetaMask popup. Two steps, mirroring the per-trade
// flow so the client code stays symmetrical:
//
//   1. POST /api/wallet/trade-session/challenge  { address }
//        -> { nonce, message }   (sign message in the wallet)
//   2. POST /api/wallet/trade-session            { address, nonce, signature }
//        -> { token, expiresAt }
//   3. /api/wallet/swap then carries { ..., sessionToken } instead of
//      { nonce, signature }; verifyTradeAuth accepts either.
//   4. DELETE /api/wallet/trade-session { token } revokes early (logout).
//
// The signed message binds the address (checksummed, like tradeMessage), a
// single-use nonce, the chain id, the TTL and a fixed purpose string, so a
// session signature can never be confused with a trade signature and vice
// versa. Tokens are 32 random bytes, held only in memory.
const SESSION_PURPOSE = 'Trade Arena trading session authorisation';
const SESSION_NONCE_TTL_MS = 5 * 60 * 1000; // challenge must be redeemed within 5 min
const SESSION_CHALLENGES = new Map(); // `${addr}:${nonce}` -> { issuedAt }

function sessionMessage(address, nonce, ttlMs) {
    return [
        SESSION_PURPOSE,
        '',
        `Address: ${ethers.getAddress(String(address).toLowerCase())}`,
        `Nonce: ${nonce}`,
        `Chain: ${process.env.BASE_CHAIN_ID || '8453'}`,
        `Valid for: ${ttlMs}ms`,
        '',
        'Signing this starts a trading session: trades will be authorised',
        'without further prompts until it expires. It cannot be reused,',
        'and it does not authorise any transfer of funds to the site.'
    ].join('\n');
}

function purgeExpired(map, getIssuedAt, ttlMs) {
    const now = Date.now();
    for (const [k, entry] of map) {
        if (now - getIssuedAt(entry) > ttlMs) map.delete(k);
    }
}

// Session endpoints are allowlist-gated (403 before any state is touched),
// but rate-limit them anyway so no anonymous client can hammer the crypto.
const tradeSessionRateLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 15, // a healthy client needs 2 calls per session renewal
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'Too many session requests. Please try again shortly.' }
});

/**
 * Step 1: issue a single-use challenge for an allowlisted address.
 */
app.post('/api/wallet/trade-session/challenge', tradeSessionRateLimiter, (req, res) => {
    try {
        const address = String(req.body?.address || '').trim();
        if (!ethers.isAddress(address)) {
            return res.status(400).json({ success: false, error: 'A valid address is required' });
        }
        if (!isAllowedTrader(address)) {
            return res.status(403).json({
                success: false,
                error: 'This address is not authorised to trade. Add it to ALLOWED_TRADERS on the server.'
            });
        }

        purgeExpired(SESSION_CHALLENGES, (e) => e.issuedAt, SESSION_NONCE_TTL_MS);
        const nonce = '0x' + crypto.randomBytes(16).toString('hex');
        SESSION_CHALLENGES.set(`${address.toLowerCase()}:${nonce}`, { issuedAt: Date.now() });

        res.json({
            success: true,
            address: ethers.getAddress(address),
            nonce,
            ttlMs: TRADE_SESSION_TTL_MS,
            message: sessionMessage(address, nonce, TRADE_SESSION_TTL_MS)
        });
    } catch (error) {
        errorHandler(error, req, res, () => {});
    }
});

/**
 * Step 2: redeem a signed challenge for a session token.
 */
app.post('/api/wallet/trade-session', tradeSessionRateLimiter, (req, res) => {
    try {
        const { address, nonce, signature } = req.body || {};
        if (!ethers.isAddress(String(address || '').trim())) {
            return res.status(400).json({ success: false, error: 'A valid address is required' });
        }
        if (!nonce || !signature) {
            return res.status(400).json({
                success: false,
                error: 'Nonce and signature are required. Request a session challenge first.'
            });
        }
        if (!isAllowedTrader(address)) {
            return res.status(403).json({
                success: false,
                error: 'This address is not authorised to trade. Add it to ALLOWED_TRADERS on the server.'
            });
        }

        const key = `${String(address).toLowerCase()}:${nonce}`;
        const entry = SESSION_CHALLENGES.get(key);
        if (!entry) {
            return res.status(401).json({ success: false, error: 'Unknown or already-used session challenge. Request a new one.' });
        }
        if (Date.now() - entry.issuedAt > SESSION_NONCE_TTL_MS) {
            SESSION_CHALLENGES.delete(key);
            return res.status(401).json({ success: false, error: 'Session challenge expired. Request a new one.' });
        }
        // Single use whether or not verification succeeds below.
        SESSION_CHALLENGES.delete(key);

        let recovered;
        try {
            recovered = ethers.verifyMessage(sessionMessage(address, nonce, TRADE_SESSION_TTL_MS), signature);
        } catch (e) {
            return res.status(401).json({ success: false, error: 'Could not verify the session signature.' });
        }
        if (recovered.toLowerCase() !== String(address).toLowerCase()) {
            return res.status(401).json({ success: false, error: 'Signature does not match the session address.' });
        }

        purgeExpired(TRADE_SESSIONS, (e) => e.issuedAt, TRADE_SESSION_TTL_MS);
        const token = crypto.randomBytes(32).toString('hex');
        const issuedAt = Date.now();
        const expiresAt = issuedAt + TRADE_SESSION_TTL_MS;
        TRADE_SESSIONS.set(token, { address: ethers.getAddress(address), issuedAt, expiresAt });

        res.json({
            success: true,
            token,
            address: ethers.getAddress(address),
            expiresAt: new Date(expiresAt).toISOString(),
            ttlMs: TRADE_SESSION_TTL_MS
        });
    } catch (error) {
        errorHandler(error, req, res, () => {});
    }
});

/**
 * Revoke a session early (logout). Idempotent: revoking an unknown or
 * already-expired token is a success, because the caller's goal - the token
 * being dead - already holds.
 */
app.delete('/api/wallet/trade-session', (req, res) => {
    try {
        const token = String(req.body?.token || '').trim();
        if (token) TRADE_SESSIONS.delete(token);
        res.json({ success: true });
    } catch (error) {
        errorHandler(error, req, res, () => {});
    }
});

async function handleSwapRequest(req, res, next) {
    try {
        // T-002 kill-switch: checked FIRST, before any pricing or engine call.
        // The check is synchronous, so a halt engages in under 1 second and
        // no new swap can start after it. In-flight swaps cannot be recalled.
        if (killSwitchState.engaged) {
            return res.status(503).json({
                success: false,
                error: 'TRADING_HALTED',
                engagedAt: killSwitchState.engagedAt,
                reason: killSwitchState.reason
            });
        }
        // Cooling-off (take-a-break / self-exclusion) also blocks swaps. This
        // state was previously only returned by GET /api/safety-controls and
        // never enforced on the swap path.
        if (serverSafetyState.coolingUntil && Date.now() < serverSafetyState.coolingUntil) {
            return res.status(503).json({
                success: false,
                error: serverSafetyState.coolingReason || 'COOLING_OFF_ACTIVE',
                coolingUntil: serverSafetyState.coolingUntil
            });
        }
        // Per-address cooling-off (take-a-break / self-exclusion set from
        // the Safety Controls panel) also blocks swaps for that trader.
        // verifyTradeAuth has already validated traderAddress, so a
        // missing address here simply means "no per-address state".
        const traderAddr = String(
            (req.traderAddress || (req.body && req.body.traderAddress)) || ''
        ).toLowerCase();
        if (traderAddr) {
            const safetyRec = db.getSafetyState(traderAddr);
            const userSafety = safetyRec && safetyRec.safety;
            if (userSafety && userSafety.coolingUntil && Date.now() < userSafety.coolingUntil) {
                return res.status(503).json({
                    success: false,
                    error: userSafety.coolingReason || 'COOLING_OFF_ACTIVE',
                    coolingUntil: userSafety.coolingUntil
                });
            }
        }

        const { fromToken, toToken, amount, amountUSD, slippage, botId } = req.body || {};

        // Exactly one denomination must be supplied, and it is always explicit.
        //
        // `amount`    = a QUANTITY of fromToken (0.01 means 0.01 of the token)
        // `amountUSD` = a DOLLAR budget, converted to a quantity via spot price
        //
        // Passing a USD figure through `amount` was correct only for USDC
        // (~$1). A caller that sent $10 of WETH through `amount` asked for a
        // swap of 10 WETH, about $26,500. Rejecting the ambiguous case and
        // requiring `amountUSD` for dollar budgets removes the guesswork.
        const hasAmount = amount !== undefined && amount !== null && amount !== '';
        const hasUsd = amountUSD !== undefined && amountUSD !== null && amountUSD !== '';

        if (hasAmount && hasUsd) {
            return res.status(400).json({
                success: false,
                error: 'Supply either "amount" (a token quantity) or "amountUSD" (a dollar budget), not both.'
            });
        }
        if (!hasAmount && !hasUsd) {
            return res.status(400).json({
                success: false,
                error: 'Missing size: provide "amount" (token quantity) or "amountUSD" (dollar budget).'
            });
        }

        const numSlippage = slippage !== undefined ? Number(slippage) : 0.005;
        if (!fromToken || typeof fromToken !== 'string' ||
            !toToken || typeof toToken !== 'string' ||
            isNaN(numSlippage) || numSlippage < 0 || numSlippage > 1) {
            return res.status(400).json({ success: false, error: 'Invalid swap parameters' });
        }

        // The engine takes slippage in basis points.
        const slippageBps = Math.round(numSlippage * 10000);

        let engineAmount;
        let sizing;
        if (hasUsd) {
            const usd = Number(amountUSD);
            if (isNaN(usd) || usd <= 0) {
                return res.status(400).json({ success: false, error: 'amountUSD must be a positive number' });
            }
            engineAmount = await onchainEngine.usdToTokenAmount(fromToken, usd);
            if (engineAmount === null) {
                return res.status(400).json({
                    success: false,
                    error: `Could not price ${fromToken} to convert $${usd}. Pass "amount" as an explicit token quantity instead.`
                });
            }
            sizing = { input: 'amountUSD', requestedUSD: usd, engineAmount };
        } else {
            engineAmount = Number(amount);
            if (isNaN(engineAmount) || engineAmount <= 0) {
                return res.status(400).json({ success: false, error: 'amount must be a positive number' });
            }
            sizing = { input: 'amount', engineAmount };
        }

        // T-002 hardcoded caps (not env-overridable). Size the trade in ETH
        // terms and refuse it — fail closed — if it cannot be priced, if it
        // exceeds 0.05 ETH, or if it would push 24h aggregate spend past
        // 0.5 ETH. Spend is recorded only after a successful engine call.
        const sized = await tradeSizeEth(fromToken, engineAmount, hasUsd ? amountUSD : undefined);
        if (sized.error) {
            return res.status(400).json({ success: false, error: sized.error });
        }
        const sizeEth = sized.eth;
        if (!Number.isFinite(sizeEth) || sizeEth <= 0) {
            return res.status(400).json({ success: false, error: 'Could not size trade in ETH terms; refusing to trade without a size check.' });
        }
        if (sizeEth > MAX_TRADE_ETH) {
            return res.status(400).json({ success: false, error: 'Trade exceeds maximum single-trade size of 0.05 ETH' });
        }
        if (killSwitchSpend24h() + sizeEth > MAX_24H_ETH) {
            return res.status(400).json({ success: false, error: 'Trade exceeds maximum 24h aggregate spend of 0.5 ETH' });
        }

        // Phase 7 independent risk gate: AFTER the T-002 caps, BEFORE any
        // execution. The gate can veto even when the caps say go — a vetoed
        // trade never reaches the engine. sizeUsd is known for amountUSD
        // trades, or when this request already resolved an ETH price;
        // otherwise the USD size checks skip (recorded as skipped) and the
        // ETH caps above still bind. The data was priced in this request,
        // so it is fresh by construction.
        const riskDecision = riskService.evaluateTrade({
            botId: botId || null,
            sizeUsd: hasUsd ? Number(amountUSD)
                : (sized.ethPriceUsd ? sizeEth * sized.ethPriceUsd : null),
            sizeEth,
            ethPriceUsd: sized.ethPriceUsd || null,
            spend24hEth: killSwitchSpend24h(),
            dataTimestamp: Date.now(),
            dataValid: true
        });
        if (!riskDecision.approved) {
            return res.status(403).json({
                success: false,
                error: 'RISK_VETO',
                vetoReasons: riskDecision.reasons,
                checks: riskDecision.checks
            });
        }

        const result = await onchainEngine.executeTrade({
            botId: botId || 'manual',
            fromToken,
            toToken,
            amount: engineAmount,
            slippageBps
        });

        // Successful fill: record it against the 24h cap.
        killSwitchState.spend24h.push({ at: Date.now(), eth: sizeEth });
        pruneKillSwitchSpend();
        persistKillSwitchState();

        // Record the trade server-side. Without this, onchain swaps executed
        // through this endpoint were never written to the trade log: only the
        // browser's simulated paper-trade path (index.html -> saveTradeLogToDb)
        // ever posted to /api/user/tradelog. Live fills therefore vanished from
        // the history and the P&L figures shown in the app.
        //
        // Logging failures must not fail an already-executed trade, so this is
        // best-effort and the error is surfaced in the response instead.
        let logged = false;
        let logError = null;
        // Use the address proven by verifyTradeAuth, never one from the body.
        const traderAddress = req.traderAddress || null;

        if (traderAddress) {
            try {
                // USD legs, so the accounting ledger can value the trade.
                //
                // Stored on the record rather than recomputed on demand: the
                // price at the moment of the fill is the only correct basis,
                // and a ledger rebuilt months later must not re-price history
                // at today's rate. `usdToTokenAmount` already resolved the
                // budget for a USD-sized trade, so reuse it rather than paying
                // for a second price lookup.
                let fromUsd = null;
                let toUsd = null;
                if (hasUsd) {
                    // The caller gave a dollar budget; that IS the from-leg value.
                    fromUsd = Number(amountUSD);
                } else {
                    const p = await onchainEngine.getTokenPriceUSD(fromToken);
                    if (p) fromUsd = engineAmount * p;
                }
                const toPrice = await onchainEngine.getTokenPriceUSD(toToken);
                if (toPrice) toUsd = Number(result.toAmount) * toPrice;

                // Realised P&L from the ledger, not a hardcoded zero.
                //
                // The ledger is rebuilt from this address's full trade history
                // so that an exit is matched against the lots that opened it.
                // This is what turns "the arena spent money and reported
                // break-even" into a real result.
                let pnl = 0;
                let costBasisMethod = 'FIFO';
                let realizedDetail = null;
                try {
                    const history = db.getTradeLogs(traderAddress, 10000);
                    const ledger = accounting.buildLedger(history, {
                        method: process.env.COST_BASIS_METHOD || 'FIFO'
                    });
                    const applied = ledger.applyTrade({
                        fromToken,
                        toToken,
                        fromAmount: String(result.fromAmount),
                        toAmount: String(result.toAmount),
                        fromUsd, toUsd,
                        gasUsd: result.gasCostUSD,
                        botId: botId || 'manual',
                        timestamp: new Date().toISOString()
                    });
                    pnl = applied ? Number(applied.realizedUsd) / 1e6 : 0;
                    costBasisMethod = ledger.method;
                    realizedDetail = applied
                        ? {
                            matchedLots: (applied.matchedLots || []).map(l => ({
                                acquiredAt: l.acquiredAt,
                                units: String(l.units),
                                costUsd: Number(l.costUsd) / 1e6,
                                proceedsUsd: Number(l.proceedsUsd) / 1e6
                            })),
                            gasUsd: Number(applied.gasUsd || 0) / 1e6
                        }
                        : null;
                } catch (acctErr) {
                    // Accounting must never lose a real trade. The fill stands
                    // even if the ledger could not be advanced.
                    console.error('[API swap] P&L computation failed, logging fill with pnl 0:', acctErr.message);
                }

                // One record per trade: when the browser minted a position id
                // (spinBot passes it through the swap request), upsert under
                // it so this fill merges with the paper row the browser
                // already upserted — addTradeLog with a fresh id wrote a
                // second row for the same fill.
                const positionId = (req.body && typeof req.body.positionId === 'string' && req.body.positionId.trim())
                    ? req.body.positionId.trim() : null;
                const logCall = positionId ? db.upsertTradeLog.bind(db) : db.addTradeLog.bind(db);
                logCall({
                    address: traderAddress,
                    ...(positionId ? { positionId } : {}),
                    agentId: botId || 'manual',
                    botName: botId || 'Onchain Trader',
                    action: 'SWAP',
                    symbol: `${fromToken}/${toToken}`,
                    amount: Number(result.fromAmount) || engineAmount,
                    pnl,
                    details: {
                        venue: 'Uniswap V3',
                        network: onchainEngine.NETWORK.name,
                        chainId: onchainEngine.CHAIN_ID,
                        mode: result.mode,
                        fromToken,
                        toToken,
                        fromAmount: String(result.fromAmount),
                        toAmount: String(result.toAmount),
                        fromUsd,
                        toUsd,
                        gasUsd: result.gasCostUSD,
                        costBasisMethod,
                        realizedDetail,
                        slippageBps,
                        gasUsed: result.gasUsed,
                        gasCostETH: result.gasCostETH,
                        txHash: result.txHash,
                        // On-chain evidence. A trade this app claims to have
                        // executed should be independently checkable, so the
                        // explorer link is stored with the record rather than
                        // reconstructed in the UI from a bare hash.
                        explorerUrl: onchainEngine.getTxExplorerUrl(result.txHash),
                        explorer: onchainEngine.NETWORK.explorer,
                        traderExplorerUrl: onchainEngine.getAddressExplorerUrl(traderAddress),
                        blockNumber: result.blockNumber
                    }
                });
                logged = true;

                // Phase 7: feed the realised P&L back into the risk service
                // so the daily-loss limit, drawdown tracking and per-bot halt
                // see live fills. Best-effort: a failure here must never fail
                // an already-executed trade.
                try {
                    riskService.recordTradeResult({ botId: botId || 'manual', pnlUsd: pnl });
                } catch (riskErr) {
                    console.error('[API swap] Risk ledger update failed:', riskErr.message);
                }
            } catch (logErr) {
                logError = logErr.message;
                console.error('[API swap] Trade executed but trade-log write failed:', logErr.message);
            }
        }

        res.json({
            success: true,
            mode: result.mode,
            logged,
            // Echo the resolved sizing so the caller can see exactly what
            // denomination was interpreted, e.g. "$0.50 -> 0.000188 WETH".
            sizing,
            ...(logError ? { logError } : {}),
            ...(traderAddress ? {} : { logWarning: 'No trader address supplied, trade not added to history. Pass traderAddress.' }),
            swap: {
                from: { token: fromToken, amount: String(result.fromAmount) },
                to: { token: toToken, amount: String(result.toAmount) },
                exchange: 'Uniswap V3',
                slippage: `${(numSlippage * 100).toFixed(2)}%`,
                gasUsed: result.gasUsed,
                gasCost: result.gasCostETH,
                blockNumber: result.blockNumber,
                timestamp: result.timestamp
            },
            txHash: result.txHash
        });
    } catch (error) {
        console.error('[API swap] Execution failed:', error.message);
        errorHandler(error, req, res, next);
    }
}

const swapRateLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 30, // limit each IP to 30 swap attempts per minute
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'Too many swap requests. Please try again shortly.' }
});

app.post('/api/wallet/swap', swapRateLimiter, verifyTradeAuth, handleSwapRequest);

// ===== ALIAS: /api/execute/swap =====
app.post('/api/execute/swap', swapRateLimiter, verifyTradeAuth, handleSwapRequest);

// ===== ADD TOKEN =====
app.post('/api/wallet/tokens', async (req, res) => {
    try {
        const { name, strategy, riskLevel, initialCapital, userAddress } = req.body || {};

        const numCapital = Number(initialCapital);
        if (!name || typeof name !== 'string' || !name.trim() ||
            !strategy || typeof strategy !== 'string' ||
            !riskLevel || typeof riskLevel !== 'string' ||
            isNaN(numCapital) || numCapital <= 0) {
            return res.status(400).json({ success: false, error: 'Invalid bot creation parameters' });
        }

        const bot = {
            id: generateId(),
            name: name.trim(),
            strategy,
            strategyId: strategy,
            token: req.body?.token || 'WETH',
            riskLevel,
            initialCapital: numCapital,
            userAddress: typeof userAddress === 'string' ? userAddress : null,
            status: 'ACTIVE',
            created: Date.now(),
            lastTradeTime: 0,
            trades: [],
            totalProfit: 0,
            config: generateBotConfig(strategy, riskLevel)
        };

        // Persist so the AutonomousWorker (which reads users.json) can see it.
        // Previously these routes returned a bot object without saving it, so
        // the worker always reported "No ACTIVE bots found" and never traded.
        try {
            const users = db.getAllBots();
            const owner = (typeof userAddress === 'string' && userAddress) || 'default';
            users[owner] = users[owner] || { id: owner, bots: [], trades: [] };
            users[owner].bots = users[owner].bots || [];
            users[owner].bots.push({
                id: bot.id, name: bot.name, token: bot.token,
                strategyId: bot.strategyId, strategy: bot.strategy,
                status: 'ACTIVE', initialCapital: bot.initialCapital,
                config: bot.config, lastTradeTime: 0,
            });
            db.saveAllBots();
        } catch (persistErr) {
            console.warn('[bot] could not persist bot for worker:', persistErr.message);
        }

        res.json({ success: true, bot });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// ===== ALIAS: /api/bot/create =====
app.post('/api/bot/create', requireSession, requireSessionOwnerAddress, async function handleBotCreate(req, res) {
    try {
        const { name, strategy, riskLevel, initialCapital, userAddress } = req.body || {};

        const numCapital = Number(initialCapital);
        if (!name || typeof name !== 'string' || !name.trim() ||
            !strategy || typeof strategy !== 'string' ||
            !riskLevel || typeof riskLevel !== 'string' ||
            isNaN(numCapital) || numCapital <= 0) {
            return res.status(400).json({ success: false, error: 'Invalid bot creation parameters' });
        }

        const bot = {
            id: generateId(),
            name: name.trim(),
            strategy,
            strategyId: strategy,
            token: req.body?.token || 'WETH',
            riskLevel,
            initialCapital: numCapital,
            userAddress: typeof userAddress === 'string' ? userAddress : null,
            status: 'ACTIVE',
            created: Date.now(),
            lastTradeTime: 0,
            trades: [],
            totalProfit: 0,
            config: generateBotConfig(strategy, riskLevel)
        };

        // Same persistence as /api/wallet/tokens above: the worker only sees bots in users.json.
        try {
            const users = db.getAllBots();
            const owner = (typeof userAddress === 'string' && userAddress) || 'default';
            users[owner] = users[owner] || { id: owner, bots: [], trades: [] };
            users[owner].bots = users[owner].bots || [];
            users[owner].bots.push({
                id: bot.id, name: bot.name, token: bot.token,
                strategyId: bot.strategyId, strategy: bot.strategy,
                status: 'ACTIVE', initialCapital: bot.initialCapital,
                config: bot.config, lastTradeTime: 0,
            });
            db.saveAllBots();
        } catch (persistErr) {
            console.warn('[bot] could not persist bot for worker:', persistErr.message);
        }

        res.json({ success: true, bot });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

// ===== Autonomous bot status + registration for the frontend arena =====
// The browser arena (index.html AUTO button) is one trading surface; the
// AutonomousWorker (server-side, DRY_RUN or LIVE) is the other. Without this
// bridge the two never meet: pressing AUTO spun paper positions locally while
// the worker idled with zero bots. These endpoints let the frontend register
// its bots server-side and let the UI show the worker's live state.
app.get('/api/bot/autonomous-status', (req, res) => {
    try {
        const users = db.getAllBots();
        let activeBots = 0;
        for (const u of Object.values(users)) {
            for (const b of (u?.bots || [])) if (b?.status === 'ACTIVE') activeBots++;
        }
        res.json({
            success: true,
            enabled: String(process.env.AUTONOMOUS_WORKER_ENABLED || '').toLowerCase() === 'true',
            mode: isDryRunMode() ? 'DRY_RUN' : 'LIVE',
            paused: process.env.TRADING_PAUSED === 'true',
            activeBots,
            // Phase 8: limits come from the Phase 7 risk service (one limit
            // model), not from a second set of env defaults that drifted
            // from it (the old code showed maxTradeUsd 0.5 / maxDailyLossUsd
            // 2 while the risk service enforced 500 / 100). Legacy key
            // names are kept alongside the risk service's own names so
            // existing consumers keep working.
            limits: (() => {
                const rl = riskService.getLimits();
                return {
                    ...rl,
                    maxTradeUsd: rl.maxTradeUsd,
                    maxDailyLossUsd: rl.dailyLossLimitUsd,
                    maxOpenPositions: rl.maxOpenPositions,
                };
            })(),
        });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/bot/register', requireSession, requireSessionOwnerAddress, function handleBotRegister(req, res) {
    try {
        const { address, bots } = req.body || {};
        if (!address || !Array.isArray(bots)) {
            return res.status(400).json({ success: false, error: 'address and bots[] required' });
        }
        const users = db.getAllBots();
        users[address] = users[address] || { id: address, bots: [], trades: [] };
        const byId = new Map((users[address].bots || []).map(b => [String(b.id), b]));
        for (const b of bots) {
            if (!b || b.id === undefined) continue;
            byId.set(String(b.id), {
                id: String(b.id),
                name: b.name || ('Arena Bot #' + b.id),
                token: b.token || 'WETH',
                strategyId: b.strategyId || 'rsi-strategy',
                strategy: b.strategy || b.strategyId || 'rsi-strategy',
                status: b.auto === false ? 'PAUSED' : 'ACTIVE',
                initialCapital: Number(b.bet ?? b.initialCapital ?? 10) || 10,
                config: b.config || {},
                lastTradeTime: 0,
            });
        }
        users[address].bots = [...byId.values()];
        db.saveAllBots();
        res.json({ success: true, count: users[address].bots.length });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

/**
 * GET /api/market/feeds - Feed health for every market-data feed.
 * Phase 2: each feed reports fresh / stale / unavailable, its age in ms,
 * its source venue and its last error. A stale feed is reported as stale,
 * never served as current.
 */
app.get('/api/market/feeds', (req, res) => {
    res.json({
        success: true,
        at: new Date().toISOString(),
        maxAgeMs: FEED_MAX_AGE_MS,
        feeds: dataFeedService.getHealth(),
    });
});

/**
 * GET /api/market/snapshot/:symbol - All Phase 2 feeds for one symbol
 * (spot, funding, open interest, orderbook, liquidations) with freshness.
 * Feeds that cannot be sourced come back status 'unavailable' with a null
 * value — the response never substitutes a guess. This is also what the
 * client cost model reads its live funding rate from.
 */
app.get('/api/market/snapshot/:symbol', async (req, res) => {
    try {
        const symbol = String(req.params.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
        if (!symbol) return res.status(400).json({ success: false, error: 'symbol required' });
        const snapshot = await dataFeedService.getSnapshot(symbol);
        res.json({ success: true, snapshot });
    } catch (e) {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

/**
 * GET /api/market/regime/:symbol - Canonical regime for one symbol.
 * Phase 3: BULL/BEAR/CHOP/HIGH_VOL from real candles (RSI/ATR/SMA) with
 * the spot feed required fresh — a stale feed 503s with status 'stale'
 * instead of classifying on old data. Also returns allowedMethods (the
 * method gate, computed server-side from the one gate table) so the client
 * applies the gate without duplicating the table.
 */
app.get('/api/market/regime/:symbol', async (req, res) => {
    try {
        const symbol = String(req.params.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
        if (!symbol) return res.status(400).json({ success: false, error: 'symbol required' });
        const result = await regimeService.classifySymbol(symbol);
        if (result.status !== 'fresh') {
            return res.status(503).json({ success: false, error: 'REGIME_UNAVAILABLE', regime: result });
        }
        res.json({ success: true, regime: result });
    } catch (e) {
        res.status(503).json({ success: false, error: 'REGIME_UNAVAILABLE', detail: e.message });
    }
});

/**
 * GET /api/market/matrix/:symbol - Market Force Matrix for one symbol.
 * Phase 3: the 28-detector registry evaluated over real candles + the
 * Phase 2 snapshot. Detectors whose inputs are missing or stale do not
 * emit. A stale spot feed or unsourceable candles 503s — the matrix is
 * never built on data it cannot vouch for.
 */
app.get('/api/market/matrix/:symbol', async (req, res) => {
    try {
        const symbol = String(req.params.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
        if (!symbol) return res.status(400).json({ success: false, error: 'symbol required' });
        const feedCheck = dataFeedService.requireFresh(['spot'], symbol);
        if (!feedCheck.ok) {
            return res.status(503).json({ success: false, error: 'MATRIX_UNAVAILABLE', detail: feedCheck.detail });
        }
        const fetched = await regimeService.getCandles(symbol);
        const snapshot = await dataFeedService.getSnapshot(symbol);
        const matrix = forceMatrix.evaluate({
            symbol,
            candles: { ...fetched.candles, degraded: fetched.degraded, source: fetched.source },
            snapshot,
        });
        if (matrix.status !== 'fresh') {
            return res.status(503).json({ success: false, error: 'MATRIX_UNAVAILABLE', matrix });
        }
        res.json({ success: true, matrix });
    } catch (e) {
        res.status(503).json({ success: false, error: 'MATRIX_UNAVAILABLE', detail: e.message });
    }
});

// Parse an integer query/body param with a default and hard bounds (Phase 6:
// horizon/paths must stay inside the service's validated ranges even when a
// caller sends junk — the service throws on out-of-range values, this keeps
// the endpoint from ever asking for them).
function clampInt(value, fallback, min, max) {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

/**
 * GET /api/market/montecarlo/:symbol - Monte Carlo simulation for one symbol.
 * Phase 6: filtered historical simulation over real CoinGecko candles (30d
 * of 4h bars) with the Phase 3 regime as the volatility-regime input. Query:
 * horizon (steps, 1..252, default 30), paths (100..20000, default 10000),
 * scenario (base|jump|crash|all, default base), seed (integer; default random
 * per call). Returns distributions + confidence intervals + expected
 * shortfall + volatility cones — NEVER a prediction or an expected profit.
 * A stale spot feed or unsourceable candles 503s with MONTECARLO_UNAVAILABLE;
 * the endpoint never simulates on data it cannot vouch for.
 * Optional `bankroll` query param (USD) adds the SESSION view: the same
 * terminal distribution expressed as whole-session P&L for that bankroll,
 * so the user's stop decision is an informed one. Without it the session
 * view is reported per $1 staked.
 */
app.get('/api/market/montecarlo/:symbol', async (req, res) => {
    try {
        const symbol = String(req.params.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
        if (!symbol) return res.status(400).json({ success: false, error: 'symbol required' });
        const horizonSteps = clampInt(req.query.horizon, 30, 1, 252);
        const paths = clampInt(req.query.paths, 10000, 100, 20000);
        const scenario = ['base', 'jump', 'crash', 'all'].includes(String(req.query.scenario)) ? String(req.query.scenario) : 'base';
        const seed = req.query.seed !== undefined ? (parseInt(req.query.seed, 10) || 0) : undefined;
        const sessionBankrollUsd = req.query.bankroll !== undefined ? clampInt(req.query.bankroll, 0, 1, 1000000) : undefined;
        const feedCheck = dataFeedService.requireFresh(['spot'], symbol);
        if (!feedCheck.ok) {
            return res.status(503).json({ success: false, error: 'MONTECARLO_UNAVAILABLE', detail: feedCheck.detail });
        }
        const fetched = await regimeService.getCandles(symbol);
        const simulation = monteCarloService.simulateFromCandles({
            symbol,
            candles: { ...fetched.candles, degraded: fetched.degraded, source: fetched.source },
            horizonSteps, paths, scenario, seed, sessionBankrollUsd,
        });
        res.json({ success: true, simulation });
    } catch (e) {
        res.status(503).json({ success: false, error: 'MONTECARLO_UNAVAILABLE', detail: e.message });
    }
});

/**
 * POST /api/market/montecarlo/portfolio - Monte Carlo simulation for a
 * portfolio. Body: { symbols: [2..5 symbols], weights: { SYM: w } or [w...]
 * summing to 1, horizon, paths, scenario, seed, sessionBankrollUsd }. The joint bootstrap
 * resamples the SAME time indices across assets, so the simulated
 * co-movement is the empirical co-movement (the returned correlation matrix
 * is evidence, not an imposed input). 400 on bad input, 503 when any
 * symbol's candles cannot be sourced or its spot feed is stale.
 */
app.post('/api/market/montecarlo/portfolio', async (req, res) => {
    try {
        const body = req.body || {};
        const symbols = (Array.isArray(body.symbols) ? body.symbols : [])
            .map((s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10))
            .filter(Boolean);
        if (symbols.length < 2 || symbols.length > 5) {
            return res.status(400).json({ success: false, error: 'symbols must be an array of 2-5 symbols' });
        }
        const weights = {};
        if (Array.isArray(body.weights)) {
            if (body.weights.length !== symbols.length) {
                return res.status(400).json({ success: false, error: 'weights array must align with symbols' });
            }
            symbols.forEach((s, i) => { weights[s] = Number(body.weights[i]); });
        } else if (body.weights && typeof body.weights === 'object') {
            symbols.forEach((s) => { weights[s] = Number(body.weights[s]); });
        } else {
            return res.status(400).json({ success: false, error: 'weights (array or object keyed by symbol) are required' });
        }
        // Weight values are a client error, not a data error: validate the
        // sum here so a bad portfolio gets a 400, not a 503 from the service.
        const wSum = symbols.reduce((s, sym) => s + weights[sym], 0);
        if (!symbols.every((sym) => Number.isFinite(weights[sym]) && weights[sym] >= 0) || Math.abs(wSum - 1) > 0.01) {
            return res.status(400).json({ success: false, error: 'weights must be non-negative numbers summing to 1' });
        }
        const horizonSteps = clampInt(body.horizon, 30, 1, 252);
        const paths = clampInt(body.paths, 10000, 100, 20000);
        const scenario = ['base', 'jump', 'crash', 'all'].includes(String(body.scenario)) ? String(body.scenario) : 'base';
        const seed = body.seed !== undefined ? (parseInt(body.seed, 10) || 0) : undefined;
        const sessionBankrollUsd = body.sessionBankrollUsd !== undefined ? clampInt(body.sessionBankrollUsd, 0, 1, 1000000) : undefined;
        const series = {};
        let degraded = false;
        let source = null;
        for (const sym of symbols) {
            const feedCheck = dataFeedService.requireFresh(['spot'], sym);
            if (!feedCheck.ok) {
                return res.status(503).json({ success: false, error: 'MONTECARLO_UNAVAILABLE', detail: feedCheck.detail });
            }
            const fetched = await regimeService.getCandles(sym);
            series[sym] = mcLogReturns(fetched.candles.close);
            degraded = degraded || !!fetched.degraded;
            source = source || fetched.source;
        }
        const simulation = monteCarloService.simulatePortfolio({
            series, weights, horizonSteps, paths, scenario, seed, degraded, source, sessionBankrollUsd,
        });
        res.json({ success: true, simulation });
    } catch (e) {
        res.status(503).json({ success: false, error: 'MONTECARLO_UNAVAILABLE', detail: e.message });
    }
});

/**
 * GET /api/market/ssie/:symbol - Super Signal Intelligence Engine (Phase 5).
 * The brief's Engine 12: composite bullish/bearish/neutral scores, a
 * LONG/SHORT/HOLD/NO-TRADE assessment, calibrated probability distribution,
 * expected net return (heuristic, validated: false), forecast uncertainty
 * and supporting/conflicting evidence across the 8 categories. Built from
 * the Phase 3 matrix (candles + snapshot) and the Phase 6 Monte Carlo
 * simulation over the same candles. Optional query params vote=LONG|SHORT|
 * HOLD & conviction=0..1 pass the client 5-agent consensus in as ONE input
 * (blended 50/50 with Monte Carlo inside simulation/forecasts). A stale
 * spot feed or unsourceable candles 503s with SSIE_UNAVAILABLE; a failed
 * Monte Carlo only makes the simulation category unavailable (weight 0,
 * listed) — the assessment never guesses on data it cannot vouch for.
 * Advisory only: this endpoint never drives a trade.
 */
app.get('/api/market/ssie/:symbol', async (req, res) => {
    try {
        const symbol = String(req.params.symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
        if (!symbol) return res.status(400).json({ success: false, error: 'symbol required' });
        let agentVote = null;
        if (req.query.vote !== undefined) {
            const direction = String(req.query.vote).toUpperCase();
            const conviction = req.query.conviction !== undefined ? Number(req.query.conviction) : 0.5;
            if (['LONG', 'SHORT', 'HOLD'].indexOf(direction) === -1 || !Number.isFinite(conviction) || conviction < 0 || conviction > 1) {
                return res.status(400).json({ success: false, error: 'agentVote must be vote=LONG|SHORT|HOLD with conviction 0..1' });
            }
            agentVote = { direction, conviction };
        }
        const feedCheck = dataFeedService.requireFresh(['spot'], symbol);
        if (!feedCheck.ok) {
            return res.status(503).json({ success: false, error: 'SSIE_UNAVAILABLE', detail: feedCheck.detail });
        }
        const fetched = await regimeService.getCandles(symbol);
        const candles = { ...fetched.candles, degraded: fetched.degraded, source: fetched.source };
        const snapshot = await dataFeedService.getSnapshot(symbol);
        const matrix = forceMatrix.evaluate({ symbol, candles, snapshot });
        if (matrix.status !== 'fresh') {
            return res.status(503).json({ success: false, error: 'SSIE_UNAVAILABLE', matrix });
        }
        // Monte Carlo is one category, not a gate: if it fails, the
        // simulation/forecasts category is unavailable (weight 0, listed)
        // and the assessment proceeds on the other categories.
        let simulation = null;
        try {
            simulation = monteCarloService.simulateFromCandles({
                symbol, candles, horizonSteps: 30, paths: 5000, scenario: 'base',
            });
        } catch (e) {
            simulation = null;
        }
        const ssie = ssieService.assess({ symbol, matrix, simulation, agentVote });
        res.json({ success: true, ssie });
    } catch (e) {
        res.status(503).json({ success: false, error: 'SSIE_UNAVAILABLE', detail: e.message });
    }
});

/**
 * GET /api/market/prices - Get real-time market data
 */
app.get('/api/market/prices', async (req, res) => {
    try {
        const symbols = req.query.symbols?.split(',') || ['WETH', 'USDC', 'ARB'];

        const prices = {};
        for (const symbol of symbols) {
            const price = await fetchCoinGeckoPrice(symbol);
            if (price) prices[symbol] = price;
        }

        // If some symbols failed this round, fill them from the last-known
        // values cached by the batch endpoint instead of dropping them:
        // both routes share the per-id cache now, so a coin the ticker
        // priced minutes ago is still a better answer than omitting it and
        // having the wallet value that holding at $0.
        const SYMBOL_TO_ID = { WETH: 'ethereum', ETH: 'ethereum', USDC: 'usd-coin', BTC: 'bitcoin', SOL: 'solana', ARB: 'arbitrum', OP: 'optimism', ADA: 'cardano', XRP: 'ripple' };
        const missing = symbols.filter((s) => prices[s] == null && SYMBOL_TO_ID[s]);
        if (missing.length > 0) {
            const filler = await batchPricesFromCache(missing.map((s) => SYMBOL_TO_ID[s]));
            for (const s of missing) {
                const id = SYMBOL_TO_ID[s];
                if (filler.prices[id]?.usd != null) {
                    prices[s] = filler.prices[id].usd;
                    if (filler.stale) {
                        console.warn(`[CoinGecko] /api/market/prices serving STALE ${s} from shared cache`);
                    }
                }
            }
        }

        res.json({
            success: true,
            prices,
            cached: true, // served from the 5-min shared server cache whenever fresh
            timestamp: Date.now()
        });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Internal server error' });
    }
});

/**
 * GET /api/market/batch-prices?ids=ethereum,bitcoin,...
 *
 * Bulk CoinGecko proxy for the v4.2 live ticker (app-rebuild.js). Returns the
 * RAW CoinGecko { id: { usd: <price> } } shape so the client's getPrice()
 * (`priceCache[id]?.usd`) works unchanged.
 *
 * Prices are resolved per-id through the shared 5-minute server cache
 * (batchPricesFromCache), so the ticker and the wallet-pricing route reuse
 * ONE upstream request per coin: ~2 CoinGecko calls per 5 minutes instead of
 * the hundreds a day the old uncached code made - which is what earned the
 * 429s and the permanent 502s in the log.
 *
 * Degraded rather than dead: if CoinGecko is unreachable the route answers
 * with whatever it has (marked `stale: true`, and `missing` listing coins
 * with no value at all) instead of a bare 502, so the wallet can still be
 * valued at the last known prices instead of $0.
 */
app.get('/api/market/batch-prices', async (req, res) => {
    try {
        const ids = (req.query.ids?.split(',') || ['ethereum', 'bitcoin']).map((s) => s.trim()).filter(Boolean);
        // Cap the batch so this endpoint can't be abused as an open CoinGecko proxy.
        if (ids.length > 40) {
            return res.status(400).json({ success: false, error: 'Too many ids (max 40)' });
        }
        // Resolved per-id from the shared cache, so the ticker and the
        // wallet-pricing route reuse one upstream request per coin.
        const { prices, stale, missing } = await batchPricesFromCache(ids);
        if (Object.keys(prices).length === 0) {
            // Nothing at all to serve - not even stale values.
            return res.status(502).json({ success: false, error: 'Price provider unavailable', missing });
        }
        res.json({ ...prices, ...(stale ? { stale: true } : {}), ...(missing.length ? { missing } : {}) });
    } catch (error) {
        // Non-fatal: the ticker simply keeps its last-known prices.
        res.status(502).json({ success: false, error: 'Price provider unavailable' });
    }
});

// ===== NETWORKS =====
app.get('/api/wallet/networks', (req, res) => {
    res.json({
        success: true,
        message: 'Supported networks retrieved successfully',
        networks: [
            {
                id: '0x64',
                name: 'Base Mainnet',
                chainId: '8453',
                symbol: 'ETH',
                explorerUrl: 'https://basescan.org',
                rpcUrl: 'https://mainnet.base.org',
                nativeCurrency: { name: 'Ethereum', symbol: 'ETH', decimals: 18 },
                isTestnet: false,
                icon: '/icons/base.png',
                status: 'active',
                syncSpeed: 'fast'
            },
            {
                id: '0xa4b1',
                name: 'Arbitrum One',
                chainId: '42161',
                symbol: 'ETH',
                explorerUrl: 'https://arbiscan.io',
                rpcUrl: 'https://arb1.arbitrum.io/rpc',
                nativeCurrency: { name: 'Ethereum', symbol: 'ETH', decimals: 18 },
                isTestnet: false,
                icon: '/icons/arbitrum.png',
                status: 'active',
                syncSpeed: 'medium'
            },
            {
                id: '0xa',
                name: 'Ethereum Mainnet',
                chainId: '1',
                symbol: 'ETH',
                explorerUrl: 'https://etherscan.io',
                rpcUrl: 'https://mainnet.infura.io/v3/YOUR_PROJECT_ID',
                nativeCurrency: { name: 'Ethereum', symbol: 'ETH', decimals: 18 },
                isTestnet: false,
                icon: '/icons/ethereum.png',
                status: 'active',
                syncSpeed: 'medium'
            },
            {
                id: '0x89',
                name: 'Polygon Mainnet',
                chainId: '137',
                symbol: 'MATIC',
                explorerUrl: 'https://polygonscan.com',
                rpcUrl: 'https://polygon-mainnet.infura.io/v3/YOUR_PROJECT_ID',
                nativeCurrency: { name: 'MATIC', symbol: 'MATIC', decimals: 18 },
                isTestnet: false,
                icon: '/icons/polygon.png',
                status: 'active',
                syncSpeed: 'fast'
            }
        ]
    });
});

// ===== TRANSACTIONS =====
// REMOVED (ELO build, 2026-11-20): GET /api/wallet/transactions returned
// three hardcoded fake transactions (fake hashes, fixed block numbers) for
// ANY address while answering success:true. No frontend code called it
// (verified by repo-wide search), so it was deleted rather than implemented.
// Real transaction history comes from the trade log (/api/user/tradelogs)
// or an on-chain explorer/RPC lookup, not this route.

// ===== BOT CONFIG GENERATION =====
const configs = {
    'Arbitrage Detection': {
        name: 'Arbitrage Detection Bot',
        strategy: 'ARBITRAGE',
        params: { minSpread: 0.5, maxSlippage: 0.01, gasLimit: 500000 },
        risk: 0.5
    },
    'Momentum Trading': {
        name: 'Momentum Bot',
        strategy: 'MOMENTUM',
        params: { trendThreshold: 0.02, holdingPeriod: 3600, stopLoss: 0.05 },
        risk: 0.7
    },
    'Mean Reversion': {
        name: 'Mean Reversion Bot',
        strategy: 'REVERSION',
        params: { rsiPeriod: 14, rsiOverbought: 70, rsiOversold: 30, stdDevThreshold: 2.0 },
        risk: 0.6
    },
    'Risk Par Parity': {
        name: 'Risk Parity Bot',
        strategy: 'RISK_PARITY',
        params: { targetVolatility: 0.15, rebalancingFrequency: 3600, maxAllocation: 0.25 },
        risk: 0.8
    }
};

function calculateRisk(spread, amount) {
    // Risk scoring: 0-100
    // Higher spread = lower risk (more obvious arbitrage)
    let risk = Math.max(0, 100 - spread * 1000);

    // Larger amounts = higher risk (slippage impact)
    if (amount > 10) risk += 20;
    if (amount > 50) risk += 20;

    return Math.min(100, Math.max(0, risk));
}

function generateBotConfig(strategy, riskLevel) {
    // CodeQL js/prototype-polluting-assignment: never assign a user-controlled
    // key directly. Clone the base config and only accept known risk levels.
    const base = configs[strategy] || configs['Arbitrage Detection'];
    const config = Object.assign({}, base);

    // Apply risk adjustments
    const riskMultipliers = {
        'Conservative (2x leverage)': 0.5,
        'Moderate (5x leverage)': 1.0,
        'Aggressive (10x leverage)': 2.0,
        'Max Risk (20x leverage)': 3.0
    };

    if (typeof riskLevel === 'string' && Object.prototype.hasOwnProperty.call(riskMultipliers, riskLevel)) {
        config.riskMultiplier = riskMultipliers[riskLevel];
    } else {
        config.riskMultiplier = 1;
    }

    return config;
}

function generateId() {
    // crypto.randomUUID is the security-correct ID generator (njsscan/js/insecure-randomness:
    // Math.random is not suitable for IDs/tokens). Fall back to crypto.randomBytes.
    try {
        if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    } catch (e) { /* fall through */ }
    return crypto.randomBytes(16).toString('hex');
}

// ===== AUTONOMOUS WORKER =====
//
// Started explicitly, never by default. A bot that signs transactions on a
// 15-second timer is not something to bring up as a side effect of booting the
// server - it has to be asked for, and AUTONOMOUS_WORKER_ENABLED is the ask.
//
// The limits it runs under come from .env and must be sized to the wallet that
// actually exists. MAX_DAILY_LOSS_USD is the real backstop: a per-trade cap
// alone bounds nothing if the bot can open many positions, and the daily cap
// only protects if it is smaller than the balance.
if (String(process.env.AUTONOMOUS_WORKER_ENABLED || '').toLowerCase() === 'true') {
    try {
        const worker = require('./services/AutonomousWorker');
        // Phase 7: the worker uses the SAME risk service instance as the
        // swap path, so daily P&L, halts and drawdown are one ledger, not
        // two. Without the injection the worker builds its own instance
        // from the same state file (see _getRiskService) — still gated,
        // but the server and the worker would disagree until the next
        // file refresh.
        worker.setRiskService(riskService);
        // Phase 2: the worker prices from the same feed service as the
        // swap path, so its staleness flags measure the same data. Without
        // the injection it builds its own service (same feeds, own
        // CoinGecko provider) — still gated, but the two would disagree
        // until the next refresh.
        worker.setDataFeedService(dataFeedService);
        // Phase 3: the worker classifies regimes from the same service as
        // the endpoints, so the regime gate in the risk service and the
        // regime the UI shows are the same regime. Without the injection
        // it builds its own service (same candles, own cache) — still
        // gated, but the two could disagree until the next refresh.
        worker.setRegimeService(regimeService);
        worker.start();
        console.log('🤖 Autonomous worker enabled (' + (isDryRunMode() ? 'DRY RUN' : 'LIVE') + ')');
        console.log('   limits: ' + JSON.stringify(worker.riskLimits));
    } catch (err) {
        // A worker that fails to start must not take the server down with it.
        console.error('🤖 Autonomous worker failed to start: ' + err.message);
    }
} else {
    console.log('🤖 Autonomous worker disabled (set AUTONOMOUS_WORKER_ENABLED=true to run)');
}

// ===== START SERVER =====
// Guarded so `require('./server.js')` from tests.js does not bind a port or
// keep the event loop alive. Only listen when run directly (`node server.js`).
let server = null;
if (require.main === module) {
    server = app.listen(PORT, () => {
    console.log(`🚀 Trade Arena Server Started`);
    console.log(`📍 Server running on port ${PORT}`);
    console.log(`🏗️ Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log(`⏰ Started at: ${new Date().toISOString()}`);
    console.log(`🔧 Available endpoints:`);
    console.log(`   GET    /health - Server health check`);
    console.log(`   GET    /api/wallet/status - MetaMask wallet status`);
    console.log(`   POST   /api/wallet/swap - Swap tokens`);
    console.log(`   POST   /api/wallet/tokens - Add token to wallet`);
    console.log(`   GET    /api/wallet/networks - Get supported networks`);
    console.log(`   POST   /api/user/signin - Sign in user`);
    console.log(`   GET    /api/user/session - Get user session`);
    console.log(`   POST   /api/user/tradelog - Record trade log`);
    console.log(`   GET    /api/user/tradelogs - Get trade logs`);
    console.log(`   GET    /api/user/state/:address - Get user learning state`);
    console.log(`   POST   /api/user/state/:address - Save user learning state`);
    console.log(`   GET    /api/user/elo/:address - Get user ELO tournament state`);
    console.log(`   POST   /api/user/elo/:address - Save user ELO tournament state`);
    console.log(`   GET    /api/leaderboard - Shared ELO leaderboard`);
    console.log(`   POST   /api/analyze/arbitrage - Detect arbitrage`);
    console.log(`   POST   /api/analyze/volatility - Volatility prediction`);
    console.log(`   POST   /api/flash-loan/simulate - Flash loan simulation`);
    console.log(`   POST   /api/deployments/webhook - MoonPay webhook`);
    console.log(`\n✅ Trade Arena server ready!\n`);
});
} // end require.main guard

// ===== GRACEFUL SHUTDOWN =====
process.on('SIGTERM', () => {
    console.log('SIGTERM received, shutting down gracefully');
    try { db.flushSync(); } catch (e) { /* best effort */ }
    if (server) server.close(() => {
        console.log('Process terminated');
    });
});

process.on('SIGINT', () => {
    console.log('SIGINT received, shutting down gracefully');
    try { db.flushSync(); } catch (e) { /* best effort */ }
    if (server) server.close(() => {
        console.log('Process terminated');
    });
});

module.exports = app;

// Test/support access to the kill-switch (T-002) and safety state. The
// handlers above are the only admin surface; these properties exist so
// tests.js can reset state between cases and verify persistence without
// going through HTTP. `state` is the live object — mutate it only via
// reset() in tests, never in production code.
app.killSwitch = {
    get state() { return killSwitchState; },
    load: loadKillSwitchState,
    persist: persistKillSwitchState,
    reset: resetKillSwitchState,
    MAX_TRADE_ETH,
    MAX_24H_ETH
};
app.safetyState = serverSafetyState;

// Test/support access to the Phase 7 risk service: the shared instance, so
// tests can trip limits / halt bots and verify the gate, then resetState()
// to isolate themselves. Same pattern as app.killSwitch above.
app.riskService = riskService;

console.log('📋 Server configuration complete');
console.log('🔐 Security middleware applied');
console.log('🔍 Request validation enabled');
console.log('🛡️ Error handling middleware active');
console.log('🌐 CORS configured for cross-origin requests');
console.log('📊 MetaMask wallet endpoints ready');
console.log('🔄 Server startup sequence complete');
console.log('✅ All server runtime fixes implemented successfully');
