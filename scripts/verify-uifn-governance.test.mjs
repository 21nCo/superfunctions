import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyOwnershipFixture,
  calculateDefectSla,
  evaluateDefect,
  materializeEvidenceFixture,
  readJson,
  runGovernanceVerification,
  validateBaseline,
  validateEvidence,
  validateOwnership,
  validateProgramDecisions,
} from './verify-uifn-governance.mjs';

const contracts = 'uifn/evidence/contracts';

test('PHASE_00 governance verification passes both OPS-001 vectors', () => {
  const result = runGovernanceVerification();
  assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));
  assert.equal(result.summary.failed, 0);
  assert.equal(result.checks.find((entry) => entry.id === 'TV-OPS-001-P')?.status, 'passed');
  assert.equal(result.checks.find((entry) => entry.id === 'TV-OPS-001-N')?.status, 'passed');
});

test('complete evidence passes the fail-closed evidence validator', () => {
  const evidence = readJson(`${contracts}/fixtures/evidence/complete.json`);
  assert.deepEqual(validateEvidence(evidence, { now: '2026-07-17T13:00:00Z' }), []);
});

test('evidence expiry cannot exceed its class policy window', () => {
  const evidence = structuredClone(readJson(`${contracts}/fixtures/evidence/complete.json`));
  evidence.expiresAt = '2099-01-01T00:00:00Z';
  assert.ok(validateEvidence(evidence, { now: '2026-07-17T13:00:00Z' }).some((entry) => (
    entry.code === 'UIFN_EVIDENCE_STALE' && entry.reason === 'evidence-class-expiry-policy'
  )));
});

const evidenceNow = '2026-07-17T13:00:00Z';
const evidenceClassHours = {
  governance: 2160,
  'automated-unit-contract': 720,
  'browser-compatibility': 336,
  'security-dependency-license': 168,
  'performance-leak': 336,
  'manual-assistive-technology': 2160,
  'independent-accessibility-review': 2160,
  'manual-assistive-technology-and-independent-review': 2160,
  'release-manifest': 168,
};

function evidenceOfClass(evidenceClass, hoursAfterCompletion = 1) {
  const evidence = readJson(`${contracts}/fixtures/evidence/complete.json`);
  evidence.evidenceClass = evidenceClass;
  evidence.expiresAt = new Date(Date.parse(evidence.timing.completedAt) + hoursAfterCompletion * 60 * 60 * 1000).toISOString();
  return evidence;
}

test('the expiry cases cover every evidence class the schema allows', () => {
  const schema = readJson(`${contracts}/evidence.schema.json`);
  assert.deepEqual(Object.keys(evidenceClassHours).sort(), [...schema.properties.evidenceClass.enum].sort());
});

for (const [evidenceClass, hours] of Object.entries(evidenceClassHours)) {
  test(`${evidenceClass} evidence is held to its own ${hours} hour window`, () => {
    assert.deepEqual(validateEvidence(evidenceOfClass(evidenceClass), { now: evidenceNow }), []);
    assert.deepEqual(validateEvidence(evidenceOfClass(evidenceClass, hours - 1), { now: evidenceNow }), []);
    const failures = validateEvidence(evidenceOfClass(evidenceClass, hours + 1), { now: evidenceNow });
    assert.deepEqual(failures.map(({ code, reason }) => ({ code, reason })), [
      { code: 'UIFN_EVIDENCE_STALE', reason: 'evidence-class-expiry-policy' },
    ]);
  });
}

test('an evidence class outside the schema is malformed', () => {
  for (const evidenceClass of ['browserCompatibility', 'not-a-class', 'constructor', ['governance'], null]) {
    assert.deepEqual(validateEvidence(evidenceOfClass(evidenceClass), { now: evidenceNow }), [
      { code: 'UIFN_EVIDENCE_MALFORMED', reason: 'evidence-class-unknown' },
    ]);
  }
});

test('a known evidence class without a finite policy window is malformed', () => {
  const policy = readJson(`${contracts}/defect-policy.json`);
  const expected = [{ code: 'UIFN_EVIDENCE_MALFORMED', reason: 'evidence-class-expiry-policy-missing' }];
  for (const [evidenceClass, key] of [
    ['browser-compatibility', 'browserCompatibility'],
    ['manual-assistive-technology-and-independent-review', 'manualAssistiveTechnology'],
    ['manual-assistive-technology-and-independent-review', 'independentAccessibilityReview'],
  ]) {
    for (const value of [undefined, null, '336']) {
      const broken = structuredClone(policy);
      if (value === undefined) delete broken.evidenceExpiryHours[key];
      else broken.evidenceExpiryHours[key] = value;
      assert.deepEqual(validateEvidence(evidenceOfClass(evidenceClass), { now: evidenceNow, policy: broken }), expected);
    }
  }
});

test('an object without a callable toString is rejected as a policy window', () => {
  const policy = readJson(`${contracts}/defect-policy.json`);
  policy.evidenceExpiryHours.browserCompatibility = { toString: null };
  assert.deepEqual(validateEvidence(evidenceOfClass('browser-compatibility'), { now: evidenceNow, policy }), [
    { code: 'UIFN_EVIDENCE_MALFORMED', reason: 'evidence-class-expiry-policy-missing' },
  ]);
});

test('an expiry limit outside the Date range still reports stale evidence', () => {
  const policy = readJson(`${contracts}/defect-policy.json`);
  policy.evidenceExpiryHours.browserCompatibility = -3_000_000_000;
  const evidence = evidenceOfClass('browser-compatibility');
  assert.deepEqual(validateEvidence(evidence, { now: evidenceNow, policy }), [
    { code: 'UIFN_EVIDENCE_STALE', expiresAt: evidence.expiresAt, reason: 'evidence-class-expiry-policy' },
  ]);
});

test('class diagnostics survive another malformed field without duplicating the code', () => {
  const policy = readJson(`${contracts}/defect-policy.json`);
  delete policy.evidenceExpiryHours.browserCompatibility;
  for (const [evidenceClass, reason] of [
    ['browserCompatibility', 'evidence-class-unknown'],
    ['browser-compatibility', 'evidence-class-expiry-policy-missing'],
  ]) {
    const evidence = evidenceOfClass(evidenceClass);
    evidence.schemaVersion = 99;
    evidence.signatures = [];
    assert.deepEqual(validateEvidence(evidence, { now: evidenceNow, policy }), [
      { code: 'UIFN_EVIDENCE_MALFORMED', reason },
      { code: 'UIFN_EVIDENCE_UNSIGNED' },
    ]);
  }
});

test('combined manual and independent review evidence uses the smaller window', () => {
  for (const key of ['manualAssistiveTechnology', 'independentAccessibilityReview']) {
    const policy = readJson(`${contracts}/defect-policy.json`);
    policy.evidenceExpiryHours[key] = 24;
    const validate = (hours) => validateEvidence(
      evidenceOfClass('manual-assistive-technology-and-independent-review', hours),
      { now: evidenceNow, policy },
    );
    assert.deepEqual(validate(23), []);
    assert.deepEqual(validate(25).map((entry) => entry.code), ['UIFN_EVIDENCE_STALE']);
  }
});

function evidenceCompletedAfterNow(evidenceClass, secondsAfterNow, hoursAfterCompletion = 1) {
  const evidence = readJson(`${contracts}/fixtures/evidence/complete.json`);
  const completedAt = Date.parse(evidenceNow) + secondsAfterNow * 1000;
  evidence.evidenceClass = evidenceClass;
  evidence.timing.completedAt = new Date(completedAt).toISOString();
  evidence.expiresAt = new Date(completedAt + hoursAfterCompletion * 60 * 60 * 1000).toISOString();
  return evidence;
}

test('a completion time may be at most five minutes in the future for every evidence class', () => {
  for (const evidenceClass of Object.keys(evidenceClassHours)) {
    assert.deepEqual(validateEvidence(evidenceCompletedAfterNow(evidenceClass, 300), { now: evidenceNow }), [], evidenceClass);
    assert.deepEqual(validateEvidence(evidenceCompletedAfterNow(evidenceClass, 301), { now: evidenceNow }), [
      { code: 'UIFN_EVIDENCE_MALFORMED', reason: 'evidence-completed-in-future' },
    ], evidenceClass);
  }
});

test('a class reason is kept when the completion time is also in the future', () => {
  const policy = readJson(`${contracts}/defect-policy.json`);
  delete policy.evidenceExpiryHours.browserCompatibility;
  for (const [evidenceClass, reason] of [
    ['not-a-class', 'evidence-class-unknown'],
    ['browser-compatibility', 'evidence-class-expiry-policy-missing'],
  ]) {
    assert.deepEqual(validateEvidence(evidenceCompletedAfterNow(evidenceClass, 301), { now: evidenceNow, policy }), [
      { code: 'UIFN_EVIDENCE_MALFORMED', reason },
    ]);
  }
});

test('a future completion time is reported next to other malformed fields and a stale expiry', () => {
  const malformed = evidenceCompletedAfterNow('governance', 301);
  malformed.schemaVersion = 99;
  assert.deepEqual(validateEvidence(malformed, { now: evidenceNow }), [
    { code: 'UIFN_EVIDENCE_MALFORMED', reason: 'evidence-completed-in-future' },
  ]);
  for (const hoursAfterCompletion of [-1, evidenceClassHours.governance + 1]) {
    const stale = evidenceCompletedAfterNow('governance', 301, hoursAfterCompletion);
    const failures = validateEvidence(stale, { now: evidenceNow });
    assert.deepEqual(failures.map((entry) => entry.code), ['UIFN_EVIDENCE_MALFORMED', 'UIFN_EVIDENCE_STALE']);
    assert.equal(failures[0].reason, 'evidence-completed-in-future');
  }
});

test('evidence must expire after its completion time for every evidence class', () => {
  const secondsAfterCompletion = (seconds) => seconds / 3600;
  for (const evidenceClass of Object.keys(evidenceClassHours)) {
    for (const seconds of [-1, 0]) {
      const evidence = evidenceCompletedAfterNow(evidenceClass, 300, secondsAfterCompletion(seconds));
      assert.deepEqual(validateEvidence(evidence, { now: evidenceNow }), [
        { code: 'UIFN_EVIDENCE_MALFORMED', reason: 'evidence-expires-before-completion' },
      ], `${evidenceClass} ${seconds}`);
    }
    const valid = evidenceCompletedAfterNow(evidenceClass, 300, secondsAfterCompletion(1));
    assert.deepEqual(validateEvidence(valid, { now: evidenceNow }), [], evidenceClass);
  }
});

test('evidence that has already expired stays stale when it also expires before completion', () => {
  const evidence = evidenceCompletedAfterNow('browser-compatibility', 300, -1);
  assert.deepEqual(validateEvidence(evidence, { now: evidenceNow }), [
    { code: 'UIFN_EVIDENCE_STALE', expiresAt: evidence.expiresAt },
  ]);
});

test('every required negative evidence fixture is caught by its intended error code', () => {
  for (const fixtureName of ['missing.json', 'stale.json', 'blocked.json', 'malformed.json', 'unsigned.json', 'dirty.json', 'skipped.json', 'not-applicable.json']) {
    const fixture = materializeEvidenceFixture(fixtureName);
    const codes = validateEvidence(fixture.evidence, { now: '2026-07-17T13:00:00Z' }).map((entry) => entry.code);
    assert.deepEqual(codes, fixture.expectedErrorCodes, fixtureName);
  }
});

test('removing the dismissable-layer owner fails ownership coverage', () => {
  const decisions = readJson(`${contracts}/program-decisions.json`);
  const ownership = readJson(`${contracts}/ownership.json`);
  const fixture = readJson(`${contracts}/fixtures/ownership/missing-dom-owner.json`);
  const mutated = applyOwnershipFixture(ownership, fixture);
  const failures = validateOwnership(mutated, decisions, { skipCodeowners: true });
  assert.ok(failures.some((entry) => entry.code === 'UIFN_OWNER_MISSING' && entry.surface === 'dismissable-layer'));
});

test('P1 intake produces deterministic blocking SLA and expired a11y P1 fails', () => {
  const policy = readJson(`${contracts}/defect-policy.json`);
  const intake = readJson(`${contracts}/fixtures/defects/p1-intake.json`);
  assert.deepEqual(calculateDefectSla(intake, policy), intake.expected);
  assert.ok(evaluateDefect(intake, policy, '2026-07-17T13:00:00Z').some((entry) => entry.code === 'UIFN_DEFECT_RELEASE_BLOCKING_OPEN'));
  const expired = readJson(`${contracts}/fixtures/defects/expired-untriaged-a11y-p1.json`);
  assert.ok(evaluateDefect(expired, policy, expired.evaluateAt).some((entry) => entry.code === 'UIFN_DEFECT_UNTRIAGED_OR_EXPIRED'));
});

test('an open P2 requires a bounded signed exception and accessibility approval', () => {
  const policy = readJson(`${contracts}/defect-policy.json`);
  const p2 = {
    id: 'FIXTURE-P2',
    severity: 'P2',
    status: 'triaged',
    owner: 'uifn-maintainer',
    createdAt: '2026-07-17T00:00:00Z',
    lastTriagedAt: '2026-07-17T01:00:00Z',
    accessibility: true,
    affectedRequirements: ['A11Y-002'],
    exception: null,
  };
  assert.ok(evaluateDefect(p2, policy, '2026-07-17T13:00:00Z').some((entry) => entry.code === 'UIFN_DEFECT_P2_EXCEPTION_INVALID_OR_MISSING'));
  p2.exception = {
    id: 'EX-P2',
    defectId: p2.id,
    reason: 'Bounded interoperability risk',
    mitigation: 'Feature remains disabled in the affected matrix cell',
    owner: 'uifn-maintainer',
    approvedBy: 'independent-reviewer-fixture',
    approvedAt: '2026-07-17T02:00:00Z',
    expiresAt: '2026-07-18T02:00:00Z',
    affectedRequirements: ['A11Y-002'],
    accessibilityReviewerApproval: true,
  };
  assert.deepEqual(evaluateDefect(p2, policy, '2026-07-17T13:00:00Z'), []);
});

test('decision integrity signature detects a changed locked decision', () => {
  const decisions = structuredClone(readJson(`${contracts}/program-decisions.json`));
  decisions.decisions[0].decision += ' changed';
  assert.ok(validateProgramDecisions(decisions).some((entry) => entry.code === 'UIFN_DECISION_SIGNATURE_MISMATCH'));
});

test('baseline remains an explicit dirty FAIL snapshot with complete finding coverage', () => {
  const baseline = readJson(`${contracts}/baseline.json`);
  assert.deepEqual(validateBaseline(baseline), []);
  assert.equal(baseline.readiness.verdict, 'FAIL');
  assert.equal(baseline.repository.dirty, true);
  assert.equal(baseline.auditFindings.length, 18);
});
