// Preview only. The transaction recalculates the maximum from the order and the
// spendable ledger balance. For COD, payable is the digital deposit alone.
function cents(value: string) {
  if (!/^(?:0|[1-9]\d{0,17})(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole + fraction.padEnd(2, "0"));
}

function zar(amount: bigint) {
  const digits = amount.toString().padStart(3, "0");
  return digits.slice(0, -2) + "." + digits.slice(-2);
}

export function parcelWalletPreview(payable: string, available: string, requested: string) {
  const due = cents(payable);
  const balance = cents(available);
  const spend = cents(requested.trim() || "0");
  if (due === null || balance === null || spend === null || spend > due || spend > balance) return null;
  return { wallet: zar(spend), external: zar(due - spend), maximum: zar(balance < due ? balance : due) };
}
