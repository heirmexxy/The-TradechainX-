// Runs the chain delivery worker as its own process:   pnpm --filter @tradechainx/api delivery
// Exactly one instance may run: it holds a Postgres advisory lock and exits if another instance has it.
import { createWalletClient, http, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { pool } from "../db/client.ts";
import { chain, deployment, publicClient } from "../chain.ts";
import { env } from "../env.ts";
import { DeliveryWorker } from "./delivery.ts";
import { ViemMover } from "./viemMover.ts";
import { PgRepo } from "./pgRepo.ts";
import { buildDistributionService } from "./wiring.ts";

const LOCK_KEY = 7_201_001; // arbitrary, unique to this worker

if (!env.DELIVERY_SIGNER_KEY) throw new Error("DELIVERY_SIGNER_KEY is required to run the delivery worker.");
const treasury = privateKeyToAccount(env.DELIVERY_SIGNER_KEY as `0x${string}`);
const walletClient = createWalletClient({ account: treasury, chain, transport: http(env.RPC_URL) });

const lockConn = await pool.connect(); // the lock lives as long as this connection
const { rows } = await lockConn.query("SELECT pg_try_advisory_lock($1) AS got", [LOCK_KEY]);
if (!rows[0]?.got) {
  console.error("Another delivery worker holds the lock; exiting.");
  process.exit(1);
}

const worker = new DeliveryWorker({
  repo: new PgRepo(pool),
  service: buildDistributionService(),
  mover: new ViemMover({ publicClient, walletClient, treasury, unitsAddress: deployment.commodityUnits as Address }),
  clock: { now: () => new Date() },
  stuckAfterMs: env.DELIVERY_STUCK_MINUTES * 60_000,
  log: (event, data) => console.log(JSON.stringify({ at: new Date().toISOString(), worker: "delivery", event, ...data })),
});

for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => worker.stop());
console.log(JSON.stringify({ worker: "delivery", event: "started", treasury: treasury.address }));
await worker.run(env.DELIVERY_POLL_MS);
lockConn.release();
await pool.end();
