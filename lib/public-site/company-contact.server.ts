import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";

const mailbox = z.string().trim().max(254).email().refine(value => !/[?&#%]/.test(value));
const phone = /^\+?[0-9][0-9 ()-]{5,22}[0-9]$/;
const contactFields = {
  legalName: true, tradingName: true, registrationNumber: true, vatNumber: true,
  businessEmail: true, supportEmail: true, telephoneNumbers: true,
} satisfies Prisma.CompanyProfileVersionSelect;

type PublicFields = Prisma.CompanyProfileVersionGetPayload<{ select: typeof contactFields }>;
type CompanyReader = Pick<Prisma.TransactionClient, "companyProfileVersion">;

export function companyContactSummary(profile: PublicFields | null) {
  const numbers = Array.isArray(profile?.telephoneNumbers) ? profile.telephoneNumbers : [];
  const telephoneNumbers = [...new Set(numbers.flatMap(value => {
    if (typeof value !== "string" || !phone.test(value.trim())) return [];
    const canonical = value.replace(/[^0-9]/g, "");
    return canonical.length >= 7 && canonical.length <= 15 ? [value.trim()] : [];
  }))].slice(0, 8);
  return {
    legalName: profile?.legalName?.trim() || null,
    tradingName: profile?.tradingName?.trim() || null,
    registrationNumber: profile?.registrationNumber?.trim() || null,
    vatNumber: profile?.vatNumber?.trim() || null,
    businessEmail: mailbox.safeParse(profile?.businessEmail).data ?? "info@ktcouriers.com",
    supportEmail: mailbox.safeParse(profile?.supportEmail).data ?? "support@ktcouriers.com",
    telephoneNumbers,
  };
}

// Project public contact fields only. An availability failure must not block a
// booking or prevent delivery of a payment notice. Issued PDFs use snapshots.
export async function readCompanyContact(db: CompanyReader = prisma, now = new Date()) {
  try {
    const profile = await db.companyProfileVersion.findFirst({
      where: { status: "ACTIVE", effectiveAt: { lte: now } },
      orderBy: { versionNumber: "desc" },
      select: contactFields,
    });
    return companyContactSummary(profile);
  } catch {
    return companyContactSummary(null);
  }
}
