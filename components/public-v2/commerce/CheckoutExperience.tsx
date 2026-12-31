"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AddressAutocomplete, type AddressAutocompleteValue } from "@/components/maps/AddressAutocomplete";
import { useSearchParams } from "next/navigation";
import styles from "./commerce.module.css";
import tx from "./transaction-design.module.css";
import { storeDeliveryQuotePreviews, storeDeliveryQuotePreviewTotals, type StoreDeliveryQuotePreview } from "@/lib/marketplace-checkout/delivery-quote-preview";
import { parcelWalletPreview } from "@/lib/payments/parcel-wallet-preview";
import { CheckoutPaymentSummary } from "./CheckoutPaymentSummary";
import { GuestCheckoutEmailUpdates } from "./GuestCheckoutEmailUpdates";
import {
  checkoutSavedAddressEvidence,
  sameCheckoutLocation,
  customerCheckoutAddressPrefill,
  selectableCustomerAddresses,
  type CustomerCheckoutSavedAddress,
} from "@/lib/marketplace-checkout/customer-checkout-prefill";

function formatMoney(amount: string | number | undefined | null) {
  if (amount === undefined || amount === null) return "R 0.00";
  const num = typeof amount === "number" ? amount : Number(amount);
  return new Intl.NumberFormat("en-ZA", { style: "currency", currency: "ZAR" }).format(
    Number.isNaN(num) ? 0 : num
  );
}

async function computeHash(val: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(val));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface CheckoutStoreGroup {
  storeReference: string;
  storeName?: string;
  storeSlug?: string;
  status: string;
  fulfilmentMode: string;
  deliveryFee?: string;
  quoteReference?: string;
  lines: Array<{
    productReference: string;
    productTitle?: string;
    variantReference: string;
    variantTitle?: string;
    offerReference: string;
    quantity: number;
    baseUnitPrice: string;
    modifierUnitTotal: string;
    lineTotal: string;
    modifiers: Array<{ groupReference: string; optionReference: string; optionName?: string; quantity: number }>;
  }>;
}

interface PublicCheckoutData {
  reference: string;
  orderReference?: string;
  paymentWindow?: { availableUntil: string | null; remainingMs: number; canCancel: boolean };
  reviewVersion?: number;
  status: string;
  currency: "ZAR";
  version: number;
  contact?: { recipientName: string; email: string; phone: string; preferredContactMethod: string | null };
  deliveryAddress?: { line1: string; line2: string | null; suburb: string | null; city: string; province: string; postalCode: string | null; deliveryInstructions: string | null };
  totals: {
    merchandiseSubtotal: string;
    modifierSubtotal: string;
    deliveryFeeTotal: string;
    grandTotal: string;
    promotionDiscount?: string;
    digitalRequired?: string;
    cashRequired?: string;
  };
  storeGroups: CheckoutStoreGroup[];
  changes?: Array<{ type: string; lineReference: string; acknowledgedAt: string | null }>;
}

function retainCheckoutPresentation(next: PublicCheckoutData, previous: PublicCheckoutData | null): PublicCheckoutData {
  if (!previous) return next;
  return {
    ...next,
    storeGroups: next.storeGroups.map((group) => {
      const oldGroup = previous.storeGroups.find((candidate) => candidate.storeReference === group.storeReference);
      return {
        ...group,
        storeName: group.storeName ?? oldGroup?.storeName,
        storeSlug: group.storeSlug ?? oldGroup?.storeSlug,
        lines: group.lines.map((line) => {
          const oldLine = oldGroup?.lines.find((candidate) => candidate.productReference === line.productReference && candidate.variantReference === line.variantReference);
          return { ...line, productTitle: line.productTitle ?? oldLine?.productTitle, variantTitle: line.variantTitle ?? oldLine?.variantTitle };
        }),
      };
    }),
  };
}

const paymentStates = new Set(["RESERVED", "PAYMENT_PREPARING", "PAYMENT_PENDING", "PAYMENT_CONFIRMED",
  "COMPLETING", "RECONCILIATION_REQUIRED", "CANCELLED", "EXPIRED"]);
const changeLabels: Record<string, string> = {
  PRICE_INCREASE: "An item price increased.",
  PRICE_DECREASE: "An item now costs less.",
  QUANTITY_REDUCED: "A quantity was reduced to available stock.",
  OUT_OF_STOCK: "An item is out of stock.",
  MODIFIER_CHANGED: "An item option or its price changed.",
  DELIVERY_FEE_CHANGED: "A delivery fee changed.",
  NOT_SERVICEABLE: "Delivery is unavailable for a store in this order.",
};

async function readOwnedCheckout(reference: string): Promise<PublicCheckoutData> {
  const response = await fetch(`/api/checkout/${encodeURIComponent(reference)}`, { cache: "no-store" });
  if (!response.ok) throw new Error("Could not verify the saved checkout. Refresh before continuing.");
  const { checkout } = await response.json();
  if (checkout?.reference !== reference || !Number.isSafeInteger(checkout.version) || checkout.version < 1 ||
      !Array.isArray(checkout.storeGroups) || !checkout.totals) {
    throw new Error("The saved checkout could not be matched. Refresh before continuing.");
  }
  return checkout;
}

export function CheckoutExperience({ eftAvailable = false, cashChoiceAvailable = false }: { eftAvailable?: boolean; cashChoiceAvailable?: boolean } = {}) {
  const searchParams = useSearchParams();
  const checkoutRef = searchParams.get("ref");
  return <CheckoutSession key={checkoutRef ?? "no-checkout"} checkoutRef={checkoutRef} eftAvailable={eftAvailable} cashChoiceAvailable={cashChoiceAvailable} />;
}

function CheckoutSession({ checkoutRef, eftAvailable, cashChoiceAvailable }: { checkoutRef: string | null; eftAvailable: boolean; cashChoiceAvailable: boolean }) {
  const [paymentPreference, setPaymentPreference] = useState<"DIGITAL_ONLY" | "DEPOSIT_PLUS_COD">("DIGITAL_ONLY");
  const [cashEligibility, setCashEligibility] = useState<{ eligible: boolean; payInFullWhenCashEligible?: boolean; reason: string; digitalRequired?: string; cashRequired?: string; expiresAt?: string } | null>(null);
  const splitOnly = cashEligibility?.payInFullWhenCashEligible === false;
  const needsPaymentChoice = (splitOnly && paymentPreference !== "DEPOSIT_PLUS_COD") ||
    (paymentPreference === "DEPOSIT_PLUS_COD" && !cashEligibility?.eligible);
  useEffect(() => {
    if (!cashEligibility?.expiresAt) return;
    const delay = Date.parse(cashEligibility.expiresAt) - Date.now();
    const timer = setTimeout(() => setCashEligibility(current => current?.payInFullWhenCashEligible === false ? { ...current, eligible: false, expiresAt: undefined } : null), Math.max(0, Math.min(delay, 2147483647)));
    return () => clearTimeout(timer);
  }, [cashEligibility]);

  const [checkout, setCheckout] = useState<PublicCheckoutData | null>(null);
  const [eftAvailableState, setEftAvailableState] = useState(eftAvailable);
  const [loading, setLoading] = useState(Boolean(checkoutRef));
  const [submitting, setSubmitting] = useState(false);
  const [paymentChannel, setPaymentChannel] = useState<"CARD" | "EFT">("CARD");
  const [customerAccount, setCustomerAccount] = useState(false);
  const [walletLookup, setWalletLookup] = useState<{ key: string; balance: string | null; message: string | null } | null>(null);
  const [walletRequested, setWalletRequested] = useState("");
  const [walletRevision, setWalletRevision] = useState(0);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [paymentStatusCheckRequired, setPaymentStatusCheckRequired] = useState(false);
  const paymentWindow = checkout?.paymentWindow;
  const [elapsedWindow, setElapsedWindow] = useState<PublicCheckoutData["paymentWindow"]>();
  const canPay = Boolean(paymentWindow?.availableUntil && Number.isFinite(Date.parse(paymentWindow.availableUntil)) &&
    paymentWindow.remainingMs > 0 && paymentWindow !== elapsedWindow);
  useEffect(() => {
    // Use server time remaining so device clock skew cannot strand a valid reservation.
    if (!paymentWindow || !canPay) return;
    const interval = Math.min(paymentWindow.remainingMs, 2_147_483_647);
    const expires = Date.now() + interval;
    const timeout = window.setTimeout(() => setElapsedWindow(paymentWindow), interval);
    const onReturn = () => {
      if (document.visibilityState === "visible" && Date.now() >= expires) setElapsedWindow(paymentWindow);
    };
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.clearTimeout(timeout);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [paymentWindow, canPay]);
  const paymentInFlight = useRef(false);
  const paymentIntent = useRef<{ fingerprint: string; operationId: string } | null>(null);
  const digitalPayable = checkout?.totals.digitalRequired ?? checkout?.totals.grandTotal ?? "0.00";
  // Derive availability from the current checkout revision rather than clearing
  // state in an effect. A previous response cannot fund a refreshed checkout.
  const walletLookupKey = canPay && customerAccount && checkout?.status === "RESERVED" ? `${checkout.version}:${walletRevision}:${digitalPayable}` : null;
  const walletAvailable = walletLookupKey !== null && walletLookup?.key === walletLookupKey ? walletLookup.balance : null;
  const walletStatus = walletLookupKey !== null && walletLookup?.key === walletLookupKey ? walletLookup.message : null;
  const walletLimits = customerAccount && checkout?.status === "RESERVED" && walletAvailable !== null
    ? parcelWalletPreview(digitalPayable, walletAvailable, "") : null;
  const walletPreview = walletLimits && walletAvailable !== null ? parcelWalletPreview(digitalPayable, walletAvailable, walletRequested) : null;
  const walletInvalid = Boolean((walletLimits && !walletPreview) || (checkout?.status === "RESERVED" && walletRequested.trim() && !walletLimits));
  const walletOnly = Boolean(walletPreview && walletPreview.wallet !== "0.00" && walletPreview.external === "0.00");
  const externalPayable = walletPreview?.external ?? digitalPayable;
  const externalTooSmall = !walletOnly && Number(externalPayable) < 1;
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [deliveryReviewRequired, setDeliveryReviewRequired] = useState(false);
  const [storePickupReviewRequired, setStorePickupReviewRequired] = useState(false);
  const [deliveryQuotePreviews, setDeliveryQuotePreviews] = useState<StoreDeliveryQuotePreview[]>([]);
  const [courierServices, setCourierServices] = useState<Array<{ key: string; name: string; turnaround: string }>>([]);
  const [courierServiceKey, setCourierServiceKey] = useState<string | undefined>();
  useEffect(() => {
    let ignore = false;
    if (!checkoutRef) return;
    fetch(`/api/checkout/${encodeURIComponent(checkoutRef)}/delivery-services`).then(async response => response.ok ? response.json() : null).then(data => {
      if (ignore || data?.model !== "COURIER_TARIFFS" || !Array.isArray(data.services)) return;
      setCourierServices(data.services); setCourierServiceKey(data.selectedServiceKey ?? data.defaultServiceKey);
    }).catch(() => { if (!ignore) setCourierServices([]); });
    return () => { ignore = true; };
  }, [checkoutRef]);
  const [currentStep, setCurrentStep] = useState<number>(1);
  const stepHeadingRef = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    stepHeadingRef.current?.focus();
  }, [currentStep]);

  // Step 1: Contact
  const [contactName, setContactName] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [contactMethod, setContactMethod] = useState("EMAIL");
  const [guestVerificationPending, setGuestVerificationPending] = useState(false);
  const [contactRevision, setContactRevision] = useState(0);

  // Step 2: Address
  const [addrLine1, setAddrLine1] = useState("");
  const [addrLine2, setAddrLine2] = useState("");
  const [addrSuburb, setAddrSuburb] = useState("");
  const [addrCity, setAddrCity] = useState("");
  const [addrProvince, setAddrProvince] = useState("Gauteng");
  const [addrPostalCode, setAddrPostalCode] = useState("");
  const [mappedAddress, setMappedAddress] = useState<AddressAutocompleteValue | null>(null);
  const [savedAddresses, setSavedAddresses] = useState<CustomerCheckoutSavedAddress[]>([]);
  const [selectedSavedAddressId, setSelectedSavedAddressId] = useState("");
  const [addrInstructions, setAddrInstructions] = useState("");

  // Step 4 & 5: Review & Acknowledgement
  const [reviewVersion, setReviewVersion] = useState<number | null>(null);
  const [commercialFingerprint, setCommercialFingerprint] = useState<string | null>(null);
  const [legalEvidence, setLegalEvidence] = useState<{ termsVersion: string; privacyVersion: string; refundPolicyReferences: string[] } | null>(null);
  const [termsAgreed, setTermsAgreed] = useState(false);

  function invalidateReview() {
    setReviewVersion(null); setCommercialFingerprint(null); setLegalEvidence(null); setTermsAgreed(false); setCashEligibility(null); setPaymentPreference("DIGITAL_ONLY");
  }

  // Step 6 & 7: Reservation & Payment
  const [orderComplete, setOrderComplete] = useState(false);

  useEffect(() => {
    let ignore = false;
    if (!checkoutRef) return;

    fetch(`/api/checkout/${encodeURIComponent(checkoutRef)}`)
      .then(async (res) => {
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || "Unable to load checkout session.");
        }
        const headerEft = res.headers?.get?.("X-KT-Eft-Available");
        if (!ignore && (headerEft === "true" || headerEft === "false")) {
          setEftAvailableState(headerEft === "true");
        }
        return res.json();
      })
      .then((data) => {
        if (ignore) return;
        if (data.checkout?.reference !== checkoutRef) throw new Error("Checkout status did not match this order.");
        setCheckout(data.checkout);
        setCustomerAccount(Boolean(data.account));
        const saved = data.checkout as PublicCheckoutData;
        // These fields are returned only for an authenticated CUSTOMER who
        // owns this checkout. Guests never see another account's address book.
        const addresses = Array.isArray(data.savedAddresses)
          ? selectableCustomerAddresses(data.savedAddresses as CustomerCheckoutSavedAddress[])
          : [];
        setSavedAddresses(addresses);
        const preferredAddress = addresses[0] ?? null;
        const matchingSavedAddress = saved.deliveryAddress
          ? addresses.find(candidate => sameCheckoutLocation(candidate, saved.deliveryAddress!)) ?? null
          : null;
        const activeSavedAddress = !saved.deliveryAddress ? preferredAddress : matchingSavedAddress;
        const address = activeSavedAddress
          ? customerCheckoutAddressPrefill(activeSavedAddress)
          : null;
        setSelectedSavedAddressId(activeSavedAddress ? activeSavedAddress.id : "");
        setContactName(saved.contact?.recipientName ?? data.account?.name ?? preferredAddress?.contactName ?? "");
        setContactEmail(saved.contact?.email ?? data.account?.email ?? "");
        setContactPhone(saved.contact?.phone ?? data.account?.phone ?? preferredAddress?.contactPhone ?? "");
        setContactMethod(saved.contact?.preferredContactMethod ?? "EMAIL");
        setAddrLine1(saved.deliveryAddress?.line1 ?? address?.line1 ?? "");
        setAddrLine2(saved.deliveryAddress?.line2 ?? address?.line2 ?? "");
        setAddrSuburb(saved.deliveryAddress?.suburb ?? address?.suburb ?? "");
        setAddrCity(saved.deliveryAddress?.city ?? address?.city ?? "");
        setAddrProvince(saved.deliveryAddress?.province ?? address?.province ?? "Gauteng");
        setAddrPostalCode(saved.deliveryAddress?.postalCode ?? address?.postalCode ?? "");
        setAddrInstructions(saved.deliveryAddress?.deliveryInstructions ?? address?.instructions ?? "");
        setMappedAddress(address?.mapped ?? null);
        if (paymentStates.has(saved.status)) {
          setCurrentStep(5);
        } else if (data.checkout.status === "COMPLETED") {
          setOrderComplete(true);
          setCurrentStep(7);
        }
        setLoading(false);
      })
      .catch((err) => {
        if (ignore) return;
        setErrorMessage(err instanceof Error ? err.message : "Failed to load checkout.");
        setLoading(false);
      });

    return () => {
      ignore = true;
    };
  }, [checkoutRef]);

  useEffect(() => {
    if (walletLookupKey === null) return;
    let ignore = false;
    const unavailable = () => {
      if (ignore) return;
      setWalletRequested("");
      setWalletLookup({ key: walletLookupKey, balance: null, message: "Wallet balance is temporarily unavailable. Wallet contribution cleared; card or EFT can still be used." });
    };
    fetch("/api/customer-wallet", { cache: "no-store" })
      .then(async response => response.ok ? response.json() : null)
      .then(data => {
        if (ignore) return;
        const balance = data?.wallet?.availableBalance;
        if (data?.wallet?.currency !== "ZAR" || typeof balance !== "string") return unavailable();
        const limits = parcelWalletPreview(digitalPayable, balance, "");
        if (!limits) return unavailable();
        const noContribution = limits.maximum === "0.00";
        if (noContribution) setWalletRequested("");
        setWalletLookup({ key: walletLookupKey, balance, message: noContribution ? "No wallet contribution is available for this payment." : null });
      })
      .catch(unavailable);
    return () => { ignore = true; };
  }, [walletLookupKey, digitalPayable]);

  // Step 1 Submission: Contact
  const handleSaveContact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!checkout || refreshRequired) return;
    setSubmitting(true);
    setErrorMessage(null);
    setDeliveryReviewRequired(false);
    setStorePickupReviewRequired(false);
    setDeliveryQuotePreviews([]);

    const activeRef = checkoutRef || checkout.reference;

    try {
      const opId = `cnt-${crypto.randomUUID()}`;
      const hash = await computeHash(`${activeRef}:${contactEmail}:${contactPhone}:${opId}`);
      const res = await fetch(`/api/checkout/${activeRef}/contact`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recipientName: contactName.trim(),
          email: contactEmail.trim().toLowerCase(),
          phone: contactPhone.trim(),
          preferredContactMethod: contactMethod,
          operationId: opId,
          requestHash: hash,
          checkoutVersion: checkout.version,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Failed to save contact information.");
      }

      const data = await res.json();
      if (data.checkout && data.checkout.storeGroups) {
        setCheckout(retainCheckoutPresentation(data.checkout, checkout));
      } else {
        setCheckout(retainCheckoutPresentation(await readOwnedCheckout(activeRef), checkout));
      }
      setContactRevision((revision) => revision + 1);
      invalidateReview();
      setCurrentStep(2);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to save contact.");
    } finally {
      setSubmitting(false);
    }
  };

  // Step 2 Submission: Address
  const handleSaveAddress = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!checkout || refreshRequired) return;
    setSubmitting(true);
    setErrorMessage(null);
    setDeliveryReviewRequired(false);
    setStorePickupReviewRequired(false);
    setDeliveryQuotePreviews([]);

    const activeRef = checkoutRef || checkout.reference;

    try {
      const opId = `adr-${crypto.randomUUID()}`;
      const hash = await computeHash(`${activeRef}:${addrLine1}:${addrCity}:${opId}`);
      const res = await fetch(`/api/checkout/${activeRef}/delivery-address`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...checkoutSavedAddressEvidence({
            mappedAddress,
            selectedSavedAddress: savedAddresses.find((candidate) => candidate.id === selectedSavedAddressId),
            entered: {
              line1: addrLine1,
              suburb: addrSuburb,
              postalCode: addrPostalCode,
              city: addrCity,
              province: addrProvince,
            },
          }),
          recipientName: contactName.trim() || "Recipient",
          line1: addrLine1.trim(),
          line2: addrLine2.trim() || undefined,
          suburb: addrSuburb.trim() || undefined,
          city: addrCity.trim(),
          province: addrProvince.trim(),
          postalCode: addrPostalCode.trim() || undefined,
          deliveryInstructions: addrInstructions.trim() || undefined,
          serviceAreaReference: undefined,
          operationId: opId,
          requestHash: hash,
          checkoutVersion: checkout.version,
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (err.code === "CHECKOUT_VERSION_CONFLICT") setRefreshRequired(true);
        if (err.code === "CHECKOUT_REVIEW_REQUIRED") {
          const pickupBlocked = ["STORE_PICKUP_INCOMPLETE", "STORE_PICKUP_UNVERIFIED"].includes(err.reason);
          setStorePickupReviewRequired(pickupBlocked);
          setDeliveryReviewRequired(!pickupBlocked && !["PACKAGING_REVIEW_REQUIRED", "STORE_TERRITORY_RESTRICTED"].includes(err.reason));
        }
        throw new Error(err.error || err.message || "Failed to save delivery address.");
      }

      const data = await res.json();
      const saved = data.checkout?.storeGroups ? data.checkout : await readOwnedCheckout(activeRef);
      if (saved.reference !== activeRef || !Number.isSafeInteger(saved.version) || saved.version < 1) {
        throw new Error("The saved checkout version could not be verified. Refresh before continuing.");
      }
      const current = retainCheckoutPresentation(saved, checkout);
      setCheckout(current);
      invalidateReview();
      await calculateQuotes(current);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to save address.");
    } finally {
      setSubmitting(false);
    }
  };

  // Step 3: Calculate Quotes
  const calculateQuotes = async (snapshot: PublicCheckoutData) => {
    const { version, reference: activeRef } = snapshot;
    setSubmitting(true);
    setErrorMessage(null);
    setDeliveryQuotePreviews([]);
    setStorePickupReviewRequired(false);
    setDeliveryReviewRequired(false);
    try {
      const opId = `qte-${crypto.randomUUID()}`;
      const hash = await computeHash(`quotes:${activeRef}:${version}:${courierServiceKey ?? "matrix"}:${opId}`);
      const res = await fetch(`/api/checkout/${activeRef}/delivery-quotes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operationId: opId,
          requestHash: hash,
          checkoutVersion: version,
          ...(courierServiceKey ? { courierServiceKey } : {}),
        }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (err.code === "CHECKOUT_VERSION_CONFLICT") setRefreshRequired(true);
        if (err.code === "CHECKOUT_REVIEW_REQUIRED") {
          const pickupBlocked = ["STORE_PICKUP_INCOMPLETE", "STORE_PICKUP_UNVERIFIED"].includes(err.reason);
          setStorePickupReviewRequired(pickupBlocked);
          setDeliveryReviewRequired(!pickupBlocked && !["PACKAGING_REVIEW_REQUIRED", "STORE_TERRITORY_RESTRICTED"].includes(err.reason));
        }
        throw new Error(err.error || err.message || "Failed to calculate delivery quotes.");
      }

      // Consume the authoritative response before refreshing the checkout.
      // Leaving a fetch body unread can stall browser network receipts.
      const quoteResult = await res.json();
      const previews = storeDeliveryQuotePreviews(snapshot.storeGroups.map(group => group.storeReference), quoteResult.quotes);

      const saved = await readOwnedCheckout(activeRef).catch(error => {
        setRefreshRequired(true);
        throw error;
      });
      if (saved.version !== version || saved.storeGroups.length !== previews.length ||
          saved.storeGroups.some(group => !previews.some(quote => quote.storeReference === group.storeReference))) {
        setRefreshRequired(true);
        throw new Error("Checkout changed while quoting delivery. Refresh to check the current address and items.");
      }
      setCheckout(retainCheckoutPresentation(saved, snapshot));
      setDeliveryQuotePreviews(previews);
      setCurrentStep(3);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Quote calculation failed.");
    } finally {
      setSubmitting(false);
    }
  };

  // Never combine a review receipt with a stale basket or a different tab's
  // review. Only enable consent after reading the exact saved revision.
  async function showReview(reference: string, priorVersion: number, review: {
    reviewVersion: number; status: string; grandTotal: string; commercialFingerprint: string;
    legalEvidence: NonNullable<typeof legalEvidence>; cashEligibility?: typeof cashEligibility;
  }, preference: typeof paymentPreference) {
    const legal = review.legalEvidence;
    if (!Number.isSafeInteger(review.reviewVersion) || review.reviewVersion < 1 ||
        !["READY_FOR_REVIEW", "CHANGES_REQUIRED"].includes(review.status) ||
        typeof review.commercialFingerprint !== "string" || !review.commercialFingerprint ||
        typeof legal?.termsVersion !== "string" || !legal.termsVersion ||
        typeof legal.privacyVersion !== "string" || !legal.privacyVersion ||
        !Array.isArray(legal.refundPolicyReferences) || !legal.refundPolicyReferences.length ||
        legal.refundPolicyReferences.some(ref => typeof ref !== "string" || !ref)) {
      throw new Error("Current order review and published policy evidence are required before continuing.");
    }
    const saved = await readOwnedCheckout(reference);
    if (saved.version !== priorVersion + 1 || saved.reviewVersion !== review.reviewVersion ||
        saved.status !== review.status || saved.totals.grandTotal !== review.grandTotal) {
      throw new Error("Your checkout changed. Refresh to review the current items and total.");
    }
    setCheckout(retainCheckoutPresentation(saved, checkout));
    setPaymentPreference(preference);
    setCashEligibility(review.cashEligibility ?? null);
    setReviewVersion(review.reviewVersion);
    setCommercialFingerprint(review.commercialFingerprint);
    setLegalEvidence(legal);
    setTermsAgreed(false);
    setDeliveryQuotePreviews([]);
    setCurrentStep(4);
  }

  async function recoverCheckout() {
    if (!checkout || submitting) return;
    setSubmitting(true);
    try {
      const saved = await readOwnedCheckout(checkout.reference);
      setCheckout(retainCheckoutPresentation(saved, checkout));
      invalidateReview();
      setDeliveryQuotePreviews([]);
      setRefreshRequired(false);
      setErrorMessage(null);
      if (saved.status === "COMPLETED") { setOrderComplete(true); setCurrentStep(7); }
      else if (paymentStates.has(saved.status)) setCurrentStep(5);
      else if (saved.contact && saved.deliveryAddress) {
        // The owner read can include a different tab's changes. Restore those
        // fields before quoting so the address displayed matches the fee.
        const destination = saved.deliveryAddress;
        const matched = savedAddresses.find(address => sameCheckoutLocation(address, destination));
        setContactName(saved.contact.recipientName);
        setContactPhone(saved.contact.phone);
        setContactEmail(saved.contact.email);
        setContactMethod(saved.contact.preferredContactMethod ?? "EMAIL");
        setSelectedSavedAddressId(matched?.id ?? "");
        setMappedAddress(matched ? customerCheckoutAddressPrefill(matched).mapped : null);
        setAddrLine1(destination.line1);
        setAddrLine2(destination.line2 ?? "");
        setAddrSuburb(destination.suburb ?? "");
        setAddrCity(destination.city);
        setAddrProvince(destination.province);
        setAddrPostalCode(destination.postalCode ?? "");
        setAddrInstructions(destination.deliveryInstructions ?? "");
        setCurrentStep(2);
        await calculateQuotes(retainCheckoutPresentation(saved, checkout));
      } else setCurrentStep(saved.contact ? 2 : 1);
    } catch {
      setErrorMessage("Checkout is still unavailable. Refresh to check the order before trying again.");
    } finally { setSubmitting(false); }
  }

  // Step 3 Confirmation: Delivery Options -> Review
  const handleConfirmDeliveryAndReview = async () => {
    if (!checkout || submitting || refreshRequired || !estimatedQuoteTotals) return;
    setSubmitting(true);
    setErrorMessage(null);

    const activeRef = checkoutRef || checkout.reference;

    try {
      // 1. Confirm options & persist selection
      const optOpId = `opt-${crypto.randomUUID()}`;
      const optHash = await computeHash(`options:${activeRef}:${courierServiceKey ?? "matrix"}:${optOpId}`);
      const optRes = await fetch(`/api/checkout/${activeRef}/delivery-options`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operationId: optOpId,
          requestHash: optHash,
          checkoutVersion: checkout.version,
          ...(courierServiceKey ? { courierServiceKey } : {}),
        }),
      });

      if (!optRes.ok) {
        const err = await optRes.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Failed to confirm delivery options.");
      }

      const optData = await optRes.json();
      if (optData.checkout?.reference !== activeRef || optData.checkout.version !== checkout.version + 1) throw new Error("The saved delivery selection could not be verified. Refresh before continuing.");
      const currentVersionBeforeReview = optData.checkout.version;
      setCheckout(retainCheckoutPresentation(optData.checkout, checkout));
      invalidateReview();

      // 2. Perform authoritative Review
      const revOpId = `rev-${crypto.randomUUID()}`;
      const revHash = await computeHash(`review:${activeRef}:${currentVersionBeforeReview}:${revOpId}:DIGITAL_ONLY`);
      const revRes = await fetch(`/api/checkout/${activeRef}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operationId: revOpId,
          requestHash: revHash,
          checkoutVersion: currentVersionBeforeReview,
          paymentPreference: "DIGITAL_ONLY",
        }),
      });

      if (!revRes.ok) {
        const err = await revRes.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Review calculation failed.");
      }

      await showReview(activeRef, currentVersionBeforeReview, await revRes.json(), "DIGITAL_ONLY");
    } catch (err) {
      invalidateReview();
      setRefreshRequired(true);
      setErrorMessage(err instanceof Error ? err.message : "Review failed.");
    } finally {
      setSubmitting(false);
    }
  };

  // Cash is offered only after a server-authorized review of the actual basket.
  // A changed screen/expired policy has no authority to reuse a reviewed split.
  async function changeReviewedPaymentPreference(preference: "DIGITAL_ONLY" | "DEPOSIT_PLUS_COD") {
    if (!checkout || submitting || refreshRequired || preference === paymentPreference) return;
    if (preference === "DEPOSIT_PLUS_COD" && (!cashEligibility?.eligible || !cashEligibility.expiresAt || Date.parse(cashEligibility.expiresAt) <= Date.now())) return;
    setSubmitting(true); setErrorMessage(null); setTermsAgreed(false);
    const activeRef = checkoutRef || checkout.reference;
    try {
      const operationId = `rev-${crypto.randomUUID()}`;
      const requestHash = await computeHash(`review:${activeRef}:${checkout.version}:${operationId}:${preference}`);
      const response = await fetch(`/api/checkout/${activeRef}/review`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operationId, requestHash, checkoutVersion: checkout.version, paymentPreference: preference }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Payment preference is no longer available. Review your order again.");
      await showReview(activeRef, checkout.version, data, preference);
    } catch (error) {
      invalidateReview(); setRefreshRequired(true);
      setErrorMessage(error instanceof Error ? error.message : "Review your order again.");
    } finally { setSubmitting(false); }
  }

  // Step 4 Confirmation: Acknowledge & Reserve Inventory
  const handleAcknowledgeAndReserve = async () => {
    if (submitting || refreshRequired || needsPaymentChoice || checkout?.status !== "READY_FOR_REVIEW" || !termsAgreed || !commercialFingerprint || reviewVersion === null || !legalEvidence) return;
    setSubmitting(true);
    setErrorMessage(null);

    const activeRef = checkoutRef || checkout.reference;

    // A guest may have verified in another tab since the contact step.
    // Resolve that before recording consent or trying to reserve inventory.
    if (guestVerificationPending) {
      try {
        const check = await fetch(`/api/checkout/${encodeURIComponent(activeRef)}/contact-verification`, { cache: "no-store" });
        if (!check.ok) throw new Error();
        const result = await check.json();
        if (result.verified !== true) {
          document.getElementById("guest-verification")?.focus();
          setSubmitting(false);
          return;
        }
        setGuestVerificationPending(false);
        setContactRevision(revision => revision + 1);
      } catch {
        setErrorMessage("Could not confirm email verification. Please try again.");
        setSubmitting(false);
        return;
      }
    }

    try {
      // 1. Acknowledge
      const ackOpId = `ack-${crypto.randomUUID()}`;
      const ackHash = await computeHash(`ack:${activeRef}:${reviewVersion}:${ackOpId}`);
      const ackRes = await fetch(`/api/checkout/${activeRef}/acknowledge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operationId: ackOpId,
          requestHash: ackHash,
          checkoutVersion: checkout.version,
          reviewVersion,
          commercialFingerprint,
          acknowledgedTotalReference: checkout.totals.grandTotal,
          ...legalEvidence,
        }),
      });

      if (!ackRes.ok) {
        const err = await ackRes.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Acknowledgement failed.");
      }

      const ackData = await ackRes.json();
      if (!Number.isSafeInteger(ackData.checkoutVersion) || ackData.checkoutVersion < 1) throw new Error("The acknowledged checkout version could not be verified. Refresh before continuing.");
      const currentVersionAfterAck = ackData.checkoutVersion;

      // 2. Reserve with currentVersionAfterAck
      const resOpId = `res-${crypto.randomUUID()}`;
      const resHash = await computeHash(`reserve:${activeRef}:${resOpId}`);
      const resRes = await fetch(`/api/checkout/${activeRef}/reserve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          checkoutVersion: currentVersionAfterAck,
          operationId: resOpId,
          requestHash: resHash,
        }),
      });

      if (!resRes.ok) {
        const err = await resRes.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Inventory reservation failed.");
      }

      await resRes.json();
      const reserved = await readOwnedCheckout(activeRef);
      if (reserved.status !== "RESERVED" || reserved.reviewVersion !== reviewVersion ||
          reserved.version <= currentVersionAfterAck || reserved.totals.grandTotal !== checkout.totals.grandTotal) {
        throw new Error("Check the saved inventory reservation before proceeding to payment.");
      }
      setCheckout(retainCheckoutPresentation(reserved, checkout));
      setCurrentStep(5);
    } catch (err) {
      // A lost response can follow a committed acknowledgement or reservation.
      // Read the current owner state before allowing another write.
      invalidateReview();
      setRefreshRequired(true);
      setErrorMessage(err instanceof Error ? err.message : "Failed to reserve order.");
    } finally {
      setSubmitting(false);
    }
  };

  // The response and owner-scoped read are the only sources of payment outcome.
  async function refreshCheckoutPaymentStatus() {
    const activeRef = checkoutRef || checkout?.reference;
    if (!activeRef) return;
    const response = await fetch(`/api/checkout/${encodeURIComponent(activeRef)}`, { cache: "no-store" });
    if (!response.ok) throw new Error("Could not refresh checkout. Try again before making another payment.");
    const data = await response.json();
    if (data.checkout?.reference !== activeRef) throw new Error("Checkout status did not match this order.");
    setCheckout(previous => retainCheckoutPresentation(data.checkout, previous));
    setPaymentStatusCheckRequired(false);
    if (data.checkout.status === "RESERVED" && customerAccount) setWalletRevision(v => v+1);
    if (data.checkout.status === "COMPLETED") { setOrderComplete(true); setCurrentStep(7); }
  }

  async function checkPaymentStatus() {
    if (paymentInFlight.current) return;
    paymentInFlight.current = true;
    setSubmitting(true); setErrorMessage(null);
    try { await refreshCheckoutPaymentStatus(); }
    catch (err) { setErrorMessage(err instanceof Error ? err.message : "Could not refresh checkout."); }
    finally { paymentInFlight.current = false; setSubmitting(false); }
  }

  async function cancelExpiredReservation() {
    if (paymentInFlight.current || checkout?.status !== "RESERVED" || !paymentWindow?.canCancel) return;
    paymentInFlight.current = true;
    setSubmitting(true);
    setErrorMessage(null);
    try {
      const response = await fetch(`/api/checkout/${encodeURIComponent(checkout.reference)}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operationId: `cancel-${crypto.randomUUID()}` }),
      });
      // A payment may have won the race. Only the new owner read can show
      // cancellation or invite the buyer to create a replacement checkout.
      await refreshCheckoutPaymentStatus();
      if (!response.ok) setErrorMessage("Could not confirm release. Check the current checkout status.");
    } catch {
      setErrorMessage("Could not confirm release. Check payment status before trying again.");
    } finally {
      paymentInFlight.current = false;
      setSubmitting(false);
    }
  }

  // Step 5: Prepare Payment & Finalize
  const handlePreparePayment = async () => {
    if (!checkout || !canPay || paymentInFlight.current || walletInvalid || (checkout.status === "RESERVED" && externalTooSmall) || paymentStatusCheckRequired || !["RESERVED","PAYMENT_PENDING"].includes(checkout.status)) return;
    paymentInFlight.current = true;
    setSubmitting(true);
    setErrorMessage(null);
    const activeRef = checkoutRef || checkout.reference;
    try {
      const walletAmount = checkout.status === "RESERVED" && walletPreview?.wallet !== "0.00" ? walletPreview?.wallet : undefined;
      const fingerprint = JSON.stringify({ reference: activeRef, version: checkout.version, walletAmount: walletAmount ?? null, channel: paymentChannel });
      if (paymentIntent.current?.fingerprint !== fingerprint) paymentIntent.current = { fingerprint, operationId: `pay-${crypto.randomUUID()}` };
      const payOpId = paymentIntent.current.operationId;
      const payHash = await computeHash(`${fingerprint}:${payOpId}`);
      const res = await fetch(`/api/checkout/${encodeURIComponent(activeRef)}/prepare-payment`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkoutVersion: checkout.version, operationId: payOpId, requestHash: payHash,
          ...(walletAmount ? { walletAmount } : {}), channel: walletOnly ? "CARD" : paymentChannel }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || err.message || "Payment initialization failed.");
      }
      const result = await res.json();
      if (result.walletSettled === true || result.statusCheckRequired === true) {
        // A receipt can outlive its hosted redirect. Confirm the order through
        // the owned checkout for wallet and externally settled payments alike.
        setPaymentStatusCheckRequired(true);
        await refreshCheckoutPaymentStatus();
        return;
      }
      const target = result.providerAction?.type === "REDIRECT_GET" ? result.providerAction.endpoint
        : result.providerAction?.type === "REDIRECT" ? result.providerAction.url : null;
      if (typeof target === "string") {
        const url = new URL(target);
        if (url.protocol !== "https:" || !["checkout.paystack.com", "standard.paystack.co"].includes(url.hostname) ||
            url.username || url.password || (url.port && url.port !== "443")) throw new Error("The payment gateway returned an invalid checkout URL.");
        window.location.assign(url.toString());
        return;
      }
      setPaymentStatusCheckRequired(true);
      await refreshCheckoutPaymentStatus();
      setErrorMessage("No payment redirect was returned. Check the current payment status before continuing.");
    } catch (err) {
      // We never infer that a failed response means no payment was created.
      setPaymentStatusCheckRequired(true);
      setErrorMessage(err instanceof Error ? err.message : "Payment preparation failed.");
    } finally {
      paymentInFlight.current = false;
      setSubmitting(false);
    }
  };

  if (!checkoutRef) {
    return (
      <div className={`${styles.commerceInner} ${tx.statePage}`} style={{ textAlign: "center", maxWidth: 720, margin: "0 auto" }}>
        <h1 style={{ fontSize: "2rem", fontWeight: 560, marginBottom: "1rem" }}>Your checkout is not available</h1>
        <p style={{ color: "var(--kt-public-text-muted)", marginBottom: "2rem" }}>
          Please add items to your shopping cart and click &quot;Proceed to Checkout&quot;.
        </p>
        <Link
          href="/cart"
          style={{
            display: "inline-block",
            padding: "12px 24px",
            backgroundColor: "var(--kt-public-surface-inverse)",
            color: "var(--kt-public-text-inverse)",
            textDecoration: "none",
            borderRadius: 4,
            fontWeight: 600,
          }}
        >
          View Shopping Cart &rarr;
        </Link>
      </div>
    );
  }

  if (loading) {
    return (
      <div className={`${styles.commerceInner} ${tx.statePage}`} style={{ textAlign: "center" }}>
        <p style={{ fontSize: "1.1rem", color: "var(--kt-public-text-muted)" }}>Preparing your checkout…</p>
      </div>
    );
  }

  if (!checkout) {
    return <div className={`${styles.commerceInner} ${tx.statePage}`} style={{ textAlign: "center" }}>
      <h1>Your checkout is not available</h1>
      <p role="alert">{errorMessage ?? "The checkout could not be loaded. Please try again."}</p>
      <Link href="/cart">Return to cart</Link>
    </div>;
  }

  if (orderComplete) {
    return (
      <div className={`${styles.commerceInner} ${tx.statePage}`} style={{ maxWidth: 720, margin: "0 auto", textAlign: "center" }}>
        <div style={{ width: 64, height: 64, borderRadius: "50%", backgroundColor: "var(--kt-public-surface-secondary)", color: "var(--kt-state-success)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: "2rem", margin: "0 auto 1.5rem" }}>
          ✓
        </div>
        <h1 style={{ fontSize: "2.2rem", fontWeight: 560, marginBottom: "1rem" }}>Your order is confirmed</h1>
        <p style={{ fontSize: "1.1rem", color: "var(--kt-public-text-muted)", marginBottom: "1.5rem" }}>
          {checkout.orderReference ? "Order" : "Checkout"} reference: <strong style={{ fontFamily: "var(--kt-font-mono, monospace)" }}>{checkout.orderReference ?? checkout.reference}</strong>
        </p>
        <p style={{ color: "var(--kt-public-text-muted)", lineHeight: 1.6, marginBottom: "2rem" }}>
          Your order is being prepared by the stores shown in your order summary. You can follow its progress as fulfilment updates become available.
        </p>
        <CheckoutPaymentSummary digitalRequired={checkout.totals.digitalRequired ?? checkout.totals.grandTotal} cashRequired={checkout.totals.cashRequired ?? "0.00"} />
        {checkout.orderReference && <p className="my-4"><Link className="underline font-semibold"
          href={`/order-confirmation/${encodeURIComponent(checkout.orderReference)}`}>View order and track delivery</Link></p>}
        <Link
          href="/shop"
          style={{
            display: "inline-block",
            padding: "14px 28px",
            backgroundColor: "var(--kt-public-surface-inverse)",
            color: "var(--kt-public-text-inverse)",
            textDecoration: "none",
            borderRadius: 4,
            fontWeight: 600,
          }}
        >
          Continue shopping
        </Link>
      </div>
    );
  }

  const canEdit = currentStep < 5 && !submitting && !refreshRequired;
  const readyForConsent = checkout.status === "READY_FOR_REVIEW" && !needsPaymentChoice && !refreshRequired;
  const estimatedQuoteTotals = currentStep === 3 && deliveryQuotePreviews.length > 0 && deliveryQuotePreviews.length === checkout.storeGroups.length
    ? storeDeliveryQuotePreviewTotals(checkout.totals, deliveryQuotePreviews) : null;
  const summaryTotal = currentStep < 3
    ? storeDeliveryQuotePreviewTotals(checkout.totals, []).grandTotal
    : estimatedQuoteTotals?.grandTotal ?? checkout.totals.grandTotal;

  return (
    <div className={`${styles.commerceInner} ${tx.checkoutPage}`}>
      <div className={tx.checkoutIntro}>
        <Link href="/cart" className={tx.backLink}>← Back to your bag</Link>
        <h1>Your checkout.</h1>
        <p className={tx.checkoutReference}>
          Order reference: <span style={{ fontFamily: "var(--kt-font-mono, monospace)" }}>{checkout?.reference}</span>
        </p>
      </div>

      {errorMessage && (
        <div
          id="checkout-error"
          role="alert"
          style={{
            padding: "14px 18px",
            backgroundColor: "var(--kt-public-surface-secondary)",
            border: "1px solid var(--kt-public-border-control)",
            color: "var(--kt-state-error)",
            borderRadius: 4,
            marginBottom: "1.5rem",
          }}
        >
          {errorMessage}
          {refreshRequired && <p><button type="button" className="underline" onClick={recoverCheckout} disabled={submitting}>
            {submitting ? "Refreshing…" : "Refresh saved checkout"}
          </button></p>}
          {storePickupReviewRequired && (
            <p className="mt-2 text-sm">
              The store needs to correct its collection details. <Link className="underline" href="/cart">Return to your bag</Link>, <Link className="underline" href="/shop/stores">choose another store</Link> or <Link className="underline" href="/contact">contact support</Link>.
            </p>
          )}
          {!storePickupReviewRequired && deliveryReviewRequired ? (
            <p className="mt-2 text-sm">
              Delivery availability must be confirmed for this address, active service, and route. Check <Link className="underline" href="/coverage-areas">current coverage</Link> or <Link className="underline" href="/contact">contact operations</Link> to verify it.
            </p>
          ) : null}
        </div>
      )}

      <ol className={tx.progressList} aria-label="Checkout progress">
        {(["Contact", "Address", "Delivery", "Review", "Payment"] as const).map((label, index) => {
          const step = index + 1;
          const state = step < currentStep ? tx.progressCompleted : step === currentStep ? tx.progressCurrent : "";
          return <li key={label} className={`${tx.progressItem} ${state}`} aria-current={step === currentStep ? "step" : undefined}>
            <span className={tx.progressIndex} aria-hidden="true">{String(step).padStart(2, "0")}</span>
            <button type="button" disabled={!canEdit || step >= currentStep} onClick={() => setCurrentStep(step)} aria-label={canEdit && step < currentStep ? `Edit ${label.toLowerCase()}` : label}>{label}</button>
          </li>;
        })}
      </ol>

      <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        Step {Math.min(currentStep, 5)} of 5: {["Contact", "Delivery address", "Delivery options", "Review your order", "Payment"][Math.min(currentStep, 5) - 1]}
      </p>

      <div className={`${styles.checkoutMainLayout} ${tx.checkoutGrid}`}>
        {/* Left Column: Multi-Step Flow */}
        <div className={`${styles.checkoutMainColumn} ${tx.checkoutColumn}`}>
          {/* Step 1: Contact Details */}
          <div className={tx.checkoutPanel} data-checkout-state={currentStep === 1 ? "active" : currentStep > 1 ? "completed" : "upcoming"}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem" }}>
              <h2 id="checkout-contact-heading" ref={currentStep === 1 ? stepHeadingRef : undefined} tabIndex={-1} >
                1. Contact
              </h2>
              {canEdit && currentStep > 1 && (
                <button
                  type="button"
                  onClick={() => setCurrentStep(1)}
                  style={{ background: "none", border: "none", color: "var(--kt-public-interactive-text)", cursor: "pointer", fontSize: "0.85rem", textDecoration: "none", fontWeight: 600 }}
                >
                  Edit
                </button>
              )}
            </div>

            {currentStep === 1 ? (
              <form aria-labelledby="checkout-contact-heading" aria-describedby={errorMessage ? "checkout-error" : undefined} onSubmit={handleSaveContact} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div>
                  <label htmlFor="contactName" style={{ display: "block", fontSize: "0.875rem", fontWeight: 540, marginBottom: 4 }}>
                    Recipient Full Name
                  </label>
                  <input
                    id="contactName"
                    type="text"
                    required
                    value={contactName}
                    onChange={(e) => setContactName(e.target.value)}
                    placeholder="e.g. Sipho Dlamini"

                  />
                </div>

                <div className={styles.checkoutFieldGrid}>
                  <div>
                    <label htmlFor="contactEmail" style={{ display: "block", fontSize: "0.875rem", fontWeight: 540, marginBottom: 4 }}>
                      Email Address
                    </label>
                    <input
                      id="contactEmail"
                      type="email"
                      required
                      value={contactEmail}
                      onChange={(e) => setContactEmail(e.target.value)}
                      placeholder="sipho@example.co.za"

                    />
                  </div>
                  <div>
                    <label htmlFor="contactPhone" style={{ display: "block", fontSize: "0.875rem", fontWeight: 540, marginBottom: 4 }}>
                      Phone Number (SA)
                    </label>
                    <input
                      id="contactPhone"
                      type="tel"
                      required
                      value={contactPhone}
                      onChange={(e) => setContactPhone(e.target.value)}
                      placeholder="082 123 4567"

                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="contactMethod" style={{ display: "block", fontSize: "0.875rem", fontWeight: 540, marginBottom: 4 }}>
                    Preferred Notification Channel
                  </label>
                  <select
                    id="contactMethod"
                    value={contactMethod}
                    onChange={(e) => setContactMethod(e.target.value)}
                    style={{ width: "100%", padding: "10px 12px", border: "1px solid var(--kt-public-border-control)", borderRadius: 4, backgroundColor: "var(--kt-public-surface-primary)" }}
                  >
                    <option value="EMAIL">Email</option>
                  </select>
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  className={tx.checkoutPrimary}
                >
                  {submitting ? "Saving..." : "Continue to Delivery Address \u2192"}
                </button>
              </form>
            ) : (
              <div style={{ fontSize: "0.9rem", color: "var(--kt-public-text-muted)" }}>
                {contactName} · {contactEmail} · {contactPhone} ({contactMethod})
                {checkout && <GuestCheckoutEmailUpdates onVerificationPending={setGuestVerificationPending} key={contactRevision} checkoutReference={checkoutRef || checkout.reference} />}
              </div>
            )}
          </div>

          {/* Step 2: Delivery Address */}
          <div className={tx.checkoutPanel} data-checkout-state={currentStep === 2 ? "active" : currentStep > 2 ? "completed" : "upcoming"}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1rem" }}>
              <h2 id="checkout-address-heading" ref={currentStep === 2 ? stepHeadingRef : undefined} tabIndex={-1} >
                2. Delivery address
              </h2>
              {canEdit && currentStep > 2 && (
                <button
                  type="button"
                  onClick={() => setCurrentStep(2)}
                  style={{ background: "none", border: "none", color: "var(--kt-public-interactive-text)", cursor: "pointer", fontSize: "0.85rem", textDecoration: "none", fontWeight: 600 }}
                >
                  Edit
                </button>
              )}
            </div>

            {currentStep === 2 ? (
              <form aria-labelledby="checkout-address-heading" aria-describedby={errorMessage ? "checkout-error" : undefined} onSubmit={handleSaveAddress} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                {savedAddresses.length > 0 && (
                  <div>
                    <label htmlFor="checkout-saved-address" style={{ display: "block", fontSize: "0.875rem", fontWeight: 540, marginBottom: 4 }}>
                      Your saved delivery addresses
                    </label>
                    <select
                      id="checkout-saved-address"
                      value={selectedSavedAddressId}
                      onChange={(event) => {
                        const nextId = event.target.value;
                        setSelectedSavedAddressId(nextId);
                        const selected = savedAddresses.find((address) => address.id === nextId);
                        if (!selected) {
                          setAddrLine1("");
                          setAddrLine2("");
                          setAddrSuburb("");
                          setAddrCity("");
                          setAddrProvince("Gauteng");
                          setAddrPostalCode("");
                          setAddrInstructions("");
                          setMappedAddress(null);
                          setDeliveryQuotePreviews([]);
                          invalidateReview();
                          return;
                        }
                        const prefill = customerCheckoutAddressPrefill(selected);
                        setAddrLine1(prefill.line1);
                        setAddrLine2(prefill.line2);
                        setAddrSuburb(prefill.suburb);
                        setAddrCity(prefill.city);
                        setAddrProvince(prefill.province);
                        setAddrPostalCode(prefill.postalCode);
                        setAddrInstructions(prefill.instructions);
                        setMappedAddress(prefill.mapped);
                        setDeliveryQuotePreviews([]);
                        invalidateReview();
                      }}
                    >
                      <option value="">Enter a different address</option>
                      {savedAddresses.map((address) => (
                        <option key={address.id} value={address.id}>
                          {address.label ?? address.line1} — {address.city ?? "South Africa"}
                        </option>
                      ))}
                    </select>
                    {selectedSavedAddressId && (!addrSuburb.trim() || !mappedAddress) && (
                      <p
                        role="status"
                        className="mt-2 rounded-lg px-3 py-2 text-xs"
                        style={{
                          backgroundColor: "var(--kt-public-surface-secondary)",
                          border: "1px solid var(--kt-public-border-control)",
                          color: "var(--kt-state-warning)",
                        }}
                      >
                        {!addrSuburb.trim() && !mappedAddress
                          ? "Please confirm the suburb / area and map location for this saved address before calculating delivery."
                          : !addrSuburb.trim()
                            ? "Please confirm the suburb / area for this saved address before calculating delivery."
                            : "Please confirm the map location for this saved address before calculating delivery."}
                      </p>
                    )}
                    <p className="mt-2 text-xs text-[var(--kt-public-text-muted)]">
                      Your saved addresses work in both parcel delivery and marketplace checkout.
                      Delivery coverage and the map location are verified again before calculating a fee.
                    </p>
                  </div>
                )}
                {process.env.NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_KEY && <AddressAutocomplete
                  label="Find your delivery address on the map"
                  value={mappedAddress}
                  onChange={(address) => {
                    setSelectedSavedAddressId("");
                    setMappedAddress(address);
                    if (!address) return;
                    setAddrLine1(address.line1);
                    setAddrCity(address.city ?? "");
                    setAddrProvince(address.province ?? "");
                    setAddrPostalCode(address.postalCode ?? "");
                    setAddrSuburb(address.suburb ?? "");
                  }}
                  showContactFields={false}
                  showNotesField={false}
                />}
                <div>
                  <label htmlFor="addrLine1" style={{ display: "block", fontSize: "0.875rem", fontWeight: 540, marginBottom: 4 }}>
                    Street Address (Line 1)
                  </label>
                  <input
                    id="addrLine1"
                    type="text"
                    required
                    value={addrLine1}
                    onChange={(e) => { setAddrLine1(e.target.value); setMappedAddress(null); }}
                    placeholder="124 Main Road"

                  />
                </div>

                <div className={styles.checkoutFieldGrid}>
                  <div>
                    <label htmlFor="addrLine2" style={{ display: "block", fontSize: "0.875rem", fontWeight: 540, marginBottom: 4 }}>
                      Unit / Building (Optional)
                    </label>
                    <input
                      id="addrLine2"
                      type="text"
                      value={addrLine2}
                      onChange={(e) => setAddrLine2(e.target.value)}
                      placeholder="Unit 4B"

                    />
                  </div>
                  <div>
                    <label htmlFor="addrSuburb" style={{ display: "block", fontSize: "0.875rem", fontWeight: 540, marginBottom: 4 }}>
                      Suburb / Area
                    </label>
                    <input
                      id="addrSuburb"
                      type="text"
                      value={addrSuburb}
                      onChange={(e) => {
                        const nextSuburb = e.target.value;
                        setAddrSuburb(nextSuburb);
                        if (addrSuburb.trim().toLowerCase() !== nextSuburb.trim().toLowerCase()) setMappedAddress(null);
                      }}
                      placeholder="Rosebank"
                    />
                  </div>
                </div>

                <div className={styles.checkoutFieldGridThree}>
                  <div>
                    <label htmlFor="addrCity" style={{ display: "block", fontSize: "0.875rem", fontWeight: 540, marginBottom: 4 }}>
                      City
                    </label>
                    <input
                      id="addrCity"
                      type="text"
                      required
                      value={addrCity}
                      onChange={(e) => { setAddrCity(e.target.value); setMappedAddress(null); }}

                    />
                  </div>
                  <div>
                    <label htmlFor="addrProvince" style={{ display: "block", fontSize: "0.875rem", fontWeight: 540, marginBottom: 4 }}>
                      Province
                    </label>
                    <select
                      id="addrProvince"
                      value={addrProvince}
                      onChange={(e) => { setAddrProvince(e.target.value); setMappedAddress(null); }}

                    >
                      <option value="">Select province</option>
                      <option value="Gauteng">Gauteng</option>
                      <option value="Western Cape">Western Cape</option>
                      <option value="KwaZulu-Natal">KwaZulu-Natal</option>
                      <option value="Eastern Cape">Eastern Cape</option>
                      <option value="Free State">Free State</option>
                      <option value="Limpopo">Limpopo</option>
                      <option value="Mpumalanga">Mpumalanga</option>
                      <option value="North West">North West</option>
                      <option value="Northern Cape">Northern Cape</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="addrPostalCode" style={{ display: "block", fontSize: "0.875rem", fontWeight: 540, marginBottom: 4 }}>
                      Postal Code
                    </label>
                    <input
                      id="addrPostalCode"
                      type="text"
                      value={addrPostalCode}
                      onChange={(e) => { setAddrPostalCode(e.target.value); setMappedAddress(null); }}

                    />
                  </div>
                </div>

                {courierServices.length > 0 ? <div>
                  <label htmlFor="checkout-courier-service" style={{ display: "block", fontSize: "0.875rem", fontWeight: 540, marginBottom: 4 }}>Delivery service</label>
                  <select id="checkout-courier-service" disabled={submitting || refreshRequired} value={courierServiceKey ?? ""} onChange={event => { setCourierServiceKey(event.target.value); setDeliveryQuotePreviews([]); invalidateReview(); }} >
                    {courierServices.map(service => <option key={service.key} value={service.key}>{service.name} · {service.turnaround}</option>)}
                  </select>
                </div> : null}

                <div>
                  <label htmlFor="addrInstructions" style={{ display: "block", fontSize: "0.875rem", fontWeight: 540, marginBottom: 4 }}>
                    Delivery Instructions / Gate Access
                  </label>
                  <input
                    id="addrInstructions"
                    type="text"
                    value={addrInstructions}
                    onChange={(e) => setAddrInstructions(e.target.value)}
                    placeholder="Gate code #1234, please phone upon arrival"

                  />
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  className={tx.checkoutPrimary}
                >
                  {submitting ? "Calculating Delivery Quotes..." : "Calculate Delivery \u2192"}
                </button>
              </form>
            ) : currentStep > 2 ? (
              <div style={{ fontSize: "0.9rem", color: "var(--kt-public-text-muted)" }}>
                {addrLine1}, {addrSuburb ? `${addrSuburb}, ` : ""}{addrCity}, {addrProvince} {addrPostalCode}
              </div>
            ) : null}
          </div>

          {/* Step 3: Delivery Quotes & Store Fulfilment */}
          {currentStep >= 3 && (
            <div className={tx.checkoutPanel} data-checkout-state={currentStep === 3 ? "active" : currentStep > 3 ? "completed" : "upcoming"}>
              <h2 ref={currentStep === 3 ? stepHeadingRef : undefined} tabIndex={-1} >
                3. Delivery options
              </h2>

              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {checkout?.storeGroups.map((group, idx) => (
                  <div
                    key={idx}
                    style={{
                      padding: "14px 16px",
                      backgroundColor: "var(--kt-public-surface-secondary)",
                      border: "1px solid var(--kt-public-border-control)",
                      borderRadius: 4,
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600 }}>{group.storeName ?? "Local store"}</div>
                      <div style={{ fontSize: "0.85rem", color: "var(--kt-public-text-muted)", marginTop: 2 }}>
                        {group.fulfilmentMode === "STORE_PICKUP" ? "Store pickup" : group.fulfilmentMode === "PICKUP_AND_DELIVERY" ? "Pickup and delivery" : "Courier delivery"} · {group.lines.length} {group.lines.length === 1 ? "item" : "items"}
                      </div>
                    </div>
                    <div style={{ textAlign: "right" }}>
                      <div style={{ fontSize: "0.95rem", fontWeight: 600 }}>
                        {formatMoney(deliveryQuotePreviews.find(quote => quote.storeReference === group.storeReference)?.fee ?? group.deliveryFee)}
                      </div>
                      <div style={{ fontSize: "0.75rem", color: "var(--kt-public-text-muted)" }}>{deliveryQuotePreviews.find(quote => quote.storeReference === group.storeReference)?.serviceLevel ?? "Delivery fee"}</div>
                    </div>
                  </div>
                ))}
              </div>

              {currentStep === 3 && (
                <button
                  type="button"
                  onClick={handleConfirmDeliveryAndReview}
                  disabled={submitting || refreshRequired || !estimatedQuoteTotals}
                  style={{
                    marginTop: "1.2rem",
                    padding: "12px 24px",
                    backgroundColor: "var(--kt-public-surface-inverse)",
                    color: "var(--kt-public-text-inverse)",
                    border: "none",
                    borderRadius: 4,
                    fontWeight: 600,
                    cursor: submitting ? "not-allowed" : "pointer",
                  }}
                >
                  {submitting ? "Updating order…" : "Review order →"}
                </button>
              )}
            </div>
          )}

          {/* Step 4: Review & Terms Acknowledgement */}
          {currentStep >= 4 && (
            <div className={tx.checkoutPanel} data-checkout-state={currentStep === 4 ? "active" : currentStep > 4 ? "completed" : "upcoming"}>
              <h2 ref={currentStep === 4 ? stepHeadingRef : undefined} tabIndex={-1} >
                4. Review your order
              </h2>

              <div style={{ backgroundColor: "var(--kt-public-surface-secondary)", padding: "16px", borderRadius: 4, marginBottom: "1rem" }}>
                <div style={{ fontSize: "0.9rem", color: "var(--kt-public-text-primary)", lineHeight: 1.5 }}>
                  Review your items and delivery details, then accept the terms to continue to payment.
                </div>
              </div>

              {currentStep === 4 && checkout.changes?.length ? (
                <ul role="status" className="mb-4 list-disc pl-5">
                  {checkout.changes.map((change, i) => <li key={i}>{changeLabels[change.type] ?? "Your order has changed."}</li>)}
                </ul>
              ) : null}
              {currentStep === 4 && !refreshRequired && (
                <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                  {checkout.status === "CHANGES_REQUIRED" && (!splitOnly || paymentPreference === "DEPOSIT_PLUS_COD" || !!checkout.changes?.length) &&
                    <div role="alert">Check the updated items and total, then <button type="button" className="underline"
                      disabled={submitting} onClick={() => { invalidateReview(); setCurrentStep(2); void calculateQuotes(checkout); }}>review the order again</button>.</div>}
                  {splitOnly && (!cashEligibility?.eligible || !cashChoiceAvailable) && <p role="alert">The split is unavailable. Return to delivery options to refresh payment methods.</p>}
                  {cashChoiceAvailable && (cashEligibility?.eligible || paymentPreference === "DEPOSIT_PLUS_COD") && <fieldset className="space-y-3 rounded border p-4">
                    <legend className="font-semibold px-1">Payment preference</legend>
                    {splitOnly ? <p>Full online payment is disabled for this eligible order. Review and select the split to continue.</p> : <label className="flex gap-2"><input type="radio" name="marketplace-payment-preference" checked={paymentPreference === "DIGITAL_ONLY"} disabled={submitting} onChange={() => void changeReviewedPaymentPreference("DIGITAL_ONLY")} /> Pay in full online</label>}
                    {cashEligibility?.eligible && <label className="flex gap-2"><input type="radio" name="marketplace-payment-preference" checked={paymentPreference === "DEPOSIT_PLUS_COD"} disabled={submitting} onChange={() => void changeReviewedPaymentPreference("DEPOSIT_PLUS_COD")} /> Pay {formatMoney(cashEligibility.digitalRequired ?? "0.00")} online + {formatMoney(cashEligibility.cashRequired ?? "0.00")} cash at delivery</label>}
                    {!splitOnly && !cashEligibility?.eligible && paymentPreference === "DEPOSIT_PLUS_COD" && <p role="alert">Cash eligibility expired. Select online payment or review the delivery again.</p>}
                  </fieldset>}
                  {guestVerificationPending && <p role="status">
                    <a className="font-semibold underline" href="#guest-verification">Verify your email</a> before continuing to payment. Your review will stay open.
                  </p>}
                  <label style={{ display: "flex", alignItems: "flex-start", gap: 10, fontSize: "0.9rem", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      disabled={!readyForConsent || submitting}
                      checked={termsAgreed}
                      onChange={(e) => setTermsAgreed(e.target.checked)}
                      style={{ marginTop: 3 }}
                    />
                    <span>
                      I accept the <Link href="/terms" target="_blank" style={{ textDecoration: "underline" }}>Terms of Service</Link> and <Link href="/refund-policy" target="_blank" style={{ textDecoration: "underline" }}>Refund and Cancellation Policy</Link>, and acknowledge the <Link href="/privacy-policy" target="_blank" style={{ textDecoration: "underline" }}>Privacy Policy</Link>.
                    </span>
                  </label>

                  <button
                    type="button"
                    onClick={handleAcknowledgeAndReserve}
                    className={tx.checkoutPrimary}
                    disabled={!readyForConsent || !termsAgreed || submitting}
                    style={{
                      alignSelf: "flex-start",
                      padding: "12px 24px",
                      backgroundColor: termsAgreed ? "var(--kt-public-text-primary)" : "var(--kt-public-text-inverse-muted)",
                      color: "var(--kt-public-text-inverse)",
                      border: "none",
                      borderRadius: 4,
                      fontWeight: 600,
                      cursor: termsAgreed && !submitting ? "pointer" : "not-allowed",
                    }}
                  >
                    {submitting ? "Preparing payment…" : "Continue to payment →"}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Step 5: Payment */}
          {currentStep >= 5 && (
            <div className={tx.checkoutPanel} data-checkout-state={currentStep === 5 ? "active" : currentStep > 5 ? "completed" : "upcoming"}>
              <h2 ref={currentStep === 5 ? stepHeadingRef : undefined} tabIndex={-1} >
                5. Payment
              </h2>

              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {canPay && paymentWindow?.availableUntil && (
                  <p>Complete payment before <time dateTime={paymentWindow.availableUntil}>{new Date(paymentWindow.availableUntil).toLocaleString("en-ZA", {
                    dateStyle: "medium", timeStyle: "medium", timeZone: "Africa/Johannesburg",
                  })} SAST</time>.</p>
                )}
                {checkout.status === "RESERVED" && canPay && !paymentStatusCheckRequired && (
                  <>
                  {walletStatus && <p role="status">{walletStatus}</p>}
                  {walletLimits && walletLimits.maximum !== "0.00" && (
                    <fieldset style={{ border: "1px solid var(--kt-public-border-subtle)", padding: 12 }}>
                      <legend>Use wallet balance (optional)</legend>
                      <p>Available {formatMoney(walletAvailable)}. Use up to {formatMoney(walletLimits.maximum)} toward the online amount.</p>
                      <label htmlFor="marketplace-wallet">Wallet contribution (ZAR)</label>
                      <input id="marketplace-wallet" inputMode="decimal" value={walletRequested} maxLength={22} onChange={event => setWalletRequested(event.target.value)} disabled={submitting} aria-invalid={walletInvalid} aria-describedby="marketplace-wallet-preview" />
                      <button type="button" onClick={() => setWalletRequested(walletLimits.maximum)} disabled={submitting}>Use maximum</button>
                      <p id="marketplace-wallet-preview" role="status">{walletPreview ? `Wallet ${formatMoney(walletPreview.wallet)} · Paystack ${formatMoney(walletPreview.external)}` : "Enter a valid amount. Leave at least R1 for Paystack or pay the full online amount with your wallet."}</p>
                    </fieldset>
                  )}
                  {!walletOnly && <>
                <div
                  style={{
                    padding: "16px",
                    border: "2px solid var(--kt-public-text-primary)",
                    borderRadius: 4,
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600 }}>Paystack</div>
                    <div style={{ fontSize: "0.85rem", color: "var(--kt-public-text-muted)", marginTop: 2 }}>
                      Available payment methods are shown securely by Paystack.
                    </div>
                  </div>
                  <svg aria-hidden="true" width="22" height="22" fill="none" viewBox="0 0 24 24"><path d="M6 10V7a6 6 0 0 1 12 0v3M5 10h14v11H5V10Z" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/><path d="M12 14v3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
                </div>

                <fieldset style={{ border: "1px solid var(--kt-public-border-subtle)", borderRadius: 4, padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
                  <legend style={{ fontSize: "0.8rem", fontWeight: 600, padding: "0 6px" }}>Payment Channel</legend>
                  <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "0.9rem", cursor: "pointer" }}>
                    <input type="radio" name="marketplace-paystack-channel" value="CARD" checked={paymentChannel === "CARD"} onChange={() => setPaymentChannel("CARD")} disabled={submitting} />
                    <span>Card (Visa / Mastercard via Paystack)</span>
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "0.9rem", cursor: eftAvailableState ? "pointer" : "not-allowed", color: eftAvailableState ? "inherit" : "var(--kt-public-text-muted)" }}>
                    <input type="radio" name="marketplace-paystack-channel" value="EFT" checked={paymentChannel === "EFT"} onChange={() => eftAvailableState && setPaymentChannel("EFT")} disabled={submitting || !eftAvailableState} />
                    <span>Instant EFT via Paystack {!eftAvailableState ? "(Unavailable until EFT channel activation)" : ""}</span>
                  </label>
                </fieldset>

                <p style={{ fontSize: "0.85rem", color: "var(--kt-public-text-muted)", lineHeight: 1.4 }}>
                  {eftAvailableState
                    ? `You will be securely redirected to Paystack to complete your ${paymentChannel === "EFT" ? "Instant EFT" : "card"} authorization for `
                    : "You will be securely redirected to Paystack to complete your card authorization for "}
                  <strong>{formatMoney(externalPayable)}</strong>.
                </p></>}
                {walletOnly && <p>The online amount will be paid from your wallet. No Paystack redirect is required.</p>}
                {externalTooSmall && <p role="alert">The online amount must be at least R1 for Paystack. Pay in full with an available wallet balance or revise your cart.</p>}

                <button
                  type="button"
                  onClick={handlePreparePayment}
                  className={tx.checkoutPrimary}
                  disabled={submitting || walletInvalid || externalTooSmall}
                  style={{
                    marginTop: 8,
                    padding: "14px 24px",
                    backgroundColor: "var(--kt-public-surface-inverse)",
                    color: "var(--kt-public-text-inverse)",
                    border: "none",
                    borderRadius: 4,
                    fontSize: "1rem",
                    fontWeight: 600,
                    cursor: submitting ? "not-allowed" : "pointer",
                  }}
                >
                  {submitting ? "Preparing payment…" : walletOnly ? `Pay ${formatMoney(digitalPayable)} from wallet` : `Pay ${formatMoney(externalPayable)} with Paystack →`}
                </button></>)}
                {(checkout.status !== "RESERVED" || !canPay || paymentStatusCheckRequired) && <>
                  <p role="status">{
                    ["CANCELLED","EXPIRED"].includes(checkout.status) ? "This checkout ended. Return to your cart to start again."
                      : checkout.status === "RESERVED" && paymentWindow?.canCancel ? "Your stock reservation expired before payment. Release it to start again from your cart."
                      : !canPay && ["RESERVED", "PAYMENT_PENDING"].includes(checkout.status) ? "Payment is unavailable for this reservation. Check payment status before continuing. If you have already paid, keep your receipt and do not pay again."
                      : "Payment or order confirmation may still be processing. Check the latest status before attempting another payment."
                  }</p>
                  {checkout.status === "RESERVED" && paymentWindow?.canCancel && <button type="button" onClick={cancelExpiredReservation} disabled={submitting}>Release expired reservation</button>}
                  {checkout.status === "PAYMENT_PENDING" && canPay && !paymentStatusCheckRequired && <button type="button" onClick={handlePreparePayment} className={tx.checkoutPrimary} disabled={submitting}>Resume existing payment</button>}
                  <button type="button" onClick={checkPaymentStatus} disabled={submitting}>Check payment status</button>
                  {["CANCELLED","EXPIRED"].includes(checkout.status) && <Link href="/cart">Return to cart</Link>}
                </>}
              </div>
            </div>
          )}
        </div>

        {/* Order summary */}
        <aside aria-label="Order summary" className={`${styles.checkoutSummary} ${tx.checkoutSummary}`}>
          <h2 style={{ fontSize: "1.3rem", fontWeight: 560, marginTop: 0, marginBottom: "1.2rem" }}>
            Order summary
          </h2>

          <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: "0.95rem" }}>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span style={{ color: "var(--kt-public-text-muted)" }}>Merchandise Subtotal</span>
              <span style={{ fontWeight: 540 }}>{formatMoney(checkout?.totals.merchandiseSubtotal)}</span>
            </div>

            {Number(checkout?.totals.modifierSubtotal ?? 0) > 0 && (
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span style={{ color: "var(--kt-public-text-muted)" }}>Modifiers & Options</span>
                <span style={{ fontWeight: 540 }}>{formatMoney(checkout?.totals.modifierSubtotal)}</span>
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <span style={{ color: "var(--kt-public-text-muted)" }}>Delivery</span>
              <span style={{ fontWeight: 540 }}>
                {estimatedQuoteTotals ? formatMoney(estimatedQuoteTotals.deliveryFeeTotal) : currentStep >= 4 ? formatMoney(checkout.totals.deliveryFeeTotal) : checkout.deliveryAddress ? "Awaiting quote" : "Pending address"}
              </span>
            </div>

            {Number(checkout.totals.promotionDiscount ?? 0) > 0 && <div className="flex justify-between">
              <span>Promotion discount</span><span>−{formatMoney(checkout.totals.promotionDiscount)}</span>
            </div>}

            <div
              style={{
                borderTop: "1px solid var(--kt-public-border-subtle)",
                paddingTop: 12,
                marginTop: 6,
                display: "flex",
                justifyContent: "space-between",
                fontSize: "1.25rem",
                fontWeight: 600,
                color: "var(--kt-public-text-primary)",
              }}
            >
              <span>{estimatedQuoteTotals ? "Estimated total" : currentStep < 3 ? "Subtotal" : "Total"}</span>
              <span>{formatMoney(summaryTotal)}</span>
            </div>
            {currentStep >= 4 && <CheckoutPaymentSummary digitalRequired={checkout.totals.digitalRequired ?? checkout.totals.grandTotal} cashRequired={checkout.totals.cashRequired ?? "0.00"} />}
          </div>

          <div style={{ marginTop: "1.5rem", borderTop: "1px solid var(--kt-public-surface-tertiary)", paddingTop: "1rem" }}>
            <div style={{ fontSize: "0.85rem", fontWeight: 600, marginBottom: 8 }}>
              Stores in this order ({checkout?.storeGroups.length ?? 0})
            </div>
            <ul style={{ listStyle: "none", padding: 0, margin: 0, fontSize: "0.8rem", color: "var(--kt-public-text-muted)", display: "flex", flexDirection: "column", gap: 6 }}>
              {checkout?.storeGroups.map((g, idx) => (
                <li key={g.storeReference ?? idx}>
                  <div className="flex justify-between gap-2"><strong>{g.storeName ?? "Local store"}</strong>
                    <span>{g.fulfilmentMode === "STORE_PICKUP" ? "Store pickup" : g.fulfilmentMode === "PICKUP_AND_DELIVERY" ? "Pickup and delivery" : "Courier"}</span>
                  </div>
                  <ul className="space-y-2 py-2">
                    {g.lines.map((line, i) => <li key={i}>
                      <div className="flex justify-between gap-2">
                        <span className="break-words">{line.quantity} × {line.productTitle ?? "Item"}
                          {line.variantTitle && line.variantTitle !== line.productTitle ? ` · ${line.variantTitle}` : ""}</span>
                        <span className="whitespace-nowrap">{formatMoney(line.lineTotal)}</span>
                      </div>
                      {line.modifiers?.map((m, index) => <div key={index}>{m.quantity} × {m.optionName ?? m.optionReference}</div>)}
                    </li>)}
                  </ul>
                </li>
              ))}
            </ul>
          </div>
        </aside>
      </div>
    </div>
  );
}
