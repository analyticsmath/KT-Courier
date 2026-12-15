/** Minimal durable provider evidence for the asynchronous financial handlers.
 * Signature verification always uses the untouched request body first. This
 * projection never retains card authorizations, customer details, arbitrary
 * metadata, bank details, free-form notes, or a raw-payload fallback.
 */
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function identifier(value: unknown): string | number | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:=._-]{0,199}$/.test(value) ||
      /(?:sk|pk)_(?:live|test)_|whsec_|AUTH_/i.test(value)) return undefined;
  return value;
}

export function projectPaystackWebhookSnapshot(payload: unknown): {
  event: string;
  data: Record<string, string | number | { recipient_code: string }>;
} {
  const envelope = record(payload);
  const event = typeof envelope?.event === "string" &&
    /^[a-z][a-z0-9_.]{0,119}$/.test(envelope.event) ? envelope.event : "unknown";
  const input = record(envelope?.data);
  const data: Record<string, string | number | { recipient_code: string }> = {};
  if (!input) return { event, data };

  const keys = ["id", "reference"];
  if (event.startsWith("refund.")) keys.push("transaction_reference");
  if (event.startsWith("transfer.")) keys.push("transfer_code");
  for (const key of keys) {
    const value = identifier(input[key]);
    if (value !== undefined) data[key] = value;
  }
  if (typeof input.amount === "number" && Number.isSafeInteger(input.amount) && input.amount >= 0) {
    data.amount = input.amount;
  }
  for (const key of ["currency", "status", "channel"]) {
    const value = identifier(input[key]);
    if (typeof value === "string") data[key] = value;
  }
  if (input.domain !== undefined) {
    const domain = typeof input.domain === "string" ? input.domain.trim().toLowerCase() : "";
    // Do not drop a conflicting domain: the verifier must reject it.
    data.domain = domain === "live" || domain === "test" ? domain : "invalid";
  }
  for (const key of ["created_at", "paid_at", "refunded_at", "due_at", "evidence_deadline"]) {
    const value = input[key];
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
        Number.isFinite(Date.parse(value))) data[key] = value;
  }
  if (event.startsWith("transfer.")) {
    const recipientCode = identifier(record(input.recipient)?.recipient_code);
    if (typeof recipientCode === "string") data.recipient = { recipient_code: recipientCode };
  }
  if (event.startsWith("charge.dispute.")) {
    const resolution = identifier(input.resolution);
    if (typeof resolution === "string") data.resolution = resolution;
  }
  return { event, data };
}
