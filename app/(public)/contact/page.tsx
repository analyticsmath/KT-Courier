import { readCompanyContact } from "@/lib/public-site/company-contact.server";
import { ContactPage } from "@/components/public-v2/contact";
import { publicPageMetadata } from "@/lib/public-site/site-metadata";

export const metadata = publicPageMetadata({
  title: "Contact",
  description: "Contact KT Couriers about a delivery question, business account, existing order, pricing, or general support through the canonical enquiry form.",
  route: "/contact",
});

export default async function ContactRoutePage({ searchParams }: { searchParams: Promise<{ enquiry?: string }> }) {
  const [{ enquiry }, contact] = await Promise.all([searchParams, readCompanyContact()]);
  return <ContactPage contact={contact} initialSpecialist={enquiry === "specialist_delivery"} />;
}
