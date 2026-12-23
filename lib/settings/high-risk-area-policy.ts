import { z } from "zod";
import { PROVINCES } from "@/lib/client-platform/contracts";
import seed from "./default-high-risk-areas.json";

const RiskAreaSchema = z.object({
  id: z.string().regex(/^(?:jhb|pta|area)-[a-z0-9-]{2,100}$/),
  municipality: z.string().trim().min(2).max(130),
  name: z.string().trim().min(2).max(130),
  suburbs: z.array(z.string().trim().min(2).max(130)).min(1).max(12),
  reviewSuburbs: z.array(z.string().trim().min(2).max(130)).max(24).optional(),
  cities: z.array(z.string().trim().min(2).max(130)).min(1).max(12),
  province: z.enum(PROVINCES),
  notes: z.string().trim().max(1000),
  active: z.boolean(),
}).strict();

export type HighRiskArea = z.infer<typeof RiskAreaSchema>;
export type MappedCashLocality = Readonly<{
  city?: string | null;
  suburb?: string | null;
  province?: string | null;
}>;

export function parseHighRiskAreas(raw: unknown): readonly HighRiskArea[] | null {
  const parsed = z.array(RiskAreaSchema).min(1).max(120).safeParse(raw);
  if (!parsed.success) return null;
  const ids = new Set<string>();
  for (const area of parsed.data) {
    if (ids.has(area.id)) return null;
    ids.add(area.id);
  }
  // Older persisted inventories lacked the ambiguity field; inherit the
  // original review-only aliases by identity until an administrator saves an
  // explicit list (including an empty list). Never reset their other edits.
  return Object.freeze(parsed.data.map(item => Object.freeze({
    ...item,
    reviewSuburbs: item.reviewSuburbs ?? seed.find(area => area.id === item.id)?.reviewSuburbs ?? [],
  })));
}

/** Seeded from the client's list. These are textual area indicators, NOT
 * invented legal geofences; the admin can update each note and alias. */
export const INITIAL_HIGH_RISK_AREAS: readonly HighRiskArea[] = (() => {
  const parsed = parseHighRiskAreas(seed);
  if (!parsed) throw new Error("Invalid original high-risk area inventory.");
  return parsed;
})();

const normalize = (value: string | null | undefined) => (value ?? "")
  .normalize("NFKC").toLocaleLowerCase("en-ZA")
  .replace(/[’']/g, "").replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");

// Normalize only explicitly known provider naming variants, never arbitrary
// substring matches or whole municipalities. The configured locality still
// has to match with its exact province and city.
const normalizeLocality = (value: string | null | undefined) => {
  const key = normalize(value);
  const aliases: Record<string, string> = {
    "city of johannesburg": "johannesburg",
    "city of johannesburg metropolitan municipality": "johannesburg",
    "johannesburg metropolitan municipality": "johannesburg",
    "thembisa": "tembisa",
    "city of tshwane": "tshwane",
    "city of tshwane metropolitan municipality": "tshwane",
    "tshwane metropolitan municipality": "tshwane",
  };
  return aliases[key] ?? key;
};

export type HighRiskAreaResult = Readonly<{
  matchedAreaIds: readonly string[];
  restrictCash: boolean;
  reviewRequired: boolean;
}>;

/** Exact named neighbourhood and matching city: never approximate a polygon
 * by substring, and never make all Gauteng high-risk.
 */
export function evaluateLocalityCashRisk(
  pickup: MappedCashLocality | null | undefined,
  dropoff: MappedCashLocality | null | undefined,
  areas: readonly HighRiskArea[],
): HighRiskAreaResult {
  const matched = new Set<string>();
  let reviewRequired = false;
  for (const point of [pickup, dropoff]) {
    if (!point || !point.city?.trim() || !point.suburb?.trim() || !point.province?.trim()) {
      reviewRequired = true;
      continue;
    }
    const province = normalize(point.province);
    // Cash locality rules are only asserted for active service provinces.
    const provinceAreas = areas.filter(a => normalize(a.province) === province);
    if (!provinceAreas.length) {
      reviewRequired = true;
      continue;
    }
    const city = normalizeLocality(point.city), suburb = normalizeLocality(point.suburb);
    const found = provinceAreas.filter(a => a.active
      && a.suburbs.some(value => normalizeLocality(value) === suburb)
      && a.cities.some(value => normalizeLocality(value) === city));
    for (const area of found) matched.add(area.id);
    if (!found.length && provinceAreas.some(a => a.active &&
      ((a.reviewSuburbs ?? []).some(value => normalizeLocality(value) === suburb) ||
        a.suburbs.some(value => normalizeLocality(value) === suburb)))) {
      // A named risk locality paired with a contradictory city, or a broad
      // provider label, is not proof that cash is safe.
      reviewRequired = true;
    }
  }
  return Object.freeze({
    matchedAreaIds: Object.freeze([...matched].sort()),
    restrictCash: matched.size > 0 || reviewRequired,
    reviewRequired,
  });
}

export function hasHighRiskCashAreaSnapshot(evidence: unknown): boolean {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return false;
  const record = evidence as Record<string, unknown>;
  if ("highRiskAreaReviewRequired" in record && typeof record.highRiskAreaReviewRequired !== "boolean") return true;
  if (record.highRiskAreaReviewRequired === true) return true;
  if ("highRiskAreaIdsAtDecision" in record) {
    const ids = record.highRiskAreaIdsAtDecision;
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id.trim())) return true;
    return ids.length > 0;
  }
  return false;
}
