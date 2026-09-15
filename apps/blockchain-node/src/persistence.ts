import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Block } from "./block.js";

// bigint amounts are serialized as `${n}n` strings so JSON round-trips exactly.
function replacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? `${value.toString()}n` : value;
}

function reviver(_key: string, value: unknown): unknown {
  if (typeof value === "string" && /^-?\d+n$/.test(value)) {
    return BigInt(value.slice(0, -1));
  }
  return value;
}

export interface ChainSnapshot {
  network: string;
  chain: Block[];
}

export function saveSnapshot(path: string, snapshot: ChainSnapshot): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // Write to a temp file and rename over the target so a crash or power loss mid-write
  // never leaves a truncated/corrupt snapshot on disk.
  const tmpPath = join(dir, `.${Date.now()}-${process.pid}.tmp`);
  writeFileSync(tmpPath, JSON.stringify(snapshot, replacer, 2), "utf-8");
  renameSync(tmpPath, path);
}

export function loadSnapshot(path: string): ChainSnapshot | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, "utf-8");
  return JSON.parse(raw, reviver) as ChainSnapshot;
}
