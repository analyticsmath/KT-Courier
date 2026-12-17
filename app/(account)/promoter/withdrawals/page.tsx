import { getOwnerWithdrawalOverview } from "@/lib/services/withdrawal-query.service";
import { withdrawalProductionReadiness } from "@/lib/withdrawals/withdrawal-production-readiness";
import type { Metadata } from "next";
import { PromoterAccessRestrictedPage, PromoterAccountUnavailablePage, PromoterWithdrawalsPage } from "@/components/protected-v2/promoter";
import { requireRole } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { getPromoterPresentationContext, getPromoterWalletProjection, getPromoterWithdrawalRecords, canMutatePromoter } from "@/lib/promoter-presentation";
import { UserRole } from "@/types/db";

export const metadata: Metadata = { title: "Promoter withdrawals" };

export default async function Page() {
  const user = await requireRole(UserRole.PROMOTER);
  const context = await getPromoterPresentationContext({ userId: user.id, role: user.role, permission: PERMISSIONS.PROMOTER_WALLET_READ_OWN });
  const account = context.account;
  if (!account) return <PromoterAccountUnavailablePage title="Withdrawals unavailable" />;
  if (!context.canReadRecords) return <PromoterAccessRestrictedPage account={account} title="Withdrawals unavailable" />;
  const [withdrawals, wallet] = await Promise.all([getPromoterWithdrawalRecords(account.id), getPromoterWalletProjection(account.id)]);
  const canRequest = account.status === "ACTIVE" && account.identityStatus === "VERIFIED" && account.taxProfileStatus === "READY" && account.payoutReadinessStatus === "READY" && account.agreementStatus === "ACCEPTED" && await canMutatePromoter(user, PERMISSIONS.PROMOTER_WITHDRAWALS_CREATE_OWN);
  const overview = canRequest ? await getOwnerWithdrawalOverview(user.id) : null;
  const disabledReason = !canRequest ? "Your promoter account and payout compliance must be approved before you can request a withdrawal." : !withdrawalProductionReadiness().productionActive ? "Payout processing is not currently active." : !overview?.destinations.length ? "Ask finance to configure an approved payout destination." : null;
  return <PromoterWithdrawalsPage withdrawals={withdrawals} wallet={wallet} destinations={overview?.destinations ?? []} disabledReason={disabledReason} />;
}
