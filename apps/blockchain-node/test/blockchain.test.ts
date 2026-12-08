import { describe, it, expect, beforeEach } from "vitest";
import { Blockchain, blockReward } from "../src/blockchain.js";
import { createWallet, buildTransfer } from "../src/wallet.js";
import { getParams } from "../src/constants.js";
import { mineBlock, buildBlockTemplate } from "../src/block.js";
import { buildCoinbaseTx, type Transaction } from "../src/transaction.js";
import { targetFromDifficulty } from "../src/difficulty.js";

describe("Blockchain (devnet)", () => {
  let chain: Blockchain;

  beforeEach(() => {
    chain = new Blockchain("devnet");
  });

  it("starts at height 0 with a genesis block", () => {
    expect(chain.height).toBe(0);
    expect(chain.chain).toHaveLength(1);
  });

  it("mining a block increases height and pays the miner (once matured)", () => {
    const miner = createWallet();
    const params = getParams("devnet");

    const block = chain.mineNextBlock(miner.address, 5_000_000);
    expect(block).not.toBeNull();
    expect(chain.height).toBe(1);

    // Not spendable yet — coinbase needs coinbaseMaturityBlocks confirmations.
    expect(chain.getBalance(miner.address)).toBe(0n);

    for (let i = 0; i < params.coinbaseMaturityBlocks; i++) {
      chain.mineNextBlock(createWallet().address, 5_000_000);
    }

    expect(chain.getBalance(miner.address)).toBe(blockReward(1, params));
  });

  it("halves the block reward every halvingIntervalBlocks", () => {
    const params = getParams("devnet");
    const initial = BigInt(params.initialRewardCoins) * params.unitsPerCoin;
    expect(blockReward(0, params)).toBe(initial);
    expect(blockReward(params.halvingIntervalBlocks - 1, params)).toBe(initial);
    expect(blockReward(params.halvingIntervalBlocks, params)).toBe(initial / 2n);
    expect(blockReward(params.halvingIntervalBlocks * 2, params)).toBe(initial / 4n);
  });

  it("moves coins between wallets via a signed transaction", () => {
    const params = getParams("devnet");
    const alice = createWallet();
    const bob = createWallet();

    chain.mineNextBlock(alice.address, 5_000_000);
    for (let i = 0; i < params.coinbaseMaturityBlocks; i++) {
      chain.mineNextBlock(createWallet().address, 5_000_000);
    }

    const aliceBalanceBefore = chain.getBalance(alice.address);
    expect(aliceBalanceBefore).toBeGreaterThan(0n);

    const sendAmount = aliceBalanceBefore / 2n;
    const utxos = chain.getSpendableUtxos(alice.address);
    const { transaction } = buildTransfer(alice, utxos, bob.address, sendAmount);

    const submit = chain.submitTransaction(transaction);
    expect(submit.accepted).toBe(true);

    chain.mineNextBlock(createWallet().address, 5_000_000);

    expect(chain.getBalance(bob.address)).toBe(sendAmount);
    expect(chain.getBalance(alice.address)).toBe(aliceBalanceBefore - sendAmount);
  });

  it("rejects a transaction that tries to spend more than the wallet owns", () => {
    const alice = createWallet();
    const bob = createWallet();
    const params = getParams("devnet");

    chain.mineNextBlock(alice.address, 5_000_000);
    for (let i = 0; i < params.coinbaseMaturityBlocks; i++) {
      chain.mineNextBlock(createWallet().address, 5_000_000);
    }

    const balance = chain.getBalance(alice.address);
    const utxos = chain.getSpendableUtxos(alice.address);
    expect(() => buildTransfer(alice, utxos, bob.address, balance * 10n)).toThrow(/Insufficient balance/);
  });

  it("rejects a block whose hash has been tampered with", () => {
    const miner = createWallet();
    const block = chain.mineNextBlock(miner.address, 5_000_000)!;

    const forged = { ...block, hash: "0".repeat(64) };
    const nextTemplate = chain.prepareBlockTemplate(miner.address);
    const forgedChain = [...chain.chain.slice(0, -1), forged];

    expect(Blockchain.isValidChain(forgedChain, "devnet")).toBe(false);
    void nextTemplate; // sanity: template generation didn't throw either
  });

  it("resets to minimum difficulty if no block lands within 2x the target spacing (testnet-style anti-stall)", () => {
    const params = getParams("devnet");
    const interval = params.difficultyAdjustmentIntervalBlocks;

    for (let i = 0; i < interval; i++) {
      chain.mineNextBlock(createWallet().address, 5_000_000);
    }
    const scheduled = chain.currentDifficulty();
    expect(scheduled).not.toBe(params.initialDifficulty); // retarget actually moved it

    const stalledTimestamp = chain.tip.header.timestamp + (2 * params.targetBlockTimeSeconds + 1) * 1000;
    expect(chain.nextDifficulty(stalledTimestamp)).toBe(params.initialDifficulty);

    const onTimeTimestamp = chain.tip.header.timestamp + 1000;
    expect(chain.nextDifficulty(onTimeTimestamp)).toBe(scheduled);
  });

  it("rejects a coinbase that pays out more than reward + fees", () => {
    const attacker = createWallet();
    const { template, transactions } = chain.prepareBlockTemplate(attacker.address);
    const honest = transactions[0];
    // A well-formed coinbase (correct id, merkle root and PoW) that simply claims too much.
    const greedy = buildCoinbaseTx(
      attacker.address,
      honest.outputs[0].amount + 1_000_000_000n,
      honest.timestamp,
      template.height,
    );
    const block = mineFor(chain, [greedy]);

    const result = chain.acceptBlock(block);
    expect(result.accepted).toBe(false);
    expect(result.reason).toMatch(/Coinbase pays out more than reward/);
  });

  it("rejects a block whose coinbase was edited after mining (id no longer matches contents)", () => {
    const attacker = createWallet();
    const { template, transactions, target } = chain.prepareBlockTemplate(createWallet().address);
    const mined = mineBlock(template, transactions, target)!;
    mined.block.transactions[0].outputs[0].address = attacker.address; // redirect the reward

    const result = chain.acceptBlock(mined.block);
    expect(result.accepted).toBe(false);
    expect(result.reason).toMatch(/Coinbase id does not match/);
  });

  it("rejects a transaction whose id was forged to collide with someone else's UTXO", () => {
    const params = getParams("devnet");
    const alice = createWallet();
    const mallory = createWallet();
    chain.mineNextBlock(alice.address, 5_000_000);
    chain.mineNextBlock(mallory.address, 5_000_000);
    for (let i = 0; i < params.coinbaseMaturityBlocks; i++) chain.mineNextBlock(createWallet().address, 5_000_000);

    const aliceUtxo = chain.getSpendableUtxos(alice.address)[0];
    const { transaction } = buildTransfer(mallory, chain.getSpendableUtxos(mallory.address), mallory.address, 1n);
    const forged = { ...transaction, id: aliceUtxo.txId };

    const result = chain.submitTransaction(forged);
    expect(result.accepted).toBe(false);
    expect(result.reason).toMatch(/id does not match/);
    expect(chain.getBalance(alice.address)).toBe(aliceUtxo.amount);
  });

  it("rejects a mempool double spend and frees the UTXO once the block is mined", () => {
    const params = getParams("devnet");
    const alice = createWallet();
    chain.mineNextBlock(alice.address, 5_000_000);
    for (let i = 0; i < params.coinbaseMaturityBlocks; i++) chain.mineNextBlock(createWallet().address, 5_000_000);

    const utxos = chain.getSpendableUtxos(alice.address);
    const first = buildTransfer(alice, utxos, createWallet().address, 10n).transaction;
    const second = buildTransfer(alice, utxos, createWallet().address, 20n).transaction;
    expect(chain.submitTransaction(first).accepted).toBe(true);
    expect(chain.submitTransaction(second).reason).toMatch(/already spent by a pending/);

    chain.mineNextBlock(createWallet().address, 5_000_000);
    expect(chain.mempool).toHaveLength(0);
    // Change output is spendable again right away.
    const change = chain.getSpendableUtxos(alice.address);
    expect(chain.submitTransaction(buildTransfer(alice, change, createWallet().address, 5n).transaction).accepted).toBe(true);
  });

  it("keeps circulating supply and per-address balances consistent with a full rebuild", () => {
    const params = getParams("devnet");
    const alice = createWallet();
    const bob = createWallet();
    chain.mineNextBlock(alice.address, 5_000_000);
    for (let i = 0; i < params.coinbaseMaturityBlocks; i++) chain.mineNextBlock(createWallet().address, 5_000_000);
    chain.submitTransaction(buildTransfer(alice, chain.getSpendableUtxos(alice.address), bob.address, 7n).transaction);
    chain.mineNextBlock(createWallet().address, 5_000_000);

    const reloaded = new Blockchain("devnet");
    reloaded.loadTrustedChain(chain.chain);
    expect(reloaded.circulatingSupply()).toBe(chain.circulatingSupply());
    expect(reloaded.getBalance(alice.address)).toBe(chain.getBalance(alice.address));
    expect(reloaded.getBalance(bob.address)).toBe(7n);
    expect(chain.circulatingSupply()).toBe(blockReward(1, params) * BigInt(chain.height));
  });

  it("does not report a block as mined when the tip moved underneath it", () => {
    const miner = createWallet();
    const { template, transactions, target } = chain.prepareBlockTemplate(miner.address);
    chain.mineNextBlock(createWallet().address, 5_000_000); // someone else wins this height
    const stale = mineBlock(template, transactions, target)!;
    expect(chain.acceptBlock(stale.block).accepted).toBe(false);
  });
});

/** Mine a block at the next height with exactly these transactions (coinbase first). */
function mineFor(chain: Blockchain, transactions: Transaction[]) {
  const difficulty = chain.nextDifficulty(transactions[0].timestamp);
  const template = buildBlockTemplate(
    chain.height + 1,
    chain.tip.hash,
    transactions,
    difficulty,
    transactions[0].timestamp,
  );
  return mineBlock(template, transactions, targetFromDifficulty(difficulty, getParams("devnet")))!.block;
}
