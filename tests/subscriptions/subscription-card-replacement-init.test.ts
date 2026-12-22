import { Prisma } from "@prisma/client";
import { expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { prisma } from "@/lib/db/prisma";
const initialize = vi.hoisted(() => vi.fn());
vi.mock("@/lib/subscriptions/production-lock", () => ({ canStartSubscriptionCheckout: async () => true }));
vi.mock("@/lib/subscriptions/providers/paystack-recurring-provider", () => ({ runtimeForCharge: async () => ({ environment: "sandbox", appOrigin: "https://ktcouriers.example", secretKey: "test-only-placeholder" }) }));
vi.mock("@/lib/subscriptions/paystack-attempt-identity", () => ({ subscriptionPaystackAttemptIdentity: () => ({ merchantReference:"sub-test",providerEnvironment:"SANDBOX",providerCredentialVersion:"v1",providerProtocolVersion:"v1",configurationFingerprint:"hash" }) }));
vi.mock("@/lib/payments/providers/paystack/paystack-client", () => ({ PaystackClient: class { initializeTransaction = initialize; }, validatePaystackAuthorizationUrl: (url:string) => url }));
import { prepareSubscriptionCardReplacement } from "@/lib/subscriptions/subscription-card-replacement.service";
const scope = { contractReference:"contract-ref",actorUserId:"payer",subjectType:"CUSTOMER" } as const;
function fixture(){
 const due=new Date(Date.now()-60_000),end=new Date(Date.now()+86_400_000), amount=new Prisma.Decimal("100");
 const invoice={id:"invoice",publicReference:"invoice-ref",payerUserId:"payer",status:"ISSUED",total:amount,currency:"ZAR",dueAt:due,payment:null as unknown};
 const c={id:"contract",publicReference:"contract-ref",subjectType:"CUSTOMER",payerUserId:"payer",customerUserId:"payer",storeId:null,payerUser:{email:"payer@example.test",status:"ACTIVE"},status:"ACTIVE",contractTermType:"ROLLING_MONTH_TO_MONTH",currentPeriodEnd:due,paidThroughAt:due,cancellationScheduledAt:null,version:2,contractedPrice:amount,paymentAuthority:{id:"authority",version:3,provider:"PAYSTACK",mode:"PLATFORM_SCHEDULED_TOKEN",status:"ACTIVE",providerTokenReferenceEncrypted:"prior-sealed",providerTokenFingerprint:"prior"}};
 const cycle={id:"cycle",cycleNumber:2,periodStart:due,periodEnd:end,billingDate:due,status:"SCHEDULED",amountDue:amount,invoice,renewalJob:{status:"PENDING",attemptCount:0}};
 const change={id:"change",contractId:"contract",changeType:"PAYMENT_AUTHORITY_CHANGE",status:"SCHEDULED",customerAcknowledgedAt:new Date(),effectiveAt:due,commercialFingerprint:createHash("sha256").update(JSON.stringify(["contract","payer","invoice","100.00","ZAR",due.toISOString()])).digest("hex")};
 const tx={$queryRaw:vi.fn(),subscriptionContract:{findUnique:vi.fn().mockResolvedValue(c)},subscriptionBillingCycle:{findMany:vi.fn().mockResolvedValue([cycle]),update:vi.fn()},subscriptionContractChange:{findFirst:vi.fn().mockResolvedValue(change),findMany:vi.fn().mockResolvedValue([])},payment:{create:vi.fn().mockResolvedValue({id:"payment"})},paymentAttempt:{create:vi.fn().mockResolvedValue({id:"attempt",merchantReference:"sub-test"})},paymentStatusHistory:{createMany:vi.fn()},subscriptionRenewalJob:{upsert:vi.fn()}};
 const db={$transaction:vi.fn(async(f:(t:typeof tx)=>unknown)=>f(tx)),paymentAttempt:{updateMany:vi.fn().mockResolvedValue({count:1})}};
 return {tx,db:db as unknown as typeof prisma,invoice,cycle};
}
it("commits a fenced payment attempt before hosted Paystack initialization; reopens only its existing redirect",async()=>{
 initialize.mockResolvedValue({authorization_url:"https://checkout.paystack.com/verified-test"});
 const {tx,db,invoice,cycle}=fixture();
 expect(await prepareSubscriptionCardReplacement(scope,db)).toEqual({url:"https://checkout.paystack.com/verified-test"});
 const data=tx.paymentAttempt.create.mock.calls[0][0].data;
 expect(data.requestSnapshot).toMatchObject({type:"SUBSCRIPTION_CARD_REPLACEMENT",changeId:"change",contractId:"contract",invoiceId:"invoice",authorityVersion:3,emailHash:expect.stringMatching(/^[a-f0-9]{64}$/)});
 expect(tx.subscriptionRenewalJob.upsert.mock.invocationCallOrder[0]).toBeLessThan(initialize.mock.invocationCallOrder[0]);
 expect(initialize).toHaveBeenCalledWith(expect.objectContaining({amountCents:10000,reference:"sub-test",channels:["card"]}),expect.anything());
 invoice.payment={userId:"payer",status:"PROVIDER_PENDING",attempts:[{...data,status:"REQUIRES_ACTION",redirectUrl:"https://checkout.paystack.com/verified-test"}]};
 cycle.status="PAYMENT_PENDING";
 expect(await prepareSubscriptionCardReplacement(scope,db)).toEqual({url:"https://checkout.paystack.com/verified-test"});
 expect(initialize).toHaveBeenCalledOnce();
});
it("never initializes another provider attempt after an uncertain result or expired unpaid period",async()=>{
 initialize.mockClear().mockRejectedValue(new Error("timeout"));
 const {tx,db,invoice,cycle}=fixture();
 await expect(prepareSubscriptionCardReplacement(scope,db)).rejects.toMatchObject({code:"SUBSCRIPTION_RECONCILIATION_REQUIRED"});
 invoice.payment={userId:"payer",status:"PROVIDER_PENDING",attempts:[{...tx.paymentAttempt.create.mock.calls[0][0].data,status:"REQUESTING"}]};
 cycle.status="PAYMENT_PENDING";
 await expect(prepareSubscriptionCardReplacement(scope,db)).rejects.toMatchObject({code:"SUBSCRIPTION_RECONCILIATION_REQUIRED"});
 expect(initialize).toHaveBeenCalledOnce();
 cycle.periodEnd=new Date(Date.now()-1000);
 await expect(prepareSubscriptionCardReplacement(scope,db)).rejects.toMatchObject({code:"SUBSCRIPTION_CONTRACT_CONFLICT"});
 expect(initialize).toHaveBeenCalledOnce();
});
