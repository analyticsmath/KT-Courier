import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const requiredChecks = JSON.parse(
  readFileSync(new URL('../docs/production-closure/phase2-required-checks.json', import.meta.url), 'utf8'),
);

export const REQUIRED_COMPONENT_GROUPS = Object.freeze([...requiredChecks.workflows.certification.componentGroups]);

/**
 * Evaluates automated Phase 2 component group statuses without optimistic defaults.
 * Missing, skipped, cancelled, or failed groups produce a fail-closed BLOCKED record.
 */
export function evaluatePhase2AutomatedStatus({ expectedSha, observedSha, jobResults }) {
  const validSha = /^[a-f0-9]{40}$/.test(expectedSha ?? '') && observedSha === expectedSha;
  const resultsMap =
    jobResults && typeof jobResults === 'object' && !Array.isArray(jobResults) ? jobResults : null;
  const unexpectedGroups = resultsMap
    ? Object.keys(resultsMap).filter((name) => !REQUIRED_COMPONENT_GROUPS.includes(name))
    : [];
  const componentGroups = {};
  const blockingGroups = [];

  for (const name of REQUIRED_COMPONENT_GROUPS) {
    const raw = resultsMap ? resultsMap[name] : undefined;
    const normalized = typeof raw === 'string' && raw.trim() ? raw.trim() : 'not_run';
    componentGroups[name] = normalized;
    if (normalized !== 'success') {
      blockingGroups.push({ group: name, conclusion: normalized });
    }
  }

  const passed = validSha && resultsMap !== null && unexpectedGroups.length === 0 && blockingGroups.length === 0;
  let overallStatus = 'PASS';
  if (!validSha) {
    overallStatus = 'SHA_MISMATCH';
  } else if (unexpectedGroups.length > 0) {
    overallStatus = 'UNEXPECTED_GROUPS';
  } else if (blockingGroups.some((item) => item.conclusion === 'failure')) {
    overallStatus = 'FAIL';
  } else if (blockingGroups.some((item) => item.conclusion === 'cancelled')) {
    overallStatus = 'CANCELLED';
  } else if (blockingGroups.some((item) => item.conclusion === 'skipped')) {
    overallStatus = 'SKIPPED';
  } else if (blockingGroups.length > 0) {
    overallStatus = 'NOT_RUN';
  }

  return {
    automatedEngineering: passed ? 'PASS' : 'FAIL',
    overallStatus,
    engineeringCertification: passed ? 'ENGINEERING_CERTIFIED' : 'BLOCKED',
    releaseAuthorization: 'RELEASE_NOT_AUTHORIZED',
    evidenceTier: 'T1_T2_T3_T4_COMPONENTS',
    commitSha: expectedSha ?? null,
    observedSha: observedSha ?? null,
    componentGroups,
    blockingGroups,
    unexpectedGroups,
    manualPhase2Signoff: 'NOT_EVALUATED',
    humanAccessibility: 'NOT_EVALUATED',
    providerAcceptance: 'NOT_EVALUATED',
    launchAuthorization: 'NOT_EVALUATED',
  };
}

/**
 * Reports automated Phase 2 verification only. This does NOT turn the launch
 * register green or represent screen-reader, operator, bank or road signoff.
 */
export function classifyPhase2AutomatedEvidence({ expectedSha, observedSha, jobResults }) {
  if (!/^[a-f0-9]{40}$/.test(expectedSha ?? '') || observedSha !== expectedSha) {
    throw new Error('Refusing engineering verification without matching exact commit SHA.');
  }
  if (!jobResults || typeof jobResults !== 'object' || Array.isArray(jobResults)) throw new Error('Component group results required.');
  const unexpected = Object.keys(jobResults).filter(name => !REQUIRED_COMPONENT_GROUPS.includes(name));
  if (unexpected.length) throw new Error(`Component group unexpected: ${unexpected.join(', ')}`);
  for (const name of REQUIRED_COMPONENT_GROUPS) {
    if (jobResults[name] !== 'success') throw new Error(`Component group ${name} did not pass: ${jobResults[name] ?? 'missing'}`);
  }
  return evaluatePhase2AutomatedStatus({ expectedSha, observedSha, jobResults });
}

function reportLaunchBlockers() {
  const manifest = JSON.parse(readFileSync('docs/production-closure/engineering-gates.json', 'utf8'));
  return manifest.gates.filter(gate => gate.status !== 'IMPLEMENTED').map(gate => ({ key: gate.key, status: gate.status }));
}

export function main(env = process.env) {
  const observedSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const jobResults = {
    quality: env.KT_PHASE2_JOB_QUALITY,
    postgres: env.KT_PHASE2_JOB_POSTGRES,
    'redis-and-recovery': env.KT_PHASE2_JOB_REDIS,
    recovery: env.KT_PHASE2_JOB_RECOVERY,
    browser: env.KT_PHASE2_JOB_BROWSER,
    'qa-operational': env.KT_PHASE2_JOB_QA_OPERATIONAL,
    'browser-mobile-keyboard': env.KT_PHASE2_JOB_BROWSER_MOBILE_KEYBOARD,
  };
  const evaluated = evaluatePhase2AutomatedStatus({ expectedSha: env.KT_CERTIFICATION_HEAD_SHA, observedSha, jobResults });
  const result = {
    schemaVersion: 2,
    checkedAt: new Date().toISOString(),
    ...evaluated,
    launchRegisterDisposition: 'SEPARATE_FAIL_CLOSED_GATE',
    outstandingLaunchGates: reportLaunchBlockers(),
    notes: 'Automated software verification only: does not approve production payments, dispatch capacity, human screen-reader acceptance or commercial launch.',
  };
  mkdirSync('output/production-closure', { recursive: true });
  writeFileSync('output/production-closure/phase2-automated-engineering.json', JSON.stringify(result, null, 2));
  if (env.GITHUB_STEP_SUMMARY) {
    const blockingText = result.blockingGroups.length
      ? `\n\nBlocking groups:\n${result.blockingGroups.map((b) => `- \`${b.group}\`: \`${b.conclusion}\``).join('\n')}`
      : '';
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### Phase 2 automated engineering: ${result.automatedEngineering} (${result.overallStatus})\n\nExact commit: \`${observedSha}\`. All ${REQUIRED_COMPONENT_GROUPS.length} certification component groups evaluated (quality, 20 PostgreSQL matrix jobs, redis-and-recovery, recovery, browser, qa-operational, browser-mobile-keyboard). This is **not** Phase 3 commercial launch authorization.\n\nUnresolved independent launch gates: ${result.outstandingLaunchGates.length}.${blockingText}\n`,
    );
  }
  if (result.automatedEngineering !== 'PASS') {
    const reason = !/^[a-f0-9]{40}$/.test(env.KT_CERTIFICATION_HEAD_SHA ?? '') || observedSha !== env.KT_CERTIFICATION_HEAD_SHA
      ? 'Refusing engineering verification without matching exact commit SHA.'
      : `Component group(s) did not pass: ${result.blockingGroups.map((b) => `${b.group}=${b.conclusion}`).join(', ')}`;
    throw new Error(reason);
  }
  console.log(`PHASE2_AUTOMATED_ENGINEERING_PASS SHA=${observedSha}`);
  console.log(`LAUNCH_APPROVAL_NOT_EVALUATED: ${result.outstandingLaunchGates.length} non-implemented register gates retained.`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
