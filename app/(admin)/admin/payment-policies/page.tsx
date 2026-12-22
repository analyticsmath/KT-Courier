import { requireAdminPagePermission } from "@/lib/auth/guards";
import { listPaymentConfigurations } from "@/lib/client-platform/payment-configuration.service";
import { PaymentPolicyConfiguration } from "@/components/forms/PaymentPolicyConfiguration";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
export const metadata = { title: "Payment policies" };
export default async function Page() {
  const u = await requireAdminPagePermission("cod_operations.manage", "/admin");
  const data = await listPaymentConfigurations(u);
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        eyebrow="Cash operations"
        title="Payment policies"
        description="Configure online payment and independently approved deposit-and-cash policies for parcel and marketplace orders, with area limits and independent review."
      />
      <OperationalPanel title="Payment configuration">
        <PaymentPolicyConfiguration data={data} />
      </OperationalPanel>
    </ProtectedPageFrame>
  );
}
