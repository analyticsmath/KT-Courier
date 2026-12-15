import type { PaymentProviderCode } from "@/lib/payments/types";
import { RefundError } from "../errors";
import type { RefundProviderAdapter } from "./refund-provider-adapter";

import { PaystackRefundAdapter } from "./paystack/paystack-refund-adapter";

export const KNOWN_REFUND_PROVIDER_CODES = Object.freeze(["PAYSTACK"] as const);

export class RefundProviderRegistry {
  readonly #adapters = new Map<PaymentProviderCode, RefundProviderAdapter>();

  constructor(adapters: readonly RefundProviderAdapter[] = []) {
    for (const adapter of adapters) {
      if (!(KNOWN_REFUND_PROVIDER_CODES as readonly string[]).includes(adapter.code) || this.#adapters.has(adapter.code)) {
        throw new RefundError("REFUND_PROVIDER_NOT_READY", "Refund provider registry configuration is invalid.");
      }
      this.#adapters.set(adapter.code, adapter);
    }
  }

  getAdapter(code: PaymentProviderCode): RefundProviderAdapter {
    if (code !== "PAYSTACK") {
      throw new RefundError("REFUND_PROVIDER_UNSUPPORTED", "PayFast is permanently retired. External refunds are Paystack-only.");
    }
    const adapter = this.#adapters.get(code);
    if (!adapter) throw new RefundError("REFUND_PROVIDER_NOT_READY", "Refund provider is unavailable.");
    return adapter;
  }
}

export function createProductionRefundProviderRegistry(): RefundProviderRegistry {
  return new RefundProviderRegistry([
    new PaystackRefundAdapter(),
  ]);
}

