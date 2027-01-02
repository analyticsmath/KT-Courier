"use client";

import { planInstant, planInput } from "./commission-display";
import { useCommissionEdit } from "./CommissionPlanActions";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Label } from "@/components/ui/Label";
import type { getCommissionPlan } from "@/lib/services/commission-plan-query.service";

type Plan = NonNullable<Awaited<ReturnType<typeof getCommissionPlan>>>;
type Rule = Plan["rules"][number];
export function CommissionPlanEditor({ plan, editingOtherDraft = false, canActivate = false }: { canActivate?: boolean; plan: Plan; editingOtherDraft?: boolean }) {
  const { dirty, markDirty } = useCommissionEdit();
  const router = useRouter();
  const [rules, setRules] = useState<Rule[]>([...plan.rules]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const direct = canActivate && rules.every(rule => rule.beneficiaryType === "PLATFORM");
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const activate = direct && (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "activate";
    const form = new FormData(event.currentTarget);
    markDirty(); setBusy(true); setMessage("");
    try {
      const response = await fetch(`/api/admin/commission-plans/${plan.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(activate ? { activate: true } : {}),
          subjectType: plan.subjectType, scopeKey: plan.scopeKey,
          expectedVersion: plan.version, operationId: crypto.randomUUID(),
          basisType: form.get("basisType"), calculationVersion: form.get("calculationVersion"),
          effectiveFrom: planInstant(String(form.get("effectiveFrom")), plan.effectiveFrom),
          effectiveUntil: form.get("effectiveUntil") ? planInstant(String(form.get("effectiveUntil")), plan.effectiveUntil) : null,
          rules: rules.map((rule, index) => {
            const field = (key: string) => String(form.get(`rule-${index}-${key}`) ?? "");
            const beneficiaryType = field("beneficiaryType");
            const calculationMethod = field("calculationMethod");
            return {
              ruleCode: field("ruleCode").toUpperCase(), beneficiaryType,
              allocationType: beneficiaryType === "PLATFORM" ? "PLATFORM_COMMISSION_REVENUE" : "BENEFICIARY_COMMISSION_PAYABLE",
              calculationMethod, priority: Number(field("priority")),
              isRequired: form.get(`rule-${index}-isRequired`) === "on",
              ...(calculationMethod === "PERCENTAGE_BPS" ? { rateBasisPoints: Math.round(Number(field("ratePercent")) * 100) } : { fixedAmount: field("fixedAmount") }),
              ...(field("minimumAmount") ? { minimumAmount: field("minimumAmount") } : {}),
              ...(field("maximumAmount") ? { maximumAmount: field("maximumAmount") } : {}),
            };
          }),
        }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error ?? "Draft could not be saved.");
      if (body.plan?.id !== plan.id || (activate ? body.plan.status !== "ACTIVE" || !Number.isInteger(body.plan.version) || body.plan.version <= plan.version : body.plan.version !== plan.version + 1)) throw new Error("Save could not be confirmed. Reload the plan before continuing.");
      setMessage(activate ? "Plan activated for the selected dates." : "Draft saved. Loading the updated terms…");
      router.refresh();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Draft could not be saved."); }
    finally { setBusy(false); }
  }
  return <form onChange={markDirty} onSubmit={save} aria-label="Edit commission draft" aria-busy={busy} className="space-y-5">
    <h2 className="text-lg font-semibold">Edit draft rules</h2>
    <p>{direct ? "Save edits for later, or approve and activate the revised terms for new orders in the selected period." : "Save your changes before submitting the draft for review."}</p>
    <fieldset disabled={busy} className="min-w-0 space-y-5">
    <div className="grid gap-4 sm:grid-cols-2">
      <div><Label htmlFor="draft-basis">Basis</Label><select id="draft-basis" name="basisType" defaultValue={plan.basisType}><option value="ORDER_SUBTOTAL">Order subtotal</option>{plan.subjectType === "COURIER_ORDER" && <option value="ORDER_TOTAL">Order total</option>}</select></div>
      <div><Label htmlFor="draft-calculation-version">Calculation version</Label><Input id="draft-calculation-version" name="calculationVersion" defaultValue={plan.calculationVersion} required maxLength={80} /></div>
      <div><Label htmlFor="draft-effective-from">Effective from (SAST)</Label><Input id="draft-effective-from" name="effectiveFrom" type="datetime-local" defaultValue={planInput(plan.effectiveFrom)} required /></div>
      <div><Label htmlFor="draft-effective-until">Effective until (SAST, exclusive)</Label><Input id="draft-effective-until" name="effectiveUntil" type="datetime-local" defaultValue={plan.effectiveUntil ? planInput(plan.effectiveUntil) : ""} /></div>
    </div>
    {rules.map((rule, index) => {
      const id = (field: string) => `rule-${index}-${field}`;
      return <fieldset key={rule.publicReference} className="grid gap-4 rounded border p-4 sm:grid-cols-2">
        <legend>Rule {index + 1}</legend>
        <div><Label htmlFor={id("ruleCode")}>Rule code</Label><Input id={id("ruleCode")} name={id("ruleCode")} defaultValue={rule.ruleCode} required maxLength={64} /></div>
        <div><Label htmlFor={id("beneficiaryType")}>Beneficiary</Label><select id={id("beneficiaryType")} name={id("beneficiaryType")} value={rule.beneficiaryType} onChange={event => setRules(current => current.map((row, i) =>
          i === index ? { ...row, beneficiaryType: event.target.value as Rule["beneficiaryType"] } : row))}><option value="PLATFORM">Platform</option>{!editingOtherDraft && plan.subjectType === "COURIER_ORDER" && <option value="PROMOTER">Promoter</option>}</select></div>
        <div><Label htmlFor={id("calculationMethod")}>Calculation</Label><select id={id("calculationMethod")} name={id("calculationMethod")} value={rule.calculationMethod} onChange={(event) => setRules((current) => current.map((row, rowIndex) => rowIndex === index ? { ...row, calculationMethod: event.target.value as Rule["calculationMethod"] } : row))}><option value="PERCENTAGE_BPS">Percentage</option>{plan.subjectType === "COURIER_ORDER" && <option value="FIXED_AMOUNT">Fixed amount in ZAR</option>}</select></div>
        {rule.calculationMethod === "PERCENTAGE_BPS" ? <div>
          <Label htmlFor={id("ratePercent")}>Rate (%)</Label>
          <Input id={id("ratePercent")} name={id("ratePercent")} type="number"
            min={plan.subjectType === "COURIER_ORDER" ? 0 : 8} max={plan.subjectType === "COURIER_ORDER" ? 100 : 10}
            step="0.01" required defaultValue={rule.rateBasisPoints == null ? "" : rule.rateBasisPoints / 100} />
        </div> : <div><Label htmlFor={id("fixedAmount")}>Fixed amount (ZAR)</Label><Input id={id("fixedAmount")} name={id("fixedAmount")} type="number" min={0} step="0.01" required defaultValue={rule.fixedAmount ?? ""} /></div>}
        {plan.subjectType === "COURIER_ORDER" && <>
        <div><Label htmlFor={id("minimumAmount")}>Minimum (ZAR, optional)</Label><Input id={id("minimumAmount")} name={id("minimumAmount")} type="number" min={0} step="0.01" defaultValue={rule.minimumAmount ?? ""} /></div>
        <div><Label htmlFor={id("maximumAmount")}>Maximum (ZAR, optional)</Label><Input id={id("maximumAmount")} name={id("maximumAmount")} type="number" min={0} step="0.01" defaultValue={rule.maximumAmount ?? ""} /></div>
        </>}
        <div><Label htmlFor={id("priority")}>Priority</Label><Input id={id("priority")} name={id("priority")} type="number" min={0} max={10000} step={1} required defaultValue={rule.priority} /></div>
        <label className="flex min-h-11 items-center gap-2"><input name={id("isRequired")} type="checkbox" defaultChecked={rule.isRequired} />Required allocation</label>
      </fieldset>;
    })}
    <Button type="submit" variant={direct ? "secondary" : "primary"} loading={busy}>Save draft</Button>
    {direct && <Button type="submit" className="ml-2" value="activate" disabled={busy}>Save and activate</Button>}
    {dirty && <button type="button" className="ml-4 underline" onClick={() => window.location.reload()}>Discard edits and reload</button>}
    </fieldset>
    {message && <p role="status">{message}</p>}
  </form>;
}
