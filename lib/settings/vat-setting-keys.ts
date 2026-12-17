export function isVatSetting(key: string): boolean {
  return ["pricing.vat.enabled", "pricing.vat.rate", "pricing.marketplace_vat.enabled", "pricing.marketplace_vat.rate"].includes(key);
}
