import { expect, it } from "vitest";
import { isFrozenCourierQuote, frozenCourierServiceScope } from "@/lib/marketplace-checkout/frozen-courier-quote";
const quote = { id: "quote", currency: "ZAR", storeId: "store", calculationVersion: "marketplace-matrix-v1", ruleSnapshot: { policyAuthority: "marketplace_delivery_matrix", policyVersion: 3 } };
const valid = { quote, storeId: "store", reference: "quote", version: "marketplace-matrix:3:quote" };
it("binds the persisted matrix version to its own paid store quote", () => { expect(isFrozenCourierQuote(valid)).toBe(true); });
it.each([{ version: "phase6:quote" }, { version: "marketplace-matrix:4:quote" }, { reference: "other" }, { storeId: "other" }, { quote: { ...quote, currency: "USD" } }, { quote: { ...quote, ruleSnapshot: { policyVersion: 3 } } }])("rejects a different frozen authority %j", changed => { expect(isFrozenCourierQuote({ ...valid, ...changed })).toBe(false); });
it("preserves the exact original Phase 6 quote binding", () => { expect(isFrozenCourierQuote({ ...valid, quote: { ...quote, calculationVersion: "phase6-v1" }, version: "phase6:quote" })).toBe(true); });
const courier = { ...quote, calculationVersion: "marketplace-courier-tariff-v1", ruleSnapshot: { policyAuthority: "existing_courier_tariffs", serviceKey: "CLIENT_EXPRESS", serviceVersion: 2, serviceDefinitionId: "express-v2" } };
it("freezes the exact selected courier service and its pricing version", () => { expect(isFrozenCourierQuote({ ...valid, quote: courier, version: "marketplace-courier:CLIENT_EXPRESS:2:quote" })).toBe(true); });
it.each(["marketplace-courier:CLIENT_ECONOMY:2:quote", "marketplace-courier:CLIENT_EXPRESS:3:quote", "marketplace-courier:CLIENT_EXPRESS:2:other", "phase6:quote"])("refuses an altered courier binding %s", version => { expect(isFrozenCourierQuote({ ...valid, quote: courier, version })).toBe(false); });

it("resolves approved matrix scope separately from named courier services and legacy parcel types", () => {
  expect(frozenCourierServiceScope({ ...quote, deliveryType: "PARCEL_DOCUMENT",
    ruleSnapshot: { ...quote.ruleSnapshot, businessModuleId: "grocery" } })).toEqual({
    businessModuleId: "grocery", deliveryServiceKey: "MARKETPLACE_MATRIX", deliveryServiceId: "MARKETPLACE_MATRIX", version: undefined,
  });
  expect(frozenCourierServiceScope(courier)).toMatchObject({ deliveryServiceKey: "CLIENT_EXPRESS", version: 2 });
  expect(frozenCourierServiceScope({ ...quote, ruleSnapshot: {} }).deliveryServiceKey).not.toBe("MARKETPLACE_MATRIX");
});
