"use client";

import { qualificationRuleLabels, qualificationRuleTypes, type RankConfiguration } from "@/lib/promoters/rank-configuration";
import { useState } from "react";

const control = "w-full rounded border border-slate-300 bg-white px-3 py-2 text-slate-900";
const button = "rounded border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 disabled:opacity-50";
type Rule = RankConfiguration["qualificationRules"][number];
type Rank = RankConfiguration["rankDefinitions"][number];
type Editable<T> = T & { editorKey: string };
export type RankEditorValue = { ranks: Editable<Rank>[]; rules: Editable<Rule>[] };

export function useRankEditor(initial?: Record<string, unknown>) {
  return useState<RankEditorValue>(() => ({
    ranks: (Array.isArray(initial?.rankDefinitions) ? initial.rankDefinitions as Rank[] : []).map((rank, index) => ({ ...rank, editorKey: "rank-" + index })),
    rules: (Array.isArray(initial?.qualificationRules) ? initial.qualificationRules as Rule[] : []).map((rule, index) => ({ ...rule, editorKey: "rule-" + index })),
  }));
}

export function rankEditorPayload(value: RankEditorValue): RankConfiguration {
  return {
    rankDefinitions: value.ranks.map(({ code, displayName, rankOrder, qualificationRuleCodes, benefitConfiguration }) => ({ code, displayName, rankOrder, qualificationRuleCodes, benefitConfiguration })),
    qualificationRules: value.rules.map(({ code, type, configuration, required }) => ({ code, type, configuration, required })),
  };
}

export function PromoterRankEditor({ value, onChange, busy }: { value: RankEditorValue; onChange: (value: RankEditorValue) => void; busy: boolean }) {
  const { ranks, rules } = value;
  function changeRule(index: number, updated: Rule) {
    const oldCode = rules[index].code;
    onChange({ rules: rules.map((rule, i) => i === index ? { ...rule, ...updated } : rule), ranks: ranks.map(rank => ({ ...rank, qualificationRuleCodes: rank.qualificationRuleCodes.map(code => code === oldCode ? updated.code : code) })) });
  }
  function changeRank(index: number, updated: Rank) {
    onChange({ rules, ranks: ranks.map((rank, i) => i === index ? { ...rank, ...updated } : rank) });
  }
  return <fieldset className="sm:col-span-2 grid gap-4 rounded border p-4" disabled={busy}>
    <legend className="px-2 font-semibold">Monthly qualification and ranks</legend>
    <p className="text-sm">Set the approved targets. A rank requires every rule assigned to it; mandatory rules also determine overall monthly qualification. Thresholds do not change the independently approved commission plan.</p>
    <h3 className="font-medium">Qualification rules</h3>
    {rules.map((rule, index) => <div key={rule.editorKey} className="grid gap-3 rounded border p-3 sm:grid-cols-2">
      <label>Rule code<input className={control} required pattern="[A-Z][A-Z0-9_]{1,63}" value={rule.code} onChange={e => changeRule(index, { ...rule, code: e.target.value.toUpperCase() })}/></label>
      <label>Measure<select className={control} value={rule.type} onChange={e => changeRule(index, { ...rule, type: e.target.value as Rule["type"], configuration: { minimum: rule.configuration.minimum } })}>{qualificationRuleTypes.map(type => <option key={type} value={type}>{qualificationRuleLabels[type]}</option>)}</select></label>
      <label>Minimum<input className={control} required type="number" min="0" max="1000000000" step={rule.type === "QUALIFYING_REVENUE_AMOUNT" ? "0.01" : "1"} value={Number.isNaN(rule.configuration?.minimum) || rule.configuration?.minimum == null ? "" : rule.configuration.minimum} onChange={e => changeRule(index, { ...rule, configuration: { ...rule.configuration, minimum: e.target.value === "" ? NaN : Number(e.target.value) } })}/></label>
      {rule.type === "TEAM_QUALIFIED_COUNT" && <>
        <label>Named descendant rank (optional)<select className={control} value={rule.configuration.requiredDescendantRankCode ?? ""} onChange={e => changeRule(index, { ...rule, configuration: e.target.value ? { ...rule.configuration, requiredDescendantRankCode: e.target.value, maxTeamDepth: rule.configuration.maxTeamDepth ?? 1 } : { minimum: rule.configuration.minimum } })}><option value="">Count qualified transactions instead</option>{ranks.filter(rank => rank.code).map(rank => <option key={rank.editorKey} value={rank.code}>{rank.displayName || rank.code}</option>)}</select></label>
        {rule.configuration.requiredDescendantRankCode && <label>Maximum descendant depth<input className={control} type="number" required min="1" max="12" value={rule.configuration.maxTeamDepth ?? 1} onChange={e => changeRule(index, { ...rule, configuration: { ...rule.configuration, maxTeamDepth: Number(e.target.value) } })}/><span className="block text-xs">Uses qualified promoters at this exact rank in the previous completed month, as evidenced at the evaluation cutoff.</span></label>}
      </>}
      <label className="flex items-center gap-2"><input type="checkbox" checked={rule.required !== false} onChange={e => changeRule(index, { ...rule, required: e.target.checked })}/> Required for overall qualification</label>
      <div><button className={button} type="button" onClick={() => onChange({ rules: rules.filter((_, i) => i !== index), ranks: ranks.map(rank => ({ ...rank, qualificationRuleCodes: rank.qualificationRuleCodes.filter(code => code !== rule.code) })) })}>Remove rule</button></div>
    </div>)}
    <div><button className={button} type="button" disabled={rules.length >= 100} onClick={() => onChange({ ranks, rules: [...rules, { editorKey: crypto.randomUUID(), code: "", type: "DIRECT_REFERRAL_COUNT", configuration: { minimum: NaN }, required: true }] })}>Add qualification rule</button></div>
    <h3 className="font-medium">Rank definitions</h3>
    {ranks.map((rank, index) => <div key={rank.editorKey} className="grid gap-3 rounded border p-3 sm:grid-cols-2">
      <label>Rank code<input className={control} required pattern="[A-Z][A-Z0-9_]{1,63}" value={rank.code} onChange={e => changeRank(index, { ...rank, code: e.target.value.toUpperCase() })}/></label>
      <label>Rank name<input className={control} required minLength={2} maxLength={120} value={rank.displayName} onChange={e => changeRank(index, { ...rank, displayName: e.target.value })}/></label>
      <label>Rank order (lowest first)<input className={control} required type="number" min="0" max="999" step="1" value={rank.rankOrder} onChange={e => changeRank(index, { ...rank, rankOrder: Number(e.target.value) })}/></label>
      <fieldset><legend>Required rules</legend>{rules.filter(rule => rule.code).map(rule => <label className="flex gap-2 items-center" key={rule.editorKey}><input type="checkbox" checked={rank.qualificationRuleCodes.includes(rule.code)} onChange={e => changeRank(index, { ...rank, qualificationRuleCodes: e.target.checked ? [...rank.qualificationRuleCodes, rule.code] : rank.qualificationRuleCodes.filter(code => code !== rule.code) })}/>{rule.code} · {qualificationRuleLabels[rule.type]}</label>)}</fieldset>
      <div><button className={button} type="button" onClick={() => onChange({ rules, ranks: ranks.filter((_, i) => i !== index) })}>Remove rank</button></div>
    </div>)}
    <div><button type="button" className={button} disabled={ranks.length >= 20} onClick={() => onChange({ rules, ranks: [...ranks, { editorKey: crypto.randomUUID(), code: "", displayName: "", rankOrder: Math.max(-1, ...ranks.map(rank => rank.rankOrder)) + 1, qualificationRuleCodes: [] }] })}>Add rank</button></div>
  </fieldset>;
}

export function PromoterRankReview({ version }: { version: Record<string, unknown> }) {
  const ranks = Array.isArray(version.rankDefinitions) ? version.rankDefinitions as Rank[] : [];
  const rules = Array.isArray(version.qualificationRules) ? version.qualificationRules as Rule[] : [];
  return <div className="mt-4 grid gap-3 text-sm">
    <h3 className="font-medium">Qualification rules</h3>
    {rules.length ? <ul className="list-disc pl-5">{rules.map(rule => <li key={rule.code}>{rule.code}: {rule.configuration.requiredDescendantRankCode ? `Qualified ${rule.configuration.requiredDescendantRankCode} descendants (depth ≤ ${rule.configuration.maxTeamDepth}, prior month)` : qualificationRuleLabels[rule.type]} ≥ {rule.configuration?.minimum ?? "not configured"}{rule.required !== false ? " (mandatory)" : ""}</li>)}</ul> : <p>No rules configured.</p>}
    <h3 className="font-medium">Ranks</h3>
    {ranks.length ? <ol className="list-decimal pl-5">{ranks.map(rank => <li key={rank.code}>{rank.displayName} ({rank.code}) — {rank.qualificationRuleCodes.join(", ") || "No rank-specific rules"}</li>)}</ol> : <p>No ranks configured.</p>}
  </div>;
}
