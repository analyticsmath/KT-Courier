import { canStartSubscriptionCheckout } from "@/lib/subscriptions/production-lock";
import { MembershipPage } from "@/components/public-v2/membership";
import { publicPageMetadata } from "@/lib/public-site/site-metadata";

export const metadata = publicPageMetadata({
  title: "Membership information",
  description: "Review KT Couriers membership information and currently available plans.",
  route: "/membership",
});

export default async function MembershipRoutePage() {
  return <MembershipPage canStart={await canStartSubscriptionCheckout()} />;
}
