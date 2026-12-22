import { expect, it } from "vitest";
import { phase25Enrolment, phase25User, withDisposablePhase25Scenario } from "./phase25-scenario-support";
import { ensureWalletForOwnerInTx, ensureLedgerAccountInTx } from "@/lib/services/wallet-account.service";
import { requestPromoterWithdrawal } from "@/lib/promoters/qualification-earning.service";

it("creates an empty canonical promoter wallet without direct credit and denies withdrawals by unrelated/unverified actors", () => withDisposablePhase25Scenario(async (db, marker) => {
  const { user, account } = await phase25Enrolment(db, marker);
  const stranger = await phase25User(db, `${marker}-stranger`, "CUSTOMER");
  const wallet = await ensureWalletForOwnerInTx(db, { ownerType: "PROMOTER", ownerId: account.id, currency: "ZAR" });
  const input = { walletId: wallet.id, code: `WD-${marker}`.toUpperCase(), purpose: "OWNER_WITHDRAWABLE" as const, category: "LIABILITY" as const, currency: "ZAR" as const };
  const ledger = await ensureLedgerAccountInTx(db, input);
  const duplicate = await ensureLedgerAccountInTx(db, input);
  expect(duplicate.id).toBe(ledger.id);
  for (const actorUserId of [stranger.id, user.id]) {
    await expect(requestPromoterWithdrawal(db, { promoterAccountId: account.id, actorUserId, amount: "5.00", payoutDestinationPublicReference: `${marker}-destination`, operationId: `${marker}-${actorUserId}` })).rejects.toMatchObject({ code: "PROMOTER_FORBIDDEN" });
  }
  const stored = await db.ledgerAccount.findUniqueOrThrow({ where: { id: ledger.id } });
  expect(stored.currentBalance.toFixed(2)).toBe("0.00");
  expect(stored.creditTotal.toFixed(2)).toBe("0.00");
  expect(stored.debitTotal.toFixed(2)).toBe("0.00");
}));
