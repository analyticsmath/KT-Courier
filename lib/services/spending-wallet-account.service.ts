import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { LedgerError } from "@/lib/ledger/errors";
import { customerAccountPrefix } from "./customer-wallet.service";
import { ensureWalletForOwnerInTx, ensureLedgerAccountInTx } from "./wallet-account.service";

type WalletOwner = Readonly<{ ownerType: "CUSTOMER" | "STORE"; ownerId: string }>;

function canonicalStoreAccountPrefix(storeId: string): string {
  return `STORE-${createHash("sha256").update(storeId).digest("hex").slice(0, 24).toUpperCase()}`;
}

/** Reuse existing canonical-purpose liabilities even when their code is from
 * a prior deployment. Referrals and refunds must never create parallel funds. */
export async function ensureWalletAvailableAccountInTx(
  tx: Prisma.TransactionClient,
  owner: WalletOwner,
) {
  const wallet = await ensureWalletForOwnerInTx(tx, {
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    currency: "ZAR",
  });

  const purpose = owner.ownerType === "CUSTOMER"
    ? "CUSTOMER_WALLET_AVAILABLE"
    : "STORE_REFERRAL_WALLET_AVAILABLE";

  const existingByPurpose = await tx.ledgerAccount.findUnique({
    where: {
      walletId_purpose_currency: {
        walletId: wallet.id,
        purpose,
        currency: "ZAR",
      },
    },
  });
  if (existingByPurpose) {
    if (
      existingByPurpose.category !== "LIABILITY" ||
      existingByPurpose.status !== "ACTIVE" ||
      existingByPurpose.allowNegative
    ) {
      throw new LedgerError("LEDGER_OWNER_INVALID", "Existing wallet account is not valid for spending.");
    }
    return existingByPurpose;
  }

  const prefix = owner.ownerType === "CUSTOMER"
    ? customerAccountPrefix(owner.ownerId)
    : canonicalStoreAccountPrefix(owner.ownerId);

  const code = owner.ownerType === "CUSTOMER"
    ? `${prefix}-WALLET-ZAR`
    : `${prefix}-REFERRAL-ZAR`;

  return ensureLedgerAccountInTx(tx, {
    walletId: wallet.id,
    code,
    purpose,
    category: "LIABILITY",
    currency: "ZAR",
  });
}
