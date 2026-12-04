import test from "node:test";
import assert from "node:assert/strict";
import { computeOhlcvMetrics, estimatePoolExecution, evaluateTokenRisk } from "../src/risk-engine.mjs";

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
