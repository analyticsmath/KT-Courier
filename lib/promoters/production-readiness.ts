import { PromoterError } from "./errors";

/** Source lock: only Phase 26.5 may change this after consolidated proof. */
export const PROMOTERS_PRODUCTION_VALIDATION_APPROVED = false;
export const PROMOTERS_PRODUCTION_BLOCK_REASON = "CONSOLIDATED_VALIDATION_NOT_APPROVED" as const;

/**
 * This is intentionally unconditional.  A test parameter or environment switch
 * would turn the release gate into a production bypass, so tests exercise the
 * policy/services with injected repositories instead.
 */
export function assertPromotersProductionReady(): void {
  if (PROMOTERS_PRODUCTION_VALIDATION_APPROVED) return;
  throw new PromoterError("PROMOTER_PRODUCTION_LOCKED", `Promoter operations are inactive pending ${PROMOTERS_PRODUCTION_BLOCK_REASON}.`);
}

export function promotersProductionReady(): boolean {
  return PROMOTERS_PRODUCTION_VALIDATION_APPROVED;
}

export async function resolvePromotersGovernedReady(
  options: Readonly<{ db?: unknown; env?: NodeJS.ProcessEnv | Record<string, string | undefined>; now?: Date }> = {},
): Promise<boolean> {
  if (PROMOTERS_PRODUCTION_VALIDATION_APPROVED) return true;
  const { readOptionalModuleActivation } = await import("@/lib/governance/commercial-scope");
  const state = await readOptionalModuleActivation("PROMOTERS", options as never);
  return state.active;
}

export async function assertPromotersGovernedReady(
  options: Readonly<{ db?: unknown; env?: NodeJS.ProcessEnv | Record<string, string | undefined>; now?: Date }> = {},
): Promise<void> {
  if (await resolvePromotersGovernedReady(options)) return;
  throw new PromoterError("PROMOTER_PRODUCTION_LOCKED", `Promoter operations are inactive pending ${PROMOTERS_PRODUCTION_BLOCK_REASON}.`);
}
