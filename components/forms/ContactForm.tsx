"use client";

import { useState } from "react";
import { SPECIALIST_DELIVERY_TYPES } from "@/lib/validation/contact";
import styles from "./ContactForm.module.css";

const enquiryTypes = [
  { value: "specialist_delivery", label: "Bulk, recurring or specialist delivery" },
  { value: "delivery_question", label: "Delivery question" },
  { value: "business_account", label: "Business account" },
  { value: "existing_order", label: "Existing order" },
  { value: "pricing", label: "Pricing" },
  { value: "general_support", label: "General support" },
] as const;

type FieldName = "name" | "email" | "phone" | "enquiryType" | "message";

type FieldErrors = Partial<Record<string, string>>;

const fieldIds: Record<FieldName, string> = {
  name: "contact-name",
  email: "contact-email",
  phone: "contact-phone",
  enquiryType: "contact-enquiry-type",
  message: "contact-message",
};

function errorId(field: FieldName): string {
  return `${fieldIds[field]}-error`;
}

export function ContactForm({ initialSpecialist = false }: { initialSpecialist?: boolean } = {}) {
  const [enquiryType, setEnquiryType] = useState(initialSpecialist ? "specialist_delivery" : "");
  const [submissionReference, setSubmissionReference] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [loading, setLoading] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setFormError(null);
    setFieldErrors({});

    const formData = new FormData(event.currentTarget);
    const body = {
      name: formData.get("name") as string,
      email: formData.get("email") as string,
      phone: (formData.get("phone") as string) || undefined,
      enquiryType: formData.get("enquiry_type") as string,
      message: formData.get("message") as string,
      specialistDelivery: enquiryType === "specialist_delivery" ? {
        kind: formData.get("specialist_kind"),
        collectionLocality: formData.get("collection_locality"),
        destinationLocality: formData.get("destination_locality"),
        collectionDate: formData.get("collection_date") || undefined,
        pieceCount: Number(formData.get("piece_count")),
        totalWeightKg: Number(formData.get("total_weight_kg")),
        dimensions: formData.get("dimensions"),
        frequency: formData.get("frequency") || undefined,
        manualReviewAcknowledged: formData.has("manual_review"),
        permittedContentsAcknowledged: formData.has("permitted_contents"),
      } : undefined,
    };

    try {
      const response = await fetch("/api/contact", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await response.json()) as { error?: string; fields?: FieldErrors; reference?: string };

      if (!response.ok || data.error) {
        if (data.fields) {
          setFieldErrors(data.fields);
        } else {
          // The public form never renders an arbitrary server failure payload.
          setFormError("We could not send your enquiry. Please try again.");
        }
        return;
      }

      setSubmissionReference(data.reference ?? null);
      setSubmitted(true);
    } catch {
      setFormError("We could not send your enquiry. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  if (submitted) {
    return (
      <section aria-labelledby="contact-success-heading" className={styles.success} role="status">
        <svg aria-hidden="true" fill="none" height="24" viewBox="0 0 24 24" width="24">
          <path d="m5 12 4 4L19 7" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" />
        </svg>
        <div>
          <h3 id="contact-success-heading">Message received</h3>
          <p>KT Couriers will respond as soon as possible during operating hours.</p>
          {submissionReference && <p>Enquiry reference: <strong>{submissionReference}</strong></p>}
          {enquiryType === "specialist_delivery" && <p>Your request is pending individual capacity and quotation review. No booking, collection or payment has been arranged.</p>}
        </div>
      </section>
    );
  }

  return (
    <form className={styles.form} noValidate onSubmit={handleSubmit}>
      {formError ? (
        <div className={styles.errorSummary} role="alert" tabIndex={-1}>
          <p>{formError}</p>
        </div>
      ) : null}

      <div className={styles.field}>
        <label htmlFor={fieldIds.name}>Name <span aria-hidden="true">*</span></label>
        <input
          aria-describedby={fieldErrors.name ? errorId("name") : undefined}
          aria-invalid={Boolean(fieldErrors.name)}
          autoComplete="name"
          id={fieldIds.name}
          name="name"
          required
          type="text"
        />
        {fieldErrors.name ? <p className={styles.fieldError} id={errorId("name")}>{fieldErrors.name}</p> : null}
      </div>

      <div className={styles.twoColumns}>
        <div className={styles.field}>
          <label htmlFor={fieldIds.email}>Email address <span aria-hidden="true">*</span></label>
          <input
            aria-describedby={fieldErrors.email ? errorId("email") : undefined}
            aria-invalid={Boolean(fieldErrors.email)}
            autoCapitalize="none"
            autoComplete="email"
            id={fieldIds.email}
            name="email"
            required
            spellCheck={false}
            type="email"
          />
          {fieldErrors.email ? <p className={styles.fieldError} id={errorId("email")}>{fieldErrors.email}</p> : null}
        </div>

        <div className={styles.field}>
          <label htmlFor={fieldIds.phone}>Phone number <span className={styles.optional}>(optional)</span></label>
          <input
            aria-describedby={fieldErrors.phone ? errorId("phone") : undefined}
            aria-invalid={Boolean(fieldErrors.phone)}
            autoComplete="tel"
            id={fieldIds.phone}
            name="phone"
            type="tel"
          />
          {fieldErrors.phone ? <p className={styles.fieldError} id={errorId("phone")}>{fieldErrors.phone}</p> : null}
        </div>
      </div>

      <div className={styles.field}>
        <label htmlFor={fieldIds.enquiryType}>Enquiry type <span aria-hidden="true">*</span></label>
        <select
          aria-describedby={fieldErrors.enquiryType ? errorId("enquiryType") : undefined}
          aria-invalid={Boolean(fieldErrors.enquiryType)}
          value={enquiryType}
          onChange={event => setEnquiryType(event.target.value)}
          id={fieldIds.enquiryType}
          name="enquiry_type"
          required
        >
          <option disabled value="">Select enquiry type</option>
          {enquiryTypes.map((type) => <option key={type.value} value={type.value}>{type.label}</option>)}
        </select>
        {fieldErrors.enquiryType ? <p className={styles.fieldError} id={errorId("enquiryType")}>{fieldErrors.enquiryType}</p> : null}
      </div>

      {enquiryType === "specialist_delivery" && (
        <fieldset className={styles.form}>
          <legend>Specialist delivery requirements</legend>
          <p className={styles.helpText}>Provide approximate shipment details and the city, suburb and country at each end. Do not provide identity documents, medical records or payment details here. The operations team will assess capacity, suitability and an individual quotation before arranging a booking.</p>
          <div className={styles.field}>
            <label htmlFor="specialist-kind">Service type</label>
            <select id="specialist-kind" name="specialist_kind" required>
              {Object.entries(SPECIALIST_DELIVERY_TYPES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </div>
          <div className={styles.twoColumns}>
            <div className={styles.field}><label htmlFor="collection-locality">Collection locality</label><input id="collection-locality" name="collection_locality" type="text" maxLength={160} required /></div>
            <div className={styles.field}><label htmlFor="destination-locality">Delivery locality</label><input id="destination-locality" name="destination_locality" type="text" maxLength={160} required /></div>
          </div>
          <div className={styles.twoColumns}>
            <div className={styles.field}><label htmlFor="specialist-pieces">Number of parcels, pallets or load units</label><input id="specialist-pieces" name="piece_count" type="number" min={1} max={100000} required /></div>
            <div className={styles.field}><label htmlFor="specialist-weight">Estimated total weight (kg)</label><input id="specialist-weight" name="total_weight_kg" type="number" min={0.001} step="any" max={1000000} required /></div>
          </div>
          <div className={styles.field}><label htmlFor="specialist-dimensions">Estimated dimensions / load volume</label><input id="specialist-dimensions" name="dimensions" type="text" maxLength={200} required placeholder="e.g. 4 pallets, each 120 × 100 × 140 cm" /></div>
          <div className={styles.twoColumns}>
            <div className={styles.field}><label htmlFor="collection-date">Preferred collection date (SAST, optional)</label><input id="collection-date" name="collection_date" type="date" /></div>
            <div className={styles.field}><label htmlFor="specialist-frequency">Frequency (required for recurring collections)</label><input id="specialist-frequency" name="frequency" type="text" maxLength={200} placeholder="e.g. Every weekday" /></div>
          </div>
          <label><input name="permitted_contents" type="checkbox" required /> I will declare the contents and applicable handling or permit requirements. No prohibited goods will be submitted.</label>
          <label><input name="manual_review" type="checkbox" required /> I understand that this is a request for individual review; no price, transport availability or collection is confirmed and no payment is taken.</label>
          {Object.entries(fieldErrors).filter(([key]) => key.startsWith("specialistDelivery")).map(([key, error]) => <p key={key} className={styles.fieldError} role="alert">{key.split(".").at(-1)}: {error}</p>)}
        </fieldset>
      )}

      <div className={styles.field}>
        <label htmlFor={fieldIds.message}>{enquiryType === "specialist_delivery" ? "Contents, packaging, access, handling and other requirements" : "Message"} <span aria-hidden="true">*</span></label>
        <textarea
          aria-describedby={fieldErrors.message ? errorId("message") : undefined}
          aria-invalid={Boolean(fieldErrors.message)}
          id={fieldIds.message}
          name="message"
          required
          rows={5}
        />
        {fieldErrors.message ? <p className={styles.fieldError} id={errorId("message")}>{fieldErrors.message}</p> : null}
      </div>

      <button disabled={loading} type="submit">
        {loading ? "Sending enquiry…" : "Send enquiry"}
      </button>
      <p className={styles.helpText}>Please include only the information needed to answer your enquiry.</p>
    </form>
  );
}
