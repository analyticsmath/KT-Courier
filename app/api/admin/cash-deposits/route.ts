import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { listCashDeposits, listCashRemittanceBatches } from "@/lib/client-platform/driver-cash.service";
import { json, failure } from "@/lib/client-platform/api";
export async function GET() {
  const a = await requireAdminApiPermission("cod_operations.manage");
  if (a.response) return a.response;
  try {
    const [deposits, batches] = await Promise.all([
      listCashDeposits(a.user),
      listCashRemittanceBatches(a.user),
    ]);
    return json({ deposits, batches });
  } catch (e) {
    return failure(e);
  }
}
