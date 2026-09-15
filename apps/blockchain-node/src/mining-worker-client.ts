import { Worker } from "node:worker_threads";
import type { BlockHeader, MineResult } from "./block.js";
import type { Transaction } from "./transaction.js";

const WORKER_URL = new URL("./mine-worker.js", import.meta.url);

// In dev this file runs as raw TypeScript via `tsx`, whose loader isn't inherited by worker
// threads by default — pass it explicitly so the worker can resolve mine-worker.ts the same
// way. In production this file is compiled to plain .js, so no loader is needed or available.
const isTsSource = import.meta.url.endsWith(".ts");

/** Runs the nonce-search loop in a worker thread so it never blocks the caller's event loop. */
export function mineBlockOffThread(
  template: Omit<BlockHeader, "nonce">,
  transactions: Transaction[],
  target: bigint,
  maxAttempts?: number,
): Promise<MineResult | null> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_URL, {
      workerData: { template, transactions, target, maxAttempts },
      execArgv: isTsSource ? [...process.execArgv, "--import", "tsx/esm"] : process.execArgv,
    });
    worker.once("message", (result: MineResult | null) => {
      worker.terminate();
      resolve(result);
    });
    worker.once("error", (err) => {
      worker.terminate();
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
}
