"use client";
import type { SignupAgreementDisplay } from "@/lib/auth/signup-agreement";
import {
  safeAuthReturnUrl,
  signupVerificationReturnUrl,
} from "@/lib/auth/return-url";

import { AddressAutocomplete, type AddressAutocompleteValue } from "@/components/maps/AddressAutocomplete";
import { useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AuthErrorSummary,
  AuthSecurityNote,
  AuthTextField,
  PasswordField,
} from "@/components/public-v2/auth";
import styles from "@/components/public-v2/auth/auth-pages.module.css";

type AccountType = "customer" | "store" | "driver" | "promoter";

interface FieldErrors {
  fullName?: string;
  businessName?: string;
  storeName?: string;
  contactPerson?: string;
  email?: string;
  phone?: string;
  password?: string;
  confirmPassword?: string;
  referralCode?: string;
  _root?: string;
}

export function SignupForm({ promotersOpen = false, agreement = null }: { promotersOpen?: boolean; agreement?: SignupAgreementDisplay | null }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const returnUrl = safeAuthReturnUrl(searchParams.get("returnUrl"));
  const [ordinaryReferral, setOrdinaryReferral] = useState(searchParams.get("ref")?.trim().toUpperCase() ?? "");
  const promoterToken = searchParams.get("promoter_token");
  const [skipPromoter, setSkipPromoter] = useState(false);
  const invitationToken=searchParams.get("invite");
  const invitedStoreName=searchParams.get("storeName")||"";
  const invitedEmail=searchParams.get("email")||"";
  const roleParam = searchParams.get("role")?.toLowerCase();
  const [accountType, setAccountType] = useState<AccountType>(
    roleParam === "promoter" && promotersOpen ? "promoter" : roleParam === "driver"
      ? "driver"
      : roleParam === "store" || roleParam === "business"
        ? "store"
        : "customer",
  );
  const [isBusinessCustomer, setIsBusinessCustomer] = useState(roleParam === "business-customer");
  const [businessLocation, setBusinessLocation] = useState<AddressAutocompleteValue | null>(null);
  const [loading, setLoading] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [rootError, setRootError] = useState("");

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});
    setRootError("");
    const referralCode = ordinaryReferral.trim().toUpperCase();
    if ((accountType === "customer" || accountType === "store") && referralCode && !/^KTR-[A-F0-9]{24}$/.test(referralCode)) {
      setFieldErrors({ referralCode: "Enter a valid KT referral code, or leave the field blank." });
      return;
    }
    setLoading(true);

    const form = new FormData(event.currentTarget);
    if (!agreement || form.get("legal_capacity") !== "on" || form.get("accept_terms") !== "on" || form.get("acknowledge_privacy") !== "on") {
      setRootError("Confirm adult eligibility and review the Terms and Privacy Notice before creating your account.");
      setLoading(false);
      return;
    }
    const payload =
      accountType === "customer"
        ? {
            accountType: "CUSTOMER",
            ...(isBusinessCustomer ? { businessName: form.get("customer_business_name") } : {}),
            ...(referralCode ? { referralCode } : {}),
            fullName: form.get("full_name") as string,
            email: form.get("email") as string,
            phone: form.get("phone") as string,
            password: form.get("password") as string,
            confirmPassword: form.get("confirm_password") as string,
          }
        : accountType === "driver" || accountType === "promoter"
          ? {
              accountType: accountType === "promoter" ? "PROMOTER" : "DRIVER",
              fullName: form.get("full_name") as string,
              email: form.get("email") as string,
              phone: form.get("phone") as string,
              password: form.get("password") as string,
              confirmPassword: form.get("confirm_password") as string,
            }
          : {
              accountType: "STORE",
              ...(referralCode ? { referralCode } : {}),
              ...(invitationToken?{inviteToken:invitationToken}:{}),
              storeName: form.get("business_name") as string,
              contactPerson: form.get("contact_person") as string,
              email: form.get("email") as string,
              phone: form.get("phone") as string,
              businessAddress: businessLocation?.line1 ?? form.get("business_address") as string,
              ...(businessLocation ? { businessLocation: Object.fromEntries(Object.entries(businessLocation).filter(([, value]) => value !== null)) } : {}),
              password: form.get("password") as string,
              confirmPassword: form.get("confirm_password") as string,
            };

    try {
      const res = await fetch("/api/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, agreement: { adult: true, capacityToContract: true, termsAccepted: true, privacyAcknowledged: true, termsReference: agreement.terms.reference, privacyReference: agreement.privacy.reference }, ...(accountType !== "promoter" && promoterToken && !skipPromoter ? { promoterToken } : {}) }),
      });
      const data = await res.json();

      if (!res.ok) {
        if (data.fields) {
          setFieldErrors(data.fields as FieldErrors);
        } else {
          setRootError(data.error ?? "Sign up failed. Please try again.");
        }
        return;
      }

      router.push(
        signupVerificationReturnUrl(
          data.email,
          accountType,
          returnUrl,
          data.deliveryPending === true,
        ),
      );
    } catch {
      setRootError("Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <div aria-label="Account type" className={styles.accountChoices}>
        <button
          aria-pressed={accountType === "customer"}
          className={`${styles.accountChoice} ${accountType === "customer" ? styles.accountChoiceActive : ""}`}
          onClick={() => setAccountType("customer")}
          type="button"
        >
          <span className={styles.accountChoiceTitle}>Customer</span>
          <span className={styles.accountChoiceText}>
            Send deliveries and manage your account.
          </span>
        </button>
        <button
          aria-pressed={accountType === "store"}
          className={`${styles.accountChoice} ${accountType === "store" ? styles.accountChoiceActive : ""}`}
          onClick={() => setAccountType("store")}
          type="button"
        >
          <span className={styles.accountChoiceTitle}>Business</span>
          <span className={styles.accountChoiceText}>
            Manage delivery requests for your store or business.
          </span>
        </button>
        <button
          aria-pressed={accountType === "driver"}
          className={`${styles.accountChoice} ${accountType === "driver" ? styles.accountChoiceActive : ""}`}
          onClick={() => setAccountType("driver")}
          type="button"
        >
          <span className={styles.accountChoiceTitle}>Courier Driver</span>
          <span className={styles.accountChoiceText}>
            Apply to drive with KT by submitting your identity and vehicle for review.
          </span>
        </button>
        {promotersOpen && <button aria-pressed={accountType === "promoter"} className={`${styles.accountChoice} ${accountType === "promoter" ? styles.accountChoiceActive : ""}`} onClick={() => setAccountType("promoter")} type="button"><span className={styles.accountChoiceTitle}>KT50 Promoter</span><span className={styles.accountChoiceText}>Apply to promote KT services for independently approved rewards.</span></button>}
      </div>

      <form
        className={`${styles.formCard} ${styles.formStack}`}
        noValidate
        onSubmit={handleSubmit}
      >
        {accountType !== "promoter" && promoterToken && !skipPromoter && (
          <div role="status">
            A KT50 promoter referral will be linked to this new account.
            <button type="button" onClick={() => { setSkipPromoter(true); setRootError(""); }}>Continue without referral</button>
          </div>
        )}
        {accountType === "store" && (
          <p className={styles.accountChoiceText}>
            This creates a business draft. Verify your email, then save your contact details, trading hours and mapped pickup address in Store settings and submit the profile for review. Selling online also requires seller verification, an approved product with stock and checkout certification.
          </p>
        )}
        <AuthErrorSummary fieldErrors={fieldErrors} message={rootError} />
        {(accountType === "customer" || accountType === "store") && <AuthTextField
          id="referral_code" name="referralCode" label="Referral code (optional)"
          value={ordinaryReferral} error={fieldErrors.referralCode}
          onChange={event => setOrdinaryReferral(event.target.value)}
          autoComplete="off" autoCapitalize="characters" spellCheck={false}
          hint="Use the code shared with you when registering, or leave blank."
        />}
        {accountType !== "store" ? (
          <>
            {accountType === "customer" && (
              <>
                <label>
                  <input type="checkbox" checked={isBusinessCustomer} onChange={event => setIsBusinessCustomer(event.target.checked)} /> Register as a business delivery customer
                </label>
                {isBusinessCustomer && <AuthTextField autoComplete="organization" error={fieldErrors.businessName}
                  id="customer_business_name" name="customer_business_name" label="Business name"
                  placeholder="Your business or trading name" required />}
              </>
            )}
            <AuthTextField
              autoComplete="name"
              error={fieldErrors.fullName}
              id="full_name"
              label="Full name"
              name="full_name"
              placeholder="Your full name"
              required
            />
            <AuthTextField
              autoCapitalize="none"
              autoComplete="email"
              error={fieldErrors.email}
              id="email"
              label="Email address"
              name="email"
              placeholder="you@example.com"
              required
              spellCheck={false}
              type="email"
            />
            <AuthTextField
              autoComplete="tel"
              error={fieldErrors.phone}
              id="phone"
              label="Phone number"
              name="phone"
              placeholder="Your phone number"
              required={accountType === "driver"}
              type="tel"
            />
          </>
        ) : (
          <>
            <AuthTextField
              autoComplete="organization"
              error={fieldErrors.storeName}
              id="business_name"
              label="Business or store name"
              name="business_name"
              defaultValue={invitedStoreName}
              readOnly={Boolean(invitationToken)}
              placeholder="Your business name"
              required
            />
            <AuthTextField
              autoComplete="name"
              error={fieldErrors.contactPerson}
              id="contact_person"
              label="Contact person"
              name="contact_person"
              placeholder="Full name"
              required
            />
            <AuthTextField
              autoCapitalize="none"
              autoComplete="email"
              error={fieldErrors.email}
              id="email"
              label="Email address"
              name="email"
              defaultValue={invitedEmail}
              readOnly={Boolean(invitationToken)}
              placeholder="business@example.com"
              required
              spellCheck={false}
              type="email"
            />
            <AuthTextField
              autoComplete="tel"
              error={fieldErrors.phone}
              id="phone"
              label="Phone number"
              name="phone"
              placeholder="Your phone number"
              required
              type="tel"
            />
            {process.env.NEXT_PUBLIC_GOOGLE_MAPS_BROWSER_KEY ? <AddressAutocomplete id="business_address" label="Business pickup address" value={businessLocation} onChange={setBusinessLocation} showContactFields={false} showNotesField={false} /> : <AuthTextField
              autoComplete="street-address" id="business_address" label="Business address" name="business_address" placeholder="Street address, city"
            />}
          </>
        )}
        <PasswordField
          autoComplete="new-password"
          error={fieldErrors.password}
          hint="Use at least 8 characters."
          id="password"
          label="Password"
          name="password"
          placeholder="Choose a password"
          required
        />
        <PasswordField
          autoComplete="new-password"
          error={fieldErrors.confirmPassword}
          id="confirm_password"
          label="Confirm password"
          name="confirm_password"
          placeholder="Repeat your password"
          required
        />
        <fieldset className={styles.legalCopy}>
          <legend>Account eligibility and agreements</legend>
          {agreement ? <>
            <label className="flex gap-2 items-start"><input type="checkbox" name="legal_capacity" required /> I am at least 18 years old and have legal capacity to contract.</label>
            <label className="flex gap-2 items-start"><input type="checkbox" name="accept_terms" required /> <span>I have read and accept the <Link className={styles.textLink} href="/terms" target="_blank" rel="noopener noreferrer">Terms</Link> (version {agreement.terms.version}).</span></label>
            <label className="flex gap-2 items-start"><input type="checkbox" name="acknowledge_privacy" required /> <span>I acknowledge the <Link className={styles.textLink} href="/privacy-policy" target="_blank" rel="noopener noreferrer">Privacy Notice</Link> (version {agreement.privacy.version}).</span></label>
          </> : <p role="status">Registration is temporarily unavailable until the current Terms and Privacy Notice are published. Contact support for assistance.</p>}
        </fieldset>
        <button
          className={styles.primaryAction}
          disabled={loading || !agreement}
          type="submit"
        >
          {loading ? "Creating account…" : "Create account"}
        </button>
        <AuthSecurityNote />
      </form>

      <p className={styles.legalCopy}>
        Already have an account?{" "}
        <Link className={styles.textLink} href="/login">
          Sign in
        </Link>
        .
      </p>
    </>
  );
}
