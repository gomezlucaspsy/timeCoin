import { parentPort, workerData } from "node:worker_threads";
import { mineBlock, type BlockHeader, type MineResult } from "./block.js";
import type { Transaction } from "./transaction.js";

interface MineWorkerData {
  template: Omit<BlockHeader, "nonce">;
  transactions: Transaction[];
  target: bigint;
  maxAttempts?: number;
}

if (!parentPort) {
  throw new Error("mine-worker.ts must be run inside a worker thread");
}

const { template, transactions, target, maxAttempts } = workerData as MineWorkerData;
const result: MineResult | null = mineBlock(template, transactions, target, { maxAttempts });
parentPort.postMessage(result);
