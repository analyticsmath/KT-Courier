import type { NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import {
  listDriverRemittanceBatches,
  RemittanceBatchSchema,
  submitDriverRemittanceBatch,
} from "@/lib/client-platform/driver-cash.service";
import { json, failure, mutation } from "@/lib/client-platform/api";

export async function GET() {
  const u = await getCurrentUser();
  if (!u) return json({ error: "Sign in to continue." }, 401);
  try {
    return json({ batches: await listDriverRemittanceBatches(u.id) });
  } catch (e) {
    return failure(e);
  }
}

export async function POST(req: NextRequest) {
  const u = await getCurrentUser();
  if (!u) return json({ error: "Sign in to continue." }, 401);
  const b = await mutation(req, `deposit-batch:${u.id}`);
  if ("response" in b) return b.response;
  const p = RemittanceBatchSchema.safeParse(b.body);
  if (!p.success) {
    return json(
      { error: "Provide totalAmount, bankReference, depositDate, proof reference, operationId, and valid order allocations." },
      422,
    );
  }
  try {
    return json(await submitDriverRemittanceBatch(u.id, p.data), 201);
  } catch (e) {
    return failure(e);
  }
}
