import { describe, expect, it } from "vitest";
import {
  customerCheckoutAddressPrefill,
  checkoutSavedAddressEvidence,
  sameCheckoutLocation,
  selectableCustomerAddresses,
  type CustomerCheckoutSavedAddress,
} from "@/lib/marketplace-checkout/customer-checkout-prefill";

const address: CustomerCheckoutSavedAddress = {
  id: "customer-default", type: "CUSTOMER", label: "Home", isDefault: true,
  contactName: "Customer Recipient", contactPhone: "0821111111",
  line1: "15 Example Street", line2: "Flat 2", city: "Johannesburg",
  province: "Gauteng", postalCode: "2000", country: "South Africa",
  accessNotes: "Reception", formattedAddress: "15 Example Street, Johannesburg, South Africa",
  placeId: "ChIJexample123", latitude: -26.2041, longitude: 28.0473,
};

describe("same-account marketplace checkout address prefill", () => {
  it("prefers a default customer/delivery address over a nondefault pickup", () => {
    const results = selectableCustomerAddresses([
      { ...address, id: "pickup", type: "PICKUP", isDefault: false },
      address,
    ]);
    expect(results.map(item => item.id)).toEqual(["customer-default", "pickup"]);
  });

  it("rejects incomplete and non-SA address book entries", () => {
    expect(selectableCustomerAddresses([
      { ...address, id: "wrong-country", country: "Zimbabwe" },
      { ...address, id: "empty", line1: "" },
    ])).toEqual([]);
  });

  it("accepts South African ISO country codes in saved checkout addresses", () => {
    const entries = selectableCustomerAddresses([
      { ...address, id: "iso2", country: "ZA" },
      { ...address, id: "iso3", country: "RSA" },
      { ...address, id: "iso3z", country: " ZAF " },
      { ...address, id: "full", country: "South Africa" },
      { ...address, id: "foreign", country: "Zimbabwe" },
    ]);
    expect(new Set(entries.map(item => item.id))).toEqual(new Set(["iso2", "iso3", "iso3z", "full"]));
  });

  it("fills checkout's contact-address fields without losing a valid map pin or independent suburb", () => {
    expect(customerCheckoutAddressPrefill({ ...address, line2: "Unit 4B", suburb: "Rosebank" })).toMatchObject({
      line1: "15 Example Street", line2: "Unit 4B", suburb: "Rosebank", city: "Johannesburg",
      province: "Gauteng", postalCode: "2000", instructions: "Reception",
      needsSuburbConfirmation: false, needsMapLocationConfirmation: false,
      mapped: { placeId: "ChIJexample123", latitude: -26.2041, longitude: 28.0473, suburb: "Rosebank" },
    });
  });

  it("never promotes unit/building line2 into suburb when a saved address has no canonical suburb or map pin", () => {
    expect(customerCheckoutAddressPrefill({ ...address, line2: "Unit 4B", suburb: null, placeId: null, latitude: null, longitude: null })).toMatchObject({
      line2: "Unit 4B",
      suburb: "",
      needsSuburbConfirmation: true,
      needsMapLocationConfirmation: true,
      mapped: null,
    });
  });

  it("reuses verified saved coordinates when Place ID is missing, without promoting line2 into suburb (C06)", () => {
    expect(customerCheckoutAddressPrefill({ ...address, line2: "Unit 4B", suburb: "Rosebank", placeId: null })).toMatchObject({
      line2: "Unit 4B",
      suburb: "Rosebank",
      needsSuburbConfirmation: false,
      needsMapLocationConfirmation: false,
      hasSavedCoordinatePinWithoutPlaceId: true,
      mapped: {
        placeId: null,
        latitude: -26.2041,
        longitude: 28.0473,
        suburb: "Rosebank",
      },
    });
  });

  it("never fabricates a map confirmation from manual or stale data", () => {
    for (const override of [
      { placeId: "bad" },
      { latitude: null },
      { longitude: null },
      { latitude: 500 },
      { latitude: 0, longitude: 0 },
    ]) {
      expect(customerCheckoutAddressPrefill({ ...address, ...override }).mapped).toBeNull();
    }
  });

  it("does not mutate persisted address-book objects", () => {
    const input = Object.freeze({ ...address });
    selectableCustomerAddresses([input]);
    customerCheckoutAddressPrefill(input);
    expect(input).toEqual(address);
  });
});

it("drops saved coordinates and place IDs when only the suburb or postal code changes", () => {
  const saved = { ...address, suburb: "Rosebank", postalCode: "2196" };
  expect(sameCheckoutLocation(saved, { ...saved, suburb: "  ROSEBANK " })).toBe(true);
  for (const edit of [{ suburb: "Hillbrow" }, { postalCode: "2001" }, { suburb: "" }]) {
    for (const placeId of [null, saved.placeId]) {
      expect(checkoutSavedAddressEvidence({
        selectedSavedAddress: saved,
        entered: { ...saved, ...edit },
        mappedAddress: { ...saved, placeId },
      })).toEqual({});
    }
  }
});


it("never invents Gauteng for a saved address with a missing province", () => {
  const saved = { ...address, province: null, suburb: "Rosebank" };
  expect(customerCheckoutAddressPrefill(saved)).toMatchObject({ province: "", mapped: { province: null } });
  expect(customerCheckoutAddressPrefill({ ...saved, province: "Western Cape" }).province).toBe("Western Cape");
});
