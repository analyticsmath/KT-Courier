import { createHash } from "node:crypto";
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";
import { type NextRequest } from "next/server";
import { assertExactKeys, enforceMarketplaceMutation, integerField, marketplaceError, marketplaceJson, marketplaceOwner, readMarketplaceJson, stringField } from "@/lib/marketplace-checkout/api-policy";
import { executeMarketplaceCheckoutReview } from "@/lib/marketplace-checkout/composition-root";
import { resolveMarketplaceLegalEvidence } from "@/lib/marketplace-checkout/legal-evidence";

export async function POST(request: NextRequest, context: { params: Promise<{ reference: string }> }) {
  const limited = await enforceMarketplaceMutation(request, "checkout");
  if (limited) return limited;
  try {
    const owner = await marketplaceOwner(request, "checkout"); if (!owner) return marketplaceJson({ error: "Checkout access is required." }, 401);
    const body = await readMarketplaceJson(request);
    assertExactKeys(body, ["operationId", "requestHash", "checkoutVersion", "paymentPreference"]);
    const operationId = stringField(body, "operationId", 120); const clientHash = stringField(body, "requestHash", 160);
    const paymentPreference = body.paymentPreference ?? "DIGITAL_ONLY";
    if (paymentPreference !== "DIGITAL_ONLY" && paymentPreference !== "DEPOSIT_PLUS_COD") throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Select a supported payment method.");
    const requestHash = createHash("sha256").update(JSON.stringify({ clientHash, paymentPreference })).digest("hex");
    const { reference } = await context.params;
    const review = await executeMarketplaceCheckoutReview({ reference, owner, operationId, requestHash, paymentPreference, expectedVersion: integerField(body, "checkoutVersion") });
    return marketplaceJson({
      status: review.status, reviewVersion: review.reviewVersion, commercialFingerprint: review.commercialFingerprint,
      merchandiseSubtotal: review.merchandiseSubtotal, modifierSubtotal: review.modifierSubtotal,
      deliveryFeeTotal: review.deliveryFeeTotal, promotionDiscount: review.promotionDiscount, grandTotal: review.grandTotal,
      changes: review.changes, quotes: review.quotes, cashEligibility: review.cashEligibility ?? { eligible: false, reason: "CASH_ELIGIBILITY_UNAVAILABLE" }, legalEvidence: await resolveMarketplaceLegalEvidence(),
    });
  } catch (error) { return marketplaceError(error); }
}
