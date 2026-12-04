import "dotenv/config";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getApiMode, getSolanaScannerPools, getSolanaTokenFullData } from "./coingecko-client.mjs";
import { evaluateTokenRisk } from "./risk-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");
const PORT = Number(process.env.PORT || 3080);
const SOLANA_RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

// Lightweight 30s TTL cache for Solana RPC wallet lookups & Jupiter quotes
const AUX_CACHE_TTL_MS = 30_000;
const auxCache = new Map();
function getAuxCache(key) {
  const hit = auxCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    auxCache.delete(key);
    return null;
  }
  return hit.value;
}
function setAuxCache(key, value) {
  if (auxCache.size > 150) {
    const oldest = auxCache.keys().next().value;
    if (oldest) auxCache.delete(oldest);
  }
  auxCache.set(key, { value, expiresAt: Date.now() + AUX_CACHE_TTL_MS });
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
  });
  res.end(JSON.stringify(payload));
}

async function fetchSolanaWalletBalances(address) {
  const cacheKey = `wallet:${address}`;
  const cached = getAuxCache(cacheKey);
  if (cached) return cached;

  const rpcCall = async (method, params) => {
    const r = await fetch(SOLANA_RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(10000),
    });
    const j = await r.json();
    if (j.error) throw new Error(j.error.message || "RPC error");
    return j.result;
  };

  const [solRes, usdcRes] = await Promise.all([
    rpcCall("getBalance", [address]),
    rpcCall("getTokenAccountsByOwner", [address, { mint: USDC_MINT }, { encoding: "jsonParsed" }]).catch(() => ({ value: [] })),
  ]);

  const sol = Number(((solRes?.value || 0) / 1e9).toFixed(5));
  let usdc = 0;
  for (const acc of usdcRes?.value || []) {
    usdc += Number(acc.account?.data?.parsed?.info?.tokenAmount?.uiAmount || 0);
  }
  const payload = { address, sol, usdc: Number(usdc.toFixed(2)), rpc: SOLANA_RPC };
  setAuxCache(cacheKey, payload);
  return payload;
}

async function fetchJupiterQuote(outputMint, usdcAmount) {
  if (!outputMint || outputMint === USDC_MINT || usdcAmount <= 0) return null;
  const cacheKey = `jup:${outputMint}:${Math.round(usdcAmount)}`;
  const cached = getAuxCache(cacheKey);
  if (cached) return cached;

  const atomicUsdc = Math.round(usdcAmount * 1e6);
  const url = `https://lite-api.jup.ag/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${encodeURIComponent(outputMint)}&amount=${atomicUsdc}&slippageBps=100`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const q = await r.json();
    const payload = {
      inputMint: USDC_MINT,
      outputMint,
      inAmountUsdc: usdcAmount,
      outAmountAtomic: q.outAmount,
      priceImpactPct: Number((Number(q.priceImpactPct || 0) * 100).toFixed(3)),
      routeHops: Array.isArray(q.routePlan) ? q.routePlan.map((p) => p.swapInfo?.label || "AMM") : [],
    };
    setAuxCache(cacheKey, payload);
    return payload;
  } catch {
    return null;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://localhost:${PORT}`);

    if (u.pathname === "/api/health") {
      return sendJson(res, 200, { ok: true, apiMode: getApiMode(), timestamp: new Date().toISOString() });
    }

    if (u.pathname === "/api/scanner") {
      const minReserve = Number(u.searchParams.get("minReserve") || 25000);
      const data = await getSolanaScannerPools({ minReserveUsd: minReserve, limit: 16 });
      return sendJson(res, 200, data);
    }

    if (u.pathname === "/api/analyze") {
      const mint = (u.searchParams.get("mint") || "").trim();
      if (!mint || mint.length < 32) {
        return sendJson(res, 400, { error: "Valid Solana token mint address required" });
      }
      const orderUsd = Math.max(10, Number(u.searchParams.get("orderUsd") || 1000));
      const accountUsd = Math.max(50, Number(u.searchParams.get("accountUsd") || 5000));
      const maxAccountRiskPct = Math.min(10, Math.max(0.25, Number(u.searchParams.get("riskPct") || 2)));

      const [full, jupQuote] = await Promise.all([
        getSolanaTokenFullData(mint),
        fetchJupiterQuote(mint, orderUsd),
      ]);

      const risk = evaluateTokenRisk({
        token: full.token,
        topPools: full.topPools,
        ohlcv: full.ohlcv,
        recentTrades: full.recentTrades,
        orderUsd,
        accountUsd,
        maxAccountRiskPct,
      });

      return sendJson(res, 200, {
        apiSource: full.source,
        timestamp: new Date().toISOString(),
        token: full.token,
        primaryPool: full.primaryPool,
        ohlcv: full.ohlcv,
        recentTrades: full.recentTrades.slice(0, 12),
        jupiterQuote: jupQuote,
        risk,
      });
    }

    if (u.pathname === "/api/wallet") {
      const address = (u.searchParams.get("address") || "").trim();
      if (!address || address.length < 32) {
        return sendJson(res, 400, { error: "Valid Solana address required" });
      }
      const balances = await fetchSolanaWalletBalances(address);
      return sendJson(res, 200, balances);
    }

    // Serve static frontend from public/
    const relPath = u.pathname === "/" ? "index.html" : u.pathname.replace(/^\/+/, "");
    const safePath = path.normalize(path.join(PUBLIC_DIR, relPath));
    if (!safePath.startsWith(PUBLIC_DIR) || !fs.existsSync(safePath)) {
      res.writeHead(404);
      return res.end("Not found");
    }
    const ext = path.extname(safePath);
    const mime =
      ext === ".html" ? "text/html; charset=utf-8" :
      ext === ".js" ? "application/javascript; charset=utf-8" :
      ext === ".css" ? "text/css; charset=utf-8" :
      ext === ".json" ? "application/json; charset=utf-8" : "application/octet-stream";
    res.writeHead(200, { "content-type": mime });
    fs.createReadStream(safePath).pipe(res);
  } catch (err) {
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    sendJson(res, status, { error: err.message || "Internal server error" });
  }
});

server.listen(PORT, () => {
  console.log(`🛡️ SolRisk Terminal running on http://localhost:${PORT} (API mode: ${getApiMode()})`);
});
