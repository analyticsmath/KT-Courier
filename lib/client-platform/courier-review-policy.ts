import type { Prisma } from "@prisma/client";

/** Keep test identities and synthetic orders out of commercial review data. */
export const liveCourierReviewOrder = {
  isQaAcceptance: false,
  qaAcceptanceRunId: null,
  customer: { isQaAcceptance: false },
  OR: [{ storeId: null }, { store: { isQaAcceptance: false } }],
} satisfies Prisma.OrderWhereInput;

export function eligibleCourierReviewOrder(customerId: string): Prisma.OrderWhereInput {
  return { ...liveCourierReviewOrder, customerId,
    customer: { isQaAcceptance: false, role: "CUSTOMER", status: "ACTIVE" },
    status: { in: ["DELIVERED", "COMPLETED"] } };
}

export const liveDeliveryReview = {
  order: liveCourierReviewOrder,
  author: { isQaAcceptance: false },
} satisfies Prisma.DeliveryReviewWhereInput;

export const liveReviewDriver = {
  isQaAcceptance: false,
  user: { isQaAcceptance: false },
} satisfies Prisma.DriverProfileWhereInput;

export const liveDriverReview = {
  order: liveCourierReviewOrder,
  author: { isQaAcceptance: false },
  driver: liveReviewDriver,
} satisfies Prisma.DriverReviewWhereInput;
