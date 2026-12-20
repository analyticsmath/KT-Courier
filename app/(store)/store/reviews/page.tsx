import { requireBusinessPage } from "@/lib/client-platform/business-auth";
import { listStoreSellerReviews } from "@/lib/client-platform/store-reviews.service";
import { listStoreProductReviews } from "@/lib/client-platform/product-reviews.service";
import { listDeliveryReviews } from "@/lib/client-platform/reviews.service";
import { DeliveryReviews } from "@/components/forms/DeliveryReviews";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
export default async function Page() {
  const { user } = await requireBusinessPage("/store/reviews");
  const [reviews, productReviews, sellerReviews] = await Promise.all([listDeliveryReviews(user.id, true), listStoreProductReviews(user.id), listStoreSellerReviews(user.id)]);
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        eyebrow="Delivery experience"
        title="Reviews"
        description="Reviews from completed deliveries and business responses."
      />
      <OperationalPanel title="Delivery reviews">
        <DeliveryReviews reviews={reviews} business={true} />
      </OperationalPanel>
      <OperationalPanel title="Verified seller reviews" description="Reviews of your store from customers with completed marketplace orders.">
        <DeliveryReviews business kind="STORE" reviews={sellerReviews.map(review => ({ id: review.id, rating: review.rating, body: review.body, response: review.response,
          createdAt: review.createdAt.toISOString(), orderNumber: review.marketplaceStoreOrder.publicReference,
          authorName: review.marketplaceStoreOrder.marketplaceOrder.customer?.name ?? "Customer" }))} />
      </OperationalPanel>
      <OperationalPanel title="Verified product reviews" description="Reviews of items delivered to your marketplace customers.">
        {productReviews.length ? <div className="space-y-3">{productReviews.map(review => <article key={review.id} className="rounded-xl border border-[var(--kt-border)] p-4">
          <p className="font-semibold">{review.orderLine.title} · {review.rating}/5</p>
          <p className="mt-2 whitespace-pre-wrap text-sm">{review.body}</p>
        </article>)}</div> : <p className="text-sm">No verified product reviews yet.</p>}
      </OperationalPanel>
    </ProtectedPageFrame>
  );
}
