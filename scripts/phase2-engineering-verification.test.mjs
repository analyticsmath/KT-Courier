import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { classifyPhase2AutomatedEvidence, evaluatePhase2AutomatedStatus } from './phase2-engineering-verification.mjs';

const sha = 'a'.repeat(40);
const jobs = {
  quality: 'success',
  postgres: 'success',
  'redis-and-recovery': 'success',
  recovery: 'success',
  browser: 'success',
  'qa-operational': 'success',
  'browser-mobile-keyboard': 'success',
};

test('all complete exact-source component groups produce engineering-only automated acceptance', () => {
  const result = classifyPhase2AutomatedEvidence({ expectedSha: sha, observedSha: sha, jobResults: jobs });
  assert.equal(result.automatedEngineering, 'PASS');
  assert.equal(result.engineeringCertification, 'ENGINEERING_CERTIFIED');
  assert.equal(result.releaseAuthorization, 'RELEASE_NOT_AUTHORIZED');
  assert.equal(result.launchAuthorization, 'NOT_EVALUATED');
  assert.equal(result.humanAccessibility, 'NOT_EVALUATED');
  assert.equal(result.providerAcceptance, 'NOT_EVALUATED');
  assert.equal(result.manualPhase2Signoff, 'NOT_EVALUATED');
});

test('no shortcut: missing, skipped or failed groups and wrong SHA cannot pass and status evaluator does not default green', () => {
  for (const result of ['failure', 'cancelled', 'skipped', 'neutral', 'in_progress']) {
    const bad = { ...jobs, browser: result };
    assert.throws(() => classifyPhase2AutomatedEvidence({ expectedSha: sha, observedSha: sha, jobResults: bad }), /group.*browser/i);
    const nonOptimistic = evaluatePhase2AutomatedStatus({ expectedSha: sha, observedSha: sha, jobResults: bad });
    assert.equal(nonOptimistic.automatedEngineering, 'FAIL');
    assert.equal(nonOptimistic.engineeringCertification, 'BLOCKED');
    assert.equal(nonOptimistic.blockingGroups[0].group, 'browser');
  }
  assert.throws(() => classifyPhase2AutomatedEvidence({ expectedSha: sha, observedSha: 'b'.repeat(40), jobResults: jobs }), /exact.*sha/i);
  assert.throws(() => classifyPhase2AutomatedEvidence({ expectedSha: sha, observedSha: sha, jobResults: { ...jobs, surprise: 'success' } }), /group.*unexpected/i);
  assert.throws(() => classifyPhase2AutomatedEvidence({ expectedSha: sha, observedSha: sha, jobResults: { ...jobs, postgres: undefined } }), /group.*postgres/i);
  assert.equal(evaluatePhase2AutomatedStatus({ expectedSha: sha, observedSha: sha, jobResults: { ...jobs, 'qa-operational': 'skipped' } }).overallStatus, 'SKIPPED');
});

test('workflow exposes an independent fail-closed automated phase 2 milestone without weakening launch veto', () => {
  const workflow = yaml.load(readFileSync('.github/workflows/production-certification.yml', 'utf8'));
  const job = workflow.jobs['phase2-automated'];
  assert.equal(job.if, 'always()');
  assert.deepEqual(job.needs, ['quality', 'postgres', 'redis-and-recovery', 'recovery', 'browser', 'qa-operational', 'browser-mobile-keyboard']);
  assert.equal(job.steps[0].with.ref, '${{ env.KT_CERTIFICATION_HEAD_SHA }}');
  assert.match(job.steps.find(s=>s.run?.includes('phase2-engineering-verification.mjs')).run, /phase2-engineering-verification\.mjs/);
  assert.equal(workflow.jobs['release-status'].if, 'always()');
  assert.deepEqual(workflow.jobs['release-status'].needs, ['phase2-automated']);
  assert.equal(workflow.jobs.certified, undefined);
  assert.ok(!JSON.stringify(workflow.jobs).includes('continue-on-error'));
});

test('launch veto still exits nonzero for unresolved commercial and operational gates', async () => {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, ['scripts/check-closure-engineering-gates.mjs'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /NOT_READY: \d+ unresolved of \d+ production launch gates/);
  assert.match(r.stderr, /commercial_financial_certification/);
  assert.match(r.stderr, /fresh_production_protected_row_audit/);
});
