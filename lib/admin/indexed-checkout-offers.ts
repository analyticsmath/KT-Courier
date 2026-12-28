/** The operator and seller must count the same offer at the same price.
 * Stock in the search index alone says nothing about package approval. */
export function countIndexedCheckoutOffers(
  eligible: readonly { offerId: string; priceVersionId: string }[],
  indexed: readonly { offerId: string; priceVersionId: string; stocked: boolean | null }[],
) {
  const prices = new Map(indexed.filter(row => row.stocked).map(row => [row.offerId, row.priceVersionId]));
  return new Set(eligible.filter(offer => prices.get(offer.offerId) === offer.priceVersionId)
    .map(offer => offer.offerId)).size;
}
