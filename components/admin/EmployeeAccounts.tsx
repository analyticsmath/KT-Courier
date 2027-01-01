"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";

type Employee = { id: string; email: string; status: string };
const base = "/api/admin/employees";
const field = "mt-1 block w-full rounded border p-2";
const uncertain = "The result could not be confirmed. Refresh the directory before trying again.";

async function save(url: string, body: object, method: "POST" | "PATCH") {
  const response = await fetch(url, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json();
  if (!response.ok) {
    const details = Object.values(data.fields ?? {}).join(" ");
    throw new Error(details || data.error || uncertain);
  }
  return data;
}

function useEmployeeAction() {
  const router = useRouter();
  const active = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  function clear() { setMessage(""); setError(""); }
  async function run(action: () => Promise<string>) {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    clear();
    try {
      const result = await action();
      setMessage(result);
      if (result) router.refresh();
    } catch (failure) {
      setError(failure instanceof Error && failure.name === "Error" ? failure.message : uncertain);
    } finally {
      active.current = false;
      setBusy(false);
    }
  }
  return { busy, run, clear, feedback: <><p role="alert">{error}</p><p role="status">{message}</p></> };
}

export function EmployeeAccounts({ employees, canUpdate }: { employees: Employee[]; canUpdate: boolean }) {
  const { busy, run, clear, feedback } = useEmployeeAction();
  const [id, setId] = useState("");
  const employee = employees.find(item => item.id === id);
  const next = employee?.status === "ACTIVE" ? "SUSPENDED" : "ACTIVE";

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const email = String(values.get("email")).trim().toLowerCase();
    if (values.get("password") !== values.get("confirmPassword")) return void run(async () => { throw new Error("The passwords must match."); });
    void run(async () => {
      const result = await save(base, { email, name: values.get("name"), password: values.get("password") }, "POST");
      if (!result?.id || result.email !== email || result.role !== "ADMIN" || result.status !== "ACTIVE") throw new Error(uncertain);
      form.reset();
      return "Administrator created for " + email + ". Assign any additional review permissions below.";
    });
  }

  return <div className="space-y-4 text-sm">
    <details>
      <summary className="cursor-pointer font-semibold">Add an administrator</summary>
      <p className="my-3">This creates an active Admin with the standard role permissions. Confirm the address with the employee and share a unique password securely. No invitation email is sent.</p>
      <form className="space-y-3" aria-label="Add administrator" onSubmit={create}>
        <fieldset disabled={busy} className="grid gap-3 sm:grid-cols-2">
          <label>Full name<input className={field} name="name" required maxLength={100} pattern=".*\S.*" /></label>
          <label>Work email<input className={field} name="email" type="email" autoComplete="off" required /></label>
          <label>New password (at least 12 characters)<input className={field} name="password" type="password" minLength={12} maxLength={72} autoComplete="new-password" required /></label>
          <label>Repeat password<input className={field} name="confirmPassword" type="password" minLength={12} maxLength={72} autoComplete="new-password" required /></label>
        </fieldset>
        <Button type="submit" disabled={busy}>Create administrator</Button>
      </form>
    </details>
    {canUpdate && <details>
      <summary className="cursor-pointer font-semibold">Suspend or restore an administrator</summary>
      <label className="mt-3 block">Administrator<select className={field} value={id} disabled={busy} onChange={event => { setId(event.target.value); clear(); }}>
        <option value="">Select an account</option>
        {employees.filter(item => ["ACTIVE", "SUSPENDED"].includes(item.status)).map(item => <option key={item.id} value={item.id}>{item.email} · {item.status}</option>)}
      </select></label>
      {employee && <form key={id + next} className="mt-3 space-y-3" onSubmit={event => {
        event.preventDefault();
        void run(async () => {
          const result = await save(base + "/" + encodeURIComponent(id), { status: next }, "PATCH");
          if (result?.id !== id || result.role !== "ADMIN" || result.status !== next) throw new Error(uncertain);
          setId("");
          return employee.email + (next === "ACTIVE" ? " can sign in again." : " has been suspended.");
        });
      }}>
        <label className="block"><input type="checkbox" required disabled={busy} /> {next === "ACTIVE" ? "Restore access with existing permissions for " : "Suspend access and end active sessions for "}{employee.email}</label>
        <Button type="submit" disabled={busy} variant={next === "ACTIVE" ? "secondary" : "danger"}>{next === "ACTIVE" ? "Restore account" : "Suspend account"}</Button>
      </form>}
    </details>}
    {feedback}
  </div>;
}

type Access = {
  user: { id: string; role: string; status: string };
  overrides: { permissionKey: string; effect: "ALLOW" | "DENY" }[];
  effectivePermissionKeys: string[];
  rolePermissions: { enabledPermissionKeys: string[] };
};

function checkAccess(data: Access, id: string) {
  if (data?.user?.id !== id || data.user.role !== "ADMIN" || data.user.status !== "ACTIVE" ||
      !Array.isArray(data.overrides) || !Array.isArray(data.effectivePermissionKeys) ||
      !Array.isArray(data.rolePermissions?.enabledPermissionKeys)) throw new Error(uncertain);
  return data;
}

type Choice = { name: string; key: string; description: string };
export function EmployeePermissions({ employees, choices }: { employees: Employee[]; choices: Choice[] }) {
  const { busy, run, clear, feedback } = useEmployeeAction();
  const [id, setId] = useState("");
  const [access, setAccess] = useState<Access>();
  const [key, setKey] = useState("stores.approve");
  const [action, setAction] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const target = employees.find(employee => employee.id === id && employee.status === "ACTIVE");
  const current = access?.overrides.find(item => item.permissionKey === key);
  const enabled = access?.effectivePermissionKeys.includes(key);
  const inherited = access?.rolePermissions.enabledPermissionKeys.includes(key);
  const url = (userId: string) => base + "/" + encodeURIComponent(userId) + "/permissions";
  function reset() {
    setConfirmed(false);
    setAction("");
    setReason("");
    clear();
  }
  function selectEmployee(userId: string) {
    reset();
    setId(userId);
    setAccess(undefined);
    if (userId) void run(async () => {
      const response = await fetch(url(userId), { cache: "no-store", signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error("Could not load permissions. Select the account again.");
      setAccess(checkAccess(await response.json(), userId));
      return "";
    });
  }
  function update(event: FormEvent) {
    event.preventDefault();
    if (!target || !access || !confirmed || !reason.trim() || !action || (action === "RESET" && !current)) return;
    void run(async () => {
      const resetting = action === "RESET";
      const result = checkAccess(await save(url(id), {
        mode: resetting ? "RESET" : "MERGE",
        overrides: [{ permissionKey: key, effect: resetting ? current?.effect : action, reason: reason.trim() }],
      }, "PATCH"), id);
      const updated = result.overrides.find(item => item.permissionKey === key);
      setAccess(result);
      reset();
      if ((resetting ? !!updated : updated?.effect !== action) ||
          result.effectivePermissionKeys.includes(key) !== (resetting ? result.rolePermissions.enabledPermissionKeys.includes(key) : action === "ALLOW")) throw new Error(uncertain);
      return "Updated " + key + " for " + target.email + ".";
    });
  }

  return <form aria-label="Administrator permissions" className="space-y-3 text-sm" onSubmit={update}>
    <p>Super Admins can check and approve checkout themselves. For delegated review, each administrator needs store and order read access plus store approval. Store approval also permits changes to store account status.</p>
    <label className="block">Active administrator<select className={field} required disabled={busy} value={id} onChange={event => selectEmployee(event.target.value)}>
      <option value="">Select an administrator</option>
      {employees.filter(item => item.status === "ACTIVE").map(item => <option key={item.id} value={item.id}>{item.email}</option>)}
    </select></label>
    {access && target && <fieldset className="space-y-3" disabled={busy}>
      <p role="status">{["stores.read", "orders.read", "stores.approve"].every(permission => access.effectivePermissionKeys.includes(permission))
        ? "This administrator has the permissions for checkout review."
        : "Missing for checkout review — " + ["stores.read", "orders.read", "stores.approve"].filter(permission => !access.effectivePermissionKeys.includes(permission)).join(", ")}</p>
      <label className="block">Permission<select className={field} value={key} onChange={event => { setKey(event.target.value); reset(); }}>
        {choices.map(item => <option key={item.key} value={item.key}>{item.name} ({item.key})</option>)}
      </select></label>
      <p>{choices.find(item => item.key === key)?.description}</p>
      <p>Current access is <strong>{enabled ? "allowed" : "denied"}</strong> by {current ? "individual permission" : "role default"}.</p>
      <label className="block">Change<select className={field} required value={action} onChange={event => { reset(); setAction(event.target.value); }}>
        <option value="">Choose an action</option>
        {!enabled && <option value="ALLOW">Allow this permission</option>}
        {enabled && <option value="DENY">Deny this permission</option>}
        {current && <option value="RESET">Use role default ({inherited ? "allowed" : "denied"})</option>}
      </select></label>
      {action && <>
        <label className="block">Reason<textarea className={field} maxLength={500} required value={reason} onChange={event => { setReason(event.target.value); setConfirmed(false); }} /></label>
        <label className="block"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} /> I confirm this change to {key} for {target.email}.</label>
        <Button type="submit" disabled={!confirmed || !reason.trim() || busy}>Save permission</Button>
      </>}
    </fieldset>}
    {feedback}
  </form>;
}
