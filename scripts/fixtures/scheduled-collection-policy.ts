import type { CollectionSchedule } from "@/lib/client-platform/collection-schedule";

/** Isolated browser fixture only. Never a proposed commercial operating schedule. */
export const DISPOSABLE_COLLECTION_SCHEDULE: CollectionSchedule = {
  weekdays: [1, 2, 3, 4, 5, 6, 7],
  opens: "00:00",
  closes: "24:00",
  capacityPerSlot: 100,
  leadHours: 1,
  advanceDays: 30,
  closedDates: [],
};
