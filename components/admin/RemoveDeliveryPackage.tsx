"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";

type Target = {
  storeId: string;
  offerReference: string;
  offerVersion: number;
  revision: string;
  expectedActiveVersion: number;
};

export function RemoveDeliveryPackage({ sku, target }: { sku: string; target: Target }) {
  const router = useRouter();
  const pending = useRef(false);
  const [state, setState] = useState<"closed" | "confirm" | "busy" | "stale" | "deleted">("closed");
  const [error, setError] = useState("");

  async function remove(form: HTMLFormElement) {
    if (pending.current || state !== "confirm") return;
    const reason = String(new FormData(form).get("reason") ?? "").trim();
    if (reason.length < 10) {
      setError("Enter a reason of at least 10 characters.");
      return;
    }
    pending.current = true;
    setState("busy");
    setError("");
    try {
      const response = await fetch("/api/admin/catalog-packaging-declarations", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(25000),
        body: JSON.stringify({ action: "DELETE_PACKAGE", ...target, reason }),
      });
      const result = await response.json();
      if (!response.ok) {
        setError(result.error || "Could not delete this package.");
        setState(response.status === 409 ? "stale" : "confirm");
        return;
      }
      if (result.status !== "DELETED" || result.offerReference !== target.offerReference) throw Error();
      setState("deleted");
      router.refresh();
    } catch {
      setState("stale");
      setError("Deletion could not be confirmed. Refresh the store to check this package.");
    } finally {
      pending.current = false;
    }
  }
  if (state === "closed") return <Button type="button" variant="ghost" onClick={() => setState("confirm")}>
    Delete package for {sku}
  </Button>;
  if (state === "deleted") return <p role="status">Package deleted. Add replacement measurements for {sku}.</p>;
  if (state === "stale") return <div><p role="alert">{error}</p>
    <Button type="button" variant="secondary" onClick={() => window.location.reload()}>Refresh store</Button></div>;
  return <form className="space-y-3 rounded border p-3 text-sm" onSubmit={event => {
    event.preventDefault();
    void remove(event.currentTarget);
  }}>
    <p>Delete the measurements for <strong>{sku}</strong>? This hides the offer from shoppers until a replacement is approved.
      If this offer proves checkout readiness, the store will need a new checkout check. Existing orders are kept.</p>
    <label className="block">Reason for deletion
      <textarea name="reason" className="mt-1 block w-full rounded border p-2" required minLength={10} maxLength={500} disabled={state === "busy"} />
    </label>
    {error && <p role="alert">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="secondary" disabled={state === "busy"} onClick={() => { setError(""); setState("closed"); }}>Cancel</Button>
      <Button type="submit" variant="danger" disabled={state === "busy"}>{state === "busy" ? "Deleting…" : "Confirm deletion"}</Button>
    </div>
  </form>;
}
