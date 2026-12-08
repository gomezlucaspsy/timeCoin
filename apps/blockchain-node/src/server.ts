import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { Blockchain, blockReward } from "./blockchain.js";
import { saveSnapshot, loadSnapshot } from "./persistence.js";
import { getNetwork, getParams } from "./constants.js";
import { isValidAddress } from "./crypto.js";
import { RateLimiter } from "./rate-limit.js";
import type { Transaction } from "./transaction.js";

const PORT = Number(process.env.PORT ?? 3001);
const SNAPSHOT_PATH =
  process.env.TIMECOIN_DATA_PATH ?? fileURLToPath(new URL("../data/chain.json", import.meta.url));
const AUTOMINE_INTERVAL_MS = Number(process.env.TIMECOIN_AUTOMINE_MS ?? 0); // 0 = disabled
// Header holding the real client IP, set by a trusted reverse proxy (Fly sets "fly-client-ip").
// Leave unset when the node is reached directly, or anyone could spoof it to dodge rate limits.
const CLIENT_IP_HEADER = process.env.TIMECOIN_CLIENT_IP_HEADER?.toLowerCase();
// Per-IP limits (requests per minute, also the burst size). 0 disables a limit.
const txLimiter = new RateLimiter(Number(process.env.TIMECOIN_RATE_LIMIT_TX ?? 30), Number(process.env.TIMECOIN_RATE_LIMIT_TX ?? 30));
const mineLimiter = new RateLimiter(Number(process.env.TIMECOIN_RATE_LIMIT_MINE ?? 6), Number(process.env.TIMECOIN_RATE_LIMIT_MINE ?? 6));
setInterval(() => {
  txLimiter.sweep();
  mineLimiter.sweep();
}, 60_000).unref();

/** Only one PoW search at a time: concurrent searches on the same tip waste CPU and all but one go stale. */
let miningInFlight = false;

function clientKey(req: IncomingMessage): string {
  if (CLIENT_IP_HEADER) {
    const value = req.headers[CLIENT_IP_HEADER];
    const ip = (Array.isArray(value) ? value[0] : value)?.split(",")[0]?.trim();
    if (ip) return ip;
  }
  return req.socket.remoteAddress ?? "unknown";
}

const network = getNetwork();
const params = getParams(network);
const chain = new Blockchain(network);

const existing = loadSnapshot(SNAPSHOT_PATH);
if (existing && existing.network === network && existing.chain.length > 1) {
  chain.loadTrustedChain(existing.chain);
  console.log(`Loaded snapshot: height ${chain.height}, network ${network}`);
} else {
  console.log(`Starting fresh ${network} chain (genesis only)`);
}

function persist(): void {
  saveSnapshot(SNAPSHOT_PATH, { network, chain: chain.chain });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(json);
}

const MAX_REQUEST_BODY_BYTES = 1_000_000; // 1 MB — well above any legitimate tx/mine payload

class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_REQUEST_BODY_BYTES) {
      throw new PayloadTooLargeError("Request body too large");
    }
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf-8"));
}

function parseBigInt(value: unknown, field: string): bigint {
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  throw new Error(`Invalid amount for ${field}`);
}

function statusPayload() {
  return {
    network,
    height: chain.height,
    tipHash: chain.tip.hash,
    difficulty: chain.currentDifficulty(),
    nextBlockReward: blockReward(chain.height + 1, params).toString(),
    circulatingSupply: chain.circulatingSupply().toString(),
    maxSupply: (BigInt(params.maxSupplyCoins) * params.unitsPerCoin).toString(),
    unitsPerCoin: params.unitsPerCoin.toString(),
    halvingIntervalBlocks: params.halvingIntervalBlocks,
    targetBlockTimeSeconds: params.targetBlockTimeSeconds,
    mempoolSize: chain.mempool.length,
  };
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      send(res, 204, {});
      return;
    }

    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    const parts = url.pathname.split("/").filter(Boolean);

    if (req.method === "GET" && parts.length === 1 && parts[0] === "status") {
      send(res, 200, statusPayload());
      return;
    }

    if (req.method === "GET" && parts[0] === "balance" && parts.length === 2) {
      const address = parts[1];
      if (!isValidAddress(address)) return send(res, 400, { error: "Invalid address" });
      const pending = chain.getPendingBalance(address);
      send(res, 200, {
        address,
        balance: chain.getBalance(address).toString(),
        pending: pending.amount.toString(),
        pendingMaturesInBlocks: pending.maturesInBlocks,
      });
      return;
    }

    if (req.method === "GET" && parts[0] === "utxos" && parts.length === 2) {
      const address = parts[1];
      if (!isValidAddress(address)) return send(res, 400, { error: "Invalid address" });
      send(res, 200, { address, utxos: chain.getSpendableUtxos(address) });
      return;
    }

    if (req.method === "GET" && parts[0] === "chain") {
      const requestedLimit = Number(url.searchParams.get("limit") ?? 20);
      const limit = Number.isInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 200) : 20;
      const recent = chain.chain.slice(-limit).reverse();
      send(res, 200, { height: chain.height, blocks: recent });
      return;
    }

    if (req.method === "GET" && parts[0] === "mempool") {
      send(res, 200, { transactions: chain.mempool });
      return;
    }

    if (req.method === "POST" && parts[0] === "tx") {
      if (!txLimiter.take(clientKey(req))) return send(res, 429, { error: "Too many requests, slow down" });
      const body = (await readBody(req)) as Partial<Transaction>;
      if (
        typeof body.id !== "string" ||
        !Array.isArray(body.inputs) ||
        !Array.isArray(body.outputs) ||
        (body.timestamp !== undefined && !Number.isSafeInteger(body.timestamp))
      ) {
        return send(res, 400, { error: "Malformed transaction" });
      }
      const tx: Transaction = {
        id: body.id,
        inputs: body.inputs.map((i) => ({
          txId: String(i.txId),
          outputIndex: Number(i.outputIndex),
          publicKey: String(i.publicKey),
          signature: String(i.signature),
        })),
        outputs: body.outputs.map((o) => ({ address: String(o.address), amount: parseBigInt(o.amount, "amount") })),
        isCoinbase: false,
        timestamp: body.timestamp ?? Date.now(),
      };
      const result = chain.submitTransaction(tx);
      if (!result.accepted) return send(res, 400, { error: result.reason });
      // No persist() here: the snapshot only stores confirmed blocks, not the mempool,
      // so rewriting the whole chain file on every tx was pure disk I/O.
      send(res, 202, { accepted: true, txId: tx.id });
      return;
    }

    if (req.method === "POST" && parts[0] === "mine") {
      const body = (await readBody(req)) as { minerAddress?: string; maxAttempts?: number };
      if (!body.minerAddress || !isValidAddress(body.minerAddress)) {
        return send(res, 400, { error: "Valid minerAddress required" });
      }
      if (!mineLimiter.take(clientKey(req))) return send(res, 429, { error: "Too many requests, slow down" });
      if (miningInFlight) return send(res, 409, { error: "Another block is being mined, try again in a moment" });
      const requested = Number(body.maxAttempts ?? 5_000_000);
      const maxAttempts = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 20_000_000) : 5_000_000;
      miningInFlight = true;
      let block;
      try {
        block = await chain.mineNextBlockAsync(body.minerAddress, maxAttempts);
      } finally {
        miningInFlight = false;
      }
      if (!block) {
        return send(res, 408, { error: "No block found within maxAttempts, try again" });
      }
      persist();
      send(res, 200, { block });
      return;
    }

    send(res, 404, { error: "Not found" });
  } catch (err) {
    const status = err instanceof PayloadTooLargeError ? err.statusCode : 500;
    send(res, status, { error: err instanceof Error ? err.message : "Internal error" });
  }
});

server.listen(PORT, () => {
  console.log(`TimeCoin node (${network}) listening on http://localhost:${PORT}`);
  console.log(`Height ${chain.height}, difficulty ${chain.currentDifficulty()}`);
});

if (AUTOMINE_INTERVAL_MS > 0) {
  const automineAddress = process.env.TIMECOIN_AUTOMINE_ADDRESS;
  if (!automineAddress || !isValidAddress(automineAddress)) {
    console.warn("TIMECOIN_AUTOMINE_MS set but TIMECOIN_AUTOMINE_ADDRESS missing/invalid — automine disabled");
  } else {
    setInterval(() => {
      if (miningInFlight) return;
      miningInFlight = true;
      chain
        .mineNextBlockAsync(automineAddress, 2_000_000)
        .then((block) => {
          if (block) {
            persist();
            console.log(`Automined block ${block.header.height} (${chain.mempool.length} pending tx)`);
          }
        })
        .catch((err) => console.error("Automine error:", err))
        .finally(() => {
          miningInFlight = false;
        });
    }, AUTOMINE_INTERVAL_MS);
  }
}
