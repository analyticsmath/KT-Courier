"use client";

import { useEffect, useState } from "react";
import type { CommerceOption, CommerceOptionsQuery, CommerceResults } from "@/lib/super-admin/commerce-options";

type Props = {
  kind: CommerceOptionsQuery["kind"];
  name: string;
  label: string;
  storeId?: string;
  disabled: boolean;
  selectedStore?: CommerceOption;
  onStoreChange?: (store: CommerceOption | undefined) => void;
};

type ResponseState = { query: string; error?: string; result?: CommerceResults };

export function ManagedCatalogChoice({ kind, name, label, storeId, disabled, selectedStore, onStoreChange }: Props) {
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const [response, setResponse] = useState<ResponseState>();
  const query = JSON.stringify({ kind, page, search, ...(storeId && { storeId }) });
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const res = await fetch("/api/admin/super-admin/commerce?lookup=options", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: query,
          signal: controller.signal, cache: "no-store",
        });
        const data = await res.json();
        if (!res.ok || !Array.isArray(data.items)) throw new Error(data.error || "Could not load options.");
        if (!controller.signal.aborted) setResponse({ query, result: data });
      } catch (error) {
        if (!controller.signal.aborted) setResponse({ query, error: error instanceof Error ? error.message : "Could not load options." });
      }
    }
    void load();
    return () => controller.abort();
  }, [query, attempt]);

  const current = response?.query === query ? response : undefined;
  const rows = current?.result?.items ?? [];
  const choices = selectedStore && !rows.some(row => row.value === selectedStore.value) ? [selectedStore, ...rows] : rows;
  function find() {
    setPage(1);
    setSearch(draft.trim());
    setResponse(undefined);
    setAttempt(n => n + 1);
  }

  return <div className="grid gap-2 text-sm font-medium">
    <div className="flex gap-2">
      <input type="search" aria-label={"Search " + label} placeholder={"Search " + label.toLowerCase()}
        className="min-w-0 flex-1 rounded-lg border p-2" maxLength={100} value={draft} disabled={disabled}
        onChange={event => setDraft(event.target.value)}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); find(); } }} />
      <button type="button" className="underline" disabled={disabled} onClick={find}>Search</button>
    </div>
    <label className="grid gap-1">{label}
      <select key={onStoreChange ? "store" : query + ":" + attempt} name={name} required disabled={disabled}
        className="min-h-12 w-full rounded-lg border bg-white px-3"
        {...(onStoreChange ? {
          value: selectedStore?.value ?? "",
          onChange: (event: React.ChangeEvent<HTMLSelectElement>) => onStoreChange(choices.find(item => item.value === event.target.value)),
        } : { defaultValue: "" })}>
        <option value="">Select {label.toLowerCase()}</option>
        {choices.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
      </select>
    </label>
    {current?.error ? <p role="alert">{current.error} <button type="button" disabled={disabled} className="underline" onClick={find}>Retry</button></p> :
      <div className="flex items-center gap-3 text-xs">
        {page > 1 && <button type="button" className="underline" disabled={disabled} onClick={() => setPage(page - 1)}>Previous</button>}
        <span role="status">{!current ? "Loading…" : !rows.length ? "No matches" : "Page " + page}</span>
        {current?.result?.hasNext && <button type="button" className="underline" disabled={disabled} onClick={() => setPage(page + 1)}>Next</button>}
      </div>}
  </div>;
}
