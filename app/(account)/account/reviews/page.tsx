import { requireAuth } from "@/lib/auth/guards";
import { listDeliveryReviews, listMyDeliveryReviewOpportunities } from "@/lib/client-platform/reviews.service";
import { listMyDriverReviewOpportunities, listMyDriverReviews } from "@/lib/client-platform/driver-reviews.service";
import { listMyProductReviews, listMyProductReviewOpportunities } from "@/lib/client-platform/product-reviews.service";
import { listMyStoreReviewOpportunities, listMyStoreReviews } from "@/lib/client-platform/store-reviews.service";
import { ProductReviewSubmission } from "@/components/forms/ProductReviewSubmission";
import { DriverReviewSubmission } from "@/components/forms/DriverReviewSubmission";
import { DeliveryReviews } from "@/components/forms/DeliveryReviews";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
export default async function Page() {
  const user = await requireAuth();
  const [reviews, deliveryOpportunities, opportunities, driverReviews, productOpportunities, productReviews, sellerOpportunities, sellerReviews] = await Promise.all([
    listDeliveryReviews(user.id, false),
    user.role === "CUSTOMER" ? listMyDeliveryReviewOpportunities(user.id) : Promise.resolve([]),
    user.role === "CUSTOMER" ? listMyDriverReviewOpportunities(user.id) : Promise.resolve([]),
    user.role === "CUSTOMER" ? listMyDriverReviews(user.id) : Promise.resolve([]),
    user.role === "CUSTOMER" ? listMyProductReviewOpportunities(user.id) : Promise.resolve([]),
    user.role === "CUSTOMER" ? listMyProductReviews(user.id) : Promise.resolve([]),
    user.role === "CUSTOMER" ? listMyStoreReviewOpportunities(user.id) : Promise.resolve([]),
    user.role === "CUSTOMER" ? listMyStoreReviews(user.id) : Promise.resolve([]),
  ]);
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        eyebrow="Delivery experience"
        title="Reviews"
        description="Reviews from completed deliveries and business responses."
      />
      <OperationalPanel title="Delivery reviews">
        {user.role === "CUSTOMER" && <ProductReviewSubmission kind="DELIVERY" opportunities={deliveryOpportunities.map(order => ({ id: order.id, title: order.orderNumber, storeName: "", reference: order.orderNumber }))} />}
        <DeliveryReviews reviews={reviews} business={false} />
      </OperationalPanel>
      {user.role === "CUSTOMER" && <OperationalPanel title="Rate your marketplace seller" description="Rate the store separately from the products and courier.">
        <ProductReviewSubmission kind="STORE" opportunities={sellerOpportunities.map(order => ({ id: order.id, title: order.store.name, storeName: order.store.name, reference: order.publicReference }))} />
        {sellerReviews.length > 0 && <div className="mt-6">
          <DeliveryReviews kind="STORE" reviews={sellerReviews.map(review => ({ id: review.id, rating: review.rating, body: review.body, response: review.response,
            createdAt: review.createdAt.toISOString(), orderNumber: review.marketplaceStoreOrder.publicReference, authorName: review.marketplaceStoreOrder.store.name }))} />
        </div>}
      </OperationalPanel>}
      {user.role === "CUSTOMER" && <OperationalPanel title="Rate your marketplace purchases" description="Rate the original items you received separately from your delivery experience.">
        <ProductReviewSubmission opportunities={productOpportunities.map(item => ({ id: item.id, title: item.title, storeName: item.marketplaceStoreOrder.store.name, reference: item.marketplaceStoreOrder.publicReference }))} />
        {productReviews.length > 0 && <div className="mt-6 space-y-3">
          <h3 className="font-semibold">Your product reviews</h3>
          {productReviews.map(review => <div className="rounded-xl border border-[var(--kt-border)] p-4" key={review.id}>
            <p className="text-sm font-semibold">{review.orderLine.title} · {review.orderLine.marketplaceStoreOrder.store.name} · {review.rating}/5</p>
            <p className="mt-2 whitespace-pre-wrap text-sm">{review.body}</p>
          </div>)}
        </div>}
      </OperationalPanel>}
      {user.role === "CUSTOMER" && <OperationalPanel title="Rate your delivery driver"
        description="Only a completed delivery with one identifiable completing courier is eligible; this is separate from the store and delivery experience rating.">
        <DriverReviewSubmission opportunities={opportunities} />
        {driverReviews.length > 0 && <div className="mt-6 space-y-3">
          <h3 className="font-semibold">Your driver reviews</h3>
          {driverReviews.map(review => <div className="rounded-xl border border-[var(--kt-border)] p-4" key={review.id}>
            <p className="text-sm font-semibold">{review.order.orderNumber} · {review.driver.displayName ?? review.driver.driverCode} · {review.rating}/5</p>
            <p className="mt-2 whitespace-pre-wrap text-sm">{review.body}</p>
          </div>)}
        </div>}
      </OperationalPanel>}
    </ProtectedPageFrame>
  );
}
