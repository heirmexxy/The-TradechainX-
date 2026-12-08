// Chain delivery worker rules against a fake chain (no RPC, database or framework):
//   pnpm --filter @tradechainx/api test:distribution
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DistributionService } from "../../src/distribution/service.ts";
import { DeliveryWorker, DeliveryError, type UnitMover, type Transfer, type PreparedTransfer, type ReceiptStatus } from "../../src/distribution/delivery.ts";
import { MemoryRepo } from "../../src/distribution/testing/memoryRepo.ts";
import type { Custodian, Holdings } from "../../src/distribution/model.ts";
import { assetModules } from "@tradechainx/shared";

const DIST = "dist-1";
const CLASS = "class-soy";
const CHAIN_CLASS = 7n;
const TREASURY = "0xtreasury";
const HOUR = 3_600_000;

/** A tiny chain: signed transfers wait in a mempool until mine(), then apply or revert like the real registry would. */
class FakeChain implements UnitMover {
  balances = new Map<string, bigint>(); // `${wallet}:${classId}`
  mempool = new Map<string, Transfer>();
  mined = new Map<string, "success" | "reverted">();
  signed = new Map<string, Transfer>();
  prepares = 0;
  failBroadcastOnce = false;
  prepareError: DeliveryError | null = null;
  private seq = 0;

  bal(w: string) { return this.balances.get(`${w}:${CHAIN_CLASS}`) ?? 0n; }
  set(w: string, n: bigint) { this.balances.set(`${w}:${CHAIN_CLASS}`, n); }

  async treasuryUnits() { return this.bal(TREASURY); }
  async prepare(t: Transfer): Promise<PreparedTransfer> {
    if (this.prepareError) throw this.prepareError;
    this.prepares++;
    const txHash = `0xtx${++this.seq}`;
    this.signed.set(txHash, t);
    return {
      txHash,
      broadcast: async () => {
        if (this.failBroadcastOnce) { this.failBroadcastOnce = false; throw new Error("rpc down"); }
        this.mempool.set(txHash, t);
      },
    };
  }
  async receipt(h: string): Promise<ReceiptStatus> { return this.mined.get(h) ?? "unknown"; }

  mine() {
    for (const [h, t] of this.mempool) {
      const [from, to] = t.side === "buy" ? [TREASURY, t.wallet] : [t.wallet, TREASURY];
      if (this.bal(from) >= t.units) { this.set(from, this.bal(from) - t.units); this.set(to, this.bal(to) + t.units); this.mined.set(h, "success"); }
      else this.mined.set(h, "reverted");
    }
    this.mempool.clear();
  }
}

let now = new Date("2026-11-04T10:00:00Z");
let repo: MemoryRepo;
let svc: DistributionService;
let chain: FakeChain;
let worker: DeliveryWorker;
let customerId: string;
let wallet: string;
let logs: string[];

const custodian: Custodian = { async provisionWallet(id) { return { address: `0xw-${id}`, custodianRef: id }; } };
const holdings: Holdings = { async unitsOf(w) { return chain.bal(w); } };

beforeEach(async () => {
  now = new Date("2026-11-04T10:00:00Z");
  repo = new MemoryRepo();
  repo.now = () => now;
  chain = new FakeChain();
  logs = [];
  repo.distributors.set(DIST, { partnerId: DIST, revenueShareBps: 3000, prefundKobo: 100_000_000n, creditLimitKobo: 0n, kycRelianceSignedAt: new Date("2026-10-01"), status: "live" });
  repo.grants.set(`${DIST}:commodity_unit`, { enabled: true, tiers: ["retail", "qualified", "institutional"], acceptedDisclosures: [...assetModules.commodity_unit.disclosures] });
  repo.classes.set(CLASS, { id: CLASS, displayName: "Soybean Grade 1", shrinkageBps: 200, active: true, halted: false });
  repo.chainClassIds.set(CLASS, CHAIN_CLASS);
  repo.addPrice(CLASS, 90_000n, new Date(now.getTime() - HOUR));
  repo.params.set(CLASS, { userSpreadBps: 100, buybackSpreadBps: 400, buybackDailyLimitUser: 100_000n, buybackDailyLimitTotal: 1_000_000n, circuitBreakerBps: 1000, buybackPaused: false });
  svc = new DistributionService({ repo, custodian, holdings, clock: { now: () => now } });
  const { customer } = await svc.createCustomer(DIST, { externalRef: "c1", tier: "retail", kycVerified: true });
  customerId = customer.id;
  wallet = repo.customers.get(customerId)!.walletAddress!;
  chain.set(TREASURY, 1_000_000n);
  worker = new DeliveryWorker({ repo, service: svc, mover: chain, clock: { now: () => now }, log: (e) => logs.push(e) });
});

async function placeBuy(units = 10_000n, key = "k-buy") {
  const q = await svc.createQuote(DIST, { customerId, classId: CLASS, side: "buy", units });
  const { order } = await svc.createOrder(DIST, { quoteId: q.id, idempotencyKey: key });
  return order;
}
async function placeSell(side: "sell" | "buyback", units: bigint, key: string) {
  const q = await svc.createQuote(DIST, { customerId, classId: CLASS, side, units });
  const { order } = await svc.createOrder(DIST, { quoteId: q.id, idempotencyKey: key });
  return order;
}
const status = async (id: string) => (await repo.getOrder(id))!.status;

test("a buy waits for confirmed funds, then moves units from treasury to the customer and posts the journal", async () => {
  const o = await placeBuy();
  let r = await worker.tick();
  assert.deepEqual(r.submitted, [], "no transfer before the distributor confirms funds");
  assert.equal(chain.prepares, 0);

  await svc.confirmFunds(DIST, o.id);
  r = await worker.tick();
  assert.deepEqual(r.submitted, [o.id]);
  assert.equal(await status(o.id), "funds_confirmed", "still not delivered until the transfer is mined");
  assert.equal(repo.journals.length, 0);

  chain.mine();
  r = await worker.tick();
  assert.deepEqual(r.delivered, [o.id]);
  assert.equal(await status(o.id), "delivered");
  assert.equal(chain.bal(wallet), 10_000n);
  assert.equal(chain.bal(TREASURY), 990_000n);
  assert.equal(repo.journals.length, 1);
  assert.equal((await repo.getOrder(o.id))!.chainTxHash, "0xtx1");
});

test("the hash is recorded before anything is broadcast, and a claimed order is never prepared twice", async () => {
  const o = await placeBuy();
  await svc.confirmFunds(DIST, o.id);
  const seen: (string | null)[] = []; // the order's recorded hash at every broadcast
  const realPrepare = chain.prepare.bind(chain);
  chain.prepare = async (t) => {
    const p = await realPrepare(t);
    return { txHash: p.txHash, broadcast: async () => { seen.push((await repo.getOrder(o.id))!.chainTxHash); await p.broadcast(); } };
  };
  await worker.tick();
  assert.deepEqual(seen, ["0xtx1"], "exactly one broadcast, and the hash was already on the order");
  await worker.tick(); await worker.tick();
  assert.equal(chain.prepares, 1, "later passes only look the hash up");
  assert.equal(chain.mempool.size, 1);
});

test("a failed broadcast is retried with the same signed transaction, so units move exactly once", async () => {
  const o = await placeBuy();
  await svc.confirmFunds(DIST, o.id);
  chain.failBroadcastOnce = true;
  let r = await worker.tick();
  assert.deepEqual(r.pending, [o.id]);
  assert.equal(chain.mempool.size, 0);
  r = await worker.tick(); // not mined, still held in memory: broadcast again
  assert.equal(chain.mempool.size, 1);
  chain.mine();
  await worker.tick();
  assert.equal(chain.prepares, 1);
  assert.equal(chain.bal(wallet), 10_000n);
  assert.equal(await status(o.id), "delivered");
});

test("a restarted worker does not re-send a claimed transfer; it reports it stuck after the timeout", async () => {
  const o = await placeBuy();
  await svc.confirmFunds(DIST, o.id);
  chain.failBroadcastOnce = true;
  await worker.tick();
  const restarted = new DeliveryWorker({ repo, service: svc, mover: chain, clock: { now: () => now }, stuckAfterMs: 10 * 60_000 });
  let r = await restarted.tick();
  assert.deepEqual(r.pending, [o.id]);
  now = new Date(now.getTime() + 11 * 60_000);
  r = await restarted.tick();
  assert.deepEqual(r.stuck, [o.id]);
  assert.equal(chain.prepares, 1, "never re-prepared, so no double delivery");
  assert.equal(chain.bal(wallet), 0n);
});

test("a reverted transfer fails the order and posts no journal", async () => {
  const o = await placeBuy();
  await svc.confirmFunds(DIST, o.id);
  await worker.tick();
  chain.set(TREASURY, 0n); // treasury drained between signing and mining
  chain.mine();
  const r = await worker.tick();
  assert.deepEqual(r.failed, [o.id]);
  const after = (await repo.getOrder(o.id))!;
  assert.equal(after.status, "failed");
  assert.equal(after.failureReason, "chain_transfer_reverted");
  assert.equal(repo.journals.length, 0);
  await worker.tick();
  assert.equal(chain.prepares, 1, "a failed order is not retried");
});

test("buys never promise more units than the treasury holds, counting transfers still in flight", async () => {
  chain.set(TREASURY, 15_000n);
  const a = await placeBuy(10_000n, "a");
  const b = await placeBuy(10_000n, "b");
  await svc.confirmFunds(DIST, a.id);
  await svc.confirmFunds(DIST, b.id);
  let r = await worker.tick();
  assert.deepEqual(r.submitted, [a.id]);
  assert.deepEqual(r.skipped, [{ orderId: b.id, code: "treasury_low" }]);
  chain.mine();
  r = await worker.tick();
  assert.deepEqual(r.skipped, [{ orderId: b.id, code: "treasury_low" }], "5,000 left is still not enough for 10,000");
  chain.set(TREASURY, 50_000n); // operations top the treasury up
  r = await worker.tick();
  assert.deepEqual(r.submitted, [b.id]);
});

test("a sell moves units from the customer to the treasury without waiting for funds; buyback the same", async () => {
  chain.set(wallet, 30_000n);
  const sell = await placeSell("sell", 10_000n, "s1");
  const back = await placeSell("buyback", 5_000n, "b1");
  const r = await worker.tick();
  assert.deepEqual(r.submitted.sort(), [back.id, sell.id].sort());
  chain.mine();
  await worker.tick();
  assert.equal(chain.bal(wallet), 15_000n);
  assert.equal(chain.bal(TREASURY), 1_015_000n);
  assert.equal(await status(sell.id), "delivered");
  assert.equal(await status(back.id), "delivered");
});

test("a sell cannot be cancelled once its transfer is claimed, and a cancelled sell is never sent", async () => {
  chain.set(wallet, 30_000n);
  const a = await placeSell("sell", 10_000n, "a");
  await worker.tick();
  await assert.rejects(svc.cancelOrder(DIST, a.id), (e) => (e as { code?: string }).code === "invalid_state");

  const b = await placeSell("sell", 5_000n, "b");
  await svc.cancelOrder(DIST, b.id);
  chain.mine();
  await worker.tick();
  assert.equal(await status(b.id), "cancelled");
  assert.equal(chain.prepares, 1, "only the first sell was ever prepared");
});

test("if an order is cancelled between signing and claiming, nothing is broadcast", async () => {
  chain.set(wallet, 30_000n);
  const a = await placeSell("sell", 10_000n, "a");
  const real = chain.prepare.bind(chain);
  chain.prepare = async (t) => { const p = await real(t); await svc.cancelOrder(DIST, a.id); return p; };
  const r = await worker.tick();
  assert.deepEqual(r.skipped, [{ orderId: a.id, code: "order_changed" }]);
  assert.equal(chain.mempool.size, 0);
  assert.equal(await status(a.id), "cancelled");
});

test("orders wait (and are not failed) while the class is halted, has no wallet, or is not on chain", async () => {
  const o = await placeBuy();
  await svc.confirmFunds(DIST, o.id);
  repo.classes.set(CLASS, { ...repo.classes.get(CLASS)!, halted: true });
  let r = await worker.tick();
  assert.deepEqual(r.skipped, [{ orderId: o.id, code: "class_halted" }]);
  repo.classes.set(CLASS, { ...repo.classes.get(CLASS)!, halted: false });
  repo.chainClassIds.delete(CLASS);
  r = await worker.tick();
  assert.deepEqual(r.skipped, [{ orderId: o.id, code: "class_not_on_chain" }]);
  repo.chainClassIds.set(CLASS, CHAIN_CLASS);
  repo.customers.set(customerId, { ...repo.customers.get(customerId)!, walletAddress: null });
  r = await worker.tick();
  assert.deepEqual(r.skipped, [{ orderId: o.id, code: "wallet_required" }]);
  assert.equal(await status(o.id), "funds_confirmed");
  assert.equal(chain.prepares, 0);
});

test("a retryable signing problem leaves the order alone; a permanent one fails it", async () => {
  chain.set(wallet, 30_000n);
  const o = await placeSell("sell", 10_000n, "s");
  chain.prepareError = new DeliveryError("custodian_signing_unavailable", "custodian offline");
  let r = await worker.tick();
  assert.deepEqual(r.skipped, [{ orderId: o.id, code: "custodian_signing_unavailable" }]);
  assert.equal(await status(o.id), "accepted");
  chain.prepareError = new DeliveryError("wallet_blocked", "wallet frozen by custodian", false);
  r = await worker.tick();
  assert.deepEqual(r.failed, [o.id]);
  assert.equal((await repo.getOrder(o.id))!.failureReason, "wallet_blocked");
});

test("one bad order does not stop the rest of the batch", async () => {
  const a = await placeBuy(10_000n, "a");
  const b = await placeBuy(10_000n, "b");
  await svc.confirmFunds(DIST, a.id);
  await svc.confirmFunds(DIST, b.id);
  const real = repo.getQuote.bind(repo);
  let n = 0;
  repo.getQuote = async (id) => { if (++n === 1) throw new Error("db blip"); return real(id); };
  const r = await worker.tick();
  assert.equal(r.skipped.length + r.submitted.length, 2);
  assert.ok(r.submitted.length >= 1);
});

test("after a failed broadcast, no new transfer is signed in that pass (they would compete for the same nonce)", async () => {
  const a = await placeBuy(10_000n, "a");
  const b = await placeBuy(10_000n, "b");
  await svc.confirmFunds(DIST, a.id);
  await svc.confirmFunds(DIST, b.id);
  chain.failBroadcastOnce = true;
  let r = await worker.tick();
  assert.deepEqual(r.submitted, [a.id]);
  assert.deepEqual(r.skipped, [{ orderId: b.id, code: "broadcast_unhealthy" }]);
  assert.equal(chain.prepares, 1);
  r = await worker.tick(); // a is re-sent first, then b may go
  assert.deepEqual(r.submitted, [b.id]);
});
