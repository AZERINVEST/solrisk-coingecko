/**
 * SolRisk Terminal — Transparent Quantitative Risk & Execution Math Engine
 * Designed specifically for Solana long-tail pools powered by CoinGecko Onchain API.
 */

// Canonical Solana base/infrastructure mints where top-10 holders are DEX vaults,
// staking pools, bridges, or custodians rather than retail whale wallets.
const KNOWN_INFRASTRUCTURE_MINTS = new Set([
  "So11111111111111111111111111111111111111112", // wSOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij", // cbBTC
  "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKrvP3HXbXK4", // JUP
  "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", // mSOL
  "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", // jitoSOL
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", // WETH
]);

export function computeOhlcvMetrics(ohlcv) {
  if (!Array.isArray(ohlcv) || ohlcv.length < 3) {
    return {
      candles: ohlcv?.length || 0,
      hourlyVolPct: 0,
      annualizedVolPct: 0,
      maxDrawdownPct: 0,
      periodReturnPct: 0,
    };
  }

  const closes = ohlcv.map((c) => c.close).filter((v) => Number.isFinite(v) && v > 0);
  if (closes.length < 3) {
    return { candles: closes.length, hourlyVolPct: 0, annualizedVolPct: 0, maxDrawdownPct: 0, periodReturnPct: 0 };
  }

  // Log returns for realized volatility
  const logReturns = [];
  for (let i = 1; i < closes.length; i++) {
    logReturns.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = logReturns.reduce((s, r) => s + r, 0) / logReturns.length;
  const variance =
    logReturns.reduce((s, r) => s + (r - mean) ** 2, 0) / Math.max(1, logReturns.length - 1);
  const stdHourly = Math.sqrt(variance);
  const hourlyVolPct = stdHourly * 100;
  const annualizedVolPct = stdHourly * Math.sqrt(24 * 365) * 100;

  // Max Drawdown over observed OHLCV window
  let peak = closes[0];
  let maxDd = 0;
  for (const c of closes) {
    if (c > peak) peak = c;
    const dd = peak > 0 ? ((peak - c) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
  }

  const periodReturnPct = ((closes[closes.length - 1] - closes[0]) / closes[0]) * 100;

  return {
    candles: closes.length,
    hourlyVolPct: Number(hourlyVolPct.toFixed(2)),
    annualizedVolPct: Number(annualizedVolPct.toFixed(1)),
    maxDrawdownPct: Number(maxDd.toFixed(2)),
    periodReturnPct: Number(periodReturnPct.toFixed(2)),
  };
}

/**
 * Constant-product AMM price impact estimator (x*y=k approximation):
 * Reserve on one side R = reserveUsd / 2.
 * Impact = orderUsd / (R + orderUsd) + assumed poolFee (0.30% default).
 * Note: CLMM pools (Orca/Meteora/Raydium CLMM) can charge 0.01%-0.05%; cross-check with Jupiter Quote.
 */
export function estimatePoolExecution(pool, orderUsd, feeBps = 30) {
  const reserveUsd = Math.max(0, Number(pool.reserveUsd || 0));
  const halfReserve = reserveUsd / 2;
  if (halfReserve <= 0 || orderUsd <= 0) {
    return {
      poolAddress: pool.poolAddress,
      dex: pool.dex,
      name: pool.name,
      reserveUsd,
      priceImpactPct: 100,
      feePct: feeBps / 100,
      totalSlippagePct: 100,
      estimatedLossUsd: orderUsd,
    };
  }
  const impactPct = (orderUsd / (halfReserve + orderUsd)) * 100;
  const feePct = feeBps / 100;
  const totalSlippagePct = impactPct + feePct;
  const estimatedLossUsd = (orderUsd * totalSlippagePct) / 100;

  return {
    poolAddress: pool.poolAddress,
    dex: pool.dex,
    name: pool.name,
    isDirectRoute: pool.isDirectRoute !== false,
    reserveUsd: Number(reserveUsd.toFixed(2)),
    priceImpactPct: Number(impactPct.toFixed(3)),
    feePct: Number(feePct.toFixed(2)),
    totalSlippagePct: Number(totalSlippagePct.toFixed(3)),
    estimatedLossUsd: Number(estimatedLossUsd.toFixed(2)),
  };
}

export function evaluateTokenRisk({
  token,
  topPools = [],
  ohlcv = [],
  recentTrades = [],
  orderUsd = 1000,
  accountUsd = 5000,
  maxAccountRiskPct = 2,
}) {
  const ohlcvMetrics = computeOhlcvMetrics(ohlcv);
  const poolExecutions = topPools
    .map((p) => estimatePoolExecution(p, orderUsd))
    .sort((a, b) => {
      if (a.isDirectRoute !== b.isDirectRoute) return a.isDirectRoute ? -1 : 1;
      return a.totalSlippagePct - b.totalSlippagePct;
    });

  const bestPool = poolExecutions[0] || null;
  const bestReserveUsd = bestPool?.reserveUsd ?? token.totalReserveUsd ?? 0;

  // Use aggregate token liquidity across pools when normalizing token-wide FDV and 24h volume
  const sumPoolsReserveUsd = topPools.reduce((sum, p) => sum + Math.max(0, Number(p.reserveUsd || 0)), 0);
  const aggregateLiquidityUsd = Math.max(Number(token.totalReserveUsd || 0), sumPoolsReserveUsd, bestReserveUsd);

  const fdvToLiq = aggregateLiquidityUsd > 0 && token.fdvUsd > 0 ? token.fdvUsd / aggregateLiquidityUsd : null;
  const volToLiq = aggregateLiquidityUsd > 0 && token.volume24hUsd > 0 ? token.volume24hUsd / aggregateLiquidityUsd : null;

  const buys = recentTrades.filter((t) => t.kind === "buy").length;
  const sells = recentTrades.filter((t) => t.kind === "sell").length;
  const buyRatioPct = buys + sells > 0 ? Number(((buys / (buys + sells)) * 100).toFixed(1)) : 50;

  const isInfraMint = KNOWN_INFRASTRUCTURE_MINTS.has(token.mint);

  // Transparent weighted penalty model (0 = safest, 100 = extreme risk)
  const flags = [];
  let score = 0;

  if (bestReserveUsd < 50_000) {
    score += 35;
    flags.push({ code: "LOW_LIQUIDITY", severity: "HIGH", detail: `Best pool liquidity $${bestReserveUsd.toLocaleString()} < $50k` });
  } else if (bestReserveUsd < 250_000) {
    score += 18;
    flags.push({ code: "MODERATE_LIQUIDITY", severity: "MEDIUM", detail: `Best pool liquidity $${bestReserveUsd.toLocaleString()} < $250k` });
  }

  if (bestPool && bestPool.totalSlippagePct >= 3.0) {
    score += 25;
    flags.push({ code: "HIGH_SLIPPAGE_IMPACT", severity: "HIGH", detail: `$${orderUsd} order incurs ${bestPool.totalSlippagePct}% est. slippage (x·y=k)` });
  } else if (bestPool && bestPool.totalSlippagePct >= 1.0) {
    score += 10;
    flags.push({ code: "ELEVATED_SLIPPAGE", severity: "MEDIUM", detail: `$${orderUsd} order incurs ${bestPool.totalSlippagePct}% est. slippage (x·y=k)` });
  }

  if (fdvToLiq !== null && fdvToLiq > 25) {
    score += 15;
    flags.push({ code: "HIGH_FDV_TO_LIQ", severity: "HIGH", detail: `FDV/Total Liquidity ratio ${fdvToLiq.toFixed(1)}x (>25x thin float risk)` });
  } else if (fdvToLiq !== null && fdvToLiq > 10) {
    score += 7;
    flags.push({ code: "ELEVATED_FDV_TO_LIQ", severity: "MEDIUM", detail: `FDV/Total Liquidity ratio ${fdvToLiq.toFixed(1)}x` });
  }

  if (ohlcvMetrics.annualizedVolPct > 250) {
    score += 20;
    flags.push({ code: "EXTREME_VOLATILITY", severity: "HIGH", detail: `48h realized volatility ${ohlcvMetrics.annualizedVolPct}% annualized` });
  } else if (ohlcvMetrics.annualizedVolPct > 150) {
    score += 10;
    flags.push({ code: "HIGH_VOLATILITY", severity: "MEDIUM", detail: `48h realized volatility ${ohlcvMetrics.annualizedVolPct}% annualized` });
  }

  if (token.top10HolderPct !== null && Number.isFinite(Number(token.top10HolderPct))) {
    const pct = Number(token.top10HolderPct);
    const pctLabel = `${pct.toFixed(1)}%`;
    if (isInfraMint && pct >= 30) {
      flags.push({
        code: "INFRASTRUCTURE_HOLDERS",
        severity: "INFO",
        detail: `Top 10 holders own ${pctLabel} (includes DEX pools, staking & custodians — no penalty)`,
      });
    } else if (pct >= 50) {
      score += 20;
      flags.push({ code: "CONCENTRATED_HOLDERS", severity: "HIGH", detail: `Top 10 holders own ${pctLabel} of supply` });
    } else if (pct >= 30) {
      score += 8;
      flags.push({ code: "MODERATE_CONCENTRATION", severity: "MEDIUM", detail: `Top 10 holders own ${pctLabel} of supply` });
    }
  }

  if (volToLiq !== null && volToLiq > 25) {
    score += 10;
    flags.push({ code: "WASH_VOLUME_ANOMALY", severity: "MEDIUM", detail: `24h Vol/Total Liq ratio ${volToLiq.toFixed(1)}x (possible wash/bot churn)` });
  }

  score = Math.min(100, Math.round(score));

  let verdict = "SAFE_TO_EXECUTE";
  if (score >= 70) verdict = "BLOCKED_HIGH_RISK";
  else if (score >= 40) verdict = "CAUTION_REDUCE_SIZE";

  // Volatility-adjusted position sizer (Fixed-Risk Guardrail)
  const dailyVolPct = Math.max(2, ohlcvMetrics.hourlyVolPct * Math.sqrt(24));
  const impliedStopPct = Math.min(35, Math.max(5, dailyVolPct * 2));
  const maxRiskUsd = (accountUsd * maxAccountRiskPct) / 100;
  const volSizedPositionUsd = (maxRiskUsd / (impliedStopPct / 100));
  // Liquidity cap: never exceed 2% of half-pool reserve (keeps price impact < ~2%)
  const liquidityCapUsd = bestReserveUsd * 0.01;
  const rawRecommendedUsd = Math.min(volSizedPositionUsd, liquidityCapUsd, accountUsd * 0.25);
  const recommendedPositionUsd = verdict === "BLOCKED_HIGH_RISK"
    ? 0
    : Number(Math.max(0, rawRecommendedUsd).toFixed(2));

  return {
    riskScore: score,
    verdict,
    flags,
    ratios: {
      bestPoolReserveUsd: Number(bestReserveUsd.toFixed(2)),
      aggregateLiquidityUsd: Number(aggregateLiquidityUsd.toFixed(2)),
      fdvToLiquidity: fdvToLiq !== null ? Number(fdvToLiq.toFixed(2)) : null,
      volume24hToLiquidity: volToLiq !== null ? Number(volToLiq.toFixed(2)) : null,
      recentBuyRatioPct: buyRatioPct,
    },
    ohlcvMetrics,
    poolExecutions,
    bestPool,
    positionSizing: {
      accountUsd,
      maxAccountRiskPct,
      maxRiskUsd: Number(maxRiskUsd.toFixed(2)),
      impliedStopLossPct: Number(impliedStopPct.toFixed(2)),
      volSizedPositionUsd: Number(volSizedPositionUsd.toFixed(2)),
      liquidityCapUsd: Number(liquidityCapUsd.toFixed(2)),
      recommendedPositionUsd,
      requestedOrderUsd: orderUsd,
      orderExceedsSafeCap: orderUsd > recommendedPositionUsd,
    },
  };
}
