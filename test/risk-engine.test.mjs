import test from "node:test";
import assert from "node:assert/strict";
import { computeOhlcvMetrics, estimatePoolExecution, evaluateTokenRisk } from "../src/risk-engine.mjs";
import { isSanePool } from "../src/coingecko-client.mjs";

test("computeOhlcvMetrics computes exact drawdown and non-zero volatility", () => {
  const ohlcv = [
    { ts: 1, close: 1.0 },
    { ts: 2, close: 1.2 },
    { ts: 3, close: 0.9 }, // 25% drawdown from 1.2
    { ts: 4, close: 1.05 },
  ];
  const m = computeOhlcvMetrics(ohlcv);
  assert.equal(m.candles, 4);
  assert.equal(m.maxDrawdownPct, 25);
  assert.ok(m.annualizedVolPct > 0);
  assert.equal(m.periodReturnPct, 5);
});

test("estimatePoolExecution calculates constant-product AMM slippage accurately", () => {
  const exec = estimatePoolExecution({ poolAddress: "pool1", dex: "raydium", name: "TEST/SOL", reserveUsd: 200_000 }, 1000, 30);
  // Half reserve = 100,000; impact = 1000 / 101000 = 0.9901% + 0.30% fee = 1.290%
  assert.equal(exec.priceImpactPct, 0.99);
  assert.equal(exec.feePct, 0.3);
  assert.equal(exec.totalSlippagePct, 1.29);
});

test("evaluateTokenRisk blocks thin/concentrated long-tail token and approves deep liquid pool", () => {
  const risky = evaluateTokenRisk({
    token: { mint: "bad", symbol: "RUG", fdvUsd: 5_000_000, totalReserveUsd: 15_000, volume24hUsd: 600_000, top10HolderPct: 72 },
    topPools: [{ poolAddress: "p1", dex: "raydium", name: "RUG/SOL", reserveUsd: 15_000 }],
    ohlcv: [
      { ts: 1, close: 1.0 },
      { ts: 2, close: 1.5 },
      { ts: 3, close: 0.7 },
      { ts: 4, close: 1.3 },
    ],
    orderUsd: 2000,
    accountUsd: 5000,
    maxAccountRiskPct: 2,
  });
  assert.equal(risky.verdict, "BLOCKED_HIGH_RISK");
  assert.equal(risky.positionSizing.recommendedPositionUsd, 0);
  assert.ok(risky.flags.some((f) => f.code === "LOW_LIQUIDITY"));
  assert.ok(risky.flags.some((f) => f.code === "CONCENTRATED_HOLDERS"));

  const safe = evaluateTokenRisk({
    token: { mint: "good", symbol: "SOL", fdvUsd: 10_000_000, totalReserveUsd: 5_000_000, volume24hUsd: 2_000_000, top10HolderPct: 12 },
    topPools: [{ poolAddress: "p2", dex: "orca", name: "SOL/USDC", reserveUsd: 5_000_000 }],
    ohlcv: [
      { ts: 1, close: 100 },
      { ts: 2, close: 100.4 },
      { ts: 3, close: 100.1 },
      { ts: 4, close: 100.5 },
    ],
    orderUsd: 500,
    accountUsd: 5000,
    maxAccountRiskPct: 2,
  });
  assert.equal(safe.verdict, "SAFE_TO_EXECUTE");
  assert.ok(safe.positionSizing.recommendedPositionUsd >= 500);
});

test("evaluateTokenRisk normalizes FDV/Vol by totalReserveUsd and exempts wSOL infrastructure holders", () => {
  const sol = evaluateTokenRisk({
    token: {
      mint: "So11111111111111111111111111111111111111112",
      symbol: "SOL",
      fdvUsd: 900_000_000,
      totalReserveUsd: 180_000_000,
      volume24hUsd: 2_800_000_000,
      top10HolderPct: 60.1269,
    },
    topPools: [
      { poolAddress: "p1", dex: "orca", name: "SOL / USDC", reserveUsd: 16_100_000 },
      { poolAddress: "p2", dex: "raydium-clmm", name: "SOL / USDC", reserveUsd: 5_110_000 },
    ],
    ohlcv: [
      { ts: 1, close: 100 },
      { ts: 2, close: 101.2 },
      { ts: 3, close: 99.8 },
      { ts: 4, close: 100.9 },
    ],
    orderUsd: 1000,
    accountUsd: 5000,
    maxAccountRiskPct: 2,
  });

  assert.equal(sol.verdict, "SAFE_TO_EXECUTE");
  assert.equal(sol.riskScore, 0);
  assert.equal(sol.ratios.aggregateLiquidityUsd, 180_000_000);
  assert.ok(!sol.flags.some((f) => f.code === "WASH_VOLUME_ANOMALY"));
  assert.ok(!sol.flags.some((f) => f.code === "CONCENTRATED_HOLDERS"));
  assert.ok(sol.flags.some((f) => f.code === "INFRASTRUCTURE_HOLDERS" && f.detail.includes("60.1%")));
});

test("isSanePool rejects spoofed $535B pools and one-sided honeypots while keeping real pools", () => {
  assert.equal(
    isSanePool({ reserveUsd: 535_408_573_606, volume24hUsd: 43_000_000, txns24hBuys: 25, txns24hSells: 0 }),
    false
  );
  assert.equal(
    isSanePool({ reserveUsd: 80_000_000, volume24hUsd: 50_000, txns24hBuys: 10, txns24hSells: 8 }),
    false
  );
  assert.equal(
    isSanePool({ reserveUsd: 16_100_000, volume24hUsd: 45_000_000, txns24hBuys: 1200, txns24hSells: 1150 }),
    true
  );
});
