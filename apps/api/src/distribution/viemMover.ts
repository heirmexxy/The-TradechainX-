// viem implementation of the UnitMover port. NOT COMPILED OR RUN YET: it was written without the dependencies
// installed, against viem 2.x. Type-check it (`pnpm typecheck`) and run it against anvil before trusting it.
//
// Buys are signed with the treasury key. Sells and buybacks move units out of a customer wallet whose keys a
// custodian holds, so they need a CustomerSigner; without one they stay `accepted` and the worker reports
// "custodian_signing_not_configured" rather than faking anything.
import { encodeFunctionData, keccak256, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { commodityUnitsAbi } from "@tradechainx/shared";
import { DeliveryError, type PreparedTransfer, type ReceiptStatus, type Transfer, type UnitMover } from "./delivery.ts";

/** Implemented by the custodian integration: signs (does not send) a transaction from a customer wallet it holds. */
export interface CustomerSigner {
  signTransaction(req: { from: Address; to: Address; data: Hex; chainId: number }): Promise<Hex>;
}

export interface ViemMoverDeps {
  publicClient: PublicClient;
  walletClient: WalletClient;
  treasury: PrivateKeyAccount;
  unitsAddress: Address;
  customerSigner?: CustomerSigner;
}

export class ViemMover implements UnitMover {
  constructor(private d: ViemMoverDeps) {}

  async treasuryUnits(chainClassId: bigint): Promise<bigint> {
    return (await this.d.publicClient.readContract({
      address: this.d.unitsAddress,
      abi: commodityUnitsAbi,
      functionName: "balanceOf",
      args: [this.d.treasury.address, chainClassId],
    })) as bigint;
  }

  async prepare(t: Transfer): Promise<PreparedTransfer> {
    const wallet = t.wallet as Address;
    const [from, to] = t.side === "buy" ? [this.d.treasury.address, wallet] : [wallet, this.d.treasury.address];
    const data = encodeFunctionData({ abi: commodityUnitsAbi, functionName: "safeTransferFrom", args: [from, to, t.chainClassId, t.units, "0x"] });
    const chainId = await this.d.publicClient.getChainId();

    let raw: Hex;
    if (t.side === "buy") {
      const request = await this.d.publicClient.prepareTransactionRequest({ account: this.d.treasury, to: this.d.unitsAddress, data, chain: this.d.walletClient.chain });
      raw = await this.d.treasury.signTransaction(request as Parameters<PrivateKeyAccount["signTransaction"]>[0]);
    } else {
      if (!this.d.customerSigner) throw new DeliveryError("custodian_signing_not_configured", "No custodian signer is configured, so customer-side transfers cannot be signed yet.");
      raw = await this.d.customerSigner.signTransaction({ from, to: this.d.unitsAddress, data, chainId });
    }

    return {
      txHash: keccak256(raw),
      broadcast: async () => {
        try {
          await this.d.publicClient.sendRawTransaction({ serializedTransaction: raw });
        } catch (e) {
          // Re-sending a transaction the node already has is not an error for us.
          if (/already known|known transaction|nonce too low|already imported/i.test(String(e))) return;
          throw e;
        }
      },
    };
  }

  async receipt(txHash: string): Promise<ReceiptStatus> {
    try {
      const r = await this.d.publicClient.getTransactionReceipt({ hash: txHash as Hex });
      return r.status === "success" ? "success" : "reverted";
    } catch (e) {
      if (/could not be found|not found/i.test(String(e))) return "unknown";
      throw e;
    }
  }
}
