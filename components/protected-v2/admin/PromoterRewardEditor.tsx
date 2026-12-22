"use client";

import type { SupplementalRewardConfiguration, SupplementalRewardRule } from "@/lib/promoters/supplemental-reward-policy";

type DraftRule = { code: string; requiredRankCode: string; amountType: "FIXED" | "PERCENTAGE"; amount: string; depth: number; trigger: "QUALIFIED_TRANSACTION" | "MONTHLY_QUALIFICATION" | "DELIVERY_COMMISSION" | "CUSTOMER_SPENDING_COMMISSION"; activityWindowDays: string; teamScope: "ACQUISITION" | "RECURRING" | "BOTH"; fundingScope: "DIRECT" | "DIRECT_AND_TEAM"; maximumTeamDepth: number };
export type RewardDraft = { teams: DraftRule[]; bonuses: DraftRule[] };
const blank = (): DraftRule => ({ code: "", requiredRankCode: "", amountType: "FIXED", amount: "", depth: 1, trigger: "QUALIFIED_TRANSACTION", activityWindowDays: "", teamScope: "ACQUISITION", fundingScope: "DIRECT", maximumTeamDepth: 1 });
const control = "w-full rounded border border-slate-300 bg-white px-2 py-2 text-slate-900";
const button = "rounded border border-slate-300 px-3 py-2 text-sm disabled:opacity-50";

export function rewardDraft(initial?: Record<string, unknown>): RewardDraft {
  const read = (value: unknown) => value && typeof value === "object" && Array.isArray((value as { rewards?: unknown }).rewards) ? (value as { rewards: SupplementalRewardRule[] }).rewards : [];
  const convert = (rule: SupplementalRewardRule): DraftRule => ({ ...blank(), ...rule, amount: String(rule.amount), activityWindowDays: "activityWindowDays" in rule && rule.activityWindowDays !== undefined ? String(rule.activityWindowDays) : "", teamScope: "activityScope" in rule ? rule.activityScope ?? "ACQUISITION" : "ACQUISITION", fundingScope: "fundingScope" in rule ? rule.fundingScope ?? "DIRECT" : "DIRECT", maximumTeamDepth: "maximumTeamDepth" in rule ? rule.maximumTeamDepth ?? 1 : 1 });
  return { teams: read(initial?.teamRules).map(convert), bonuses: read(initial?.bonusRules).map(convert) };
}
export function rewardPayload(draft: RewardDraft): SupplementalRewardConfiguration {
  const common = (row: DraftRule) => ({ code: row.code.trim().toUpperCase(), requiredRankCode: row.requiredRankCode, amountType: row.amountType, amount: Number(row.amount) });
  return { teamRules: { rewards: draft.teams.map(row => ({ ...common(row), depth: row.depth, ...(row.teamScope === "ACQUISITION" ? {} : { activityScope: row.teamScope, activityWindowDays: Number(row.activityWindowDays) }) })) }, bonusRules: { rewards: draft.bonuses.map(row => row.trigger === "DELIVERY_COMMISSION" || row.trigger === "CUSTOMER_SPENDING_COMMISSION" ? ({ ...common(row), trigger: row.trigger, activityWindowDays: Number(row.activityWindowDays) }) : ({ ...common(row), trigger: row.trigger, ...(row.trigger === "MONTHLY_QUALIFICATION" && row.fundingScope === "DIRECT_AND_TEAM" ? { fundingScope: row.fundingScope, maximumTeamDepth: row.maximumTeamDepth } : {}) })) } };
}
export function PromoterRewardEditor({ value, onChange, ranks, target, busy }: { value: RewardDraft; onChange: (draft: RewardDraft) => void; ranks: readonly { code: string; displayName: string }[]; target: string; busy: boolean }) {
  return <fieldset className="sm:col-span-2 space-y-4 rounded border p-4" disabled={busy}>
    <legend className="px-1 font-semibold">KT50 team commissions and bonuses</legend>
    <p className="text-sm">Optional; no amounts are set by default. Rewards require a qualified promoter, a completed monthly rank assessment, and unused settled platform commission. Percentages are based on the platform commission, not the full sale or vendor and driver earnings.</p>
    {(["teams", "bonuses"] as const).map(section => <div key={section} className="space-y-3">
      <h3 className="font-medium">{section === "teams" ? "Team-level commissions" : "Commissions on subsequent sales and bonuses"}</h3>
      {value[section].map((rule, index) => {
        const change = (patch: Partial<DraftRule>) => onChange({ ...value, [section]: value[section].map((row, i) => i === index ? { ...row, ...patch } : row) });
        return <div key={index} className="grid gap-3 rounded border p-3 sm:grid-cols-2 lg:grid-cols-3">
          <label>Rule code<input className={control} value={rule.code} required pattern="[A-Za-z][A-Za-z0-9_]{1,63}" onChange={e => change({ code: e.target.value })}/></label>
          <label>Minimum rank<select required className={control} value={rule.requiredRankCode} onChange={e => change({ requiredRankCode: e.target.value })}><option value="">Select rank</option>{ranks.filter(rank => rank.code).map(rank => <option key={rank.code} value={rank.code.toUpperCase()}>{rank.displayName || rank.code}</option>)}</select></label>
          {section === "teams" ? <label>Ancestor level<input type="number" required min={1} max={12} step={1} className={control} value={rule.depth} onChange={e => change({ depth: Number(e.target.value) })}/></label> : <label>Bonus trigger<select className={control} value={rule.trigger} onChange={e => change({ trigger: e.target.value as DraftRule["trigger"], ...(e.target.value === "MONTHLY_QUALIFICATION" ? { amountType: "FIXED" } : {}) })}><option value="QUALIFIED_TRANSACTION">Each qualified sale</option><option value="MONTHLY_QUALIFICATION">Once per qualifying month</option>{(target === "DRIVER" || rule.trigger === "DELIVERY_COMMISSION") && <option value="DELIVERY_COMMISSION">Subsequent settled driver delivery</option>}{(["CUSTOMER", "BUSINESS_CUSTOMER"].includes(target) || rule.trigger === "CUSTOMER_SPENDING_COMMISSION") && <option value="CUSTOMER_SPENDING_COMMISSION">Subsequent settled customer purchase</option>}</select></label>}
          {section === "teams" && <label>Eligible team sales<select className={control} value={rule.teamScope} onChange={e => change({ teamScope: e.target.value as DraftRule["teamScope"] })}><option value="ACQUISITION">First qualifying sale only</option><option value="RECURRING">Subsequent settled sales only</option><option value="BOTH">First and subsequent settled sales</option></select></label>}
          {section === "bonuses" && rule.trigger === "MONTHLY_QUALIFICATION" && <label>Eligible funding sales<select className={control} value={rule.fundingScope} onChange={e => change({ fundingScope: e.target.value as DraftRule["fundingScope"] })}><option value="DIRECT">Own acquisitions</option><option value="DIRECT_AND_TEAM">Own and historical team acquisitions</option></select></label>}
          {section === "bonuses" && rule.trigger === "MONTHLY_QUALIFICATION" && rule.fundingScope === "DIRECT_AND_TEAM" && <label>Maximum team depth<input type="number" required min={1} max={12} step={1} className={control} value={rule.maximumTeamDepth} onChange={e => change({ maximumTeamDepth: Number(e.target.value) })}/></label>}
          {((section === "teams" && rule.teamScope !== "ACQUISITION") || (section === "bonuses" && (rule.trigger === "DELIVERY_COMMISSION" || rule.trigger === "CUSTOMER_SPENDING_COMMISSION"))) && <label>Reward window after acquisition (days)<input type="number" min={1} max={3650} step={1} required className={control} value={rule.activityWindowDays} onChange={e => change({ activityWindowDays: e.target.value })}/></label>}
          <label>Amount type<select className={control} value={rule.amountType} onChange={e => change({ amountType: e.target.value as DraftRule["amountType"] })}><option value="FIXED">Fixed rand amount</option>{(section === "teams" || rule.trigger !== "MONTHLY_QUALIFICATION") && <option value="PERCENTAGE">% of platform commission</option>}</select></label>
          <label>Amount ({rule.amountType === "FIXED" ? "R" : "%"})<input type="number" className={control} required min="0.01" max={rule.amountType === "FIXED" ? "1000000" : "100"} step="0.01" value={rule.amount} onChange={e => change({ amount: e.target.value })}/></label>
          <button type="button" className={button + " self-end"} onClick={() => onChange({ ...value, [section]: value[section].filter((_, i) => i !== index) })}>Remove rule</button>
        </div>;
      })}
      <button type="button" className={button} disabled={value[section].length >= (section === "teams" ? 60 : 20)} onClick={() => onChange({ ...value, [section]: [...value[section], { ...blank(), depth: Math.min(12, value[section].length + 1) }] })}>Add {section === "teams" ? "team level" : "bonus"}</button>
    </div>)}
    <p className="text-xs text-slate-600">Monthly bonuses are fixed, once per promoter, programme, rule and month. An award is funded only from eligible first-acquisition sales during the assessed month (own sales, or own and historically attributable team sales, as configured), up to the full approved amount. At each team level and for each repeat commission type, the highest eligible rank rate applies, not all tiers. Repeat commissions apply after the first acquisition is confirmed. The draft must be independently approved before it can earn rewards.</p>
  </fieldset>;
}

export function PromoterRewardReview({ version }: { version: Record<string, unknown> }) {
  const draft = rewardDraft(version);
  return <div className="mt-4"><h3 className="font-medium">Team and bonus reward rules</h3>
    {!draft.teams.length && !draft.bonuses.length ? <p className="text-sm">No supplemental rewards configured.</p> : <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">{([...draft.teams.map(rule => ({ rule, kind: "Team level " + rule.depth + " · " + (rule.teamScope === "ACQUISITION" ? "first sale only" : (rule.teamScope === "BOTH" ? "first and repeat sales" : "repeat sales only") + " · " + rule.activityWindowDays + " days for repeat sales") })), ...draft.bonuses.map(rule => ({ rule, kind: rule.trigger === "MONTHLY_QUALIFICATION" ? "Monthly bonus · " + (rule.fundingScope === "DIRECT_AND_TEAM" ? "own and team acquisitions up to level " + rule.maximumTeamDepth : "own acquisitions") : rule.trigger === "DELIVERY_COMMISSION" ? "Repeat delivery commission · " + rule.activityWindowDays + " days" : rule.trigger === "CUSTOMER_SPENDING_COMMISSION" ? "Repeat customer spending commission · " + rule.activityWindowDays + " days" : "Sale bonus" }))]).map(({ rule, kind }, i) => <li key={i}>{rule.code} · {kind} · rank {rule.requiredRankCode} or higher · {rule.amountType === "FIXED" ? "R" + rule.amount : rule.amount + "% of platform commission"}</li>)}</ul>}
  </div>;
}
