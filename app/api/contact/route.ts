import { type NextRequest } from "next/server";
import { createContactMessage } from "@/lib/services/admin-contact.service";
import { ContactFormSchema } from "@/lib/validation/contact";
import { formatZodErrors } from "@/lib/validation/auth";
import { ok, unprocessable, serverError, tooManyRequests } from "@/lib/api/response";
import { queueLegacyEmailIntent } from "@/lib/notifications/security-delivery";
import { EmailTemplateType } from "@/types/db";
import { checkIpRateLimit, RATE_LIMITS } from "@/lib/security/rate-limit";
import { readCatalogJsonBody } from "@/lib/catalog/catalog-api-policy";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";

export async function POST(req: NextRequest) {
  const originFailure = await enforceSameOriginRequest(req);
  if (originFailure) return originFailure;

  const rl = await checkIpRateLimit(req, "contact", RATE_LIMITS.CONTACT);
  if (!rl.ok) return tooManyRequests(rl.retryAfterSeconds);

  const requestBody = await readCatalogJsonBody(req, 32768);
  if ("response" in requestBody) return requestBody.response;
  const body = requestBody.body;

  const parsed = ContactFormSchema.safeParse(body);
  if (!parsed.success) {
    return unprocessable("Please check the form and try again.", formatZodErrors(parsed.error.issues));
  }

  try {
    const msg = await createContactMessage(parsed.data);

    // The admin alert is persisted transactionally with the contact request.
    // Send a separate customer acknowledgement through the notification queue.
    queueLegacyEmailIntent({ to: parsed.data.email, templateType: EmailTemplateType.CONTACT_RECEIVED, context: { name: parsed.data.name, enquiryType: parsed.data.enquiryType, reference: msg.id } }).catch(() => {});

    return ok({
      reference: msg.id,
      message:
        "Thanks — your message has been received. KT Couriers will respond as soon as possible during operating hours.",
    });
  } catch {
    return serverError("Unable to submit your message. Please try again.");
  }
}
