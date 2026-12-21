"use client";

import { useCallback, useEffect, useState } from "react";

type Referral = {
  code: string;
  createdAt: string;
  referralsPending: number;
  referralsRewarded: number;
};

export function OrdinaryReferralPanel({ storeId, rewardZar }: { storeId?: string; rewardZar: string | null }) {
  const [referral, setReferral] = useState<Referral | null>(null);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const endpoint = "/api/account/referrals";

  const loadReferral = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(endpoint + (storeId ? `?storeId=${encodeURIComponent(storeId)}` : ""), {
      cache: "no-store", signal,
    });
    if (!response.ok) throw new Error("Your referral details could not be loaded.");
    const body = await response.json() as { referral: Referral | null };
    return body.referral;
  }, [storeId]);

  const refresh = useCallback((signal?: AbortSignal) => loadReferral(signal)
    .then(value => {
      if (!signal?.aborted) { setReferral(value); setError(""); }
    })
    .catch(() => {
      if (!signal?.aborted) setError("Your referral details could not be loaded. Try again.");
    })
    .finally(() => {
      if (!signal?.aborted) setLoading(false);
    }), [loadReferral]);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  async function create() {
    setCreating(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(storeId ? { storeId } : {}),
      });
      if (!response.ok) throw new Error("Referral code creation failed.");
      setLoading(true);
      await refresh();
    } catch {
      setError("Your referral code could not be created. Try again.");
    } finally {
      setCreating(false);
    }
  }

  async function copyLink() {
    if (!referral) return;
    setNotice("");
    try {
      const url = new URL("/signup", window.location.origin);
      url.searchParams.set("ref", referral.code);
      await navigator.clipboard.writeText(url.toString());
      setNotice("Referral link copied.");
    } catch {
      setNotice("Copy the code shown below and share it with the person signing up.");
    }
  }

  const buttonClass = "inline-flex min-h-11 items-center justify-center rounded-[var(--eo-radius-control)] border border-[var(--eo-line-strong)] px-4 text-sm font-semibold disabled:opacity-50";
  return (
    <div className="space-y-4">
      <p className="text-sm leading-6">Share your referral code with a new customer. {rewardZar === null
        ? "Your reward is determined by the current approved referral policy."
        : `Earn R${rewardZar} in wallet credit after their first successful paid and completed order, subject to verification.`} Registration alone does not earn a reward. Self-referrals and duplicate rewards are not eligible.</p>
      {loading ? <p role="status">Loading your referral details…</p> : error ? (
        <div className="space-y-2"><p role="alert">{error}</p><button type="button" className={buttonClass} onClick={() => { setLoading(true); setError(""); void refresh(); }}>Retry</button></div>
      ) : referral ? (
        <>
          <div>
            <label htmlFor="ordinary-referral-code" className="block text-sm font-semibold">Your referral code</label>
            <input id="ordinary-referral-code" readOnly value={referral.code} className="mt-2 w-full rounded border border-[var(--eo-line-strong)] bg-transparent p-3 font-mono text-sm" onFocus={event => event.currentTarget.select()} />
          </div>
          <button type="button" className={buttonClass} onClick={() => void copyLink()}>Copy signup link</button>
          <dl className="grid gap-3 sm:grid-cols-2">
            <div><dt className="text-sm">Pending verification</dt><dd className="text-xl font-semibold">{referral.referralsPending}</dd></div>
            <div><dt className="text-sm">Rewarded referrals</dt><dd className="text-xl font-semibold">{referral.referralsRewarded}</dd></div>
          </dl>
        </>
      ) : (
        <button type="button" className={buttonClass} onClick={() => void create()} disabled={creating}>{creating ? "Creating…" : "Create my referral code"}</button>
      )}
      {notice && <p role="status" className="text-sm">{notice}</p>}
    </div>
  );
}
