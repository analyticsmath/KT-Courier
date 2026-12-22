"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
const button = "rounded border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-800 disabled:opacity-50";
const control = "w-full rounded border border-slate-300 bg-white px-3 py-2 text-slate-900";
type Member = { publicReference: string; displayName: string | null };
type Edge = { publicReference: string; parent: Member; child: Member };

export function PromoterTeamEditor({ reference }: { reference: string }) {
  const endpoint = "/api/admin/promoter-programs/" + encodeURIComponent(reference) + "/team";
  const [edges, setEdges] = useState<Edge[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  async function read(after?: string) {
    const response = await fetch(endpoint + (after ? "?after=" + encodeURIComponent(after) : ""), { cache: "no-store" });
    const body = await response.json();
    if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "Team records are unavailable.");
    setEdges(rows => after ? [...rows, ...body.edges] : body.edges);
    setNext(body.next); setLoaded(true);
  }
  async function load(after?: string) {
    setBusy(true); setMessage("");
    try { await read(after); } catch (error) { setMessage(error instanceof Error ? error.message : "Unable to load team records."); } finally { setBusy(false); }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!window.confirm("Record this team assignment? A previous parent will be closed while its historical membership is retained.")) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setBusy(true); setMessage("");
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operationId: "team:" + crypto.randomUUID(), parentReference: String(fields.get("parentReference")).trim(), childReference: String(fields.get("childReference")).trim() }) });
      const body = await response.json();
      if (!response.ok) throw new Error(typeof body.error === "string" ? body.error : "Team assignment was rejected.");
      form.reset(); setMessage("Team assignment recorded."); await read();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Team assignment could not be completed."); } finally { setBusy(false); }
  }
  return <details className="mt-3 rounded border p-3">
    <summary className="cursor-pointer font-medium">Manage team structure</summary>
    <p className="my-2 text-sm">Use the public references from <Link className="underline" href="/admin/promoters">promoter records</Link>. Both promoters must be active and enrolled in this programme. Team assignment does not create a financial entitlement.</p>
    <form className="grid gap-3 sm:grid-cols-2" onSubmit={save}>
      <label>Parent promoter reference<input className={control} name="parentReference" required pattern="PRA-[A-Z0-9]{12,64}"/></label>
      <label>Team member reference<input className={control} name="childReference" required pattern="PRA-[A-Z0-9]{12,64}"/></label>
      <div className="sm:col-span-2"><button className={button} disabled={busy} type="submit">Record team assignment</button></div>
    </form>
    <button className={button + " mt-3"} disabled={busy} onClick={() => void load()}>Load active team relationships</button>
    {loaded && <ul className="mt-3 space-y-2 text-sm">{edges.length ? edges.map(edge => <li key={edge.publicReference}>{edge.parent.displayName ?? edge.parent.publicReference} ({edge.parent.publicReference}) → {edge.child.displayName ?? edge.child.publicReference} ({edge.child.publicReference})</li>) : <li>No active team assignments.</li>}</ul>}
    {next && <button className={button} disabled={busy} onClick={() => void load(next)}>Load more</button>}
    <p role="status" className="mt-3 text-sm">{message}</p>
  </details>;
}
