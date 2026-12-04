import "dotenv/config";

const PRO_BASE = "https://pro-api.coingecko.com/api/v3";
const DEMO_BASE = "https://api.coingecko.com/api/v3";
const PUBLIC_GT_BASE = "https://api.geckoterminal.com/api/v2";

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
  throw new Error(`CoinGecko API ${res.status} on ${onchainPath}: ${body.slice(0, 180)}`);
}

export function getApiMode() {
  return getAuthConfig().mode;
}

export async function getSolanaScannerPools({ minReserveUsd = 25000, limit = 16 } = {}) {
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
  const pools = raw.slice(0, limit).map((p) => {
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

  return { source: result.source, pools };
}

export async function getSolanaTokenFullData(mint) {
  const cleanMint = mint.trim();
  const [tokenRes, infoRes, poolsRes] = await Promise.all([
    cgFetch(`/networks/solana/tokens/${cleanMint}`),
    cgFetch(`/networks/solana/tokens/${cleanMint}/info`).catch(() => ({ source: "unavailable", data: null })),
    cgFetch(`/networks/solana/tokens/${cleanMint}/pools?page=1`),
  ]);

  const tokenAttr = tokenRes.data?.data?.attributes || {};
  const infoAttr = infoRes.data?.data?.attributes || {};
  const rawPools = Array.isArray(poolsRes.data?.data) ? poolsRes.data.data : [];

  const allPools = rawPools.map((p) => {
    const a = p.attributes || {};
    const baseId = (p.relationships?.base_token?.data?.id || "").replace(/^solana_/, "");
    const quoteId = (p.relationships?.quote_token?.data?.id || "").replace(/^solana_/, "");
    const isBase = baseId.toLowerCase() === cleanMint.toLowerCase();
    const tokenPriceInPool = isBase
      ? Number(a.base_token_price_usd || 0)
      : Number(a.quote_token_price_usd || 0);
    return {
      poolAddress: a.address,
      name: a.name,
      dex: p.relationships?.dex?.data?.id || "solana-dex",
      isBase,
      priceUsd: tokenPriceInPool,
      reserveUsd: Number(a.reserve_in_usd || 0),
      volume24hUsd: Number(a.volume_usd?.h24 || 0),
      priceChange24hPct: Number(a.price_change_percentage?.h24 || 0),
      txns24hBuys: Number(a.transactions?.h24?.buys || 0),
      txns24hSells: Number(a.transactions?.h24?.sells || 0),
      poolCreatedAt: a.pool_created_at || null,
    };
  });

  // Filter out obvious fake/spoofed reserve pools (e.g. >$50M reserve with <$5k 24h volume) and sort by real 24h volume
  const sanePools = allPools.filter((p) => !(p.reserveUsd > 50_000_000 && p.volume24hUsd < 50_000));
  const poolList = (sanePools.length > 0 ? sanePools : allPools).sort((a, b) => b.volume24hUsd - a.volume24hUsd);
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

  return {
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
}
