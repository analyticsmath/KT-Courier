import { readOwnerReviewRequest } from "@/lib/admin/store-application-follow-up";
import { StoreProfileSubmission } from "./StoreProfileSubmission";

export async function StoreProfileReview({ storeId, userId }: { storeId: string; userId: string }) {
  const state = await readOwnerReviewRequest(storeId, userId);
  if (!state) return null;
  return <StoreProfileSubmission key={state.expectedEventId ?? storeId} storeId={storeId} state={state} />;
}
