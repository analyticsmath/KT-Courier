export const HOLD_SUBJECT_TYPES = ["User", "Order", "Driver", "Store", "Vehicle", "Claim", "ContactMessage", "PrivateMediaObject", "DriverLocationEvidence", "Incident"] as const;
export type HoldSubjectType = (typeof HOLD_SUBJECT_TYPES)[number];
export const HOLD_SUBJECT_REFERENCE_HINT: Record<HoldSubjectType, string> = {
  User: "Account ID (not an email address)",
  Order: "Courier order number or ID",
  Driver: "Driver code or profile ID",
  Store: "Store ID or slug",
  Vehicle: "Vehicle reference or ID",
  Claim: "Claim reference or ID",
  ContactMessage: "Contact message ID",
  PrivateMediaObject: "Private document PMO reference",
  DriverLocationEvidence: "Location evidence reference",
  Incident: "Incident reference or ID",
};
