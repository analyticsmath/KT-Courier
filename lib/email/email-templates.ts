import { EmailTemplateType } from "@/types/db";
import { emailCode, escapeEmailHtml, renderEmailHtml, renderEmailText } from "./email-renderer";
import type { RenderedEmail } from "./email.types";

// ─── Template context interfaces ──────────────────────────────────────────────

export interface WelcomeContext {
  name: string;
}

export interface OtpContext {
  name: string;
  otp: string;
  expiresMinutes: number;
}

export interface PasswordResetContext {
  name: string;
  resetUrl: string;
  expiresMinutes: number;
}

export interface PasswordChangedContext {
  name: string;
}

export interface ContactReceivedContext {
  name: string;
  enquiryType: string;
  reference?: string;
}

export interface OrderConfirmationContext {
  name: string;
  orderNumber: string;
  deliveryType: string;
  pickupAddress: string;
  dropoffAddress: string;
  priceEstimate?: string;
  orderUrl?: string;
}

export interface OrderStatusChangedContext {
  name: string;
  orderNumber: string;
  newStatus: string;
  statusLabel: string;
  statusNote?: string;
  orderUrl?: string;
}

export interface AdminNewOrderContext {
  orderNumber: string;
  source: string;
  deliveryType: string;
  submittedBy: string;
  adminOrderUrl?: string;
}

export interface AdminContactMessageContext {
  senderName: string;
  senderEmail: string;
  enquiryType: string;
  messageSummary: string;
  adminUrl?: string;
}

export interface DeliveryOtpContext {
  name: string;
  otp: string;
  expiresMinutes: number;
  orderNumber: string;
  orderUrl?: string;
}

// ─── Status label helper ──────────────────────────────────────────────────────

const STATUS_LABELS: Record<string, string> = {
  DRAFT: "Draft",
  PENDING: "Request received",
  CONFIRMED: "Confirmed",
  PICKUP_SCHEDULED: "Pickup scheduled",
  PICKED_UP: "Parcel collected",
  IN_TRANSIT: "In transit",
  IN_PROGRESS: "In progress",
  DELIVERY_ATTEMPTED: "Delivery attempted",
  DELIVERED: "Delivered",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
  FAILED: "Could not be completed",
};

export function getStatusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status;
}

// ─── Template registry ────────────────────────────────────────────────────────

export function renderTemplate(
  templateType: EmailTemplateType,
  context: Record<string, unknown>
): RenderedEmail {
  // Keep the plain-text alternative human-readable. Escape all dynamic HTML
  // values separately so a name, address or customer message cannot become
  // markup in a security or delivery email. Action URLs are independently
  // validated and attribute-escaped by the shared email layout.
  const plain = renderTemplateContent(templateType, context);
  const htmlContext = Object.fromEntries(
    Object.entries(context).map(([key, value]) => [
      key,
      typeof value === "string" && key !== "otp" && !/(?:Url)$/i.test(key)
        ? escapeEmailHtml(value)
        : value,
    ])
  );
  const sanitized = renderTemplateContent(templateType, htmlContext);
  return { ...plain, html: sanitized.html };
}

function renderTemplateContent(
  templateType: EmailTemplateType,
  context: Record<string, unknown>
): RenderedEmail {
  switch (templateType) {
    case EmailTemplateType.WELCOME:
      return renderWelcome(context as unknown as WelcomeContext);

    case EmailTemplateType.EMAIL_VERIFICATION_OTP:
      return renderOtp(context as unknown as OtpContext);

    case EmailTemplateType.PASSWORD_RESET:
      return renderPasswordReset(context as unknown as PasswordResetContext);

    case EmailTemplateType.PASSWORD_CHANGED:
      return renderPasswordChanged(context as unknown as PasswordChangedContext);

    case EmailTemplateType.CONTACT_RECEIVED:
      return renderContactReceived(context as unknown as ContactReceivedContext);

    case EmailTemplateType.ORDER_CONFIRMATION:
      return renderOrderConfirmation(context as unknown as OrderConfirmationContext);

    case EmailTemplateType.ORDER_STATUS_CHANGED:
      return renderOrderStatusChanged(context as unknown as OrderStatusChangedContext);

    case EmailTemplateType.ADMIN_NEW_ORDER:
      return renderAdminNewOrder(context as unknown as AdminNewOrderContext);

    case EmailTemplateType.ADMIN_CONTACT_MESSAGE:
      return renderAdminContactMessage(context as unknown as AdminContactMessageContext);

    case EmailTemplateType.DELIVERY_OTP:
      return renderDeliveryOtp(context as unknown as DeliveryOtpContext);

    default:
      throw new Error(`No template registered for: ${templateType}`);
  }
}

// ─── Individual templates ─────────────────────────────────────────────────────

function renderWelcome(ctx: WelcomeContext): RenderedEmail {
  const subject = "Welcome to KT Couriers";
  const title = "Welcome to KT Couriers";
  const body = `
    <p>Hi ${ctx.name},</p>
    <p>Once you verify your email, you can book a parcel, shop and track your orders with the same account.</p>
    <p>Save your delivery address in your account to use it again at checkout.</p>
  `;
  return {
    subject,
    html: renderEmailHtml({ title, body }),
    text: renderEmailText(title, `Hi ${ctx.name},\n\nOnce you verify your email, you can book a parcel, shop and track your orders with the same account.`),
  };
}

function renderOtp(ctx: OtpContext): RenderedEmail {
  const subject = "Your KT Couriers verification code";
  const title = "Verify your email address";
  const body = `
    <p>Hi ${ctx.name},</p>
    <p>Enter this code to verify your email address.</p>
    ${emailCode(ctx.otp)}
    <p>This code expires in <strong>${ctx.expiresMinutes} minutes</strong>. Keep it private.</p>
    <p style="color:#565e58;font-size:14px;">If you didn’t request this code, you can ignore this email.</p>
  `;
  const text = `Hi ${ctx.name},\n\nYour verification code is: ${ctx.otp}\n\nIt expires in ${ctx.expiresMinutes} minutes.\n\nKeep this code private. If you didn’t request it, ignore this email.`;
  return {
    subject,
    html: renderEmailHtml({ title, body, preheader: `Your code expires in ${ctx.expiresMinutes} minutes. Keep it private.` }),
    text: renderEmailText(title, text),
  };
}

function renderPasswordReset(ctx: PasswordResetContext): RenderedEmail {
  const subject = "Reset your KT Couriers password";
  const title = "Password reset request";
  const body = `
    <p>Hi ${ctx.name},</p>
    <p>Use the link below to choose a new password. It expires in <strong>${ctx.expiresMinutes} minutes</strong>.</p>
    <p style="color:#565e58;font-size:13px;">If you did not request a password reset,
    you can safely ignore this email. Your password has not been changed.</p>
  `;
  return {
    subject,
    html: renderEmailHtml({ title, body, preheader: `This password reset link expires in ${ctx.expiresMinutes} minutes.`, actionUrl: ctx.resetUrl, actionLabel: "Reset password" }),
    text: renderEmailText(title, `Hi ${ctx.name},\n\nWe received a password reset request. Use this link to reset your password (expires in ${ctx.expiresMinutes} minutes):\n\n${ctx.resetUrl}\n\nIf you did not request a reset, ignore this email.`),
  };
}

function renderPasswordChanged(ctx: PasswordChangedContext): RenderedEmail {
  const subject = "Your KT Couriers password has been changed";
  const title = "Password changed";
  const body = `
    <p>Hi ${ctx.name},</p>
    <p>Your KT Couriers password has changed.</p>
    <p>If you didn’t change it, contact us immediately.</p>
  `;
  return {
    subject,
    html: renderEmailHtml({ title, body }),
    text: renderEmailText(title, `Hi ${ctx.name},\n\nYour KT Couriers password has changed.\n\nIf you did not make this change, please contact us immediately.`),
  };
}

function renderContactReceived(ctx: ContactReceivedContext): RenderedEmail {
  const subject = "We received your message — KT Couriers";
  const title = "Message received";
  const enquiryLabel = ctx.enquiryType.replace(/_/g, " ");
  const body = `
    <p>Hi ${ctx.name},</p>
    <p>Thank you for getting in touch. We have received your message regarding
    <strong>${enquiryLabel}</strong>.</p>
    ${ctx.reference ? `<p>Enquiry reference: <strong>${ctx.reference}</strong></p>` : ""}
    ${ctx.enquiryType === "specialist_delivery" ? "<p>Your request needs individual capacity and quotation review. No booking or payment has been arranged.</p>" : ""}
    <p>A member of our team will review your enquiry and respond as soon as possible
    during operating hours.</p>
    <p style="color:#565e58;font-size:13px;">Please do not reply to this email.
    If you need to follow up, submit a new message through the contact form on our website.</p>
  `;
  return {
    subject,
    html: renderEmailHtml({ title, body }),
    text: renderEmailText(title, `Hi ${ctx.name},\n\nThank you for getting in touch. We have received your message regarding ${enquiryLabel}.${ctx.reference ? `\n\nEnquiry reference: ${ctx.reference}` : ""}${ctx.enquiryType === "specialist_delivery" ? "\n\nYour request needs individual capacity and quotation review. No booking or payment has been arranged." : ""}\n\nA member of our team will review your enquiry and respond as soon as possible during operating hours.`),
  };
}

function renderOrderConfirmation(ctx: OrderConfirmationContext): RenderedEmail {
  const subject = `Order ${ctx.orderNumber} received — KT Couriers`;
  const title = "Order received";
  const price = ctx.priceEstimate ? `<p>Estimated price: <strong>${ctx.priceEstimate}</strong></p>` : "";
  const body = `
    <p>Hi ${ctx.name},</p>
    <p>We’ve received your delivery request. Check your order for payment and collection details.</p>
    <table style="width:100%;border-collapse:collapse;margin:20px 0;font-size:14px;">
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;width:34%;padding-right:12px;">Order number</td>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;font-weight:600;color:#202522;font-family:monospace;">${ctx.orderNumber}</td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;">Delivery type</td>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#303632;">${ctx.deliveryType}</td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;">Pickup</td>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#303632;">${ctx.pickupAddress}</td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;">Dropoff</td>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#303632;">${ctx.dropoffAddress}</td>
      </tr>
    </table>
    ${price}
    <p>We’ll let you know when your order status changes.</p>
  `;
  const textBody = `Hi ${ctx.name},\n\nYour delivery request has been received.\n\nOrder: ${ctx.orderNumber}\nDelivery type: ${ctx.deliveryType}\nPickup: ${ctx.pickupAddress}\nDropoff: ${ctx.dropoffAddress}${ctx.priceEstimate ? `\nEstimated price: ${ctx.priceEstimate}` : ""}\n\nWe will notify you when your order status is updated.`;
  return {
    subject,
    html: renderEmailHtml({ title, body, actionUrl: ctx.orderUrl ?? "/account/orders", actionLabel: "View order" }),
    text: renderEmailText(title, textBody, ctx.orderUrl ?? "/account/orders"),
  };
}

function renderOrderStatusChanged(ctx: OrderStatusChangedContext): RenderedEmail {
  const subject = `Order ${ctx.orderNumber} update — KT Couriers`;
  const title = `Order status: ${ctx.statusLabel}`;
  const noteRow = ctx.statusNote
    ? `<tr><td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;width:34%;padding-right:12px;">Note</td><td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#303632;">${ctx.statusNote}</td></tr>`
    : "";
  const body = `
    <p>Hi ${ctx.name},</p>
    <table style="width:100%;border-collapse:collapse;margin:20px 0;font-size:14px;">
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;width:34%;padding-right:12px;">Order number</td>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;font-weight:600;color:#202522;font-family:monospace;">${ctx.orderNumber}</td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;">New status</td>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;font-weight:600;color:#202522;">${ctx.statusLabel}</td>
      </tr>
      ${noteRow}
    </table>
  `;
  const textBody = `Hi ${ctx.name},\n\nYour delivery order has been updated.\n\nOrder: ${ctx.orderNumber}\nNew status: ${ctx.statusLabel}${ctx.statusNote ? `\nNote: ${ctx.statusNote}` : ""}`;
  return {
    subject,
    html: renderEmailHtml({ title, body, actionUrl: ctx.orderUrl, actionLabel: "View order" }),
    text: renderEmailText(title, textBody, ctx.orderUrl),
  };
}

function renderAdminNewOrder(ctx: AdminNewOrderContext): RenderedEmail {
  const subject = `New delivery request: ${ctx.orderNumber}`;
  const title = "New delivery request";
  const body = `
    <table style="width:100%;border-collapse:collapse;margin:20px 0;font-size:14px;">
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;width:34%;padding-right:12px;">Order number</td>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;font-weight:600;font-family:monospace;color:#202522;">${ctx.orderNumber}</td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;">Source</td>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#303632;">${ctx.source}</td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;">Delivery type</td>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#303632;">${ctx.deliveryType}</td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;">Submitted by</td>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#303632;">${ctx.submittedBy}</td>
      </tr>
    </table>
  `;
  const textBody = `New delivery request received.\n\nOrder: ${ctx.orderNumber}\nSource: ${ctx.source}\nDelivery type: ${ctx.deliveryType}\nSubmitted by: ${ctx.submittedBy}`;
  return {
    subject,
    html: renderEmailHtml({ title, body, actionUrl: ctx.adminOrderUrl, actionLabel: "Review order" }),
    text: renderEmailText(title, textBody, ctx.adminOrderUrl),
  };
}

function renderDeliveryOtp(ctx: DeliveryOtpContext): RenderedEmail {
  const subject = `Your KT Couriers delivery code — Order ${ctx.orderNumber}`;
  const title = "Delivery confirmation code";
  const body = `
    <p>Hi ${ctx.name},</p>
    <p>Give this code to your assigned driver only once you have received your parcel.</p>
    ${emailCode(ctx.otp)}
    <p>Valid for <strong>${ctx.expiresMinutes} minutes</strong>.</p>
    <p style="font-size:13px;color:#565e58;">Order number: <strong style="font-family:monospace;">${ctx.orderNumber}</strong></p>
    <p style="font-size:14px;color:#565e58;">Never share this code over the phone or by message.</p>
  `;
  const text = `Hi ${ctx.name},\n\nGive this code to your assigned driver only once you have received your parcel.\n\nYour delivery confirmation code is:\n\n  ${ctx.otp}\n\nValid for ${ctx.expiresMinutes} minutes.\n\nOrder: ${ctx.orderNumber}\n\nNever share this code over the phone or by message.`;
  return {
    subject,
    html: renderEmailHtml({ title, body, preheader: "Only share your code with the driver after you receive your parcel.", actionUrl: ctx.orderUrl, actionLabel: "View order" }),
    text: renderEmailText(title, text, ctx.orderUrl),
  };
}

function renderAdminContactMessage(ctx: AdminContactMessageContext): RenderedEmail {
  const subject = `New contact message: ${ctx.enquiryType.replace(/_/g, " ")}`;
  const title = "New contact form submission";
  const preview = ctx.messageSummary.length > 200 ? ctx.messageSummary.slice(0, 200) + "…" : ctx.messageSummary;
  const body = `
    <p>A new contact message has been submitted.</p>
    <table style="width:100%;border-collapse:collapse;margin:20px 0;font-size:14px;">
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;width:35%;">Name</td>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#303632;">${ctx.senderName}</td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;">Email</td>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#303632;">${ctx.senderEmail}</td>
      </tr>
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#565e58;">Enquiry type</td>
        <td style="padding:10px 0;border-bottom:1px solid #e3e7e4;vertical-align:top;color:#303632;">${ctx.enquiryType.replace(/_/g, " ")}</td>
      </tr>
    </table>
    <p style="font-size:13px;color:#565e58;padding-top:8px;
              margin:16px 0;">${preview}</p>
  `;
  const textBody = `New contact message.\n\nName: ${ctx.senderName}\nEmail: ${ctx.senderEmail}\nEnquiry: ${ctx.enquiryType.replace(/_/g, " ")}\n\nMessage preview:\n${preview}`;
  return {
    subject,
    html: renderEmailHtml({ title, body, actionUrl: ctx.adminUrl, actionLabel: "View message" }),
    text: renderEmailText(title, textBody, ctx.adminUrl),
  };
}
