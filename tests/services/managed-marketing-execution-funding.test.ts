import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { hasManagedMarketingExecutionFunding } from "@/lib/advertising/managed-marketing-execution-funding";
import { normalizeLedgerPosting } from "@/lib/ledger/posting-normalization";

const d = (value: string) => new Prisma.Decimal(value);
const receipt = { id: "receipt", currency: "ZAR", correlationId: "pay-ref", type: "EXTERNAL_PAYMENT_RECEIPT", totalDebits: d("115"), totalCredits: d("115"), reversalJournal: null, reversalOfJournalId: null };
const revenue = { ...receipt, id: "revenue", type: "ACCOUNT_TRANSFER", sourceReference: "MM_REVENUE:CAMPAIGN" };
const payment = { id: "payment", publicReference: "pay-ref", managedMarketingRequestId: "request", userId: "owner", subjectType: "MANAGED_MARKETING_REQUEST", purpose: "AD_PURCHASE", status: "SUCCEEDED", provider: "PAYSTACK", isQaAcceptance: false, qaAcceptanceRunId: null, succeededAt: new Date(), providerConfirmedAt: new Date(), reconciliationStatus: "CLEAR", successfulAttempt: { status: "SUCCEEDED", paymentId: "payment", provider: "PAYSTACK", amount: d("115"), currency: "ZAR" }, refunds: [], currency: "ZAR", amount: d("115"), successLedgerJournalId: "receipt" };
const valid = { request: { id: "request", publicReference: "campaign", requesterUserId: "owner", paymentReference: "pay-ref", ledgerJournalId: "revenue", currency: "ZAR", priceSnapshot: d("100"), taxSnapshot: d("0.15") }, payment, receiptLedgerJournal: receipt, revenueLedgerJournal: revenue, grossAmount: d("115"), revenueAmount: d("100"), taxAmount: d("15"), currency: "ZAR" };

async function check(evidence: unknown, locked: Array<{ id: string }> = [{id:"payment"}]) {
  const tx = { $queryRaw: vi.fn().mockResolvedValue(locked), managedMarketingBillingEvidence: { findUnique: vi.fn().mockResolvedValue(evidence) } };
  return hasManagedMarketingExecutionFunding(tx as unknown as Prisma.TransactionClient, "request");
}
describe("managed marketing execution funding fence", () => {
  it("matches the exact source stored by the ledger and rejects another campaign or a noncanonical source", async () => {
    const posted = normalizeLedgerPosting({
      idempotencyKey: "MM-REVENUE-payment", type: "ACCOUNT_TRANSFER", currency: "ZAR",
      sourceReference: "mm_revenue:campaign", correlationId: payment.publicReference,
      actor: { kind: "SYSTEM" },
      entries: [
        { accountId: "held", direction: "DEBIT", amount: "115.00", lineCode: "MM_REVENUE_HELD_DEBIT" },
        { accountId: "revenue", direction: "CREDIT", amount: "100.00", lineCode: "MM_REVENUE_CREDIT" },
        { accountId: "tax", direction: "CREDIT", amount: "15.00", lineCode: "MM_TAX_PAYABLE_CREDIT" },
      ],
    });
    expect(posted.sourceReference).toBe("MM_REVENUE:CAMPAIGN");
    const withSource = (sourceReference: string | undefined) =>
      check({ ...valid, revenueLedgerJournal: { ...revenue, sourceReference } });
    expect(await withSource(posted.sourceReference)).toBe(true);
    expect(await withSource("MM_REVENUE:OTHER")).toBe(false);
    expect(await withSource("mm_revenue:campaign")).toBe(false);
    expect(await withSource(undefined)).toBe(false);
  });

  it("requires one exact ledger-recognized payment, matching both journals and commercial snapshots", async () => {
    expect(await check(valid)).toBe(true);
    expect(await check(null)).toBe(false);
    expect(await check(valid, [])).toBe(false);
    expect(await check(valid, [{id:"other-payment"}])).toBe(false);
    expect(await check({...valid, grossAmount:d("114.99")})).toBe(false);
    expect(await check({...valid, request:{...valid.request, ledgerJournalId:"unrelated"}})).toBe(false);
  });
  it("blocks unpaid, QA, refunded, reconciliation-held and reversed receipts", async () => {
    for (const difference of [{status:"PROVIDER_PENDING"}, {isQaAcceptance:true}, {reconciliationStatus:"REQUIRED"}, {refunds:[{status:"SUCCEEDED"}]}, {refunds:[{status:"UNDER_REVIEW"}]}, {successfulAttempt:{...payment.successfulAttempt, paymentId:"other"}}]) {
      expect(await check({...valid, payment:{...payment,...difference}})).toBe(false);
    }
    expect(await check({...valid, receiptLedgerJournal:{...receipt,reversalJournal:{id:"reverse"}}})).toBe(false);
    expect(await check({...valid, revenueLedgerJournal:{...revenue,reversalJournal:{id:"reverse"}}})).toBe(false);
    expect(await check({...valid, payment:{...payment,refunds:[{status:"REJECTED"}]}})).toBe(true);
  });
});
