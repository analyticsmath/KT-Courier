import { isPaystackEftChannelApproved } from "@/lib/payments/providers/paystack/paystack-config";
import { isCommercialOperationIncluded } from "@/lib/runtime/commercial-launch-profile";
import type { Metadata } from "next";
import { connection } from "next/server";
import Link from "next/link";
import { Suspense } from "react";
import { CheckoutExperience } from "@/components/public-v2/commerce/CheckoutExperience";
import { MarketplaceUnavailable } from "@/components/public-v2/marketplace";
import { getCurrentUser } from "@/lib/auth/current-user";
import { noIndexPublicMetadata } from "@/lib/public-site/site-metadata";
import { evaluateMarketplaceCheckoutPublicGate } from "@/lib/marketplace-checkout/production-lock";
import { resolvePublicCheckoutSurfaceContext } from "@/lib/runtime/commercial-release-authority.server";
import { resolveQaAcceptanceSessionContext } from "@/lib/qa-acceptance/access";

export const metadata: Metadata = {
  title: "Secure Checkout | KT Couriers Marketplace",
  ...noIndexPublicMetadata,
  robots: { index: false, follow: true },
};

export default async function MarketplaceCheckoutPage() {
  await connection();
  const user = await getCurrentUser().catch(() => null);
  const [{ releaseAuthorization, controlledAccess }, qaCtx] = await Promise.all([
    resolvePublicCheckoutSurfaceContext(user?.id),
    user ? resolveQaAcceptanceSessionContext(user.id).catch(() => null) : Promise.resolve(null),
  ]);
  const gate = evaluateMarketplaceCheckoutPublicGate(process.env, { releaseAuthorization });
  if (!gate.enabled && !qaCtx && !controlledAccess?.eligible) {
    return <MarketplaceUnavailable routeContext="checkout" />;
  }
  return (
    <>
      {controlledAccess?.eligible ? (
        <div
          className="mx-auto mt-4 max-w-5xl rounded-xl border border-[var(--kt-public-border-default)] bg-[var(--kt-public-surface-secondary)] px-4 py-3 text-sm text-[var(--kt-public-text-primary)]"
          role="status"
        >
          <strong>Controlled Production Acceptance Window</strong> — Bounded live Paystack acceptance active for this enrolled account (remaining orders: {controlledAccess.remainingOrders}).{" "}
          Public commerce remains paused for non-enrolled users.
        </div>
      ) : null}
      {qaCtx ? (
        <div
          className="mx-auto mt-4 max-w-5xl rounded-xl border border-[var(--kt-public-border-default)] bg-[var(--kt-public-surface-secondary)] px-4 py-3 text-sm text-[var(--kt-public-text-primary)]"
          role="status"
        >
          <strong>QA Acceptance Lane (Paystack Test Mode)</strong> — Active run{" "}
          <span className="font-mono text-xs">{qaCtx.activeRunReference ?? "enrolled session"}</span>. Transactions route strictly via Paystack sandbox credentials into non-withdrawable isolated wallets.{" "}
          <Link href="/shop/qa" className="font-semibold underline underline-offset-4">Back to QA Storefront</Link>
        </div>
      ) : null}
      <Suspense fallback={<div style={{ padding: "4rem 0", textAlign: "center" }}>Loading checkout...</div>}>
        <CheckoutExperience
          eftAvailable={isPaystackEftChannelApproved() && isCommercialOperationIncluded("PARCEL_EFT_CHECKOUT") && !releaseAuthorization?.excludedCapabilities?.includes("PAYSTACK_EFT") && (gate.enabled || Boolean(qaCtx))}
          cashChoiceAvailable={Boolean(qaCtx) || (gate.enabled && isCommercialOperationIncluded("COD") && !releaseAuthorization?.excludedCapabilities?.includes("COD_DEPOSIT_AND_CASH"))}
        />
      </Suspense>
    </>
  );
}
