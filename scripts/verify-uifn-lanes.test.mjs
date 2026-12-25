import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { lanePolicyCheck, runExperimentalVerification } from './verify-uifn-experimental.mjs';
import { combineLaneResults } from './verify-uifn-lanes.mjs';
import { runPackageGraphVerification } from './verify-uifn-package-graph.mjs';
import { experimentalPackages } from './verify-uifn-phase-01.mjs';

const graph = JSON.parse(readFileSync('uifn/package-graph.json', 'utf8'));

test('TV-EXP-001-P preserves separate successful stable and experimental lane results', () => {
  const result = combineLaneResults({ ok: true, checks: [] }, { ok: true, checks: [] });
  assert.equal(result.ok, true);
  assert.equal(result.experimental.ok, true);
  assert.equal(result.experimental.stableBlocking, false);
});

test('TV-EXP-001-N reports an experimental failure without changing the stable result', () => {
  const forbiddenGraph = JSON.parse(JSON.stringify(graph));
  forbiddenGraph.stable.find((entry) => entry.name === '@uifn/components').fixtureDependencies = ['@uifn/sf'];
  const graphResult = runPackageGraphVerification({ graph: forbiddenGraph, inspectWorktree: false, stableOnly: true });
  const experimental = runExperimentalVerification({ fixture: 'patterns', skipCommands: true });
  const result = combineLaneResults({ ok: true, checks: [] }, experimental);
  assert.equal(graphResult.ok, false);
  assert.ok(graphResult.failures.some((failure) => failure.code === 'UIFN_PACKAGE_GRAPH_FORBIDDEN_EDGE' && failure.dependency === '@uifn/sf'));
  assert.equal(experimental.ok, false);
  assert.equal(result.ok, true);
  assert.equal(result.experimental.ok, false);
  assert.ok(result.experimental.checks.some((check) => check.command === 'experimental-fixture:patterns'));
});

test('experimental lane verification and phase-01 isolation cover every experimental graph package', () => {
  const expectedNames = graph.experimental.map((entry) => entry.name);
  const expectedDirs = graph.experimental.map((entry) => entry.path.replace(/^uifn\//, ''));
  const policy = lanePolicyCheck();
  assert.equal(policy.ok, true, policy.stderr);
  assert.deepEqual(JSON.parse(policy.stdout).lanes, expectedNames);
  assert.deepEqual(runExperimentalVerification({ skipCommands: true }).packages, expectedNames);
  assert.deepEqual(experimentalPackages, expectedDirs);
});

test('experimental lane policy rejects a gate that belongs to another package', () => {
  const lanes = JSON.parse(readFileSync('uifn/release-lanes.json', 'utf8'));
  lanes.experimental.find((entry) => entry.package === '@uifn/design').gate = 'verify:uifn-shell';
  const policy = lanePolicyCheck({ lanes });
  assert.equal(policy.ok, false);
  assert.deepEqual(JSON.parse(policy.stderr), [
    { code: 'UIFN_EXPERIMENTAL_LANE_POLICY_INVALID', package: '@uifn/design' },
  ]);
});
