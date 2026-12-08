// Chain delivery worker: turns an accepted Distribution order into units moving on the CommodityUnits registry,
// then tells the service so it can post the order's ledger journal.
//
//   buy      treasury wallet  ->  customer wallet     (starts once the distributor has confirmed funds)
//   sell     customer wallet  ->  treasury wallet     (customer's custodian signs; starts when accepted)
//   buyback  customer wallet  ->  treasury wallet     (same as sell)
//
// Money safety, in order of importance:
//   1. Nothing is broadcast until the transaction hash is recorded on the order by one atomic statement
//      (`claimForDelivery`). A crash before that sends nothing; a crash after it leaves a hash we can look up.
//   2. A claimed order is never prepared a second time, so the same units cannot move twice. If a claimed
//      transaction cannot be found on chain for too long, the order is reported as stuck for a person to resolve.
//   3. Cancel and claim are both single conditional UPDATEs, so a cancel can never land on an order whose
//      units are moving.
//   4. A reverted transfer fails the order (the distributor refunds the customer for a buy); it is never retried silently.
//
// Run exactly one worker process (the runner takes a Postgres advisory lock).
import type { Side } from "@tradechainx/shared";
import type { Clock, Order, Repo } from "./model.ts";
import type { DistributionService } from "./service.ts";

/** `retryable` problems leave the order untouched for the next pass; non-retryable ones fail it. */
export class DeliveryError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = true) {
    super(message);
  }
}

export interface Transfer {
  orderId: string;
  side: Side;
  /** The customer's wallet. */
  wallet: string;
  /** The registry's class id (ERC-1155 token id). */
  chainClassId: bigint;
  units: bigint;
}

export interface PreparedTransfer {
  /** Hash of the signed transaction, known before it is sent. */
  txHash: string;
  /** Sends the already-signed transaction. Sending the same signed transaction twice is harmless. */
  broadcast(): Promise<void>;
}

export type ReceiptStatus = "success" | "reverted" | "unknown";

export interface UnitMover {
  /** Units of the class the treasury wallet currently holds. */
  treasuryUnits(chainClassId: bigint): Promise<bigint>;
  /** Builds and signs the transfer without sending it. Throws DeliveryError when it cannot. */
  prepare(t: Transfer): Promise<PreparedTransfer>;
  /** "unknown" covers not yet mined and never seen. */
  receipt(txHash: string): Promise<ReceiptStatus>;
}

export interface DeliveryDeps {
  repo: Repo;
  service: Pick<DistributionService, "markDelivered" | "failOrder">;
  mover: UnitMover;
  clock: Clock;
  log?: (event: string, data: Record<string, unknown>) => void;
  /** A claimed transfer with no receipt after this long (counted from the order's creation) is reported as stuck. */
  stuckAfterMs?: number;
  batchSize?: number;
}

export interface TickResult {
  submitted: string[];
  delivered: string[];
  failed: string[];
  /** Claimed and broadcast, waiting to be mined. */
  pending: string[];
  /** Claimed but no receipt for too long: a person must look. The worker never re-sends these on its own. */
  stuck: string[];
  skipped: { orderId: string; code: string }[];
}

export const DEFAULT_STUCK_AFTER_MS = 30 * 60_000;

export class DeliveryWorker {
  /** Signed transactions kept in memory so a failed broadcast can be retried within this process's lifetime. */
  private inflight = new Map<string, PreparedTransfer>();
  private stopped = false;
  /** Set when a broadcast fails in this pass: new transfers wait, so two signed transactions never compete for one nonce. */
  private broadcastUnhealthy = false;

  constructor(private d: DeliveryDeps) {}

  /** One pass over everything deliverable. Safe to call repeatedly. */
  async tick(): Promise<TickResult> {
    const { repo } = this.d;
    const out: TickResult = { submitted: [], delivered: [], failed: [], pending: [], stuck: [], skipped: [] };
    this.broadcastUnhealthy = false;
    const orders = await repo.ordersForDelivery(this.d.batchSize ?? 50);

    const classOf = new Map<string, { classId: string; chainClassId: bigint | null }>();
    const resolveClass = async (o: Order) => {
      const hit = classOf.get(o.id);
      if (hit) return hit;
      const quote = await repo.getQuote(o.quoteId);
      if (!quote) throw new DeliveryError("quote_missing", "Order has no quote.", false);
      const entry = { classId: quote.classId, chainClassId: await repo.chainClassId(quote.classId) };
      classOf.set(o.id, entry);
      return entry;
    };

    // Treasury units already spoken for by buys that are claimed but not yet mined.
    const reserved = new Map<bigint, bigint>();
    const reserve = (id: bigint, units: bigint) => reserved.set(id, (reserved.get(id) ?? 0n) + units);
    for (const o of orders) {
      if (o.side !== "buy" || !o.chainTxHash) continue;
      try {
        const { chainClassId } = await resolveClass(o);
        if (chainClassId != null) reserve(chainClassId, o.units);
      } catch { /* reported when the order itself is processed */ }
    }

    for (const o of orders) {
      if (this.stopped) break;
      try {
        if (o.chainTxHash) await this.checkClaimed(o, out);
        else await this.deliver(o, out, resolveClass, reserved, reserve);
      } catch (e) {
        const code = e instanceof DeliveryError ? e.code : "unexpected";
        out.skipped.push({ orderId: o.id, code });
        this.log("order_error", { orderId: o.id, code, message: e instanceof Error ? e.message : String(e) });
      }
    }
    return out;
  }

  stop() { this.stopped = true; }

  /** Polls until stopped. Errors in a pass are logged and the loop carries on. */
  async run(pollMs = 4000): Promise<void> {
    while (!this.stopped) {
      try {
        const r = await this.tick();
        if (r.stuck.length) this.log("stuck_orders", { orderIds: r.stuck });
      } catch (e) {
        this.log("tick_error", { message: e instanceof Error ? e.message : String(e) });
      }
      await new Promise((res) => setTimeout(res, pollMs));
    }
  }

  // ------------------------------------------------------------------ a transfer we already claimed

  private async checkClaimed(o: Order, out: TickResult) {
    const hash = o.chainTxHash!;
    const status = await this.d.mover.receipt(hash);
    if (status === "success") {
      await this.d.service.markDelivered(o.id, hash);
      this.inflight.delete(o.id);
      out.delivered.push(o.id);
      this.log("delivered", { orderId: o.id, txHash: hash });
    } else if (status === "reverted") {
      await this.d.service.failOrder(o.id, "chain_transfer_reverted");
      this.inflight.delete(o.id);
      out.failed.push(o.id);
      this.log("reverted", { orderId: o.id, txHash: hash });
    } else {
      // Not mined (or never sent). Re-sending the same signed transaction is idempotent, so retry it if we still hold it.
      const kept = this.inflight.get(o.id);
      if (kept) await kept.broadcast().catch((e) => this.log("rebroadcast_failed", { orderId: o.id, message: String(e) }));
      const age = this.d.clock.now().getTime() - o.createdAt.getTime();
      if (age > (this.d.stuckAfterMs ?? DEFAULT_STUCK_AFTER_MS)) out.stuck.push(o.id);
      else out.pending.push(o.id);
    }
  }

  // ------------------------------------------------------------------ a transfer not yet sent

  private async deliver(
    o: Order,
    out: TickResult,
    resolveClass: (o: Order) => Promise<{ classId: string; chainClassId: bigint | null }>,
    reserved: Map<bigint, bigint>,
    reserve: (id: bigint, units: bigint) => void,
  ) {
    const { repo, mover } = this.d;
    const skip = (code: string) => out.skipped.push({ orderId: o.id, code });

    if (this.broadcastUnhealthy) return skip("broadcast_unhealthy");
    const customer = await repo.getCustomer(o.customerId);
    if (!customer?.walletAddress) return skip("wallet_required");
    const { classId, chainClassId } = await resolveClass(o);
    if (chainClassId == null) return skip("class_not_on_chain");
    const cls = await repo.getClass(classId);
    if (!cls || cls.halted) return skip("class_halted");

    if (o.side === "buy") {
      const available = (await mover.treasuryUnits(chainClassId)) - (reserved.get(chainClassId) ?? 0n);
      if (available < o.units) return skip("treasury_low");
    }

    let prepared: PreparedTransfer;
    try {
      prepared = await mover.prepare({ orderId: o.id, side: o.side, wallet: customer.walletAddress, chainClassId, units: o.units });
    } catch (e) {
      if (e instanceof DeliveryError && !e.retryable) {
        await this.d.service.failOrder(o.id, e.code);
        out.failed.push(o.id);
        this.log("failed_before_send", { orderId: o.id, code: e.code });
        return;
      }
      return skip(e instanceof DeliveryError ? e.code : "prepare_failed");
    }

    // The point of no return: record the hash first. If the order changed meanwhile, nothing is sent.
    const claimed = await repo.claimForDelivery(o.id, prepared.txHash);
    if (!claimed) return skip("order_changed");
    this.inflight.set(o.id, prepared);
    if (o.side === "buy") reserve(chainClassId, o.units);
    out.submitted.push(o.id);
    this.log("claimed", { orderId: o.id, txHash: prepared.txHash });

    try {
      await prepared.broadcast();
    } catch (e) {
      this.broadcastUnhealthy = true;
      // Ambiguous (it may have been accepted). The next pass looks up the hash and retries the same signed transaction.
      this.log("broadcast_failed", { orderId: o.id, txHash: prepared.txHash, message: e instanceof Error ? e.message : String(e) });
    }
    out.pending.push(o.id);
  }

  private log(event: string, data: Record<string, unknown>) { this.d.log?.(event, data); }
}
