import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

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

test('every required negative evidence fixture is caught by its intended error code', () => {
  for (const fixtureName of ['missing.json', 'stale.json', 'blocked.json', 'malformed.json', 'unsigned.json', 'dirty.json', 'skipped.json', 'not-applicable.json']) {
    const fixture = materializeEvidenceFixture(fixtureName);
    const codes = validateEvidence(fixture.evidence, { now: '2026-07-17T13:00:00Z' }).map((entry) => entry.code);
    assert.deepEqual(codes, fixture.expectedErrorCodes, fixtureName);
  }
});

// The codes validateEvidence returned before it used @superfunctions/evidence (commit b0a454f6e95).
test('every evidence fixture and class case returns the codes recorded before the shared package', () => {
  const recorded = {
    'fixture complete.json': [],
    'fixture missing.json': ['UIFN_EVIDENCE_MISSING_FIELD'],
    'fixture stale.json': ['UIFN_EVIDENCE_STALE'],
    'fixture blocked.json': ['UIFN_EVIDENCE_BLOCKED'],
    'fixture malformed.json': ['UIFN_EVIDENCE_MALFORMED'],
    'fixture unsigned.json': ['UIFN_EVIDENCE_UNSIGNED'],
    'fixture dirty.json': ['UIFN_EVIDENCE_DIRTY'],
    'fixture skipped.json': ['UIFN_EVIDENCE_SKIPPED'],
    'fixture not-applicable.json': ['UIFN_EVIDENCE_NOT_APPLICABLE'],
  };
  const actual = {};
  const record = (name, evidence, options) => {
    actual[name] = validateEvidence(evidence, { now: evidenceNow, ...options }).map((entry) => entry.code);
  };
  for (const name of Object.keys(recorded)) {
    const fixture = materializeEvidenceFixture(name.replace('fixture ', ''));
    record(name, fixture.evidence ?? fixture);
  }
  const contractPolicy = readJson(`${contracts}/defect-policy.json`);
  for (const [evidenceClass, hours] of Object.entries(evidenceClassHours)) {
    const cases = {
      'one hour': [evidenceOfClass(evidenceClass), {}, []],
      'inside the window': [evidenceOfClass(evidenceClass, hours - 1), {}, []],
      'the whole window': [evidenceOfClass(evidenceClass, hours), {}, []],
      'past the window': [evidenceOfClass(evidenceClass, hours + 1), {}, ['UIFN_EVIDENCE_STALE']],
      expired: [evidenceOfClass(evidenceClass, -1), {}, ['UIFN_EVIDENCE_STALE']],
      'completed 300 seconds ahead': [evidenceCompletedAfterNow(evidenceClass, 300), {}, []],
      'completed 301 seconds ahead': [evidenceCompletedAfterNow(evidenceClass, 301), {}, ['UIFN_EVIDENCE_MALFORMED']],
      'no window': [evidenceOfClass(evidenceClass), { policy: { ...contractPolicy, evidenceExpiryHours: {} } }, ['UIFN_EVIDENCE_MALFORMED']],
      'expired and no window': [evidenceOfClass(evidenceClass, -1), { policy: { ...contractPolicy, evidenceExpiryHours: {} } }, ['UIFN_EVIDENCE_MALFORMED']],
    };
    for (const [name, [evidence, options, codes]] of Object.entries(cases)) {
      recorded[`${evidenceClass} ${name}`] = codes;
      record(`${evidenceClass} ${name}`, evidence, options);
    }
  }
  for (const evidenceClass of ['browserCompatibility', 'not-a-class', 'constructor', ['governance'], null]) {
    recorded[`unknown class ${evidenceClass}`] = ['UIFN_EVIDENCE_MALFORMED'];
    record(`unknown class ${evidenceClass}`, evidenceOfClass(evidenceClass));
  }
  const recordWithWindows = (name, evidence, windows, codes) => {
    recorded[name] = codes;
    record(name, evidence, { policy: { ...contractPolicy, evidenceExpiryHours: { ...contractPolicy.evidenceExpiryHours, ...windows } } });
  };
  const combined = 'manual-assistive-technology-and-independent-review';
  for (const [evidenceClass, key] of [
    ['browser-compatibility', 'browserCompatibility'],
    [combined, 'manualAssistiveTechnology'],
    [combined, 'independentAccessibilityReview'],
  ]) {
    for (const value of [undefined, null, '336', { toString: null }]) {
      recordWithWindows(`${evidenceClass} ${key} window ${JSON.stringify(value)}`, evidenceOfClass(evidenceClass), { [key]: value }, ['UIFN_EVIDENCE_MALFORMED']);
    }
  }
  recordWithWindows('window outside the Date range', evidenceOfClass('browser-compatibility'), { browserCompatibility: -3_000_000_000 }, ['UIFN_EVIDENCE_STALE']);
  for (const key of ['manualAssistiveTechnology', 'independentAccessibilityReview']) {
    recordWithWindows(`combined class inside a 24 hour ${key}`, evidenceOfClass(combined, 23), { [key]: 24 }, []);
    recordWithWindows(`combined class past a 24 hour ${key}`, evidenceOfClass(combined, 25), { [key]: 24 }, ['UIFN_EVIDENCE_STALE']);
  }
  for (const [evidenceClass, windows] of [['browserCompatibility', {}], ['browser-compatibility', { browserCompatibility: undefined }]]) {
    const malformed = { ...evidenceOfClass(evidenceClass), schemaVersion: 99, signatures: [] };
    recordWithWindows(`${evidenceClass} next to other malformed fields`, malformed, windows, ['UIFN_EVIDENCE_MALFORMED', 'UIFN_EVIDENCE_UNSIGNED']);
  }
  for (const [evidenceClass, windows] of [['not-a-class', {}], ['browser-compatibility', { browserCompatibility: undefined }]]) {
    recordWithWindows(`${evidenceClass} completed in the future without a window`, evidenceCompletedAfterNow(evidenceClass, 301), windows, ['UIFN_EVIDENCE_MALFORMED']);
  }
  recordWithWindows('completed in the future next to a malformed field', { ...evidenceCompletedAfterNow('governance', 301), schemaVersion: 99 }, {}, ['UIFN_EVIDENCE_MALFORMED']);
  for (const hours of [-1, evidenceClassHours.governance + 1]) {
    recordWithWindows(`completed in the future and stale after ${hours} hours`, evidenceCompletedAfterNow('governance', 301, hours), {}, ['UIFN_EVIDENCE_MALFORMED', 'UIFN_EVIDENCE_STALE']);
  }
  assert.deepEqual(actual, recorded);
});

function completeEvidence(change = () => {}) {
  const evidence = readJson(`${contracts}/fixtures/evidence/complete.json`);
  change(evidence);
  return evidence;
}

const codesOf = (evidence, options) => validateEvidence(evidence, { now: evidenceNow, ...options }).map((entry) => entry.code);

/** A temporary checkout with the verifier and, unless installed is false, an evidence package without a build. */
function verifierCheckout(t, { installed = true } = {}) {
  const checkout = realpathSync(mkdtempSync(path.join(tmpdir(), 'uifn-evidence-checkout-')));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const packageDirectory = path.join(checkout, 'packages/evidence');
  mkdirSync(path.join(checkout, 'scripts'));
  if (installed) {
    mkdirSync(path.join(checkout, 'node_modules/@superfunctions'), { recursive: true });
    for (const file of ['package.json', 'tsconfig.json', 'src']) {
      cpSync(path.resolve('packages/evidence', file), path.join(packageDirectory, file), { recursive: true });
    }
    symlinkSync(packageDirectory, path.join(checkout, 'node_modules/@superfunctions/evidence'), 'junction');
    for (const dependency of ['.bin', 'typescript', '@types']) {
      symlinkSync(path.resolve('node_modules', dependency), path.join(checkout, 'node_modules', dependency), 'junction');
    }
  }
  const script = path.join(checkout, 'scripts/verify-uifn-governance.mjs');
  // Node 18.17 and 18.18 have no import.meta.resolve.
  const [shebang, ...lines] = readFileSync('scripts/verify-uifn-governance.mjs', 'utf8').split('\n');
  writeFileSync(script, [shebang, 'import.meta.resolve = undefined;', ...lines].join('\n'));
  return { checkout, packageDirectory, script };
}

/** Starts the verifier twice at once, and waits for both even when one fails, so none outlives its checkout. */
async function runTwice(script) {
  const run = promisify(execFile);
  const runs = await Promise.allSettled([1, 2].map(() => run(process.execPath, [script])));
  for (const { reason, value } of runs) {
    assert.ifError(reason);
    assert.equal(JSON.parse(value.stdout).ok, true, value.stdout);
  }
}

// The documented commands run without the npm scripts that build the package first.
test('a checkout without a built evidence package builds it, also for processes that start together', async (t) => {
  const { checkout, packageDirectory, script } = verifierCheckout(t);
  await runTwice(script);
  assert.deepEqual(readdirSync(packageDirectory).sort(), ['dist', 'package.json', 'src', 'tsconfig.json']);

  const { validateEvidence: validateInCheckout } = await import(pathToFileURL(script).href);
  assert.deepEqual(validateInCheckout(completeEvidence(), { now: evidenceNow, artifactRoot: checkout }).map((entry) => entry.code), ['UIFN_EVIDENCE_ARTIFACT_MISMATCH']);
});

test('an interrupted build of the evidence package is completed', async (t) => {
  const { packageDirectory, script } = verifierCheckout(t);
  mkdirSync(path.join(packageDirectory, 'dist'));
  writeFileSync(path.join(packageDirectory, 'dist/validate.js'), 'export const cut = ');
  await runTwice(script);
  assert.deepEqual(readdirSync(packageDirectory).sort(), ['dist', 'package.json', 'src', 'tsconfig.json']);
});

test('a checkout without installed packages is told to install them', async (t) => {
  const { script } = verifierCheckout(t, { installed: false });
  await assert.rejects(promisify(execFile)(process.execPath, [script]), /run npm ci, then npm run build --workspace=@superfunctions\/evidence/);
});

test('an artifact hash listed twice stays valid', () => {
  const evidence = completeEvidence((record) => { record.source.artifactHashes.push({ ...record.source.artifactHashes[0] }); });
  assert.deepEqual(codesOf(evidence), []);
});

test('a repeated artifact hash is still checked for its other members', () => {
  const repeatedWith = (members) => completeEvidence((record) => {
    const [first] = record.source.artifactHashes;
    record.source.artifactHashes.push({ ...first, path: `./${first.path}`, ...members });
  });
  assert.deepEqual(codesOf(repeatedWith({ format: 'json' })), []);
  for (const members of [{ format: 5 }, { size: 'unknown member' }]) {
    assert.deepEqual(codesOf(repeatedWith(members)), ['UIFN_EVIDENCE_MALFORMED'], JSON.stringify(members));
  }
});

test('an artifact hash path keeps every relative spelling the uifn contract allows', () => {
  for (const spelling of ['./reports/result.json', 'reports/./result.json', '././result.json', 'reports\\result.json']) {
    assert.deepEqual(codesOf(completeEvidence((record) => { record.source.artifactHashes[0].path = spelling; })), [], spelling);
  }
  const outside = completeEvidence((record) => { record.source.artifactHashes[0].path = './../result.json'; });
  assert.deepEqual(codesOf(outside), ['UIFN_EVIDENCE_MALFORMED']);
});

test('a class window across a leap second is counted in plain milliseconds', () => {
  const policy = { evidenceExpiryHours: { governance: 1 } };
  const now = '2016-12-31T23:00:00Z';
  const expiringAt = (expiresAt) => completeEvidence((record) => {
    record.timing = { ...record.timing, startedAt: now, completedAt: now };
    record.expiresAt = expiresAt;
  });
  assert.deepEqual(codesOf(expiringAt('2017-01-01T00:00:00Z'), { now, policy }), []);
  assert.deepEqual(validateEvidence(expiringAt('2017-01-01T00:00:01Z'), { now, policy }), [
    { code: 'UIFN_EVIDENCE_STALE', expiresAt: '2017-01-01T00:00:01Z', reason: 'evidence-class-expiry-policy', maximumExpiresAt: '2017-01-01T00:00:00.000Z' },
  ]);
  assert.deepEqual(codesOf(expiringAt('2016-12-31T23:59:60Z'), { now, policy }), ['UIFN_EVIDENCE_MALFORMED']);
});

test('expiry is compared in whole milliseconds', () => {
  const evidence = completeEvidence((record) => { record.expiresAt = '2026-07-17T13:00:00.0001Z'; });
  assert.deepEqual(validateEvidence(evidence, { now: '2026-07-17T13:00:00.0009Z' }), [
    { code: 'UIFN_EVIDENCE_STALE', expiresAt: evidence.expiresAt },
  ]);
});

test('an artifact hash path that is absolute on Windows is malformed there', (t) => {
  t.mock.method(path, 'isAbsolute', path.win32.isAbsolute);
  const evidence = completeEvidence((record) => { record.source.artifactHashes[0].path = 'C:/reports/result.json'; });
  assert.deepEqual(codesOf(evidence), ['UIFN_EVIDENCE_MALFORMED']);
});

test('the environment a Phase 19 record writes stays valid', () => {
  const evidence = completeEvidence((record) => {
    delete record.source.dirtyReason;
    record.environment = {
      os: 'darwin',
      arch: 'arm64',
      runtime: 'v22.0.0',
      verifier: 'scripts/verify-uifn-phase-19.mjs',
      requiredAssistiveTechnologies: ['VoiceOver macOS'],
      jaws: 'not-tested-user-deferred',
    };
    record.trust = null;
    record.failures = [];
  });
  assert.deepEqual(codesOf(evidence), []);
});

test('every missing top-level field is reported', () => {
  const evidence = completeEvidence((record) => { delete record.source; delete record.counts; });
  assert.deepEqual(validateEvidence(evidence, { now: evidenceNow }), [
    { code: 'UIFN_EVIDENCE_MISSING_FIELD', field: 'source' },
    { code: 'UIFN_EVIDENCE_MISSING_FIELD', field: 'counts' },
  ]);
});

test('the shared package fails members uifn did not check, with uifn codes', () => {
  assert.deepEqual(validateEvidence(completeEvidence((record) => { delete record.source.dirty; }), { now: evidenceNow }), [
    { code: 'UIFN_EVIDENCE_MISSING_FIELD', field: 'source.dirty' },
  ]);
  for (const change of [
    (record) => { record.source.dirty = 'no'; },
    (record) => { record.status = 'unknown'; },
    (record) => { record.requirementIds = []; },
    (record) => { record.timing.startedAt = '2026-07-17T13:00:02Z'; },
    (record) => { record.expiresAt = '2026-10-15'; },
    (record) => { record.source.artifactHashes.push({ ...record.source.artifactHashes[0], sha256: 'f'.repeat(64) }); },
  ]) {
    assert.deepEqual(codesOf(completeEvidence(change)), ['UIFN_EVIDENCE_MALFORMED'], String(change));
  }
});

test('the uifn profile stays stricter than the shared record', () => {
  for (const change of [
    (record) => { record.requirementIds = ['SET-25']; },
    (record) => { record.requirementIds = 'OPS-001'; },
    (record) => { record.vectorIds = ['OPS-001']; },
    (record) => { record.source.commit = 'a'.repeat(64); },
    (record) => { record.source.lockfileSha256 = null; },
    (record) => { delete record.source.definitionSha256; },
    (record) => { record.source.artifactHashes[0].path = 'a..b'; },
    (record) => { record.artifacts = ['../outside.json']; },
    (record) => { record.counts.total = 2; record.counts.blocked = 0.5; },
  ]) {
    assert.ok(codesOf(completeEvidence(change)).includes('UIFN_EVIDENCE_MALFORMED'), String(change));
  }
});

test('expectedCommit binds evidence to one commit', () => {
  const evidence = completeEvidence();
  assert.deepEqual(codesOf(evidence, { expectedCommit: evidence.source.commit }), []);
  const expectedCommit = 'b'.repeat(40);
  assert.deepEqual(validateEvidence(evidence, { now: evidenceNow, expectedCommit }), [
    { code: 'UIFN_EVIDENCE_COMMIT_MISMATCH', commit: evidence.source.commit, expectedCommit },
  ]);
  for (const invalid of ['bbbbbbb', '', null]) {
    assert.deepEqual(validateEvidence(evidence, { now: evidenceNow, expectedCommit: invalid }), [
      { code: 'UIFN_EVIDENCE_MALFORMED', reason: 'evidence-options-invalid' },
    ]);
  }
});

/** Links a file, or returns false on Windows accounts that may not create file symlinks. */
function symlinkFile(target, link) {
  try {
    symlinkSync(target, link);
    return true;
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return false;
    throw error;
  }
}

test('artifactRoot re-hashes every artifact', (t) => {
  const artifactRoot = mkdtempSync(path.join(tmpdir(), 'uifn-evidence-artifacts-'));
  t.after(() => rmSync(artifactRoot, { recursive: true, force: true }));
  mkdirSync(path.join(artifactRoot, 'reports'));
  const names = ['reports/first.json', 'reports/second.json'];
  for (const name of names) writeFileSync(path.join(artifactRoot, name), name);
  const evidence = completeEvidence((record) => {
    record.source.artifactHashes = names.map((name) => ({ path: name, sha256: createHash('sha256').update(name).digest('hex') }));
  });
  assert.deepEqual(codesOf(evidence, { artifactRoot }), []);

  const second = path.join(artifactRoot, names[1]);
  const mismatch = (reason) => [{ code: 'UIFN_EVIDENCE_ARTIFACT_MISMATCH', reason, artifact: names[1] }];
  writeFileSync(second, 'changed');
  assert.deepEqual(validateEvidence(evidence, { now: evidenceNow, artifactRoot }), mismatch('EVIDENCE_ARTIFACT_HASH_MISMATCH'));
  assert.deepEqual(codesOf(evidence), []);
  assert.deepEqual(codesOf(evidence, { artifactRoot, expectedCommit: 'b'.repeat(40) }), ['UIFN_EVIDENCE_COMMIT_MISMATCH', 'UIFN_EVIDENCE_ARTIFACT_MISMATCH']);
  rmSync(second);
  assert.deepEqual(validateEvidence(evidence, { now: evidenceNow, artifactRoot }), mismatch('EVIDENCE_ARTIFACT_MISSING'));
  if (symlinkFile(path.join(artifactRoot, names[0]), second)) {
    assert.deepEqual(validateEvidence(evidence, { now: evidenceNow, artifactRoot }), mismatch('EVIDENCE_ARTIFACT_SYMLINK'));
  } else {
    t.diagnostic('symlinked artifact not checked: this account may not create file symlinks');
  }

  for (const invalid of ['relative', path.join(artifactRoot, 'absent'), null]) {
    assert.deepEqual(validateEvidence(evidence, { now: evidenceNow, artifactRoot: invalid }), [
      { code: 'UIFN_EVIDENCE_MALFORMED', reason: 'evidence-options-invalid' },
    ]);
  }
});

test('artifactRoot rejects nonstrings before serialization', () => {
  const evidence = completeEvidence();
  const invalidRoots = {
    bigint: 10n,
    'boxed string': Object(tmpdir()),
    'object with toJSON': { toJSON() { throw new Error('invalid artifactRoot was serialized'); } },
  };

  for (const [name, artifactRoot] of Object.entries(invalidRoots)) {
    assert.deepEqual(validateEvidence(evidence, { now: evidenceNow, artifactRoot }), [
      { code: 'UIFN_EVIDENCE_MALFORMED', reason: 'evidence-options-invalid' },
    ], name);
  }
});

test('artifactRoot never hashes another file than the one a path names', (t) => {
  const artifactRoot = mkdtempSync(path.join(tmpdir(), 'uifn-evidence-paths-'));
  t.after(() => rmSync(artifactRoot, { recursive: true, force: true }));
  mkdirSync(path.join(artifactRoot, 'reports'));
  writeFileSync(path.join(artifactRoot, 'reports/result.json'), 'result');
  const codesFor = (name) => codesOf(completeEvidence((record) => {
    record.source.artifactHashes = [{ path: name, sha256: createHash('sha256').update('result').digest('hex') }];
  }), { artifactRoot });

  for (const same of ['reports/result.json', './reports/./result.json', 'reports//result.json']) assert.deepEqual(codesFor(same), [], same);
  // Outside Windows a backslash is part of the file name, and no such file exists here.
  assert.deepEqual(codesFor('reports\\result.json'), path.sep === '\\' ? [] : ['UIFN_EVIDENCE_MALFORMED']);
  for (const directory of ['reports/result.json/', 'reports/result.json/.', 'reports/result.json/./.']) {
    assert.deepEqual(codesFor(directory), ['UIFN_EVIDENCE_ARTIFACT_MISMATCH'], directory);
  }
});

test('artifactRoot reads no artifact of a malformed record', (t) => {
  // The root is empty, so a record whose artifacts are looked up fails as a mismatch.
  const artifactRoot = mkdtempSync(path.join(tmpdir(), 'uifn-evidence-malformed-'));
  t.after(() => rmSync(artifactRoot, { recursive: true, force: true }));
  assert.deepEqual(codesOf(completeEvidence(), { artifactRoot }), ['UIFN_EVIDENCE_ARTIFACT_MISMATCH']);
  for (const change of [
    (record) => { record.source.definitionSha256 = 'invalid'; },
    (record) => { record.source.artifactHashes[0].path = 'a..b'; },
    (record) => { record.expiresAt = new Date(record.expiresAt); },
    (record) => { record.timing.completedAt = new Date(record.timing.completedAt); },
  ]) {
    const evidence = completeEvidence(change);
    assert.deepEqual(codesOf(evidence, { artifactRoot }), ['UIFN_EVIDENCE_MALFORMED'], String(change));
    assert.deepEqual(validateEvidence(evidence, { now: evidenceNow, artifactRoot }), validateEvidence(evidence, { now: evidenceNow }), String(change));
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
