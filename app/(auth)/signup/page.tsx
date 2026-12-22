import { signupAgreementDisplay } from "@/lib/auth/signup-agreement.server";
import { resolvePromotersGovernedReady } from "@/lib/promoters/production-readiness";
import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { AuthRouteIntro } from "@/components/public-v2/auth";
import { SignupForm } from "./SignupForm";

export const metadata: Metadata = {
  title: "Create an account",
  description: "Create a customer, business, or courier driver account with KT Couriers.",
  robots: { index: false, follow: false },
};

export default async function SignupPage() {
  // Legal versions and promoter eligibility must be resolved against the live
  // database, never frozen into a static signup page during image compilation.
  await connection();
  const [promotersOpen, agreement] = await Promise.all([resolvePromotersGovernedReady().catch(() => false), signupAgreementDisplay().catch(() => null)]);
  return (
    <>
      <AuthRouteIntro title="Create your KT account">
        Choose how you use KT, then complete your account details.
      </AuthRouteIntro>
      <Suspense fallback={<p>Loading account options…</p>}>
        <SignupForm promotersOpen={promotersOpen} agreement={agreement} />
      </Suspense>
    </>
  );
}
