import { getParams, ProtocolParams, Network, getNetwork } from "./constants.js";
import { targetFromDifficulty, retargetDifficulty, hashMeetsTarget } from "./difficulty.js";
import { buildBlockTemplate, mineBlock, isBlockHashValid, hashHeader, Block, BlockHeader } from "./block.js";
import { mineBlockOffThread } from "./mining-worker-client.js";
import {
  Transaction,
  TxOutput,
  buildCoinbaseTx,
  computeTxId,
  verifyTransactionSignatures,
} from "./transaction.js";
import { merkleRoot } from "./merkle.js";

export interface UtxoKey {
  txId: string;
  outputIndex: number;
}

export interface UtxoEntry extends TxOutput {
  blockHeight: number;
  isCoinbase: boolean;
}

function utxoKey(txId: string, outputIndex: number): string {
  return `${txId}:${outputIndex}`;
}

/**
 * Mempool policy limits — not consensus rules. They only bound how much work a single
 * unauthenticated POST /tx can cost the node; blocks are never rejected for exceeding them.
 */
export const MEMPOOL_POLICY = {
  maxTransactions: 5_000,
  maxInputsPerTx: 500,
  maxOutputsPerTx: 500,
} as const;

interface UtxoLookup {
  get(key: string): UtxoEntry | undefined;
}

/**
 * Copy-on-write view over the live UTXO set: records what a candidate block spends and
 * creates without cloning the whole set, so validating a block costs O(block), not O(UTXO set).
 */
class UtxoOverlay implements UtxoLookup {
  private readonly added = new Map<string, UtxoEntry>();
  private readonly spent = new Set<string>();
  constructor(private readonly base: UtxoLookup) {}

  get(key: string): UtxoEntry | undefined {
    if (this.spent.has(key)) return undefined;
    return this.added.get(key) ?? this.base.get(key);
  }

  apply(tx: Transaction, blockHeight: number): void {
    for (const input of tx.inputs) {
      const key = utxoKey(input.txId, input.outputIndex);
      if (!this.added.delete(key)) this.spent.add(key);
    }
    tx.outputs.forEach((o, i) => this.added.set(utxoKey(tx.id, i), { ...o, blockHeight, isCoinbase: false }));
  }
}

/** A tx's id must be the hash of its own contents, or the UTXO set can be corrupted by an id collision. */
function hasValidTxId(tx: Transaction): boolean {
  return typeof tx.id === "string" && tx.id === computeTxId(tx.inputs, tx.outputs, tx.timestamp);
}

/** Reward halves every halvingIntervalBlocks, floors at 0 — identical shape to Bitcoin's issuance curve. */
export function blockReward(height: number, params: ProtocolParams): bigint {
  const halvings = Math.floor(height / params.halvingIntervalBlocks);
  if (halvings >= 64) return 0n;
  const initial = BigInt(params.initialRewardCoins) * params.unitsPerCoin;
  return initial >> BigInt(halvings);
}

export class Blockchain {
  readonly network: Network;
  readonly params: ProtocolParams;
  chain: Block[] = [];
  utxoSet: Map<string, UtxoEntry> = new Map();
  mempool: Transaction[] = [];
  /** address -> utxo keys, so balance/UTXO lookups don't scan the whole UTXO set. */
  private utxosByAddress: Map<string, Set<string>> = new Map();
  /** utxo keys already spent by a mempool tx, for O(1) double-spend checks. */
  private mempoolSpent: Set<string> = new Set();
  /** Running total of coinbase outputs, so /status doesn't walk the whole chain. */
  private supply = 0n;

  constructor(network: Network = getNetwork()) {
    this.network = network;
    this.params = getParams(network);
    this.chain = [this.createGenesisBlock()];
    this.rebuildUtxoSet();
  }

  private createGenesisBlock(): Block {
    const timestamp = 0;
    const coinbase = buildCoinbaseTx(
      "1GenesisTimeCoinBurnAddressXXXXXXXXXXXXXXXX",
      0n,
      timestamp,
      0,
    );
    const header: BlockHeader = {
      height: 0,
      previousHash: "0".repeat(64),
      merkleRoot: merkleRoot([coinbase.id]),
      timestamp,
      difficulty: this.params.initialDifficulty,
      nonce: 0,
    };
    return { header, hash: hashHeader(header), transactions: [coinbase] };
  }

  get tip(): Block {
    return this.chain[this.chain.length - 1];
  }

  get height(): number {
    return this.tip.header.height;
  }

  currentDifficulty(): number {
    return this.tip.header.difficulty;
  }

  /**
   * The anti-stall rule (see allowMinDifficultyOnStall) can make a block's own difficulty
   * an "exception" value that doesn't reflect the real scheduled difficulty. Walk backward
   * past any such exception blocks to find the last difficulty that was either a genesis or
   * an actual retarget checkpoint, so a stalled block never corrupts the next real retarget.
   */
  private lastNonExceptionDifficulty(): number {
    for (let i = this.chain.length - 1; i >= 0; i--) {
      const block = this.chain[i];
      if (block.header.height === 0) return block.header.difficulty;
      if (block.header.height % this.params.difficultyAdjustmentIntervalBlocks === 0) {
        return block.header.difficulty;
      }
      const previous = this.chain[i - 1];
      if (previous && block.header.difficulty !== previous.header.difficulty) {
        continue; // exception block: its difficulty diverged outside a real retarget
      }
      return block.header.difficulty;
    }
    return this.params.initialDifficulty;
  }

  nextDifficulty(candidateTimestamp: number = Date.now()): number {
    const h = this.height + 1;
    const interval = this.params.difficultyAdjustmentIntervalBlocks;
    const scheduled = (() => {
      if (h % interval !== 0) return this.lastNonExceptionDifficulty();
      const epochStart = this.chain[this.chain.length - interval];
      const actualSeconds = (this.tip.header.timestamp - epochStart.header.timestamp) / 1000;
      return retargetDifficulty(this.currentDifficulty(), actualSeconds, this.params);
    })();

    if (this.params.allowMinDifficultyOnStall) {
      const gapSeconds = (candidateTimestamp - this.tip.header.timestamp) / 1000;
      if (gapSeconds > 2 * this.params.targetBlockTimeSeconds) {
        return this.params.initialDifficulty;
      }
    }
    return scheduled;
  }

  private rebuildUtxoSet(): void {
    this.utxoSet.clear();
    this.utxosByAddress.clear();
    this.supply = 0n;
    for (const block of this.chain) {
      this.applyBlockToUtxoSet(block);
    }
  }

  private addUtxo(key: string, entry: UtxoEntry): void {
    this.utxoSet.set(key, entry);
    let keys = this.utxosByAddress.get(entry.address);
    if (!keys) {
      keys = new Set();
      this.utxosByAddress.set(entry.address, keys);
    }
    keys.add(key);
  }

  private removeUtxo(key: string): void {
    const entry = this.utxoSet.get(key);
    if (!entry) return;
    this.utxoSet.delete(key);
    const keys = this.utxosByAddress.get(entry.address);
    if (keys) {
      keys.delete(key);
      if (keys.size === 0) this.utxosByAddress.delete(entry.address);
    }
  }

  private *utxosOf(address: string): Generator<[string, UtxoEntry]> {
    const keys = this.utxosByAddress.get(address);
    if (!keys) return;
    for (const key of keys) {
      const entry = this.utxoSet.get(key);
      if (entry) yield [key, entry];
    }
  }

  private applyBlockToUtxoSet(block: Block): void {
    for (const tx of block.transactions) {
      if (tx.isCoinbase) {
        this.supply += tx.outputs.reduce((s, o) => s + o.amount, 0n);
      } else {
        for (const input of tx.inputs) this.removeUtxo(utxoKey(input.txId, input.outputIndex));
      }
      tx.outputs.forEach((output, index) => {
        this.addUtxo(utxoKey(tx.id, index), {
          ...output,
          blockHeight: block.header.height,
          isCoinbase: tx.isCoinbase,
        });
      });
    }
  }

  private resetMempool(transactions: Transaction[] = []): void {
    this.mempool = transactions;
    this.mempoolSpent = new Set(transactions.flatMap((t) => t.inputs.map((i) => utxoKey(i.txId, i.outputIndex))));
  }

  getBalance(address: string): bigint {
    let total = 0n;
    for (const [, utxo] of this.utxosOf(address)) {
      if (utxo.isCoinbase && this.height - utxo.blockHeight < this.params.coinbaseMaturityBlocks) continue;
      total += utxo.amount;
    }
    return total;
  }

  /** Mined rewards not yet spendable (coinbase maturity), so wallets can show "pending" instead of a silent 0. */
  getPendingBalance(address: string): { amount: bigint; maturesInBlocks: number | null } {
    let amount = 0n;
    let maturesInBlocks: number | null = null;
    for (const [, utxo] of this.utxosOf(address)) {
      if (!utxo.isCoinbase) continue;
      const confirmations = this.height - utxo.blockHeight;
      if (confirmations >= this.params.coinbaseMaturityBlocks) continue;
      amount += utxo.amount;
      const remaining = this.params.coinbaseMaturityBlocks - confirmations;
      if (maturesInBlocks === null || remaining < maturesInBlocks) maturesInBlocks = remaining;
    }
    return { amount, maturesInBlocks };
  }

  getSpendableUtxos(address: string): Array<UtxoEntry & UtxoKey> {
    const result: Array<UtxoEntry & UtxoKey> = [];
    for (const [key, utxo] of this.utxosOf(address)) {
      if (utxo.isCoinbase && this.height - utxo.blockHeight < this.params.coinbaseMaturityBlocks) continue;
      const [txId, outputIndex] = key.split(":");
      result.push({ ...utxo, txId, outputIndex: Number(outputIndex) });
    }
    return result;
  }

  submitTransaction(tx: Transaction): { accepted: boolean; reason?: string } {
    if (tx.isCoinbase) {
      return { accepted: false, reason: "Coinbase transactions cannot be submitted to the mempool" };
    }
    if (this.mempool.length >= MEMPOOL_POLICY.maxTransactions) {
      return { accepted: false, reason: "Mempool full, try again after the next block" };
    }
    if (tx.inputs.length > MEMPOOL_POLICY.maxInputsPerTx || tx.outputs.length > MEMPOOL_POLICY.maxOutputsPerTx) {
      return { accepted: false, reason: "Transaction has too many inputs or outputs" };
    }
    if (this.mempool.some((t) => t.id === tx.id)) {
      return { accepted: false, reason: "Transaction already in mempool" };
    }
    for (const input of tx.inputs) {
      if (this.mempoolSpent.has(utxoKey(input.txId, input.outputIndex))) {
        return { accepted: false, reason: "UTXO already spent by a pending mempool transaction" };
      }
    }

    const check = this.validateTransaction(tx, this.utxoSet);
    if (!check.valid) return { accepted: false, reason: check.reason };
    this.mempool.push(tx);
    for (const input of tx.inputs) this.mempoolSpent.add(utxoKey(input.txId, input.outputIndex));
    return { accepted: true };
  }

  private validateTransaction(
    tx: Transaction,
    utxoSet: UtxoLookup,
  ): { valid: boolean; reason?: string; fee?: bigint } {
    if (tx.isCoinbase) return { valid: true, fee: 0n };
    if (tx.inputs.length === 0 || tx.outputs.length === 0) {
      return { valid: false, reason: "Transaction needs at least one input and one output" };
    }
    if (!hasValidTxId(tx)) return { valid: false, reason: "Transaction id does not match its contents" };

    let inputTotal = 0n;
    const seenInputs = new Set<string>();
    for (const input of tx.inputs) {
      const key = utxoKey(input.txId, input.outputIndex);
      if (seenInputs.has(key)) return { valid: false, reason: `Duplicate input ${key} within transaction` };
      seenInputs.add(key);
      const utxo = utxoSet.get(key);
      if (!utxo) return { valid: false, reason: `Unknown or spent UTXO ${key}` };
      if (utxo.isCoinbase && this.height - utxo.blockHeight < this.params.coinbaseMaturityBlocks) {
        return { valid: false, reason: "Coinbase output not yet mature" };
      }
      inputTotal += utxo.amount;
    }

    const outputTotal = tx.outputs.reduce((sum, o) => sum + o.amount, 0n);
    if (outputTotal > inputTotal) return { valid: false, reason: "Outputs exceed inputs" };
    if (tx.outputs.some((o) => o.amount <= 0n)) return { valid: false, reason: "Non-positive output amount" };

    const sigCheck = verifyTransactionSignatures(tx, (txId, idx) => utxoSet.get(utxoKey(txId, idx))?.address);
    if (!sigCheck.valid) return { valid: false, reason: sigCheck.reason };

    return { valid: true, fee: inputTotal - outputTotal };
  }

  /** Assemble a mineable block template from the current mempool for the given miner address. */
  prepareBlockTemplate(minerAddress: string): { template: Omit<BlockHeader, "nonce">; transactions: Transaction[]; target: bigint } {
    const height = this.height + 1;
    const timestamp = Date.now();
    const difficulty = this.nextDifficulty(timestamp);
    const target = targetFromDifficulty(difficulty, this.params);

    let fees = 0n;
    const included: Transaction[] = [];
    const simulatedUtxo = new UtxoOverlay(this.utxoSet);
    for (const tx of this.mempool) {
      const check = this.validateTransaction(tx, simulatedUtxo);
      if (check.valid) {
        included.push(tx);
        fees += check.fee ?? 0n;
        simulatedUtxo.apply(tx, height);
      }
    }

    const reward = blockReward(height, this.params) + fees;
    const coinbase = buildCoinbaseTx(minerAddress, reward, timestamp, height);
    const transactions = [coinbase, ...included];
    const template = buildBlockTemplate(height, this.tip.hash, transactions, difficulty, timestamp);
    return { template, transactions, target };
  }

  mineNextBlock(minerAddress: string, maxAttempts?: number): Block | null {
    const { template, transactions, target } = this.prepareBlockTemplate(minerAddress);
    const result = mineBlock(template, transactions, target, { maxAttempts });
    if (!result) return null;
    return this.acceptBlock(result.block).accepted ? result.block : null;
  }

  /** Same as mineNextBlock, but runs the nonce search in a worker thread so it never blocks the caller's event loop. */
  async mineNextBlockAsync(minerAddress: string, maxAttempts?: number): Promise<Block | null> {
    const { template, transactions, target } = this.prepareBlockTemplate(minerAddress);
    const result = await mineBlockOffThread(template, transactions, target, maxAttempts);
    if (!result) return null;
    // The tip may have moved while the worker was searching (another block was accepted);
    // a stale block is rejected here, so never report it to the caller as mined.
    return this.acceptBlock(result.block).accepted ? result.block : null;
  }

  /** Validates and appends a block that was mined here or received from elsewhere. */
  acceptBlock(block: Block): { accepted: boolean; reason?: string } {
    const check = this.validateBlock(block, this.tip);
    if (!check.valid) return { accepted: false, reason: check.reason };

    this.chain.push(block);
    this.applyBlockToUtxoSet(block);
    const includedIds = new Set(block.transactions.map((t) => t.id));
    // Drop included txs, plus any whose inputs this block spent some other way (conflicts).
    this.resetMempool(
      this.mempool.filter(
        (t) => !includedIds.has(t.id) && t.inputs.every((i) => this.utxoSet.has(utxoKey(i.txId, i.outputIndex))),
      ),
    );
    return { accepted: true };
  }

  private validateBlock(block: Block, previous: Block): { valid: boolean; reason?: string } {
    if (block.header.height !== previous.header.height + 1) {
      return { valid: false, reason: "Height does not follow tip" };
    }
    if (block.header.previousHash !== previous.hash) {
      return { valid: false, reason: "previousHash does not match tip" };
    }
    if (!isBlockHashValid(block)) {
      return { valid: false, reason: "Stored hash does not match recomputed header hash" };
    }
    const expectedDifficulty =
      block.header.height === this.height + 1 ? this.nextDifficulty(block.header.timestamp) : block.header.difficulty;
    if (Math.abs(block.header.difficulty - expectedDifficulty) > 1e-6) {
      return { valid: false, reason: "Unexpected difficulty for this height" };
    }
    const target = targetFromDifficulty(block.header.difficulty, this.params);
    if (!hashMeetsTarget(block.hash, target)) {
      return { valid: false, reason: "Hash does not meet difficulty target" };
    }
    if (merkleRoot(block.transactions.map((t) => t.id)) !== block.header.merkleRoot) {
      return { valid: false, reason: "Merkle root mismatch" };
    }

    const coinbaseTxs = block.transactions.filter((t) => t.isCoinbase);
    if (coinbaseTxs.length !== 1 || block.transactions[0] !== coinbaseTxs[0]) {
      return { valid: false, reason: "Block must have exactly one coinbase tx, first" };
    }
    const coinbase = coinbaseTxs[0];
    if (
      coinbase.inputs.length !== 1 ||
      coinbase.inputs[0].txId !== "0".repeat(64) ||
      coinbase.inputs[0].outputIndex !== block.header.height
    ) {
      return { valid: false, reason: "Malformed coinbase input" };
    }
    if (!hasValidTxId(coinbase)) return { valid: false, reason: "Coinbase id does not match its contents" };

    const simulatedUtxo = new UtxoOverlay(this.utxoSet);
    let fees = 0n;
    for (const tx of block.transactions) {
      if (tx.isCoinbase) continue;
      const result = this.validateTransaction(tx, simulatedUtxo);
      if (!result.valid) return { valid: false, reason: `tx ${tx.id}: ${result.reason}` };
      fees += result.fee ?? 0n;
      simulatedUtxo.apply(tx, block.header.height);
    }

    if (coinbase.outputs.some((o) => o.amount <= 0n)) {
      return { valid: false, reason: "Coinbase output amount must be positive" };
    }
    const expectedReward = blockReward(block.header.height, this.params) + fees;
    const coinbaseOut = coinbase.outputs.reduce((s, o) => s + o.amount, 0n);
    if (coinbaseOut > expectedReward) {
      return { valid: false, reason: "Coinbase pays out more than reward + fees" };
    }

    return { valid: true };
  }

  /** Full re-validation of an entire candidate chain from genesis, for fork/replace logic. */
  static isValidChain(blocks: Block[], network: Network = getNetwork()): boolean {
    if (blocks.length === 0) return false;
    const candidate = new Blockchain(network);
    const genesis = candidate.createGenesisBlock();
    if (blocks[0].hash !== genesis.hash || !isBlockHashValid(blocks[0])) return false;
    candidate.chain = [blocks[0]];
    candidate.rebuildUtxoSet();
    for (let i = 1; i < blocks.length; i++) {
      const result = candidate.acceptBlock(blocks[i]);
      if (!result.accepted) return false;
    }
    return true;
  }

  /** Total proof-of-work across a chain: each block contributes maxTarget/target hashes worth of work. */
  private chainWork(blocks: Block[]): bigint {
    let work = 0n;
    for (const block of blocks) {
      const target = targetFromDifficulty(block.header.difficulty, this.params);
      work += this.params.maxTarget / target;
    }
    return work;
  }

  /** Greatest cumulative proof-of-work wins, same fork-choice rule as Bitcoin (not merely the longest chain). */
  replaceChainIfBetter(candidate: Block[]): { replaced: boolean; reason?: string } {
    if (this.chainWork(candidate) <= this.chainWork(this.chain)) {
      return { replaced: false, reason: "Candidate chain is not longer" };
    }
    if (!Blockchain.isValidChain(candidate, this.network)) {
      return { replaced: false, reason: "Candidate chain failed validation" };
    }
    this.chain = candidate;
    this.rebuildUtxoSet();
    this.resetMempool();
    return { replaced: true };
  }

  /** Restore from a trusted local snapshot (already-validated chain) without re-running PoW checks. */
  loadTrustedChain(blocks: Block[]): void {
    if (blocks.length === 0) return;
    this.chain = blocks;
    this.rebuildUtxoSet();
    this.resetMempool();
  }

  circulatingSupply(): bigint {
    return this.supply;
  }
}
