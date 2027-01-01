import { createHash } from "node:crypto";
import { parseStoreOperatingHours } from "@/lib/qa-acceptance/operating-hours";

type EditableStore = {
  id: string;
  name: string;
  contactName: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  operatingHours?: unknown;
};

// Bind each form to the fields it can overwrite. Other panels (pickup,
// branding, etc.) can save independently without invalidating the draft.
export function storeEditVersion(store: EditableStore, panel: "profile" | "contacts" | "hours") {
  const snapshot = [
    store.id, panel,
    ...(panel === "profile" ? [store.name] : []),
    ...(panel !== "hours" ? [store.contactName, store.contactEmail, store.contactPhone] : []),
    ...(panel !== "contacts" ? [parseStoreOperatingHours(store.operatingHours)] : []),
  ];
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

export class StoreEditConflict extends Error {
  constructor() {
    super("These store details changed while you were editing. Copy your changes, reload the page and review the latest details before saving.");
  }
}
