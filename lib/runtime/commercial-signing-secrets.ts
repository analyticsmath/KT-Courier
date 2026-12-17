/** Server-only signing prerequisites, shared by operations and activation checks. */
type Environment = Readonly<Record<string, string | undefined>>;

function validSecret(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length >= 32 &&
    !/(?:replace[-_ ]?with|placeholder|change[-_ ]?me|your[-_ ]?(?:key|secret|token))/i.test(value);
}

export function promoterSigningSecret(env: Environment = process.env): string | null {
  return validSecret(env.PROMOTER_REFERRAL_HMAC_SECRET) ? env.PROMOTER_REFERRAL_HMAC_SECRET : null;
}

export function advertisingSigningSecret(env: Environment = process.env): string | null {
  return validSecret(env.AD_SECRET) ? env.AD_SECRET : null;
}
