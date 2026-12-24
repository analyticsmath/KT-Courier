"use client";

import { quantityControls } from "@/lib/catalog/order-quantity";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import type { StorefrontDocument, StorefrontProductCard } from "@/lib/storefront/storefront-types";
import type { StorefrontModifierGroupDTO } from "@/lib/services/storefront-catalog.service";
import { availabilityLabel, hasConfirmedNonStockOffer } from "@/lib/storefront/storefront-availability-policy";
import { triggerCartFlight } from "./AddToCartFlightPortal";
import { getMarketplaceCart } from "@/components/public-v3/navigation/marketplace-cart-client";
import styles from "./commerce.module.css";

type ProductPayload = {
  product: StorefrontDocument;
  offers: StorefrontDocument[];
  modifierGroupsByOffer: Record<string, StorefrontModifierGroupDTO[]>;
};

function money(amount: string) {
  return new Intl.NumberFormat("en-ZA", { style: "currency", currency: "ZAR" }).format(Number(amount));
}

function humanStoreName(offer: StorefrontDocument) {
  return offer.storeName ?? offer.storeSlug.split("-").filter(Boolean).map((part) => `${part[0]?.toLocaleUpperCase("en-ZA")}${part.slice(1)}`).join(" ");
}

async function hash(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function QuickBuySheet({
  product,
  open,
  onClose,
}: {
  product: StorefrontProductCard;
  open: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const [payload, setPayload] = useState<ProductPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedOffer, setSelectedOffer] = useState<StorefrontDocument | null>(null);
  const [modifiers, setModifiers] = useState<Record<string, string[]>>({});
  const [quantity, setQuantity] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const media = selectedOffer?.primaryMedia ?? payload?.product.primaryMedia ?? product.primaryMedia;

  useEffect(() => {
    if (!open) return;
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const oldOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
      if (event.key === "Tab" && panelRef.current) {
        const controls = [...panelRef.current.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])')];
        if (!controls.length) return;
        const first = controls[0]!;
        const last = controls[controls.length - 1]!;
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = oldOverflow;
      document.removeEventListener("keydown", onKeyDown);
      previousFocus.current?.focus();
    };
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError(null);
      setSuccess(null);
      setPayload(null);
      setSelectedOffer(null);
      setModifiers({});
      setQuantity(1);
      fetch(`/api/storefront/products/${encodeURIComponent(product.productReference)}`, { signal: controller.signal, cache: "no-store" })
        .then(async (response) => {
          if (!response.ok) throw new Error("This item is not available to buy right now.");
          return response.json() as Promise<ProductPayload>;
        })
        .then((data) => {
          setPayload(data);
          if (data.offers.length === 1) {
            setSelectedOffer(data.offers[0]!);
            setQuantity(data.offers[0]!.minimumQuantity ?? 1);
          }
        })
        .catch((reason: unknown) => {
          if (reason instanceof DOMException && reason.name === "AbortError") return;
          setError(reason instanceof Error ? reason.message : "Could not load this item.");
        })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [open, product.productReference]);

  const controls = quantityControls(selectedOffer, quantity);
  const groups = selectedOffer ? payload?.modifierGroupsByOffer[selectedOffer.offerReference] ?? [] : [];
  const missingGroup = groups.find((group) => {
    const selected = modifiers[group.groupReference] ?? [];
    return selected.length < Math.max(group.minimumSelections, group.isRequired ? 1 : 0);
  });
  const purchasable = selectedOffer && (selectedOffer.availability === "IN_STOCK" || selectedOffer.availability === "LOW_STOCK" || hasConfirmedNonStockOffer(selectedOffer));
  const offerCountLabel = useMemo(() => `${payload?.offers.length ?? 0} ${payload?.offers.length === 1 ? "option" : "options"}`, [payload?.offers.length]);

  const toggleOption = (group: StorefrontModifierGroupDTO, optionReference: string) => {
    setModifiers((current) => {
      const selected = current[group.groupReference] ?? [];
      if (selected.includes(optionReference)) return { ...current, [group.groupReference]: selected.filter((value) => value !== optionReference) };
      if (selected.length >= group.maximumSelections) return group.maximumSelections === 1 ? { ...current, [group.groupReference]: [optionReference] } : current;
      return { ...current, [group.groupReference]: [...selected, optionReference] };
    });
  };

  const addToCart = async () => {
    if (!selectedOffer || !purchasable || adding) return;
    if (missingGroup) {
      setError(`Choose an option for ${missingGroup.name}.`);
      panelRef.current?.querySelector(`[data-modifier-group="${CSS.escape(missingGroup.groupReference)}"]`)?.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      return;
    }
    setAdding(true);
    setError(null);
    setSuccess(null);
    try {
      const cartData = await getMarketplaceCart();
      if (!cartData.ok || !cartData.cart) throw new Error("Your cart could not be loaded. Please try again.");
      let version = cartData.cart.version ?? 1;
      const modifierLines = Object.entries(modifiers).flatMap(([groupReference, optionReferences]) => optionReferences.map((optionReference) => ({ groupReference, optionReference, quantity: 1 })));
      const send = async (cartVersion: number) => {
        const operationId = `add-${crypto.randomUUID()}`;
        const requestHash = await hash(`${selectedOffer.offerReference}:${quantity}:${cartVersion}:${operationId}`);
        return fetch("/api/cart/lines", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ offerReference: selectedOffer.offerReference, variantReference: selectedOffer.variantReference, quantity, modifiers: modifierLines, operationId, requestHash, cartVersion }),
        });
      };
      let response = await send(version);
      if (response.status === 409) {
        const latest = await getMarketplaceCart();
        if (!latest.ok || !latest.cart) throw new Error("Your cart changed. Refresh and try again.");
        version = latest.cart.version ?? version + 1;
        response = await send(version);
      }
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail.error || detail.message || "This item could not be added to your cart.");
      }
      const isPhone = window.matchMedia("(max-width: 767px)").matches;
      if (!isPhone) setSuccess("Added to your cart.");
      const source = panelRef.current?.querySelector<HTMLElement>('[data-kt-cart-flight-source="quick-buy"]');
      triggerCartFlight({ sourceElement: source, imageSrc: media ? `/api/catalog/media/${media.publicReference}` : undefined });
      window.dispatchEvent(new CustomEvent("kt-cart-updated"));
      if (isPhone) {
        onClose();
        const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        window.setTimeout(() => router.push("/cart"), reduced ? 0 : 650);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "This item could not be added to your cart.");
    } finally {
      setAdding(false);
    }
  };

  if (!open) return null;

  return (
    <div className={styles.quickBuyBackdrop} onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div aria-labelledby="quick-buy-title" aria-modal="true" className={styles.quickBuyPanel} ref={panelRef} role="dialog" tabIndex={-1}>
        <header className={styles.quickBuyHeader}>
          <div><p className={styles.productTileBrand}>Quick buy</p><h2 id="quick-buy-title">{product.title}</h2></div>
          <button aria-label="Close quick buy" className={styles.quickBuyClose} onClick={onClose} ref={closeRef} type="button">×</button>
        </header>
        <div className={styles.quickBuyBody}>
          <div className={styles.quickBuyProduct}>
            <div className={styles.quickBuyImage} data-kt-cart-flight-source="quick-buy">
              {media && <Image alt={media.alt || product.title} fill sizes="88px" src={`/api/catalog/media/${media.publicReference}`} style={{ objectFit: "cover" }} />}
            </div>
            <div><strong>{selectedOffer ? money(selectedOffer.price.amount) : `From ${money(product.price.amount)}`}</strong><div className={styles.productTileAvailability}>{loading ? "Loading options…" : `${offerCountLabel}${selectedOffer ? ` · ${selectedOffer.price.includesTax ? "Incl. VAT" : "No VAT added"} · ${availabilityLabel(selectedOffer.availability, selectedOffer.acceptsOrdersWithoutStockCount)}` : typeof product.price.includesTax === "boolean" ? ` · ${product.price.includesTax ? "Incl. VAT" : "No VAT added"}` : ""}`}</div></div>
          </div>

          {loading && <p role="status" className={styles.productActionFeedback}>Loading available options…</p>}
          {!loading && payload && (payload.offers.length > 1 || (payload.offers[0] && Object.keys(payload.offers[0].variantOptions).length > 0)) && (
            <section className={styles.quickBuyGroup}>
              <h3>{payload.offers.length > 1 ? "Choose seller & option" : "Option"}</h3>
              <div className={styles.quickBuyChoices} role="radiogroup" aria-label="Seller and product option">
                {payload.offers.map((offer) => {
                  const selected = selectedOffer?.offerReference === offer.offerReference;
                  const variant = Object.values(offer.variantOptions).join(" · ");
                  return (
                    <button
                      aria-checked={selected}
                      className={styles.quickBuyChoice}
                      key={offer.offerReference}
                      onClick={() => {
                        setSelectedOffer(offer);
                        setQuantity(offer.minimumQuantity ?? 1);
                        setModifiers({});
                        setError(null);
                        setSuccess(null);
                      }}
                      role="radio"
                      type="button"
                    >
                      <span style={{ fontWeight: selected ? 650 : 500 }}>
                        {humanStoreName(offer)}{variant ? ` · ${variant}` : ""}
                      </span>
                      <br />
                      <small style={{ color: "var(--kt-public-text-secondary)" }}>
                        {money(offer.price.amount)} · {offer.price.includesTax ? "Incl. VAT" : "No VAT added"} · {availabilityLabel(offer.availability, offer.acceptsOrdersWithoutStockCount)}
                      </small>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {groups.map((group) => <section className={styles.quickBuyGroup} data-modifier-group={group.groupReference} key={group.groupReference}>
            <h3>{group.name}{group.isRequired ? " · Required" : " · Optional"}</h3>
            {group.description && <p className={styles.productActionFeedback}>{group.description}</p>}
            <div aria-label={group.name} className={styles.quickBuyChoices}>
              {group.options.map((option) => {
                const active = (modifiers[group.groupReference] ?? []).includes(option.optionReference);
                return <button aria-pressed={active} className={styles.quickBuyChoice} key={option.optionReference} onClick={() => toggleOption(group, option.optionReference)} type="button">{option.name}{Number(option.priceDelta) !== 0 ? ` · ${money(option.priceDelta)}` : ""}</button>;
              })}
            </div>
          </section>)}

          {selectedOffer && <section className={styles.quickBuyGroup}><h3>Quantity</h3><div className={styles.quickBuyQuantity}><button aria-label="Decrease quantity" disabled={controls.previous === null} onClick={() => setQuantity(controls.previous ?? quantity)} type="button">−</button><output aria-label="Quantity">{quantity}</output><button aria-label="Increase quantity" disabled={controls.next === null} onClick={() => setQuantity(controls.next ?? quantity)} type="button">+</button></div></section>}
          {error && <p className={styles.quickBuyError} role="alert">{error}</p>}
          {success && <p className={styles.productActionFeedback} role="status">{success}</p>}
        </div>
        <footer className={styles.quickBuyFooter}>
          <span>{selectedOffer ? money(selectedOffer.price.amount) : "Select an option"}</span>
          <button className={`${styles.productActionButton} ${styles.productActionButtonPrimary}`} disabled={!purchasable || adding || loading || !selectedOffer} onClick={addToCart} type="button">{adding ? "Adding…" : purchasable ? "Add to cart" : "Unavailable"}</button>
        </footer>
      </div>
    </div>
  );
}
