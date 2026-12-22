import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import type { prisma } from "@/lib/db/prisma";
import { parseReplacementMarker, replacementChangeForAttempt, replacementEmailHash, reviewSubscriptionCardReplacement, scheduleSubscriptionCardReplacement } from "@/lib/subscriptions/subscription-card-replacement.service";
const due = new Date("2099-02-01"), end = new Date("2099-03-01");
const scope = {contractReference:"contract-ref",actorUserId:"payer",subjectType:"CUSTOMER"} as const;
const invoice = {id:"inv",publicReference:"invoice",payerUserId:"payer",status:"ISSUED",total:new Prisma.Decimal("100"),currency:"ZAR",dueAt:due,payment:null};
function fixture(){
 const c={id:"contract",publicReference:"contract-ref",subjectType:"CUSTOMER",payerUserId:"payer",customerUserId:"payer",storeId:null,payerUser:{email:"payer@example.test",status:"ACTIVE"},status:"ACTIVE",contractTermType:"ROLLING_MONTH_TO_MONTH",currentPeriodEnd:due,paidThroughAt:due,cancellationScheduledAt:null,version:2,paymentAuthority:{id:"authority",version:3,provider:"PAYSTACK",mode:"PLATFORM_SCHEDULED_TOKEN",status:"ACTIVE",providerTokenReferenceEncrypted:"sealed-old",providerTokenFingerprint:"old"}};
 const cycle={id:"cycle",cycleNumber:2,periodStart:due,periodEnd:end,billingDate:due,status:"SCHEDULED",amountDue:invoice.total,invoice,renewalJob:{status:"PENDING",attemptCount:0}};
 const tx={$queryRaw:vi.fn(),subscriptionContract:{findUnique:vi.fn().mockResolvedValue(c),update:vi.fn()},subscriptionBillingCycle:{findMany:vi.fn().mockResolvedValue([cycle])},subscriptionContractChange:{findFirst:vi.fn().mockResolvedValue(null),findUnique:vi.fn(),create:vi.fn()},subscriptionOperationReceipt:{findUnique:vi.fn().mockResolvedValue(null),create:vi.fn()},subscriptionEventIntent:{create:vi.fn()}};
 return {c,cycle,tx,db:{$transaction:(f:(t:typeof tx)=>unknown)=>f(tx)} as unknown as typeof prisma};
}
describe("payer card replacement schedule and settlement boundary",()=>{
 it("schedules only a reviewed, untouched invoice and preserves the old verified credential",async()=>{
  const {tx,db}=fixture(),r=await reviewSubscriptionCardReplacement(scope,db);
  expect(r).toMatchObject({version:2,dueAt:due.toISOString(),amount:"100.00",scheduled:false});
  const input={operationId:"card-op",expectedVersion:2,fingerprint:r.fingerprint,acknowledged:true} as const;
  await expect(scheduleSubscriptionCardReplacement(scope,input,db,async()=>false)).rejects.toMatchObject({code:"CONSOLIDATED_VALIDATION_NOT_APPROVED"});
  expect(await scheduleSubscriptionCardReplacement(scope,input,db,async()=>true)).toMatchObject({outcome:"SCHEDULED"});
  const data=tx.subscriptionContractChange.create.mock.calls[0][0].data;
  expect(data).toMatchObject({changeType:"PAYMENT_AUTHORITY_CHANGE",status:"SCHEDULED",effectiveAt:due,commercialFingerprint:r.fingerprint});
  const receipt=tx.subscriptionOperationReceipt.create.mock.calls[0][0].data;
  tx.subscriptionOperationReceipt.findUnique.mockResolvedValue(receipt);
  expect(await scheduleSubscriptionCardReplacement(scope,input,db,async()=>false)).toMatchObject({outcome:"REPLAY"});
  expect(tx.subscriptionContractChange.create).toHaveBeenCalledOnce();
 });
 it("cannot schedule for a foreign payer or a pending automatic debit",async()=>{
  const {tx,db,cycle}=fixture();
  await expect(reviewSubscriptionCardReplacement({...scope,actorUserId:"foreign"},db)).rejects.toMatchObject({code:"SUBSCRIPTION_ACCESS_DENIED"});
  const r=await reviewSubscriptionCardReplacement(scope,db);
  tx.subscriptionBillingCycle.findMany.mockResolvedValue([{...cycle,invoice:{...invoice,payment:{id:"pay"}}}]);
  await expect(scheduleSubscriptionCardReplacement(scope,{operationId:"op",expectedVersion:2,fingerprint:r.fingerprint,acknowledged:true},db,async()=>true)).rejects.toMatchObject({code:"SUBSCRIPTION_CONTRACT_CONFLICT"});
  expect(tx.subscriptionContractChange.create).not.toHaveBeenCalled();
 });
 it("validates invoice, contract, authority version and exact reviewed fingerprint before accepting a replacement marker",async()=>{
  const {tx,db}=fixture(),r=await reviewSubscriptionCardReplacement(scope,db);
  const marker=parseReplacementMarker({type:"SUBSCRIPTION_CARD_REPLACEMENT",changeId:"change",contractId:"contract",invoiceId:"inv",authorityId:"authority",authorityVersion:3,emailHash:replacementEmailHash("payer@example.test")})!;
  expect(marker).toBeTruthy();
  expect(parseReplacementMarker({...marker,emailHash:"not-a-hash"})).toBeNull();
  tx.subscriptionContractChange.findUnique.mockResolvedValue({id:"change",contractId:"contract",changeType:"PAYMENT_AUTHORITY_CHANGE",status:"SCHEDULED",effectiveAt:due,customerAcknowledgedAt:new Date(),commercialFingerprint:r.fingerprint});
  const input={contractId:"contract",invoiceId:"inv",authorityId:"authority",authorityVersion:3,cycleNumber:2,periodStart:due,payerUserId:"payer",total:invoice.total,currency:"ZAR",dueAt:due};
  expect(await replacementChangeForAttempt(tx as unknown as Prisma.TransactionClient,marker,input)).toMatchObject({id:"change"});
  expect(await replacementChangeForAttempt(tx as unknown as Prisma.TransactionClient,marker,{...input,authorityVersion:4})).toBeNull();
  expect(await replacementChangeForAttempt(tx as unknown as Prisma.TransactionClient,marker,{...input,total:new Prisma.Decimal("90")})).toBeNull();
 });
});
