/**
 * DATA FEED SERVICE — Phase 2 (audit §8.2)
 *
 * One home for every market-data feed the app consumes. Before this phase
 * the app had no funding-rate, open-interest, orderbook or liquidation feed
 * at all, and the places that needed those numbers either hardcoded them
 * (index.html computeCosts' "funding rate proxy", public/trading-bundle.js'
 * funding: 0.0001) or substituted hardcoded mock prices when CoinGecko
 * failed (POST /api/analyze/arbitrage's basePrice fallback, the worker's
 * getMarketPrices fallback prices). This service replaces all of that with
 * real, reachable public APIs — and with an explicit "unavailable" state
 * when a feed cannot be sourced. It NEVER invents data.
 *
 * Sources (all verified reachable from this VM on 2026-11-30):
 *   funding      OKX public funding-rate (no key) -> Hyperliquid ctx (no key)
 *                -> Coinglass (COINGLASS_API_KEY, optional)
 *   openInterest OKX public open-interest (no key) -> Hyperliquid ctx (no key)
 *                -> Coinglass (optional key)
 *   orderbook    Binance US public depth, spot (no key) -> OKX books, perps
 *                (no key) -> Hyperliquid l2Book (no key)
 *   liquidations OKX public liquidation-orders, state=filled (no key)
 *                -> Coinglass (optional key)
 *   spot         Injected provider (the server's CoinGecko cache, or the
 *                worker's own CoinGecko fetch). The service does NOT fetch
 *                CoinGecko itself, so there stays ONE price path.
 *
 * NOT reachable from this VM (verified, not assumed):
 *   Binance global — HTTP 451 geo-block.
 *   Bybit — CloudFront geo-block ("configured to block access from your
 *     country").
 *   CryptoCompare — now requires an API key (401 "API key required"); the
 *     app does not use it anywhere in the served code.
 *
 * Freshness (fail-closed): every feed has a max age. A value older than its
 * max age is STALE, and consumers must refuse to decide on it — the risk
 * service vetoes STALE_FEED / STALE_ORDERBOOK, the worker refuses new
 * trades on stale spot, and the snapshot endpoint says so instead of
 * serving the old number as current. See FEED_MAX_AGE_MS.
 *
 * Outlier rejection: every parsed value is validated (finite, positive
 * where applicable, funding within +/-5% per 8h, orderbook best bid <
 * best ask). A value that fails validation is treated as a provider
 * failure and the next provider is tried; if none passes, the feed is
 * unavailable — never a silently substituted guess.
 *
 * The stablecoin blocklist is ported from src/utils/tokenFilter.ts (dead
 * TS, deleted in this phase): funding / OI / orderbook / liquidations are
 * meaningless for a stablecoin base, so those feeds refuse stablecoin
 * symbols outright instead of fetching nonsense.
 *
 * Usage:
 *   const svc = new DataFeedService({ spotProvider, coinglassApiKey });
 *   const snap = await svc.getSnapshot('BTC'); // { spot, funding, ... }
 *   svc.getHealth();                            // per-feed fresh/stale/...
 *   svc.requireFresh(['spot', 'funding'], 'BTC');
 *
 * Tests inject `fetchImpl` (a fake fetch) and `now` (a fake clock), so no
 * test depends on the live network.
 */

'use strict';

const STABLECOIN_BLOCKLIST = [
    'USDT', 'USDC', 'DAI', 'BUSD', 'FDUSD', 'TUSD',
    'FRAX', 'USDP', 'GUSD', 'MIM', 'USTC',
];

// Max age of a fetched value before it counts as STALE (fail-closed).
// spot matches the CoinGecko cache TTL (5 min) and the risk gate's
// stale-data limit (RISK_STALE_DATA_MAX_AGE_MS, 5 min). Funding settles
// every 8h on the venues, so a 30-min-old rate is still the live rate;
// the 30-min bound is on the *fetch*, not the rate. Orderbook depth goes
// stale in seconds, so it gets the tightest bound.
const FEED_MAX_AGE_MS = {
    spot: 5 * 60 * 1000,
    funding: 30 * 60 * 1000,
    openInterest: 5 * 60 * 1000,
    orderbook: 30 * 1000,
    liquidations: 5 * 60 * 1000,
};

// Minimum time between upstream fetches for one feed+symbol, so a hot
// caller (the worker ticks every 15s) cannot hammer the venues.
const FEED_REFRESH_MS = {
    spot: 60 * 1000,
    funding: 5 * 60 * 1000,
    openInterest: 60 * 1000,
    orderbook: 30 * 1000,
    liquidations: 60 * 1000,
};

const FEEDS = ['spot', 'funding', 'openInterest', 'orderbook', 'liquidations'];

// Symbol normalisation: the venues all key perps by the base asset, and
// the app's wrapped variants map onto it. Unknown symbols pass through
// unchanged and fail at the venue (unavailable, not faked).
const SYMBOL_ALIASES = { WETH: 'ETH', WBTC: 'BTC', CBBTC: 'BTC' };
const SUPPORTED_SYMBOLS = ['BTC', 'ETH', 'SOL', 'PEPE'];

const COINGECKO_IDS = {
    BTC: 'bitcoin', ETH: 'ethereum', SOL: 'solana', PEPE: 'pepe',
    USDC: 'usd-coin', WBTC: 'wrapped-bitcoin',
};

function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

function isStablecoin(symbol) {
    return STABLECOIN_BLOCKLIST.includes(String(symbol || '').toUpperCase().trim());
}

function normaliseSymbol(symbol) {
    const s = String(symbol || '').toUpperCase().trim();
    return SYMBOL_ALIASES[s] || s;
}

class DataFeedService {
    constructor(options = {}) {
        this.fetchImpl = options.fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
        if (!this.fetchImpl) throw new Error('DataFeedService needs a fetch implementation');
        this.now = options.now || (() => Date.now());
        this.timeoutMs = options.timeoutMs || 8000;
        this.spotProvider = options.spotProvider || null; // (symbol) => Promise<{ price, fetchedAt }>
        // When true and no spotProvider is given, spot comes from CoinGecko's
        // public simple-price endpoint (one combined call per minute for the
        // whole symbol set). The server does NOT use this — it injects its
        // own provider wrapping the shared CoinGecko cache, so there stays
        // ONE price path server-side. The standalone worker uses it.
        if (!this.spotProvider && options.defaultSpotProvider) {
            this.spotProvider = createCoinGeckoSpotProvider({
                fetchImpl: this.fetchImpl, now: this.now, timeoutMs: this.timeoutMs,
            });
        }
        this.coinglassApiKey = (options.coinglassApiKey ?? process.env.COINGLASS_API_KEY ?? '').trim() || null;
        this.maxAgeMs = { ...FEED_MAX_AGE_MS, ...(options.maxAgeMs || {}) };
        this.refreshMs = { ...FEED_REFRESH_MS, ...(options.refreshMs || {}) };
        // feed -> symbol -> entry
        this.cache = new Map();
        this.inflight = new Map(); // feed:symbol -> Promise (coalesce concurrent refreshes)
        this._loopTimer = null;
    }

    // ----- public API -----

    /** Per-feed entry for a symbol, without fetching. Never throws. */
    get(feed, symbol) {
        const sym = normaliseSymbol(symbol);
        const entry = this.cache.get(feed)?.get(sym);
        if (!entry) {
            return { feed, symbol: sym, status: 'unavailable', value: null, fetchedAt: null, ageMs: null, source: null, error: 'never fetched' };
        }
        return this._withAge(entry);
    }

    /** Health of every cached feed: status, age, source, last error. */
    getHealth() {
        const out = {};
        for (const feed of FEEDS) {
            out[feed] = {};
            for (const [sym, entry] of (this.cache.get(feed) || new Map())) {
                out[feed][sym] = this._withAge(entry);
            }
        }
        return out;
    }

    /** Is the cached value for a feed+symbol fresh right now? */
    isFresh(feed, symbol, nowMs = this.now()) {
        const entry = this.cache.get(feed)?.get(normaliseSymbol(symbol));
        if (!entry || entry.value === null || entry.value === undefined) return false;
        return (nowMs - entry.fetchedAt) <= this.maxAgeMs[feed];
    }

    /**
     * Fail-closed freshness check for a decision: every listed feed must be
     * fresh for the symbol. Returns { ok, stale: [feeds], detail }.
     * A feed that was never fetched counts as stale.
     */
    requireFresh(feeds, symbol) {
        const stale = [];
        for (const feed of feeds) {
            if (!this.isFresh(feed, symbol)) stale.push(feed);
        }
        return {
            ok: stale.length === 0,
            stale,
            detail: stale.length === 0
                ? `feeds fresh for ${normaliseSymbol(symbol)}: ${feeds.join(', ')}`
                : `stale/unavailable feeds for ${normaliseSymbol(symbol)}: ${stale.join(', ')}`,
        };
    }

    /**
     * Refresh every feed for a symbol (fetching only the ones that are due)
     * and return the snapshot with freshness attached. Never throws: a feed
     * that cannot be sourced comes back status 'unavailable' with value null.
     */
    async getSnapshot(symbol) {
        const sym = normaliseSymbol(symbol);
        const out = { symbol: sym, at: this.now() };
        for (const feed of FEEDS) {
            out[feed] = await this.refresh(feed, sym);
        }
        return out;
    }

    /** Refresh one feed for a symbol if it is due; returns the entry. */
    async refresh(feed, symbol) {
        const sym = normaliseSymbol(symbol);
        if (isStablecoin(sym) && feed !== 'spot') {
            return this._store(feed, sym, {
                status: 'unavailable', value: null, source: null,
                error: `${sym} is a stablecoin — ${feed} is meaningless for it`,
            });
        }
        const key = `${feed}:${sym}`;
        if (this.inflight.has(key)) return this.inflight.get(key);
        const cached = this.cache.get(feed)?.get(sym);
        if (cached && (this.now() - cached.fetchedAt) < this.refreshMs[feed] && cached.value !== null) {
            return this._withAge(cached);
        }
        const p = (async () => {
            try {
                const { value, source } = await this._fetchFeed(feed, sym);
                return this._store(feed, sym, { status: 'fresh', value, source, error: null });
            } catch (e) {
                // Keep the last value (if any) but mark it stale/unavailable —
                // the caller decides by status, never by a silently old number.
                const prev = this.cache.get(feed)?.get(sym);
                if (prev && prev.value !== null) {
                    return this._store(feed, sym, {
                        status: 'stale', value: prev.value, source: prev.source,
                        error: `refresh failed (${e.message}); serving last value as STALE`,
                    });
                }
                return this._store(feed, sym, {
                    status: 'unavailable', value: null, source: null,
                    error: e.message,
                });
            } finally {
                this.inflight.delete(key);
            }
        })();
        this.inflight.set(key, p);
        return p;
    }

    /** Convenience: fresh spot price for a symbol, or nulls when unavailable. */
    async getSpotPrice(symbol) {
        const entry = await this.refresh('spot', normaliseSymbol(symbol));
        if (!entry.value || typeof entry.value.price !== 'number') {
            return { price: null, fetchedAt: null, stale: true, source: null };
        }
        return {
            price: entry.value.price,
            // The provider's fetch time is the data's real age (the server's
            // CoinGecko cache reports the cache entry's time, not now).
            fetchedAt: entry.value.fetchedAt ?? entry.fetchedAt,
            stale: entry.status !== 'fresh',
            source: entry.source,
        };
    }

    /** Optional background refresh loop (NOT started by the server — the
     *  worker tick and the snapshot endpoint refresh on demand). */
    start(symbols = ['BTC', 'ETH', 'SOL'], intervalMs = 30000) {
        if (this._loopTimer) return;
        this._loopTimer = setInterval(() => {
            for (const s of symbols) this.getSnapshot(s).catch(() => {});
        }, intervalMs);
        if (this._loopTimer.unref) this._loopTimer.unref();
    }

    stop() {
        if (this._loopTimer) { clearInterval(this._loopTimer); this._loopTimer = null; }
    }

    // ----- internals -----

    _withAge(entry) {
        const ageMs = entry.fetchedAt === null ? null : this.now() - entry.fetchedAt;
        const status = entry.status === 'fresh' && entry.fetchedAt !== null && ageMs > this.maxAgeMs[entry.feed]
            ? 'stale'
            : entry.status;
        return { ...entry, ageMs, status };
    }

    _store(feed, symbol, partial) {
        const entry = {
            feed,
            symbol,
            status: partial.status,
            value: partial.value,
            source: partial.source || null,
            error: partial.error || null,
            fetchedAt: partial.status === 'fresh' || partial.status === 'stale' ? this.now() : null,
        };
        // A stale entry keeps its ORIGINAL fetch time (its age is what
        // matters), so do not overwrite fetchedAt on a failed refresh.
        if (partial.status === 'stale') {
            const prev = this.cache.get(feed)?.get(symbol);
            if (prev) entry.fetchedAt = prev.fetchedAt;
        }
        if (partial.status === 'unavailable') {
            const prev = this.cache.get(feed)?.get(symbol);
            if (prev && prev.value !== null) {
                entry.status = 'stale';
                entry.value = prev.value;
                entry.source = prev.source;
                entry.fetchedAt = prev.fetchedAt;
                entry.error = partial.error;
            }
        }
        if (!this.cache.has(feed)) this.cache.set(feed, new Map());
        this.cache.get(feed).set(symbol, entry);
        return this._withAge(entry);
    }

    async _fetchFeed(feed, sym) {
        switch (feed) {
            case 'spot': return this._fetchSpot(sym);
            case 'funding': return this._fetchFirst([
                () => this._okxFunding(sym),
                () => this._hyperliquidFunding(sym),
                ...(this.coinglassApiKey ? [() => this._coinglassFunding(sym)] : []),
            ]);
            case 'openInterest': return this._fetchFirst([
                () => this._okxOpenInterest(sym),
                () => this._hyperliquidOpenInterest(sym),
                ...(this.coinglassApiKey ? [() => this._coinglassOpenInterest(sym)] : []),
            ]);
            case 'orderbook': return this._fetchFirst([
                () => this._binanceUsDepth(sym),
                () => this._okxBooks(sym),
                () => this._hyperliquidBook(sym),
            ]);
            case 'liquidations': return this._fetchFirst([
                () => this._okxLiquidations(sym),
                ...(this.coinglassApiKey ? [() => this._coinglassLiquidations(sym)] : []),
            ]);
            default: throw new Error(`unknown feed ${feed}`);
        }
    }

    async _fetchFirst(providers) {
        const errors = [];
        for (const p of providers) {
            try {
                const r = await p();
                if (r && r.value !== null && r.value !== undefined) return r;
                errors.push('provider returned no value');
            } catch (e) {
                errors.push(e.message);
            }
        }
        throw new Error(`all providers failed: ${errors.join(' | ')}`);
    }

    async _fetchJson(url, { headers = {}, method = 'GET', body = null } = {}) {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), this.timeoutMs);
        try {
            const res = await this.fetchImpl(url, {
                method,
                headers: { Accept: 'application/json', ...headers },
                body: body === null ? undefined : JSON.stringify(body),
                signal: ctrl.signal,
            });
            if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
            return await res.json();
        } finally {
            clearTimeout(t);
        }
    }

    // ----- spot (injected provider; the service never fetches CoinGecko itself) -----

    async _fetchSpot(sym) {
        if (!this.spotProvider) throw new Error('no spot provider configured');
        const r = await this.spotProvider(sym);
        const price = num(r && r.price);
        if (price === null || price <= 0) throw new Error(`spot provider returned no usable price for ${sym}`);
        return { value: { price, fetchedAt: r.fetchedAt || this.now(), stale: !!r.stale }, source: r.source || 'spot-provider' };
    }

    // ----- funding -----

    async _okxFunding(sym) {
        const j = await this._fetchJson(`https://www.okx.com/api/v5/public/funding-rate?instId=${sym}-USDT-SWAP`);
        if (j.code !== '0' || !Array.isArray(j.data) || !j.data[0]) throw new Error('OKX funding-rate: unexpected response');
        const rate = num(j.data[0].fundingRate);
        if (rate === null || Math.abs(rate) > 0.05) throw new Error('OKX funding-rate: value out of sane range');
        return {
            value: {
                rate, per: '8h', nextFundingTime: num(j.data[0].nextFundingTime),
                fundingTime: num(j.data[0].fundingTime),
            },
            source: 'okx',
        };
    }

    async _hyperliquidFunding(sym) {
        const j = await this._fetchJson('https://api.hyperliquid.xyz/info', { method: 'POST', body: { type: 'metaAndAssetCtxs' } });
        const meta = j && j[0] && j[0].universe;
        const ctxs = j && j[1];
        if (!Array.isArray(meta) || !Array.isArray(ctxs)) throw new Error('Hyperliquid metaAndAssetCtxs: unexpected response');
        const i = meta.findIndex((m) => m.name === sym);
        if (i < 0 || !ctxs[i]) throw new Error(`Hyperliquid: no perp market for ${sym}`);
        const rate = num(ctxs[i].funding);
        if (rate === null || Math.abs(rate) > 0.05) throw new Error('Hyperliquid funding: value out of sane range');
        return { value: { rate, per: '1h', nextFundingTime: null }, source: 'hyperliquid' };
    }

    async _coinglassFunding(sym) {
        const j = await this._fetchJson(
            `https://open-api.coinglass.com/public/v2/funding?exchange=Binance&symbol=${sym}`,
            { headers: { coinglassSecret: this.coinglassApiKey } }
        );
        const row = j && Array.isArray(j.data) ? j.data[0] : j && j.data;
        const rate = num(row && (row.fundingRate ?? row.funding_rate));
        if (rate === null || Math.abs(rate) > 0.05) throw new Error('Coinglass funding: unexpected response');
        return { value: { rate, per: '8h', nextFundingTime: null }, source: 'coinglass' };
    }

    // ----- open interest -----

    async _okxOpenInterest(sym) {
        const j = await this._fetchJson(`https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=${sym}-USDT-SWAP`);
        if (j.code !== '0' || !Array.isArray(j.data) || !j.data[0]) throw new Error('OKX open-interest: unexpected response');
        const oiUsd = num(j.data[0].oiUsd);
        const oi = num(j.data[0].oi);
        if (oiUsd === null || oiUsd <= 0) throw new Error('OKX open-interest: value out of sane range');
        return { value: { oiUsd, oi, venueTs: num(j.data[0].ts) }, source: 'okx' };
    }

    async _hyperliquidOpenInterest(sym) {
        const j = await this._fetchJson('https://api.hyperliquid.xyz/info', { method: 'POST', body: { type: 'metaAndAssetCtxs' } });
        const meta = j && j[0] && j[0].universe;
        const ctxs = j && j[1];
        if (!Array.isArray(meta) || !Array.isArray(ctxs)) throw new Error('Hyperliquid metaAndAssetCtxs: unexpected response');
        const i = meta.findIndex((m) => m.name === sym);
        if (i < 0 || !ctxs[i]) throw new Error(`Hyperliquid: no perp market for ${sym}`);
        const oi = num(ctxs[i].openInterest);
        const markPx = num(ctxs[i].markPx);
        if (oi === null || oi <= 0 || markPx === null || markPx <= 0) throw new Error('Hyperliquid open-interest: value out of sane range');
        return { value: { oiUsd: oi * markPx, oi, venueTs: null }, source: 'hyperliquid' };
    }

    async _coinglassOpenInterest(sym) {
        const j = await this._fetchJson(
            `https://open-api.coinglass.com/public/v2/open-interest?exchange=Binance&symbol=${sym}`,
            { headers: { coinglassSecret: this.coinglassApiKey } }
        );
        const row = j && Array.isArray(j.data) ? j.data[0] : j && j.data;
        const oiUsd = num(row && (row.openInterestUsd ?? row.open_interest_usd ?? row.openInterest));
        if (oiUsd === null || oiUsd <= 0) throw new Error('Coinglass open-interest: unexpected response');
        return { value: { oiUsd, oi: null, venueTs: null }, source: 'coinglass' };
    }

    // ----- orderbook -----

    _parseBook(levels, source, market) {
        // levels: { bids: [[px, qty], ...], asks: [[px, qty], ...] }
        const bids = (levels.bids || []).map(([p, q]) => [num(p), num(q)]).filter(([p, q]) => p > 0 && q >= 0);
        const asks = (levels.asks || []).map(([p, q]) => [num(p), num(q)]).filter(([p, q]) => p > 0 && q >= 0);
        if (bids.length === 0 || asks.length === 0) throw new Error(`${source} orderbook: empty side`);
        const bestBid = bids[0][0];
        const bestAsk = asks[0][0];
        if (!(bestBid < bestAsk)) throw new Error(`${source} orderbook: crossed book (bid ${bestBid} >= ask ${bestAsk})`);
        const mid = (bestBid + bestAsk) / 2;
        const depthWithin = (pct) => {
            let d = 0;
            for (const [p, q] of bids) if (p >= mid * (1 - pct)) d += p * q;
            for (const [p, q] of asks) if (p <= mid * (1 + pct)) d += p * q;
            return d;
        };
        return {
            value: {
                bestBid, bestAsk, mid,
                spreadBps: ((bestAsk - bestBid) / mid) * 10000,
                depth1pctUsd: depthWithin(0.01),
                depth2pctUsd: depthWithin(0.02),
                bids: bids.slice(0, 20), asks: asks.slice(0, 20),
                market,
            },
            source, market,
        };
    }

    async _binanceUsDepth(sym) {
        const j = await this._fetchJson(`https://api.binance.us/api/v3/depth?symbol=${sym}USDT&limit=100`);
        if (!Array.isArray(j.bids) || !Array.isArray(j.asks)) throw new Error('Binance US depth: unexpected response');
        return this._parseBook(j, 'binance-us', 'spot');
    }

    async _okxBooks(sym) {
        const j = await this._fetchJson(`https://www.okx.com/api/v5/market/books?instId=${sym}-USDT-SWAP&sz=100`);
        if (j.code !== '0' || !Array.isArray(j.data) || !j.data[0]) throw new Error('OKX books: unexpected response');
        return this._parseBook(j.data[0], 'okx', 'perp');
    }

    async _hyperliquidBook(sym) {
        const j = await this._fetchJson('https://api.hyperliquid.xyz/info', { method: 'POST', body: { type: 'l2Book', coin: sym } });
        if (!j || !Array.isArray(j.levels) || j.levels.length < 2) throw new Error('Hyperliquid l2Book: unexpected response');
        const bids = j.levels[0].map((l) => [l.px, l.sz]);
        const asks = j.levels[1].map((l) => [l.px, l.sz]);
        return this._parseBook({ bids, asks }, 'hyperliquid', 'perp');
    }

    // ----- liquidations -----

    async _okxLiquidations(sym) {
        const j = await this._fetchJson(
            `https://www.okx.com/api/v5/public/liquidation-orders?instType=SWAP&uly=${sym}-USDT&state=filled&limit=100`
        );
        if (j.code !== '0' || !Array.isArray(j.data)) throw new Error('OKX liquidations: unexpected response');
        let count = 0, totalUsd = 0, longUsd = 0, shortUsd = 0, latestAt = null, earliestAt = null;
        for (const row of j.data) {
            for (const d of row.details || []) {
                const px = num(d.bkPx);
                const sz = num(d.sz);
                if (px === null || sz === null || px <= 0 || sz < 0) continue;
                const usd = px * sz;
                count += 1;
                totalUsd += usd;
                if (d.posSide === 'long') longUsd += usd;
                else if (d.posSide === 'short') shortUsd += usd;
                const ts = num(d.ts);
                if (ts !== null) {
                    latestAt = latestAt === null ? ts : Math.max(latestAt, ts);
                    earliestAt = earliestAt === null ? ts : Math.min(earliestAt, ts);
                }
            }
        }
        // OKX returns the most recent filled liquidations (up to the limit),
        // not a fixed window — the span is reported so the count is honest.
        return {
            value: { count, totalUsd, longUsd, shortUsd, latestAt, earliestAt, windowNote: 'most recent fills, up to 100' },
            source: 'okx',
        };
    }

    async _coinglassLiquidations(sym) {
        const j = await this._fetchJson(
            `https://open-api.coinglass.com/public/v2/liquidation?exchange=Binance&symbol=${sym}`,
            { headers: { coinglassSecret: this.coinglassApiKey } }
        );
        const row = j && Array.isArray(j.data) ? j.data[0] : j && j.data;
        const longUsd = num(row && (row.longLiquidationUsd ?? row.long_liquidation_usd)) || 0;
        const shortUsd = num(row && (row.shortLiquidationUsd ?? row.short_liquidation_usd)) || 0;
        if (row === null || row === undefined) throw new Error('Coinglass liquidations: unexpected response');
        return {
            value: { count: null, totalUsd: longUsd + shortUsd, longUsd, shortUsd, latestAt: null, earliestAt: null, windowNote: 'coinglass 24h aggregate' },
            source: 'coinglass',
        };
    }
}

module.exports = {
    DataFeedService,
    FEED_MAX_AGE_MS,
    FEED_REFRESH_MS,
    FEEDS,
    STABLECOIN_BLOCKLIST,
    SUPPORTED_SYMBOLS,
    COINGECKO_IDS,
    isStablecoin,
    normaliseSymbol,
    createCoinGeckoSpotProvider,
};

/**
 * Default spot provider: CoinGecko public simple-price, one combined call
 * for the whole symbol set, cached 60s. Returns { price, fetchedAt } per
 * symbol, or { price: null, fetchedAt: null } when the venue fails — the
 * caller treats that as unavailable, never as a price.
 */
function createCoinGeckoSpotProvider(options = {}) {
    const fetchImpl = options.fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
    const now = options.now || (() => Date.now());
    const timeoutMs = options.timeoutMs || 8000;
    const ids = [...new Set(Object.values(COINGECKO_IDS))].join(',');
    let cached = null; // { at, prices: { id: usd } }
    return async (symbol) => {
        const sym = normaliseSymbol(symbol);
        const coinId = sym === 'WETH' ? 'ethereum' : (COINGECKO_IDS[sym] || null);
        if (!coinId) return { price: null, fetchedAt: null };
        if (!cached || (now() - cached.at) > 60 * 1000) {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), timeoutMs);
            try {
                const res = await fetchImpl(
                    `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`,
                    { signal: ctrl.signal }
                );
                if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
                const data = await res.json();
                cached = { at: now(), prices: data };
            } catch (e) {
                return { price: null, fetchedAt: null, error: e.message };
            } finally {
                clearTimeout(t);
            }
        }
        const price = num(cached.prices?.[coinId]?.usd);
        if (price === null || price <= 0) return { price: null, fetchedAt: null };
        return { price, fetchedAt: cached.at, source: 'coingecko' };
    };
}
