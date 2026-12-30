// Shared KT Couriers email presentation. Business events, recipients and delivery
// remain owned by lib/notifications; this module has no sending side effects.
export interface CompanyBrandSnapshot {
  legalName?: string | null;
  tradingName?: string | null;
  registrationNumber?: string | null;
  vatNumber?: string | null;
  physicalAddress?: {
    line1?: string;
    line2?: string | null;
    city?: string;
    province?: string;
    postalCode?: string;
    country?: string;
  } | null;
  supportEmail?: string | null;
  telephoneNumbers?: readonly string[] | null;
  website?: string | null;
}

export interface LayoutOptions {
  title: string;
  /** Trusted, pre-rendered HTML. Escape dynamic values before inserting them. */
  body: string;
  actionUrl?: string;
  actionLabel?: string;
  preheader?: string;
  brand?: CompanyBrandSnapshot | null;
}

const PUBLIC_SITE = "https://www.ktcouriers.com";
const LOGO_URL = `${PUBLIC_SITE}/images/kt-couriers/brand/icon-192.png`;
export function escapeEmailHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Transactional links may only lead to the verified business site or its
 * explicitly configured application origin (for legitimate staging resets).
 * Never turn a user-controlled URL into a branded phishing CTA. */
function trustedEmailUrl(value: string): string {
  if (/^[\s]*\/\//.test(value) || /[\r\n]/.test(value)) throw new Error("UNSAFE_EMAIL_ACTION_URL");
  const url = new URL(value, PUBLIC_SITE);
  let configuredHost = "";
  try {
    configuredHost = new URL(process.env.NEXT_PUBLIC_APP_URL || PUBLIC_SITE).hostname;
  } catch { /* default to canonical site */ }
  const allowedHosts = new Set(["www.ktcouriers.com", "ktcouriers.com", configuredHost]);
  if (url.username || url.password || !allowedHosts.has(url.hostname) || (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))) {
    throw new Error("UNSAFE_EMAIL_ACTION_URL");
  }
  return url.toString();
}

/** Use one text run for copy and autofill. The code is never part of the subject or preview. */
export function emailCode(code: string) {
  return `<p class="kt-code" dir="ltr" style="margin:22px 0 24px;color:#171a18;font-family:Consolas,Menlo,monospace;font-weight:bold;font-size:38px;line-height:48px;letter-spacing:5px;white-space:nowrap;">${escapeEmailHtml(code)}</p>`;
}

export function renderEmailHtml(opts: LayoutOptions): string {
  const brand = opts.brand;
  const title = escapeEmailHtml(opts.title);
  const name = escapeEmailHtml(brand?.tradingName || brand?.legalName || "KT Couriers");
  const support = brand?.supportEmail && /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(brand.supportEmail)
    ? "mailto:" + escapeEmailHtml(brand.supportEmail) : PUBLIC_SITE + "/contact";
  const details = [
    `&copy; ${new Date().getFullYear()} ${name}`, "South Africa",
    brand?.registrationNumber && "Registration " + escapeEmailHtml(brand.registrationNumber),
    brand?.vatNumber && "VAT " + escapeEmailHtml(brand.vatNumber),
  ].filter(Boolean).join(" &middot; ");
  const action = opts.actionUrl ? `
    <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin:26px 0 0;">
      <tr><td bgcolor="#202522" style="border-radius:6px;mso-padding-alt:14px 22px;">
        <a href="${escapeEmailHtml(trustedEmailUrl(opts.actionUrl))}" style="display:inline-block;padding:14px 22px;font-size:15px;line-height:20px;font-weight:bold;color:#ffffff;text-decoration:none;">${escapeEmailHtml(opts.actionLabel || "View details")}</a>
      </td></tr>
    </table>` : "";
  return `<!doctype html>
<html lang="en-ZA">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="x-apple-disable-message-reformatting">
  <title>${title}</title>
  <style>
    .kt-letter p {margin:0 0 16px}
    .kt-letter td {overflow-wrap:anywhere;word-break:break-word}
    @media only screen and (max-width: 560px) {
      .kt-page {padding:20px 20px 28px!important}
      .kt-heading {font-size:29px!important;line-height:34px!important}
      .kt-code {font-size:32px!important;letter-spacing:4px!important}
    }
  </style>
</head>
<body bgcolor="#ffffff" style="margin:0;background:#ffffff;color:#202522;font-family:Arial,Helvetica,sans-serif;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeEmailHtml(opts.preheader || opts.title)}${"&#847;&zwnj;&nbsp;".repeat(45)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr><td align="center" class="kt-page" style="padding:36px 26px 44px;">
      <!--[if mso]><table role="presentation" width="600" align="center"><tr><td><![endif]-->
      <table role="presentation" class="email-shell" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;table-layout:fixed;text-align:left;font-family:Arial,Helvetica,sans-serif;">
        <tr><td style="padding-bottom:18px;border-bottom:1px solid #dfe3e0;">
          <table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
            <tr><td width="55"><img src="${LOGO_URL}" width="44" height="44" alt="KT Couriers" style="display:block;border:0;"></td>
              <td style="font-size:18px;line-height:24px;letter-spacing:-.6px;font-weight:bold;color:#181c19;">${name}</td>
            </tr>
          </table>
        </td></tr>
        <tr><td class="kt-letter" style="padding:32px 0 36px;overflow-wrap:anywhere;word-break:break-word;font-size:16px;line-height:25px;color:#303632;">
          <h1 class="kt-heading" style="margin:0 0 22px;font-size:34px;font-weight:bold;line-height:39px;letter-spacing:-1px;color:#171a18;">${title}</h1>
          ${opts.body}
          ${action}
        </td></tr>
        <tr><td style="padding-top:20px;border-top:1px solid #dfe3e0;font-size:14px;line-height:22px;color:#444b46;overflow-wrap:anywhere;">
          Need help? <a href="${support}" style="color:#202522;text-decoration:underline;">Contact KT Couriers</a>
          <p style="margin:16px 0 0;font-size:12px;line-height:19px;color:#606661;">${details}<br>From checkout to doorstep.</p>
        </td></tr>
      </table>
      <!--[if mso]></td></tr></table><![endif]-->
    </td></tr>
  </table>
</body>
</html>`;
}

// Only reformat recognised subjects. Unrecognised or customised subjects stay intact.
// Keep every digit, wallet breakdown and cash instruction from the reviewed message.
function paymentHeading(title: string) {
  const pending = /^booking ([a-z0-9_-]+) received — payment required$/i.exec(title);
  if (pending) return { title: "Payment required", reference: "Parcel " + pending[1] };
  const deposit = /^(R\d+\.\d{2}) deposit confirmed for ([a-z0-9_-]+) \((R\d+\.\d{2} cash (?:due|collected))\)$/i.exec(title);
  if (deposit) return { title: "Deposit confirmed", reference: "Parcel " + deposit[2] + " · " + deposit[1] + " paid · " + deposit[3] };
  const accepted = /^order ([a-z0-9_-]+) accepted \((R\d+\.\d{2} cash (?:due|collected))\)$/i.exec(title);
  if (accepted) return { title: "Booking accepted", reference: "Parcel " + accepted[1] + " · " + accepted[2] };
  const match = /^payment confirmed for ([a-z0-9_-]+)$/i.exec(title);
  if (match) return { title: "Payment confirmed", reference: "Parcel " + match[1] };
  const receipt = /^payment ([a-z0-9_-]+) confirmed$/i.exec(title);
  if (receipt) return { title: "Payment confirmed", reference: "Payment reference " + receipt[1] };
  return { title, reference: null };
}

function messageParagraphs(body: string): string {
  return body.split(/\n\s*\n/).filter(Boolean).map(paragraph => {
    const copy = escapeEmailHtml(paragraph).replace(/\n/g, "<br>")
      .replace(/\bR\d+(?:,\d{3})*\.\d{2}\b/g, amount => `<strong style="color:#171a18;white-space:nowrap;">${amount}</strong>`);
    return `<p style="margin:0 0 16px;">${copy}</p>`;
  }).join("");
}

/** Compatibility wrapper for notifications that have only a plain-text payload. */
export function renderPlainTextNotification(title: string, body: string): string {
  return renderCanonicalEmail({ title, body });
}

/** The same verified, escaped notification content gets a polished HTML view
 * at the delivery boundary; the immutable stored plain-text receipt is retained. */
export function renderCanonicalEmail(opts: { brand?: CompanyBrandSnapshot | null; title: string; body: string; actionRoute?: string | null }): string {
  const heading = paymentHeading(opts.title.replace(/^KT Couriers:\s*/i, "").replace(/^./, first => first.toUpperCase()));
  const reference = heading.reference
    ? `<p style="margin:-10px 0 24px;color:#515a55;font-size:14px;overflow-wrap:anywhere;">${escapeEmailHtml(heading.reference)}</p>` : "";
  const labels: Record<string, string> = {
    "/account/orders": "View my orders", "/track": "Track your delivery",
    "/account/wallet": "View wallet", "/store/orders": "Open store orders",
    "/driver/assignments": "View assignments", "/store/get-started": "Complete store setup",
    "/account": "Open my account", "/driver/earnings": "View earnings", "/store/earnings": "View earnings",
    "/driver/withdrawals": "View withdrawals", "/store/withdrawals": "View withdrawals", "/account/payments": "View payments",
  };
  const trackingFallback = !/payment|cancelled|refund|failed|deposit|booking received/i.test(opts.title) && /\b(?:delivery|parcel|courier booking)\b/i.test(opts.title) ? "/track" : undefined;
  const actionUrl = opts.actionRoute || trackingFallback;
  return renderEmailHtml({
    title: heading.title,
    brand: opts.brand,
    body: reference + messageParagraphs(opts.body),
    actionUrl,
    actionLabel: actionUrl ? labels[actionUrl.split("?")[0]] ?? "View details" : undefined,
    preheader: opts.body.slice(0, 130),
  });
}

export function renderEmailText(title: string, body: string, actionUrl?: string, brand?: CompanyBrandSnapshot | null): string {
  const name = brand?.tradingName || brand?.legalName || "KT Couriers";
  const location = brand?.physicalAddress?.city
    ? `${brand.physicalAddress.city}, ${brand.physicalAddress.country || "South Africa"}`
    : "South Africa";
  const lines = [
    name, "", title, "",
    body.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim(), "",
  ];
  if (actionUrl) lines.push(trustedEmailUrl(actionUrl), "");
  lines.push("", `© ${name} · ${location}`);
  if (brand?.registrationNumber) lines.push(`Reg: ${brand.registrationNumber}`);
  if (brand?.supportEmail) lines.push(`Support: ${brand.supportEmail}`);
  return lines.join("\n");
}
