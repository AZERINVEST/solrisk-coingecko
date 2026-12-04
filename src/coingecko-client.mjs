import "dotenv/config";

const PRO_BASE = "https://pro-api.coingecko.com/api/v3";
const DEMO_BASE = "https://api.coingecko.com/api/v3";
const PUBLIC_GT_BASE = "https://api.geckoterminal.com/api/v2";

// Lightweight in-memory TTL cache to avoid rate limits and speed up repeat queries
const CACHE_TTL_MS = 45_000;
const responseCache = new Map();

function getCached(key) {
  const hit = responseCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    responseCache.delete(key);
    return null;
  }
  return hit.value;
}

function setCached(key, value, ttlMs = CACHE_TTL_MS) {
  if (responseCache.size > 150) {
    const oldestKey = responseCache.keys().next().value;
    if (oldestKey) responseCache.delete(oldestKey);
  }
  responseCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

/**
 * Filter out spoofed / anomalous DEX pools before displaying or scoring:
 * - No real Solana DEX pool holds >$500M in single-pool reserve (catches $535B spoofed pools)
 * - Huge reserve (>$50M) with tiny relative 24h turnover (<0.2% of reserve)
 * - Large pool (>$10M) with one-sided 24h txns (e.g. 25 buys / 0 sells honeypot/spoof)
 */
export function isSanePool(pool) {
  const reserveUsd = Number(pool?.reserveUsd || 0);
  const volume24hUsd = Number(pool?.volume24hUsd || 0);
  const buys = Number(pool?.txns24hBuys || 0);
  const sells = Number(pool?.txns24hSells || 0);

  if (!Number.isFinite(reserveUsd) || reserveUsd <= 0) return false;
  if (reserveUsd > 500_000_000) return false;
  if (reserveUsd > 50_000_000 && volume24hUsd / reserveUsd < 0.002) return false;
  if (reserveUsd > 10_000_000 && buys + sells >= 5 && (buys === 0 || sells === 0)) return false;
  return true;
}

function getAuthConfig() {
  const key = (process.env.COINGECKO_API_KEY || "").trim();
  const isPlaceholder = !key || key.startsWith("your_");
  const plan = (process.env.COINGECKO_PLAN || "pro").trim().toLowerCase();
  if (isPlaceholder) {
    return { mode: "public-fallback", base: PUBLIC_GT_BASE, headers: { accept: "application/json" } };
  }
  if (plan === "demo") {
    return {
      mode: "coingecko-demo",
      base: `${DEMO_BASE}/onchain`,
      headers: { accept: "application/json", "x-cg-demo-api-key": key },
    };
  }
  return {
    mode: "coingecko-analyst-pro",
    base: `${PRO_BASE}/onchain`,
    headers: { accept: "application/json", "x-cg-pro-api-key": key },
  };
}

async function cgFetch(onchainPath, gtFallbackPath = onchainPath) {
  const cfg = getAuthConfig();
  const url = `${cfg.base}${onchainPath}`;
  const res = await fetch(url, { headers: cfg.headers, signal: AbortSignal.timeout(12000) });
  if (res.ok) {
    return { source: cfg.mode, data: await res.json() };
  }
  // If Pro key is not yet pasted or endpoint returns 401/403, gracefully fall back to public GeckoTerminal v2
  if (cfg.mode !== "public-fallback" && (res.status === 401 || res.status === 403)) {
    const fb = await fetch(`${PUBLIC_GT_BASE}${gtFallbackPath}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(12000),
    });
    if (fb.ok) return { source: "public-fallback", data: await fb.json() };
  }
  const body = await res.text().catch(() => "");
  const err = new Error(`CoinGecko API ${res.status} on ${onchainPath}: ${body.slice(0, 180)}`);
  err.status = res.status;
  throw err;
}

export function getApiMode() {
  return getAuthConfig().mode;
}

export async function getSolanaScannerPools({ minReserveUsd = 25000, limit = 16 } = {}) {
  const cacheKey = `scanner:${minReserveUsd}:${limit}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const cfg = getAuthConfig();
  let result;
  if (cfg.mode === "coingecko-analyst-pro") {
    // Exclusive Analyst/Pro endpoint: Onchain Megafilter on Solana!
    const qs = `?networks=solana&sort=h24_volume_usd_desc&reserve_in_usd_min=${minReserveUsd}&page=1`;
    result = await cgFetch(`/pools/megafilter${qs}`, `/networks/solana/trending_pools?page=1`);
  } else {
    result = await cgFetch(`/networks/solana/trending_pools?page=1`, `/networks/solana/trending_pools?page=1`);
  }

  const raw = Array.isArray(result.data?.data) ? result.data.data : [];
  const mapped = raw.map((p) => {
    const a = p.attributes || {};
    const baseTokenId = p.relationships?.base_token?.data?.id || "";
    const mint = baseTokenId.replace(/^solana_/, "");
    return {
      poolAddress: a.address,
      name: a.name,
      dex: p.relationships?.dex?.data?.id || "solana-dex",
      mint,
      priceUsd: Number(a.base_token_price_usd || 0),
      reserveUsd: Number(a.reserve_in_usd || 0),
      fdvUsd: Number(a.fdv_usd || 0),
      volume24hUsd: Number(a.volume_usd?.h24 || 0),
      priceChange24hPct: Number(a.price_change_percentage?.h24 || 0),
      txns24hBuys: Number(a.transactions?.h24?.buys || 0),
      txns24hSells: Number(a.transactions?.h24?.sells || 0),
      poolCreatedAt: a.pool_created_at || null,
    };
  });

  const pools = mapped.filter(isSanePool).slice(0, limit);
  const payload = { source: result.source, pools };
  setCached(cacheKey, payload);
  return payload;
}

export async function getSolanaTokenFullData(mint) {
  const cleanMint = mint.trim();
  const cacheKey = `token:${cleanMint}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const [tokenRes, infoRes, poolsRes] = await Promise.all([
    cgFetch(`/networks/solana/tokens/${cleanMint}`),
    cgFetch(`/networks/solana/tokens/${cleanMint}/info`).catch(() => ({ source: "unavailable", data: null })),
    cgFetch(`/networks/solana/tokens/${cleanMint}/pools?page=1`).catch((err) => {
      if (err.status === 404) return { source: "unavailable", data: { data: [] } };
      throw err;
    }),
  ]);

  const tokenAttr = tokenRes.data?.data?.attributes || {};
  const infoAttr = infoRes.data?.data?.attributes || {};
  const rawPools = Array.isArray(poolsRes.data?.data) ? poolsRes.data.data : [];

  const DIRECT_QUOTE_MINTS = new Set([
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
    "So11111111111111111111111111111111111111112",  // wSOL
  ]);

  const allPools = rawPools.map((p) => {
    const a = p.attributes || {};
    const baseId = (p.relationships?.base_token?.data?.id || "").replace(/^solana_/, "");
    const quoteId = (p.relationships?.quote_token?.data?.id || "").replace(/^solana_/, "");
    const isBase = baseId.toLowerCase() === cleanMint.toLowerCase();
    const counterpartyMint = isBase ? quoteId : baseId;
    const isDirectRoute = DIRECT_QUOTE_MINTS.has(counterpartyMint) && counterpartyMint.toLowerCase() !== cleanMint.toLowerCase();
    const tokenPriceInPool = isBase
      ? Number(a.base_token_price_usd || 0)
      : Number(a.quote_token_price_usd || 0);
    return {
      poolAddress: a.address,
      name: a.name,
      dex: p.relationships?.dex?.data?.id || "solana-dex",
      isBase,
      isDirectRoute,
      priceUsd: tokenPriceInPool,
      reserveUsd: Number(a.reserve_in_usd || 0),
      volume24hUsd: Number(a.volume_usd?.h24 || 0),
      priceChange24hPct: Number(a.price_change_percentage?.h24 || 0),
      txns24hBuys: Number(a.transactions?.h24?.buys || 0),
      txns24hSells: Number(a.transactions?.h24?.sells || 0),
      poolCreatedAt: a.pool_created_at || null,
    };
  });

  // Apply unified spoof/anomaly filter, prioritize direct USDC/USDT/SOL pairs, then rank by real 24h volume
  const sanePools = allPools.filter(isSanePool);
  const poolList = (sanePools.length > 0 ? sanePools : allPools).sort((a, b) => {
    if (a.isDirectRoute !== b.isDirectRoute) return a.isDirectRoute ? -1 : 1;
    return b.volume24hUsd - a.volume24hUsd;
  });
  const topPools = poolList.slice(0, 6);

  const primaryPool = topPools[0] || null;
  let ohlcv = [];
  let recentTrades = [];

  if (primaryPool?.poolAddress) {
    const tokenSide = primaryPool.isBase ? "base" : "quote";
    const [ohlcvRes, tradesRes] = await Promise.all([
      cgFetch(`/networks/solana/pools/${primaryPool.poolAddress}/ohlcv/hour?aggregate=1&limit=48&token=${tokenSide}`).catch(() => null),
      cgFetch(`/networks/solana/pools/${primaryPool.poolAddress}/trades?trade_volume_in_usd_greater_than=100`).catch(() => null),
    ]);

    const list = ohlcvRes?.data?.data?.attributes?.ohlcv_list || [];
    ohlcv = list
      .map(([ts, o, h, l, c, v]) => ({
        ts: Number(ts),
        open: Number(o),
        high: Number(h),
        low: Number(l),
        close: Number(c),
        volume: Number(v),
      }))
      .sort((a, b) => a.ts - b.ts);

    const tradesRaw = Array.isArray(tradesRes?.data?.data) ? tradesRes.data.data : [];
    recentTrades = tradesRaw.slice(0, 20).map((t) => {
      const a = t.attributes || {};
      return {
        kind: a.kind,
        volumeUsd: Number(a.volume_in_usd || 0),
        timestamp: a.block_timestamp,
        txHash: a.tx_hash,
      };
    });
  }

  const payload = {
    source: tokenRes.source,
    token: {
      mint: cleanMint,
      name: tokenAttr.name || infoAttr.name || cleanMint.slice(0, 8),
      symbol: tokenAttr.symbol || infoAttr.symbol || "TOKEN",
      priceUsd: Number(tokenAttr.price_usd || primaryPool?.priceUsd || 0),
      fdvUsd: Number(tokenAttr.fdv_usd || 0),
      totalReserveUsd: Number(tokenAttr.total_reserve_in_usd || 0),
      volume24hUsd: Number(tokenAttr.volume_usd?.h24 || primaryPool?.volume24hUsd || 0),
      gtScore: infoAttr.gt_score != null ? Number(infoAttr.gt_score) : null,
      holdersCount: infoAttr.holders?.count != null ? Number(infoAttr.holders.count) : null,
      top10HolderPct: infoAttr.holders?.distribution_percentage?.top_10 != null
        ? Number(infoAttr.holders.distribution_percentage.top_10)
        : null,
      imageUrl: infoAttr.image_url || tokenAttr.image_url || null,
    },
    primaryPool,
    topPools,
    ohlcv,
    recentTrades,
  };

  setCached(cacheKey, payload);
  return payload;
}
