#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// import.meta.resolve would need Node 18.19; the repository supports 18.17.
const { resolve: resolvePackage } = createRequire(import.meta.url);

/**
 * Builds the workspace package when it has no build yet: npm ci does not build it, and this file and its test also run
 * without the npm scripts that do. Its files are renamed into place one by one, index.js last: dist never loses a file,
 * so processes that start together never load half a build, and a dist that an interrupted build left behind is completed.
 */
function buildMissingEvidencePackage() {
  const dist = path.join(path.dirname(resolvePackage('@superfunctions/evidence/package.json')), 'dist');
  if (existsSync(path.join(dist, 'index.js'))) return;
  const output = `${dist}-${process.pid}`;
  try {
    // The build's own output goes to stderr, because stdout carries the verifier's JSON report.
    const build = spawnSync('npm', ['run', 'build', '--', '--outDir', path.basename(output)], {
      cwd: path.dirname(dist),
      stdio: ['ignore', 2, 2],
      shell: process.platform === 'win32',
    });
    if (build.status !== 0) return;
    mkdirSync(dist, { recursive: true });
    const files = readdirSync(output).filter((file) => file !== 'index.js');
    for (const file of [...files, 'index.js']) renameSync(path.join(output, file), path.join(dist, file));
  } catch {
    // Without a complete build, the import below reports the missing package.
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

// Phase 19 generators and signers import this file only for the defect rules, so a package that cannot be built
// fails when evidence is validated, not when this file loads.
let validateEvidenceRecord;
try {
  buildMissingEvidencePackage();
  ({ validateEvidenceRecord } = await import('@superfunctions/evidence'));
} catch (error) {
  if (!['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'].includes(error?.code)) throw error;
  validateEvidenceRecord = () => {
    throw new Error('@superfunctions/evidence is not installed or not built: run npm ci, then npm run build --workspace=@superfunctions/evidence', { cause: error });
  };
}

const repoRoot = process.cwd();
const contractsRoot = 'uifn/evidence/contracts';
const sha256Pattern = /^[a-f0-9]{64}$/;
const commitPattern = /^[a-f0-9]{40}$/;
const requirementPattern = /^[A-Z0-9]+-[0-9]{3}$/;
const vectorPattern = /^TV-[A-Z0-9]+-[0-9]{3}-[PN]$/;

const expectedDomServices = [
  'root-scope-modality-tabbability',
  'dismissable-layer',
  'focus-scope',
  'modal-isolation-scroll-lock',
  'positioning-auto-update',
  'portal-presence-transitions',
  'form-bridges-live-regions',
];

const expectedPrimitiveFamilies = [
  'disclosure',
  'modal-overlay',
  'menu-navigation',
  'selection-collection',
  'forms-input',
  'range-gesture',
  'date-color',
  'status-feedback',
  'static-foundation',
];

const expectedAccessibilitySurfaces = [
  'normative-ledger',
  'automated-browser-a11y',
  'manual-voiceover-macos',
  'manual-voiceover-ios',
  'manual-nvda-windows',
  'manual-talkback-android',
  'independent-accessibility-review',
];

const expectedSecurityPerformanceSurfaces = [
  'threat-model-and-unsafe-dom',
  'dependency-vulnerability-license-sbom',
  'artifact-signing-and-provenance',
  'registry-adversarial-safety',
  'bundle-and-tree-shaking-budgets',
  'runtime-latency-and-long-tasks',
  'resource-and-heap-leaks',
];

function contractPath(relative) {
  return path.join(contractsRoot, relative);
}

export function readJson(relative) {
  return JSON.parse(readFileSync(path.join(repoRoot, relative), 'utf8'));
}

function issue(code, details = {}) {
  return { code, ...details };
}

function unique(values) {
  return [...new Set(values)];
}

function ids(entries = []) {
  return entries.map((entry) => entry.id);
}

function missing(expected, actual) {
  const actualSet = new Set(actual);
  return expected.filter((value) => !actualSet.has(value));
}

function duplicates(values) {
  const seen = new Set();
  const repeated = new Set();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return [...repeated];
}

export function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function validateProgramDecisions(decisions) {
  const failures = [];
  if (decisions?.schemaVersion !== 1 || decisions?.contractId !== 'uifn-10-readiness-decisions' || decisions?.status !== 'active') {
    failures.push(issue('UIFN_DECISION_CONTRACT_MALFORMED'));
  }
  if (!Array.isArray(decisions?.decisions) || decisions.decisions.length !== 10) {
    failures.push(issue('UIFN_DECISION_COUNT_INVALID', { actual: decisions?.decisions?.length ?? null }));
  }
  if (decisions?.decisions?.some((entry) => entry.locked !== true)) {
    failures.push(issue('UIFN_DECISION_NOT_LOCKED'));
  }
  if (duplicates(ids(decisions?.decisions)).length > 0) {
    failures.push(issue('UIFN_DECISION_ID_DUPLICATE'));
  }
  for (const source of [decisions?.sourceSpec, decisions?.sourceAudit]) {
    if (typeof source !== 'string' || path.isAbsolute(source) || source.includes('..') || !existsSync(path.join(repoRoot, source))) {
      failures.push(issue('UIFN_DECISION_SOURCE_INVALID', { source: source ?? null }));
    }
  }
  const signature = decisions?.signature;
  if (signature?.scheme !== 'sha256-content-attestation-v1' || !Array.isArray(signature?.signedFields) || !sha256Pattern.test(signature?.payloadSha256 ?? '')) {
    failures.push(issue('UIFN_DECISION_SIGNATURE_MALFORMED'));
  } else {
    const payload = Object.fromEntries(signature.signedFields.map((field) => [field, decisions[field]]));
    const actual = crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
    if (actual !== signature.payloadSha256) {
      failures.push(issue('UIFN_DECISION_SIGNATURE_MISMATCH', { expected: signature.payloadSha256, actual }));
    }
  }
  const classes = decisions?.targetPackageClasses;
  for (const classification of ['stable', 'experimental', 'removed', 'private']) {
    if (!Array.isArray(classes?.[classification]) || classes[classification].length === 0 || duplicates(classes[classification]).length > 0) {
      failures.push(issue('UIFN_DECISION_PACKAGE_CLASS_INVALID', { classification }));
    }
  }
  return failures;
}

export function validateSupportedMatrix(matrix) {
  const failures = [];
  if (matrix?.schemaVersion !== 1 || matrix?.status !== 'target-not-yet-proven') failures.push(issue('UIFN_SUPPORT_MATRIX_MALFORMED'));
  for (const nodeVersion of ['20', '22', '24']) {
    if (!matrix?.nodes?.includes(nodeVersion)) failures.push(issue('UIFN_SUPPORT_MATRIX_CELL_MISSING', { cell: `node-${nodeVersion}` }));
  }
  for (const framework of ['react', 'svelte', 'solid']) {
    if (!matrix?.frameworks?.some((entry) => entry.name === framework)) failures.push(issue('UIFN_SUPPORT_MATRIX_CELL_MISSING', { cell: framework }));
  }
  for (const at of ['voiceover', 'nvda', 'talkback']) {
    if (!matrix?.assistiveTechnology?.some((entry) => entry.at === at && entry.required === true)) {
      failures.push(issue('UIFN_SUPPORT_MATRIX_CELL_MISSING', { cell: at }));
    }
  }
  const jaws = matrix?.assistiveTechnology?.find((entry) => entry.at === 'jaws');
  if (!jaws || jaws.required !== false || jaws.status !== 'not-tested-user-deferred') {
    failures.push(issue('UIFN_SUPPORT_MATRIX_JAWS_DISCLOSURE_INVALID'));
  }
  if (matrix?.missingCellPolicy !== 'release-blocking') failures.push(issue('UIFN_SUPPORT_MATRIX_FAIL_OPEN'));
  return failures;
}

function topLevelUifnPackages() {
  return readdirSync(path.join(repoRoot, 'uifn'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(repoRoot, 'uifn', entry.name, 'package.json')))
    .map((entry) => readJson(path.join('uifn', entry.name, 'package.json')))
    .filter((manifest) => manifest.name?.startsWith('@uifn/'));
}

function rootUifnGateIds() {
  const rootPackage = readJson('package.json');
  return Object.keys(rootPackage.scripts ?? {}).filter((name) => name.startsWith('verify:uifn-')).sort();
}

function validateOwnedCollection(name, entries, expected, principalIds) {
  const failures = [];
  const entryIds = ids(entries);
  for (const duplicate of duplicates(entryIds)) failures.push(issue('UIFN_OWNER_DUPLICATE', { collection: name, surface: duplicate }));
  for (const surface of missing(expected, entryIds)) failures.push(issue('UIFN_OWNER_MISSING', { collection: name, surface }));
  for (const entry of entries) {
    if (!principalIds.has(entry.owner)) failures.push(issue('UIFN_OWNER_PRINCIPAL_UNKNOWN', { collection: name, surface: entry.id, owner: entry.owner }));
    if (!Number.isInteger(entry.reviewCadenceDays) || entry.reviewCadenceDays < 1 || entry.reviewCadenceDays > 90) {
      failures.push(issue('UIFN_OWNER_REVIEW_CADENCE_INVALID', { collection: name, surface: entry.id }));
    }
  }
  return failures;
}

export function validateOwnership(ownership, decisions, options = {}) {
  const failures = [];
  if (ownership?.schemaVersion !== 1 || ownership?.ledgerId !== 'uifn-ownership-v1' || ownership?.status !== 'active') {
    failures.push(issue('UIFN_OWNERSHIP_LEDGER_MALFORMED'));
    return failures;
  }
  const principalIds = new Set(ids(ownership.principals));
  if (principalIds.size === 0) failures.push(issue('UIFN_OWNER_PRINCIPAL_MISSING'));
  for (const principal of ownership.principals ?? []) {
    if (!/^@[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/.test(principal.handle ?? '') || !principal.acceptanceEvidence) {
      failures.push(issue('UIFN_OWNER_ACCEPTANCE_UNPROVEN', { owner: principal.id }));
    }
  }

  const currentPackages = topLevelUifnPackages();
  const currentOwned = currentPackages
    .filter((manifest) => ['ga-candidate', 'beta'].includes(manifest.uifn?.status))
    .map((manifest) => manifest.name);
  const decisionPackages = [
    ...(decisions?.targetPackageClasses?.stable ?? []),
    ...(decisions?.targetPackageClasses?.experimental ?? []),
    ...(decisions?.targetPackageClasses?.removed ?? []),
  ];
  failures.push(...validateOwnedCollection('packages', ownership.packages ?? [], unique([...currentOwned, ...decisionPackages]), principalIds));
  failures.push(...validateOwnedCollection('domServices', ownership.domServices ?? [], expectedDomServices, principalIds));
  failures.push(...validateOwnedCollection('primitiveFamilies', ownership.primitiveFamilies ?? [], expectedPrimitiveFamilies, principalIds));
  failures.push(...validateOwnedCollection('releaseGates', ownership.releaseGates ?? [], unique(['verify:uifn-governance', ...rootUifnGateIds()]), principalIds));
  failures.push(...validateOwnedCollection('accessibility', ownership.accessibility ?? [], expectedAccessibilitySurfaces, principalIds));
  failures.push(...validateOwnedCollection('securityAndPerformance', ownership.securityAndPerformance ?? [], expectedSecurityPerformanceSurfaces, principalIds));

  const independent = ownership.accessibility?.find((entry) => entry.id === 'independent-accessibility-review');
  if (independent?.implementationOwnerCannotSelfApprove !== true) failures.push(issue('UIFN_INDEPENDENT_REVIEW_OWNER_RULE_MISSING'));

  if (!options.skipCodeowners) {
    const codeownersPath = '.github/CODEOWNERS';
    if (!existsSync(path.join(repoRoot, codeownersPath))) {
      failures.push(issue('UIFN_CODEOWNERS_MISSING'));
    } else {
      const source = readFileSync(path.join(repoRoot, codeownersPath), 'utf8');
      const handle = ownership.principals?.[0]?.handle;
      for (const pattern of ['/uifn/', '/scripts/verify-uifn-', '/.github/CODEOWNERS']) {
        if (!source.split('\n').some((line) => line.startsWith(pattern) && line.includes(handle))) {
          failures.push(issue('UIFN_CODEOWNERS_SCOPE_MISSING', { pattern, owner: handle }));
        }
      }
    }
  }
  return failures;
}

export function calculateDefectSla(defect, policy) {
  const severity = policy.severityLevels.find((entry) => entry.id === defect.severity);
  if (!severity) return undefined;
  const created = new Date(defect.createdAt).getTime();
  const at = (hours) => new Date(created + hours * 60 * 60 * 1000).toISOString();
  return {
    acknowledgeDueAt: at(severity.acknowledgeWithinHours),
    triageDueAt: at(severity.triageWithinHours),
    mitigateDueAt: at(severity.mitigateWithinHours),
    remediateDueAt: at(severity.remediateWithinHours),
    releaseBlocking: severity.releaseBlocking,
    exceptionAllowed: severity.exceptionAllowed,
  };
}

export function evaluateDefect(defect, policy, evaluateAt = new Date()) {
  const failures = [];
  const sla = calculateDefectSla(defect, policy);
  if (!sla) return [issue('UIFN_DEFECT_SEVERITY_INVALID', { defect: defect.id })];
  const evaluationTime = new Date(evaluateAt).getTime();
  const triageExpired = evaluationTime > new Date(sla.triageDueAt).getTime();
  if ((defect.status === 'new' && (triageExpired || defect.accessibility === true)) || (defect.lastTriagedAt == null && triageExpired)) {
    failures.push(issue('UIFN_DEFECT_UNTRIAGED_OR_EXPIRED', { defect: defect.id, triageDueAt: sla.triageDueAt }));
  }
  const releaseClosed = ['verified', 'closed'].includes(defect.status);
  if (!releaseClosed && ['P0', 'P1'].includes(defect.severity)) {
    failures.push(issue('UIFN_DEFECT_RELEASE_BLOCKING_OPEN', { defect: defect.id, severity: defect.severity }));
  }
  if (!releaseClosed && defect.severity === 'P2') {
    const exception = defect.exception;
    const approvedAt = new Date(exception?.approvedAt ?? Number.NaN).getTime();
    const expiresAt = new Date(exception?.expiresAt ?? Number.NaN).getTime();
    const maxExpiry = approvedAt + 720 * 60 * 60 * 1000;
    const validException = Boolean(
      exception?.id &&
        exception?.defectId === defect.id &&
        exception?.reason &&
        exception?.mitigation &&
        exception?.owner &&
        exception?.approvedBy &&
        Number.isFinite(approvedAt) &&
        Number.isFinite(expiresAt) &&
        expiresAt > evaluationTime &&
        expiresAt <= maxExpiry &&
        Array.isArray(exception?.affectedRequirements) &&
        (!defect.accessibility || exception?.accessibilityReviewerApproval === true),
    );
    if (!validException) failures.push(issue('UIFN_DEFECT_P2_EXCEPTION_INVALID_OR_MISSING', { defect: defect.id }));
  }
  return failures;
}

export function validateDefectPolicy(policy) {
  const failures = [];
  if (policy?.schemaVersion !== 1 || policy?.policyId !== 'uifn-defect-and-evidence-policy') failures.push(issue('UIFN_DEFECT_POLICY_MALFORMED'));
  const levels = new Map((policy?.severityLevels ?? []).map((entry) => [entry.id, entry]));
  for (const id of ['P0', 'P1', 'P2', 'P3']) {
    if (!levels.has(id)) failures.push(issue('UIFN_DEFECT_SEVERITY_MISSING', { severity: id }));
  }
  for (const id of ['P0', 'P1']) {
    const level = levels.get(id);
    if (level && (level.releaseBlocking !== true || level.exceptionAllowed !== false)) failures.push(issue('UIFN_DEFECT_FAIL_OPEN', { severity: id }));
  }
  const p2 = levels.get('P2');
  if (p2 && (p2.releaseBlocking !== true || p2.exceptionAllowed !== true || p2.exceptionMaxHours > 720 || p2.accessibilityReviewerApprovalRequired !== true)) {
    failures.push(issue('UIFN_DEFECT_P2_EXCEPTION_INVALID'));
  }
  for (const level of levels.values()) {
    for (const key of ['acknowledgeWithinHours', 'triageWithinHours', 'mitigateWithinHours', 'remediateWithinHours']) {
      if (!Number.isFinite(level[key]) || level[key] <= 0) failures.push(issue('UIFN_DEFECT_SLA_INVALID', { severity: level.id, field: key }));
    }
  }
  for (const evidenceClass of ['governance', 'automatedUnitAndContract', 'browserCompatibility', 'securityDependencyLicense', 'performanceAndLeak', 'manualAssistiveTechnology', 'independentAccessibilityReview', 'releaseManifest']) {
    if (!Number.isFinite(policy?.evidenceExpiryHours?.[evidenceClass])) failures.push(issue('UIFN_EVIDENCE_EXPIRY_POLICY_MISSING', { evidenceClass }));
  }
  return failures;
}

// Record class (evidence.schema.json) to policy keys (defect-policy.json). A class with several keys uses the smallest window.
const evidenceClassPolicyKeys = new Map([
  ['governance', ['governance']],
  ['automated-unit-contract', ['automatedUnitAndContract']],
  ['browser-compatibility', ['browserCompatibility']],
  ['security-dependency-license', ['securityDependencyLicense']],
  ['performance-leak', ['performanceAndLeak']],
  ['manual-assistive-technology', ['manualAssistiveTechnology']],
  ['independent-accessibility-review', ['independentAccessibilityReview']],
  ['manual-assistive-technology-and-independent-review', ['manualAssistiveTechnology', 'independentAccessibilityReview']],
  ['release-manifest', ['releaseManifest']],
]);

// How far a completion time may be ahead of this clock before it counts as in the future.
const completedAtClockAllowanceMs = 5 * 60 * 1000;

const requiredEvidenceFields = [
  'schemaVersion',
  'evidenceId',
  'evidenceClass',
  'requirementIds',
  'vectorIds',
  'status',
  'source',
  'environment',
  'timing',
  'counts',
  'artifacts',
  'defects',
  'signatures',
  'expiresAt',
];

const notPassedCodes = {
  failed: 'UIFN_EVIDENCE_FAILED',
  blocked: 'UIFN_EVIDENCE_BLOCKED',
  skipped: 'UIFN_EVIDENCE_SKIPPED',
  'not-applicable': 'UIFN_EVIDENCE_NOT_APPLICABLE',
};

// Members whose malformed value leaves the expiry window undecided, so no stale failure is reported next to it.
const expiryPaths = new Set(['/evidenceClass', '/expiresAt', '/timing', '/timing/completedAt']);

// Failures of the record's format or of the options, as opposed to what a well-formed record says.
const malformedCodes = new Set(['EVIDENCE_MISSING', 'EVIDENCE_OPTIONS_INVALID', 'EVIDENCE_MISSING_FIELD', 'EVIDENCE_MALFORMED']);

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Cuts a date-time to the milliseconds a Date keeps, so the package compares it at the clock's precision. */
function toMilliseconds(dateTime) {
  return typeof dateTime === 'string' ? dateTime.replace(/(\.\d{3})\d+/, '$1') : dateTime;
}

/**
 * Spells artifact hash paths the one way the package accepts: uifn also allows "./", "/./" and backslashes. A
 * well-formed entry that repeats an earlier path and hash is dropped, because the package wants each path once.
 *
 * A path whose file is read must keep naming the same file. Where a backslash is part of a file name it therefore
 * stays, and the package refuses the path; a final "/." stays a final slash, which no regular file has.
 */
function toArtifactHashes(entries, readsFiles) {
  const spell = (name) => {
    const slashed = readsFiles && path.sep !== '\\' ? name : name.replaceAll('\\', '/');
    return path.posix.normalize(slashed.replace(/\/\.$/, '/./'));
  };
  const members = ['path', 'sha256', 'format'];
  const isWellFormed = (entry) => Object.entries(entry).every(([key, value]) => value === undefined || (members.includes(key) && typeof value === 'string'));
  const seen = new Set();
  return entries.flatMap((entry) => {
    if (!isObject(entry) || typeof entry.path !== 'string') return [entry];
    const spelled = { ...entry, path: spell(entry.path) };
    if (!isWellFormed(spelled)) return [spelled];
    const key = JSON.stringify([spelled.path, spelled.sha256]);
    if (seen.has(key)) return [];
    seen.add(key);
    return [spelled];
  });
}

/** The generic @superfunctions/evidence record (format v1) inside a uifn record; readsFiles says its artifacts are re-hashed. */
function toEvidenceRecord(evidence, readsFiles) {
  let { source, environment, timing } = evidence;
  if (isObject(source)) {
    source = { ...source };
    delete source.definitionSha256;
    if (Array.isArray(source.artifactHashes)) source.artifactHashes = toArtifactHashes(source.artifactHashes, readsFiles);
  }
  if (isObject(environment)) {
    // Phase 19 records name their verifier here and list no tools, so only the members below are projected.
    const { os, arch, runtime, tools = {}, framework, browser, assistiveTechnology } = environment;
    const attributes = Object.fromEntries(Object.entries({ framework, browser, assistiveTechnology }).filter(([, value]) => value !== undefined));
    environment = { os, arch, runtime, tools, attributes };
  }
  if (isObject(timing)) {
    timing = { ...timing };
    for (const key of ['startedAt', 'completedAt']) {
      if (Object.hasOwn(timing, key)) timing[key] = toMilliseconds(timing[key]);
    }
  }
  return {
    schemaVersion: evidence.schemaVersion,
    recordId: evidence.evidenceId,
    evidenceClass: evidence.evidenceClass,
    subjectIds: evidence.requirementIds,
    status: evidence.status,
    source,
    environment,
    timing,
    expiresAt: toMilliseconds(evidence.expiresAt),
  };
}

// The package re-hashes artifacts asynchronously; a child process keeps validateEvidence synchronous for its callers.
const verifyEvidenceSource = `
  const { readFileSync } = await import('node:fs');
  const { verifyEvidence } = await import(process.argv[1]);
  const { record, options } = JSON.parse(readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify(await verifyEvidence(record, options)));
`;

function verifyEvidenceSync(record, options) {
  // The child expects a primitive string, and JSON can change or reject other values.
  if (typeof options.artifactRoot !== 'string') {
    return { failures: [{ code: 'EVIDENCE_OPTIONS_INVALID', detail: { invalid: ['artifactRoot'] } }] };
  }
  const nodeEntry = pathToFileURL(resolvePackage('@superfunctions/evidence/node')).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', verifyEvidenceSource, nodeEntry], {
    input: JSON.stringify({ record, options }),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (child.error || child.status !== 0) {
    throw new Error(`Evidence artifacts could not be verified: ${child.stderr || child.signal || 'no output'}`, { cause: child.error });
  }
  return JSON.parse(child.stdout);
}

/** The rules only uifn has, on members the generic record does not carry or allows more widely. */
function hasMalformedProfile(evidence) {
  const { requirementIds, vectorIds, source, artifacts } = evidence;
  const counts = evidence.counts ?? {};
  const countFields = ['total', 'executed', 'passed', 'failed', 'blocked', 'skipped', 'notApplicable'];
  return !Array.isArray(requirementIds) || !requirementIds.every((id) => requirementPattern.test(id))
    || !Array.isArray(vectorIds) || !vectorIds.every((id) => vectorPattern.test(id))
    || !commitPattern.test(source?.commit ?? '') || !sha256Pattern.test(source?.lockfileSha256 ?? '') || !sha256Pattern.test(source?.definitionSha256 ?? '')
    || !Array.isArray(source?.artifactHashes) || source.artifactHashes.some((entry) => path.isAbsolute(String(entry?.path)) || String(entry?.path).includes('..'))
    || !Array.isArray(artifacts) || artifacts.length === 0 || artifacts.some((entry) => typeof entry !== 'string' || path.isAbsolute(entry) || entry.includes('..'))
    || countFields.some((field) => !Number.isInteger(counts[field]) || counts[field] < 0)
    || counts.total !== counts.passed + counts.failed + counts.blocked + counts.skipped + counts.notApplicable;
}

/** Maps the package's failures to uifn codes, grouped so validateEvidence can report them in uifn's order. */
function toUifnFailures(shared, evidence, options) {
  const mapped = { missingMembers: [], malformed: false, expiryMalformed: false, optionsInvalid: false, exceedsPolicy: false, stale: [], unmet: [], mismatches: [] };
  for (const { code, path: member, detail } of shared) {
    if (code.startsWith('EVIDENCE_ARTIFACT_')) {
      mapped.mismatches.push(issue('UIFN_EVIDENCE_ARTIFACT_MISMATCH', { reason: code, artifact: detail.artifact }));
      continue;
    }
    switch (code) {
      case 'EVIDENCE_EXPIRED':
        mapped.stale.push(issue('UIFN_EVIDENCE_STALE', { expiresAt: evidence.expiresAt }));
        break;
      case 'EVIDENCE_EXPIRY_EXCEEDS_POLICY':
        mapped.exceedsPolicy = true;
        break;
      case 'EVIDENCE_DIRTY':
        mapped.unmet.push(issue('UIFN_EVIDENCE_DIRTY'));
        break;
      case 'EVIDENCE_NOT_PASSED':
        mapped.unmet.push(issue(notPassedCodes[detail.status]));
        break;
      case 'EVIDENCE_COMMIT_MISMATCH':
        if (options.expectedCommit !== undefined) {
          mapped.mismatches.push(issue('UIFN_EVIDENCE_COMMIT_MISMATCH', { commit: evidence.source.commit, expectedCommit: options.expectedCommit }));
        }
        break;
      // validateEvidence decides these two: uifn allows for clock differences and names why a class has no window.
      case 'EVIDENCE_COMPLETED_IN_FUTURE':
      case 'EVIDENCE_CLASS_NOT_IN_POLICY':
        break;
      case 'EVIDENCE_MISSING_FIELD':
        mapped.missingMembers.push(issue('UIFN_EVIDENCE_MISSING_FIELD', { field: member.slice(1).replaceAll('/', '.') }));
        if (expiryPaths.has(member)) mapped.expiryMalformed = true;
        break;
      default:
        if (code === 'EVIDENCE_OPTIONS_INVALID') mapped.optionsInvalid = true;
        if (expiryPaths.has(member)) mapped.expiryMalformed = true;
        else mapped.malformed = true;
    }
  }
  return mapped;
}

/**
 * Validates a uifn evidence record: the uifn profile of @superfunctions/evidence.
 *
 * options.now and options.policy replace the clock and defect-policy.json. options.expectedCommit also requires the
 * record to come from that commit, and options.artifactRoot (an absolute directory) re-hashes its artifacts there.
 * With artifactRoot, a hash path with a backslash is malformed unless the host separates directories with it. No
 * artifact of a malformed record is read.
 */
export function validateEvidence(evidence, options = {}) {
  const missingFields = requiredEvidenceFields.filter((field) => !Object.hasOwn(evidence ?? {}, field));
  if (missingFields.length > 0) return missingFields.map((field) => issue('UIFN_EVIDENCE_MISSING_FIELD', { field }));

  const now = new Date(options.now ?? Date.now()).getTime();
  const policy = options.policy ?? readJson(contractPath('defect-policy.json'));
  const policyKeys = evidenceClassPolicyKeys.get(evidence.evidenceClass);
  const classExpiryHours = policyKeys?.map((key) => policy.evidenceExpiryHours?.[key]) ?? [];
  const hasClassWindow = policyKeys !== undefined && classExpiryHours.every(Number.isFinite);
  const windowHours = hasClassWindow ? Math.min(...classExpiryHours) : undefined;

  const ownCommit = commitPattern.test(evidence.source?.commit ?? '') ? String(evidence.source.commit) : '0'.repeat(40);
  const sharedOptions = {
    // Without the option the record's own commit is expected; a malformed one is reported below, whatever is expected.
    expectedCommit: options.expectedCommit === undefined ? ownCommit : options.expectedCommit,
    now,
    expiryPolicy: windowHours > 0 ? { [evidence.evidenceClass]: windowHours } : {},
  };
  const record = toEvidenceRecord(evidence, options.artifactRoot !== undefined);
  const malformedProfile = hasMalformedProfile(evidence);
  let shared = validateEvidenceRecord(record, sharedOptions).failures;
  // Only a well-formed record goes to the child process: JSON would turn a Date, for example, into a valid date-time.
  if (options.artifactRoot !== undefined && !malformedProfile && !shared.some(({ code }) => malformedCodes.has(code))) {
    shared = verifyEvidenceSync(record, { ...sharedOptions, artifactRoot: options.artifactRoot }).failures;
  }

  const { missingMembers, malformed, expiryMalformed, optionsInvalid, exceedsPolicy, stale, unmet, mismatches } = toUifnFailures(shared, evidence, options);

  const completedAt = new Date(evidence.timing?.completedAt).getTime();
  const expiresAt = new Date(evidence.expiresAt).getTime();
  // A Date has no leap second, so uifn cannot place a record that completes or expires in one.
  const expiryUndecided = expiryMalformed || !Number.isFinite(completedAt) || !Number.isFinite(expiresAt);
  // The package takes only positive windows and counts leap seconds in them; uifn's windows are plain milliseconds.
  const maximumExpiry = completedAt + windowHours * 60 * 60 * 1000;
  if ((exceedsPolicy || windowHours <= 0) && expiresAt > maximumExpiry) {
    const maximumExpiryDate = new Date(maximumExpiry);
    stale.push(issue('UIFN_EVIDENCE_STALE', {
      expiresAt: evidence.expiresAt,
      reason: 'evidence-class-expiry-policy',
      ...(Number.isFinite(maximumExpiryDate.getTime()) && { maximumExpiresAt: maximumExpiryDate.toISOString() }),
    }));
  }
  let malformedReason;
  if (!policyKeys) malformedReason = 'evidence-class-unknown';
  else if (!hasClassWindow) malformedReason = 'evidence-class-expiry-policy-missing';
  else if (completedAt > now + completedAtClockAllowanceMs) malformedReason = 'evidence-completed-in-future';
  else if (optionsInvalid) malformedReason = 'evidence-options-invalid';
  const malformedFailure = issue('UIFN_EVIDENCE_MALFORMED', malformedReason && { reason: malformedReason });

  const failures = [...missingMembers];
  if (malformed || malformedProfile) failures.push(malformedFailure);
  if (!Array.isArray(evidence.signatures) || evidence.signatures.length === 0) failures.push(issue('UIFN_EVIDENCE_UNSIGNED'));
  if (malformedReason || expiryUndecided) failures.push(malformedFailure);
  if (hasClassWindow && !expiryUndecided) failures.push(...stale);
  failures.push(...unmet);
  const counts = evidence.counts ?? {};
  if (evidence.status === 'passed' && (counts.failed > 0 || counts.blocked > 0 || counts.skipped > 0 || counts.notApplicable > 0 || counts.passed !== counts.total)) {
    failures.push(issue('UIFN_EVIDENCE_STATUS_COUNT_MISMATCH'));
  }
  failures.push(...mismatches);
  return unique(failures.map((entry) => entry.code)).map((code) => failures.find((entry) => entry.code === code));
}

function clone(value) {
  return structuredClone(value);
}

function deleteAt(target, dottedPath) {
  const parts = dottedPath.split('.');
  const key = parts.pop();
  let cursor = target;
  for (const part of parts) cursor = cursor?.[part];
  if (cursor && key) delete cursor[key];
}

function setAt(target, dottedPath, value) {
  const parts = dottedPath.split('.');
  const key = parts.pop();
  let cursor = target;
  for (const part of parts) {
    if (!cursor[part] || typeof cursor[part] !== 'object') cursor[part] = {};
    cursor = cursor[part];
  }
  cursor[key] = value;
}

export function materializeEvidenceFixture(fixtureName) {
  const fixture = readJson(contractPath(`fixtures/evidence/${fixtureName}`));
  if (!fixture.base) return fixture;
  const base = clone(readJson(contractPath(`fixtures/evidence/${fixture.base}`)));
  for (const dottedPath of fixture.remove ?? []) deleteAt(base, dottedPath);
  for (const [dottedPath, value] of Object.entries(fixture.set ?? {})) setAt(base, dottedPath, value);
  return { evidence: base, expectedErrorCodes: fixture.expectedErrorCodes, fixtureId: fixture.fixtureId };
}

export function applyOwnershipFixture(ownership, fixture) {
  const mutated = clone(ownership);
  const collection = fixture.removeSurface.collection;
  mutated[collection] = mutated[collection].filter((entry) => entry.id !== fixture.removeSurface.id);
  return mutated;
}

export function validateBaseline(baseline) {
  const failures = [];
  if (baseline?.schemaVersion !== 1 || baseline?.readiness?.verdict !== 'FAIL' || baseline?.readiness?.certification !== false) failures.push(issue('UIFN_BASELINE_READINESS_MISREPRESENTED'));
  if (baseline?.repository?.dirty !== true || !commitPattern.test(baseline?.repository?.headCommit ?? '')) failures.push(issue('UIFN_BASELINE_REPOSITORY_INVALID'));
  for (const field of ['trackedDiffSha256', 'untrackedPathListSha256', 'packageJsonSha256', 'lockfileSha256', 'auditSha256', 'specSha256']) {
    if (!sha256Pattern.test(baseline?.repository?.[field] ?? '')) failures.push(issue('UIFN_BASELINE_HASH_MISSING', { field }));
  }
  if (baseline?.packages?.length !== baseline?.packageSummary?.topLevelPackageCount || duplicates(baseline?.packages?.map((entry) => entry.name) ?? []).length > 0) failures.push(issue('UIFN_BASELINE_PACKAGE_INVENTORY_INVALID'));
  if (baseline?.tarballs?.length !== 16 || baseline.tarballs.some((entry) => !Number.isInteger(entry.fileCount) || !Number.isInteger(entry.unpackedSize))) failures.push(issue('UIFN_BASELINE_TARBALL_INVENTORY_INVALID'));
  const findingIds = baseline?.auditFindings?.map((entry) => entry.id) ?? [];
  for (let index = 1; index <= 18; index += 1) {
    const id = `F-${String(index).padStart(2, '0')}`;
    if (!findingIds.includes(id)) failures.push(issue('UIFN_BASELINE_FINDING_MISSING', { finding: id }));
  }
  const browser = baseline?.verificationBaselines?.find((entry) => entry.command.includes('verify-uifn-browser'));
  if (browser?.status !== 'failed' || browser?.counts?.failed !== 6) failures.push(issue('UIFN_BASELINE_BROWSER_FAILURE_MISSING'));
  if (!baseline?.additionalOpenIssues?.some((entry) => entry.id === 'UIFN-MANUAL-A11Y-001' && entry.status === 'open')) failures.push(issue('UIFN_BASELINE_MANUAL_A11Y_BLOCKER_MISSING'));
  return failures;
}

function validateSchemaDocuments() {
  const failures = [];
  for (const file of ['program-decisions.schema.json', 'ownership.schema.json', 'defect.schema.json', 'evidence.schema.json']) {
    const schema = readJson(contractPath(file));
    if (schema.$schema !== 'https://json-schema.org/draft/2020-12/schema' || !schema.$id || schema.type !== 'object' || !Array.isArray(schema.required)) {
      failures.push(issue('UIFN_GOVERNANCE_SCHEMA_MALFORMED', { file: contractPath(file) }));
    }
  }
  return failures;
}

function validateEvidenceFixtures() {
  const failures = [];
  const results = [];
  const positive = readJson(contractPath('fixtures/evidence/complete.json'));
  const positiveFailures = validateEvidence(positive, { now: '2026-07-17T13:00:00Z' });
  if (positiveFailures.length > 0) failures.push(issue('UIFN_EVIDENCE_POSITIVE_FIXTURE_FAILED', { failures: positiveFailures }));
  results.push({ fixture: 'complete.json', expected: 'pass', actual: positiveFailures.length === 0 ? 'pass' : 'fail', codes: positiveFailures.map((entry) => entry.code) });

  const negativeNames = ['missing.json', 'stale.json', 'blocked.json', 'malformed.json', 'unsigned.json', 'dirty.json', 'skipped.json', 'not-applicable.json'];
  for (const name of negativeNames) {
    const materialized = materializeEvidenceFixture(name);
    const actualCodes = validateEvidence(materialized.evidence, { now: '2026-07-17T13:00:00Z' }).map((entry) => entry.code);
    const missingCodes = missing(materialized.expectedErrorCodes, actualCodes);
    if (missingCodes.length > 0) failures.push(issue('UIFN_EVIDENCE_NEGATIVE_FIXTURE_NOT_CAUGHT', { fixture: name, missingCodes, actualCodes }));
    results.push({ fixture: name, expected: materialized.expectedErrorCodes, actual: actualCodes, caught: missingCodes.length === 0 });
  }
  return { failures, results };
}

function validateDefectFixtures(policy) {
  const failures = [];
  const p1 = readJson(contractPath('fixtures/defects/p1-intake.json'));
  const calculated = calculateDefectSla(p1, policy);
  if (stableStringify(calculated) !== stableStringify(p1.expected)) failures.push(issue('UIFN_DEFECT_SLA_FIXTURE_MISMATCH', { expected: p1.expected, actual: calculated }));

  const matrix = readJson(contractPath('fixtures/defects/severity-matrix.json'));
  for (const expected of matrix.cases) {
    const actual = policy.severityLevels.find((entry) => entry.id === expected.severity);
    for (const field of ['releaseBlocking', 'exceptionAllowed', 'acknowledgeWithinHours', 'triageWithinHours', 'remediateWithinHours']) {
      if (actual?.[field] !== expected[field]) failures.push(issue('UIFN_DEFECT_SEVERITY_FIXTURE_MISMATCH', { severity: expected.severity, field, expected: expected[field], actual: actual?.[field] ?? null }));
    }
  }

  const expired = readJson(contractPath('fixtures/defects/expired-untriaged-a11y-p1.json'));
  const actualCodes = evaluateDefect(expired, policy, expired.evaluateAt).map((entry) => entry.code);
  if (missing(expired.expectedErrorCodes, actualCodes).length > 0) failures.push(issue('UIFN_DEFECT_NEGATIVE_FIXTURE_NOT_CAUGHT', { expected: expired.expectedErrorCodes, actual: actualCodes }));
  return { failures, p1Sla: calculated, expiredCodes: actualCodes };
}

export function runGovernanceVerification() {
  const decisions = readJson(contractPath('program-decisions.json'));
  const matrix = readJson(contractPath('supported-matrix.json'));
  const ownership = readJson(contractPath('ownership.json'));
  const policy = readJson(contractPath('defect-policy.json'));
  const baseline = readJson(contractPath('baseline.json'));

  const checks = [];
  const runCheck = (id, fn) => {
    const failures = fn();
    checks.push({ id, status: failures.length === 0 ? 'passed' : 'failed', failures });
    return failures;
  };

  const allFailures = [
    ...runCheck('governance-schemas', validateSchemaDocuments),
    ...runCheck('program-decisions-signature', () => validateProgramDecisions(decisions)),
    ...runCheck('supported-matrix-contract', () => validateSupportedMatrix(matrix)),
    ...runCheck('ownership-ledger-and-codeowners', () => validateOwnership(ownership, decisions)),
    ...runCheck('defect-and-expiry-policy', () => validateDefectPolicy(policy)),
    ...runCheck('baseline-inventory-and-fail-verdict', () => validateBaseline(baseline)),
  ];

  const evidenceFixtures = validateEvidenceFixtures();
  checks.push({ id: 'evidence-positive-negative-fixtures', status: evidenceFixtures.failures.length === 0 ? 'passed' : 'failed', failures: evidenceFixtures.failures, fixtures: evidenceFixtures.results });
  allFailures.push(...evidenceFixtures.failures);

  const defectFixtures = validateDefectFixtures(policy);
  checks.push({ id: 'defect-sla-and-expired-triage-fixtures', status: defectFixtures.failures.length === 0 ? 'passed' : 'failed', failures: defectFixtures.failures, p1Sla: defectFixtures.p1Sla, expiredCodes: defectFixtures.expiredCodes });
  allFailures.push(...defectFixtures.failures);

  const ownershipFixture = readJson(contractPath('fixtures/ownership/missing-dom-owner.json'));
  const mutatedOwnership = applyOwnershipFixture(ownership, ownershipFixture);
  const ownerCodes = validateOwnership(mutatedOwnership, decisions, { skipCodeowners: true }).map((entry) => entry.code);
  const ownerMissing = missing(ownershipFixture.expectedErrorCodes, ownerCodes);
  const opsNegativeFailures = [];
  if (ownerMissing.length > 0) opsNegativeFailures.push(issue('UIFN_OWNERSHIP_NEGATIVE_FIXTURE_NOT_CAUGHT', { expected: ownershipFixture.expectedErrorCodes, actual: ownerCodes }));
  if (!defectFixtures.expiredCodes.includes('UIFN_DEFECT_UNTRIAGED_OR_EXPIRED')) opsNegativeFailures.push(issue('UIFN_DEFECT_NEGATIVE_FIXTURE_NOT_CAUGHT'));
  checks.push({ id: 'TV-OPS-001-N', status: opsNegativeFailures.length === 0 ? 'passed' : 'failed', failures: opsNegativeFailures, observedCodes: unique([...ownerCodes, ...defectFixtures.expiredCodes]) });
  allFailures.push(...opsNegativeFailures);

  const opsPositiveFailures = checks.filter((entry) => ['ownership-ledger-and-codeowners', 'defect-sla-and-expired-triage-fixtures'].includes(entry.id) && entry.status === 'failed').flatMap((entry) => entry.failures);
  checks.push({ id: 'TV-OPS-001-P', status: opsPositiveFailures.length === 0 ? 'passed' : 'failed', failures: opsPositiveFailures, coverage: { packages: ownership.packages.length, domServices: ownership.domServices.length, primitiveFamilies: ownership.primitiveFamilies.length, releaseGates: ownership.releaseGates.length, accessibility: ownership.accessibility.length, securityAndPerformance: ownership.securityAndPerformance.length } });
  allFailures.push(...opsPositiveFailures);

  return {
    ok: allFailures.length === 0,
    command: 'verify:uifn-governance',
    schemaVersion: 1,
    phase: 'PHASE_00',
    requirement: 'OPS-001',
    vectors: ['TV-OPS-001-P', 'TV-OPS-001-N'],
    checks,
    failures: allFailures,
    summary: {
      total: checks.length,
      passed: checks.filter((entry) => entry.status === 'passed').length,
      failed: checks.filter((entry) => entry.status === 'failed').length,
      ownedSurfaceCount: ownership.packages.length + ownership.domServices.length + ownership.primitiveFamilies.length + ownership.releaseGates.length + ownership.accessibility.length + ownership.securityAndPerformance.length,
      baselineVerdict: baseline.readiness.verdict,
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = runGovernanceVerification();
  const output = JSON.stringify(result, null, 2);
  if (result.ok) {
    console.log(output);
    process.exit(0);
  }
  console.error(output);
  process.exit(1);
}
