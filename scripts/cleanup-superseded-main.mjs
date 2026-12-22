import { pathToFileURL } from "node:url";

const WORKFLOWS = ["ci.yml", "production-certification.yml"];
const ACTIVE = ["queued", "in_progress", "waiting", "pending", "requested"];
const SHA = /^[a-f0-9]{40}$/i;
const REPOSITORY = "analyticsmath/KT-Courier";
const API = "https://api.github.com";

/** No cancellation based on a different SHA alone: prove ancestry and recheck
 * the live main ref. Do not touch release tags, PRs, manual attempts, other
 * workflows, completed history or any run of the exact current SHA. */
export async function cleanupSupersededMain({ env = process.env, fetchImpl = fetch, log = console.log } = {}) {
  const repo = env.GITHUB_REPOSITORY;
  const head = env.GITHUB_SHA;
  const token = env.KT_ACTIONS_CLEANUP_TOKEN;
  if (repo?.toLowerCase() !== REPOSITORY.toLowerCase() || env.GITHUB_REF !== "refs/heads/main" || !SHA.test(head ?? "") ||
    !["push", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME) || !token) {
    throw new Error("Cleanup requires the authorized main workflow identity.");
  }
  const root = `${API}/repos/${REPOSITORY}`;
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" };
  async function request(path, method = "GET") {
    const response = await fetchImpl(`${root}${path}`, { method, headers, redirect: "error", signal: AbortSignal.timeout(20_000) });
    if (method === "POST" && response.status === 409) return null; // Already finished.
    if (!response.ok) throw new Error(`GitHub cleanup ${method} failed: ${response.status}`);
    return method === "GET" ? response.json() : true;
  }
  async function isCurrent() {
    const result = await request("/git/ref/heads/main");
    return result?.object?.sha === head;
  }
  if (!await isCurrent()) return { cancelled: 0, superseded: true };
  const runs = new Map();
  for (const workflow of WORKFLOWS) {
    for (const status of ACTIVE) {
      for (let page = 1; page <= 10; page++) {
        const query = new URLSearchParams({ branch: "main", event: "push", status, per_page: "100", page: String(page) });
        const result = await request(`/actions/workflows/${workflow}/runs?${query}`);
        if (!Array.isArray(result?.workflow_runs)) throw new Error("Invalid workflow inventory response.");
        for (const run of result.workflow_runs) {
          if (Number.isSafeInteger(run.id) && run.id > 0 && run.event === "push" && run.head_branch === "main" &&
            run.run_attempt === 1 && ACTIVE.includes(run.status) && SHA.test(run.head_sha ?? "") && run.head_sha !== head &&
            run.path === `.github/workflows/${workflow}`) runs.set(run.id, run);
        }
        if (result.workflow_runs.length < 100) break;
        if (page === 10) throw new Error("Cleanup inventory is too large; paginate further before acting.");
      }
    }
  }
  const ancestors = new Map();
  let cancelled = 0;
  for (const run of runs.values()) {
    if (!ancestors.has(run.head_sha)) {
      const comparison = await request(`/compare/${run.head_sha}...${head}`);
      ancestors.set(run.head_sha, comparison?.status === "ahead" && comparison?.merge_base_commit?.sha === run.head_sha);
    }
    if (!ancestors.get(run.head_sha)) continue;
    if (!await isCurrent()) return { cancelled, superseded: true };
    if (await request(`/actions/runs/${run.id}/cancel`, "POST")) {
      cancelled++;
      log(`Cancelled superseded automatic ${run.path} run ${run.id} (${run.head_sha.slice(0, 7)}).`);
    }
  }
  return { cancelled, superseded: false };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { console.log(JSON.stringify(await cleanupSupersededMain())); }
  catch (error) { console.error(error instanceof Error ? error.message : "Workflow cleanup failed."); process.exitCode = 1; }
}
