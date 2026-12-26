/** Bounds on one SARIF log. Counts per run follow common SARIF ingestion limits; a log over any bound is refused, never cut. */
export const SARIF_LIMITS = Object.freeze({
  bytes: 32 * 1024 * 1024,
  depth: 64,
  /** Containers and separators in the document, which bounds the memory parsing it can take. */
  values: 2_000_000,
  runs: 20,
  extensions: 100,
  rules: 25_000,
  results: 25_000,
  identifierCharacters: 1024,
});

export type SarifObject = Readonly<Record<string, unknown>>;

/** A rule descriptor. Its ID may repeat within a component, where an index tells the rules apart; its GUID may not. */
export type SarifRule = SarifObject & { readonly id: string; readonly guid?: string };

export interface SarifComponent {
  readonly name: string;
  readonly guid?: string;
  readonly rules: readonly SarifRule[];
  readonly source: SarifObject;
}

/** A result that names its rule by at least one of `ruleId`, `ruleIndex` and `rule`. The references are not resolved here. */
export type SarifResult = SarifObject & {
  readonly guid?: string;
  readonly ruleId?: string;
  readonly ruleIndex?: number;
  readonly rule?: SarifObject;
  readonly message: SarifObject;
  readonly locations?: readonly SarifObject[];
  readonly suppressions?: readonly SarifObject[];
};

export interface SarifRun {
  readonly driver: SarifComponent;
  readonly extensions: readonly SarifComponent[];
  readonly results: readonly SarifResult[];
  /** The run as parsed. Its members have the types the format gives them; property bags and unknown members are not checked. */
  readonly source: SarifObject;
}

export interface SarifEnvelope {
  readonly version: "2.1.0";
  readonly runs: readonly SarifRun[];
}

export type SarifFailureReason =
  | "over-budget"
  | "invalid-encoding"
  | "invalid-json"
  | "duplicate-member"
  | "unsupported-version"
  | "unsupported-form"
  | "invalid-envelope"
  | "duplicate-identifier"
  | "tool-failed";

/** `path` is a JSON Pointer of fixed member names and indexes, so a failure never repeats text from the log. */
export type SarifReadResult =
  | { readonly status: "read"; readonly envelope: SarifEnvelope }
  | { readonly status: "failed"; readonly reason: SarifFailureReason; readonly path: string };

class SarifFailure extends Error {
  readonly reason: SarifFailureReason;
  readonly path: string;

  constructor(reason: SarifFailureReason, path: string) {
    super(reason);
    this.reason = reason;
    this.path = path;
  }
}

function fail(reason: SarifFailureReason, path = ""): never {
  throw new SarifFailure(reason, path);
}

const identifierPattern = /^(?=.*\S)[^\p{Cc}\p{Cs}]+$/u;
const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Every member that the published schema defines, from sarif-schema-2.1.0.json of SARIF 2.1.0 errata 01. A type is a
 * scalar, another definition or "=" and the allowed values. A leading "!" marks a required member, and a trailing "[]",
 * "[+]" or "{}" a list, a list with at least one entry or a map by names the log chooses.
 *
 * Left out on purpose: `properties`, the bag each definition has for a tool's own content; members the schema does not
 * define, which are ignored; and the formats of URIs and times and the uniqueness of list entries, which lose no result.
 */
export const SARIF_DEFINITIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  log: { $schema: "text", version: "!=2.1.0", runs: "!run[]", inlineExternalProperties: "unsupported" },
  address: {
    absoluteAddress: "index", relativeAddress: "integer", length: "integer", kind: "text", name: "text", fullyQualifiedName: "text",
    offsetFromParent: "integer", index: "index", parentIndex: "index",
  },
  artifact: {
    description: "message", location: "artifactLocation", parentIndex: "index", offset: "count", length: "index",
    roles: "=analysisTarget|attachment|responseFile|resultFile|standardStream|tracedFile|unmodified|modified|added|deleted|renamed|uncontrolled|driver|extension|translation|taxonomy|policy|referencedOnCommandLine|memoryContents|directory|userSpecifiedConfiguration|toolSpecifiedConfiguration|debugOutputFile[]",
    mimeType: "mediaType", contents: "artifactContent", encoding: "text", sourceLanguage: "text", hashes: "text{}", lastModifiedTimeUtc: "text",
  },
  artifactChange: { artifactLocation: "!artifactLocation", replacements: "!replacement[+]" },
  artifactContent: { text: "text", binary: "text", rendered: "multiformatMessageString" },
  artifactLocation: { uri: "text", uriBaseId: "text", index: "index", description: "message" },
  attachment: { description: "message", artifactLocation: "!artifactLocation", regions: "region[]", rectangles: "rectangle[]" },
  codeFlow: { message: "message", threadFlows: "!threadFlow[+]" },
  configurationOverride: { configuration: "!reportingConfiguration", descriptor: "!reportingDescriptorReference" },
  conversion: { tool: "!tool", invocation: "invocation", analysisToolLogFiles: "artifactLocation[]" },
  edge: { id: "!text", label: "message", sourceNodeId: "!text", targetNodeId: "!text" },
  edgeTraversal: { edgeId: "!text", message: "message", finalState: "multiformatMessageString{}", stepOverEdgeCount: "count" },
  exception: { kind: "text", message: "text", stack: "stack", innerExceptions: "exception[]" },
  fix: { description: "message", artifactChanges: "!artifactChange[+]" },
  graph: { description: "message", nodes: "node[]", edges: "edge[]" },
  graphTraversal: {
    runGraphIndex: "index", resultGraphIndex: "index", description: "message", initialState: "multiformatMessageString{}",
    immutableState: "multiformatMessageString{}", edgeTraversals: "edgeTraversal[]",
  },
  invocation: {
    commandLine: "text", arguments: "text[]", responseFiles: "artifactLocation[]", startTimeUtc: "text", endTimeUtc: "text", exitCode: "integer",
    ruleConfigurationOverrides: "configurationOverride[]", notificationConfigurationOverrides: "configurationOverride[]",
    toolExecutionNotifications: "notification[]", toolConfigurationNotifications: "notification[]", exitCodeDescription: "text",
    exitSignalName: "text", exitSignalNumber: "integer", processStartFailureMessage: "text", executionSuccessful: "!flag", machine: "text",
    account: "text", processId: "integer", executableLocation: "artifactLocation", workingDirectory: "artifactLocation",
    environmentVariables: "text{}", stdin: "artifactLocation", stdout: "artifactLocation", stderr: "artifactLocation",
    stdoutStderr: "artifactLocation",
  },
  location: {
    id: "index", physicalLocation: "physicalLocation", logicalLocations: "logicalLocation[]", message: "message", annotations: "region[]",
    relationships: "locationRelationship[]",
  },
  locationRelationship: { target: "!count", kinds: "text[]", description: "message" },
  logicalLocation: { name: "text", index: "index", fullyQualifiedName: "text", decoratedName: "text", parentIndex: "index", kind: "text" },
  message: { text: "text", markdown: "text", id: "text", arguments: "text[]" },
  multiformatMessageString: { text: "!text", markdown: "text" },
  node: { id: "!text", label: "message", location: "location", children: "node[]" },
  notification: {
    locations: "location[]", message: "!message", level: "=none|note|warning|error", threadId: "integer", timeUtc: "text", exception: "exception",
    descriptor: "reportingDescriptorReference", associatedRule: "reportingDescriptorReference",
  },
  physicalLocation: { address: "address", artifactLocation: "artifactLocation", region: "region", contextRegion: "region" },
  rectangle: { top: "number", left: "number", bottom: "number", right: "number", message: "message" },
  region: {
    startLine: "position", startColumn: "position", endLine: "position", endColumn: "position", charOffset: "index", charLength: "count",
    byteOffset: "index", byteLength: "count", snippet: "artifactContent", message: "message", sourceLanguage: "text",
  },
  replacement: { deletedRegion: "!region", insertedContent: "artifactContent" },
  reportingDescriptor: {
    id: "!text", deprecatedIds: "text[]", guid: "guid", deprecatedGuids: "guid[]", name: "text", deprecatedNames: "text[]",
    shortDescription: "multiformatMessageString", fullDescription: "multiformatMessageString", messageStrings: "multiformatMessageString{}",
    defaultConfiguration: "reportingConfiguration", helpUri: "text", help: "multiformatMessageString",
    relationships: "reportingDescriptorRelationship[]",
  },
  reportingConfiguration: { enabled: "flag", level: "=none|note|warning|error", rank: "rank", parameters: "bag" },
  reportingDescriptorReference: { id: "text", index: "index", guid: "guid", toolComponent: "toolComponentReference" },
  reportingDescriptorRelationship: { target: "!reportingDescriptorReference", kinds: "text[]", description: "message" },
  result: {
    ruleId: "text", ruleIndex: "index", rule: "reportingDescriptorReference", kind: "=notApplicable|pass|fail|review|open|informational",
    level: "=none|note|warning|error", message: "!message", analysisTarget: "artifactLocation", locations: "location[]", guid: "guid",
    correlationGuid: "guid", occurrenceCount: "position", partialFingerprints: "text{}", fingerprints: "text{}", stacks: "stack[]",
    codeFlows: "codeFlow[]", graphs: "graph[]", graphTraversals: "graphTraversal[]", relatedLocations: "location[]", suppressions: "suppression[]",
    baselineState: "=new|unchanged|updated|absent", rank: "rank", attachments: "attachment[]", hostedViewerUri: "text", workItemUris: "text[]",
    provenance: "resultProvenance", fixes: "fix[]", taxa: "reportingDescriptorReference[]", webRequest: "webRequest", webResponse: "webResponse",
  },
  resultProvenance: {
    firstDetectionTimeUtc: "text", lastDetectionTimeUtc: "text", firstDetectionRunGuid: "guid", lastDetectionRunGuid: "guid",
    invocationIndex: "index", conversionSources: "physicalLocation[]",
  },
  run: {
    tool: "!tool", invocations: "invocation[]", conversion: "conversion", language: "language", versionControlProvenance: "versionControlDetails[]",
    originalUriBaseIds: "artifactLocation{}", artifacts: "artifact[]", logicalLocations: "logicalLocation[]", graphs: "graph[]", results: "result[]",
    automationDetails: "runAutomationDetails", runAggregates: "runAutomationDetails[]", baselineGuid: "guid", redactionTokens: "text[]",
    defaultEncoding: "text", defaultSourceLanguage: "text", newlineSequences: "text[+]", columnKind: "=utf16CodeUnits|unicodeCodePoints",
    externalPropertyFileReferences: "unsupported", threadFlowLocations: "threadFlowLocation[]", taxonomies: "toolComponent[]", addresses: "address[]",
    translations: "toolComponent[]", policies: "toolComponent[]", webRequests: "webRequest[]", webResponses: "webResponse[]",
    specialLocations: "specialLocations",
  },
  runAutomationDetails: { description: "message", id: "text", guid: "guid", correlationGuid: "guid" },
  specialLocations: { displayBase: "artifactLocation" },
  stack: { message: "message", frames: "!stackFrame[]" },
  stackFrame: { location: "location", module: "text", threadId: "integer", parameters: "text[]" },
  suppression: { guid: "guid", kind: "!=inSource|external", status: "=accepted|underReview|rejected", justification: "text", location: "location" },
  threadFlow: {
    id: "text", message: "message", initialState: "multiformatMessageString{}", immutableState: "multiformatMessageString{}",
    locations: "!threadFlowLocation[+]",
  },
  threadFlowLocation: {
    index: "index", location: "location", stack: "stack", kinds: "text[]", taxa: "reportingDescriptorReference[]", module: "text",
    state: "multiformatMessageString{}", nestingLevel: "count", executionOrder: "index", executionTimeUtc: "text",
    importance: "=important|essential|unimportant", webRequest: "webRequest", webResponse: "webResponse",
  },
  tool: { driver: "!toolComponent", extensions: "toolComponent[]" },
  toolComponent: {
    guid: "guid", name: "!text", organization: "text", product: "text", productSuite: "text", shortDescription: "multiformatMessageString",
    fullDescription: "multiformatMessageString", fullName: "text", version: "text", semanticVersion: "text", dottedQuadFileVersion: "fileVersion",
    releaseDateUtc: "text", downloadUri: "text", informationUri: "text", globalMessageStrings: "multiformatMessageString{}",
    notifications: "reportingDescriptor[]", rules: "reportingDescriptor[]", taxa: "reportingDescriptor[]", locations: "artifactLocation[]",
    language: "language", contents: "=localizedData|nonLocalizedData[]", isComprehensive: "flag", localizedDataSemanticVersion: "text",
    minimumRequiredLocalizedDataSemanticVersion: "text", associatedComponent: "toolComponentReference", translationMetadata: "translationMetadata",
    supportedTaxonomies: "toolComponentReference[]",
  },
  toolComponentReference: { name: "text", index: "index", guid: "guid" },
  translationMetadata: {
    name: "!text", fullName: "text", shortDescription: "multiformatMessageString", fullDescription: "multiformatMessageString", downloadUri: "text",
    informationUri: "text",
  },
  versionControlDetails: {
    repositoryUri: "!text", revisionId: "text", branch: "text", revisionTag: "text", asOfTimeUtc: "text", mappedTo: "artifactLocation",
  },
  webRequest: {
    index: "index", protocol: "text", version: "text", target: "text", method: "text", headers: "text{}", parameters: "text{}",
    body: "artifactContent",
  },
  webResponse: {
    index: "index", protocol: "text", version: "text", statusCode: "integer", reasonPhrase: "text", headers: "text{}", body: "artifactContent",
    noResponseReceived: "flag",
  },
};

/** Definitions that need at least one, or exactly one, of some members. */
export const SARIF_ALTERNATIVES: Readonly<Record<string, { readonly atLeastOne?: readonly string[]; readonly exactlyOne?: readonly string[] }>> = {
  graphTraversal: { exactlyOne: ["runGraphIndex", "resultGraphIndex"] },
  message: { atLeastOne: ["text", "id"] },
  physicalLocation: { atLeastOne: ["address", "artifactLocation"] },
  region: { atLeastOne: ["startLine", "charOffset", "byteOffset"] },
  reportingDescriptorReference: { atLeastOne: ["index", "guid", "id"] },
};

const LIST_LIMITS: Readonly<Record<string, number>> = {
  run: SARIF_LIMITS.runs, toolComponent: SARIF_LIMITS.extensions, reportingDescriptor: SARIF_LIMITS.rules, result: SARIF_LIMITS.results,
};

/** Bound nesting and size before anything is parsed. Returns the number of object members the text spells out. */
function scanStructure(bytes: Uint8Array): number {
  let depth = 0;
  let values = 0;
  let members = 0;
  let inString = false;
  for (let index = 0; index < bytes.length; index++) {
    const byte = bytes[index];
    if (inString) {
      if (byte === 0x5c) index++; // A backslash escapes the next byte.
      else if (byte === 0x22) inString = false;
      continue;
    }
    switch (byte) {
      case 0x22: inString = true; break;
      case 0x5b: case 0x7b: // [ {
        if (++depth > SARIF_LIMITS.depth) fail("over-budget");
        values++;
        break;
      case 0x5d: case 0x7d: depth--; break; // ] }
      case 0x2c: values++; break; // ,
      case 0x3a: members++; break; // :
    }
    if (values > SARIF_LIMITS.values) fail("over-budget");
  }
  return members;
}

/** Recursion is bounded by the depth limit that `scanStructure` enforces. */
function countMembers(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
  let members = Array.isArray(value) ? 0 : children.length;
  for (const child of children) members += countMembers(child);
  return members;
}

function parse(input: Uint8Array): unknown {
  const { length } = input;
  if (length > SARIF_LIMITS.bytes) fail("over-budget");
  if (length === 0) fail("invalid-json"); // Also a view whose buffer was detached, which cannot be copied.
  // Scan and decode one private copy of the checked length, so a shared buffer cannot change or grow in between.
  const bytes = new Uint8Array(new Uint8Array(input.buffer, input.byteOffset, length));
  const members = scanStructure(bytes);
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return fail("invalid-encoding"); }
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { return fail("invalid-json"); }
  // JSON.parse keeps only the last of repeated members, so a second "results" could hide the first.
  if (countMembers(value) !== members) fail("duplicate-member");
  return value;
}

function object(value: unknown, path: string): SarifObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail("invalid-envelope", path);
  return value as SarifObject;
}

function list(value: unknown, path: string, limit = Infinity): readonly SarifObject[] {
  if (!Array.isArray(value)) return fail("invalid-envelope", path);
  if (value.length > limit) fail("over-budget", path);
  for (const [index, entry] of value.entries()) object(entry, `${path}/${index}`);
  return value as SarifObject[];
}

function identifier(value: unknown, path: string): string {
  if (typeof value !== "string") return fail("invalid-envelope", path);
  // The length comes first: matching the pattern against very long text can exhaust the stack.
  if (value.length > SARIF_LIMITS.identifierCharacters) fail("over-budget", path);
  if (!identifierPattern.test(value)) fail("invalid-envelope", path);
  return value;
}

/** Validate an optional GUID and record it in `seen`, the scope it must be unique in. */
function guid(owner: SarifObject, path: string, seen?: Set<string>): string | undefined {
  const value = owner.guid;
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !guidPattern.test(value)) return fail("invalid-envelope", `${path}/guid`);
  const key = value.toLowerCase();
  if (seen?.has(key)) fail("duplicate-identifier", `${path}/guid`);
  seen?.add(key);
  return value;
}

function hasIndex(value: unknown, path: string): boolean {
  if (value === undefined) return false;
  if (!Number.isSafeInteger(value) || (value as number) < -1) fail("invalid-envelope", path);
  return value !== -1; // -1 is the format's default for "no index".
}

function isScalar(value: unknown, type: string): boolean {
  const number = typeof value === "number" ? value : NaN;
  switch (type) {
    case "text": return typeof value === "string";
    case "flag": return typeof value === "boolean";
    case "number": return Number.isFinite(number);
    case "rank": return number >= -1 && number <= 100;
    case "integer": return Number.isInteger(number);
    case "index": return Number.isInteger(number) && number >= -1;
    case "count": return Number.isInteger(number) && number >= 0;
    case "position": return Number.isInteger(number) && number >= 1;
  }
  if (typeof value !== "string") return false;
  switch (type) {
    case "guid": return guidPattern.test(value);
    case "language": return /^[a-z]{2}(?:-[a-z]{2})?$/i.test(value);
    // These two match the same text as the schema's patterns, without their backtracking on long input.
    case "mediaType": return /[^/]\/./.test(value);
    case "fileVersion": return /[0-9]\.[0-9]+\.[0-9]+\.[0-9]/.test(value);
    default: return type.startsWith("=") && type.slice(1).split("|").includes(value);
  }
}

/** Check what the schema cannot say about a list of descriptors: usable IDs, and GUIDs that are unique in the list. */
function checkDescriptors(descriptors: readonly SarifObject[], path: string): void {
  const guids = new Set<string>();
  for (const [index, descriptor] of descriptors.entries()) {
    identifier(descriptor.id, `${path}/${index}/id`);
    guid(descriptor, `${path}/${index}`, guids);
  }
}

/** The member `key` of `owner`. A result's rule takes the ID and index it leaves out from the result (SARIF 3.27.7). */
function memberOf(owner: SarifObject, type: string, key: string): unknown {
  const value = owner[key];
  if (type !== "result" || key !== "rule" || typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return { id: owner.ruleId, index: owner.ruleIndex, ...value };
}

/** The path of the first part of `value` that is not of `type`. Recursion is bounded by the depth limit on the text. */
function malformed(value: unknown, type: string, path: string): string | undefined {
  if (type.endsWith("[]") || type.endsWith("[+]")) {
    const entry = type.slice(0, type.lastIndexOf("["));
    if (!Array.isArray(value) || (type.endsWith("[+]") && !value.length)) return path;
    if (value.length > (LIST_LIMITS[entry] ?? Infinity)) fail("over-budget", path);
    for (let index = 0; index < value.length; index++) {
      const at = malformed(value[index], entry, `${path}/${index}`);
      if (at !== undefined) return at;
    }
    if (entry === "reportingDescriptor") checkDescriptors(value, path);
    return undefined;
  }
  const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
  // The names in a map are text from the log, so the path stops at the map.
  if (type.endsWith("{}")) return isObject && Object.values(value).every(entry => malformed(entry, type.slice(0, -2), path) === undefined) ? undefined : path;
  if (type === "bag") return isObject ? undefined : path;
  if (!Object.hasOwn(SARIF_DEFINITIONS, type)) return isScalar(value, type) ? undefined : path;
  if (!isObject) return path;

  const owner = value as SarifObject;
  for (const [key, member] of Object.entries(SARIF_DEFINITIONS[type])) {
    const required = member.startsWith("!");
    if (owner[key] === undefined) {
      if (required) return `${path}/${key}`;
      continue;
    }
    if (member === "unsupported") fail("unsupported-form", `${path}/${key}`);
    const at = malformed(memberOf(owner, type, key), required ? member.slice(1) : member, `${path}/${key}`);
    if (at !== undefined) return at;
  }
  if (type === "toolComponent") identifier(owner.name, `${path}/name`);
  const { atLeastOne, exactlyOne } = SARIF_ALTERNATIVES[type] ?? {};
  if (atLeastOne && !atLeastOne.some(key => owner[key] !== undefined)) return path;
  return exactlyOne && exactlyOne.filter(key => owner[key] !== undefined).length !== 1 ? path : undefined;
}

function readComponent(value: unknown, path: string, seen: Set<string>): SarifComponent {
  const source = object(value, path);
  const name = identifier(source.name, `${path}/name`);
  const componentGuid = guid(source, path, seen);
  const rules = source.rules === undefined ? [] : list(source.rules, `${path}/rules`, SARIF_LIMITS.rules);
  return { name, ...(componentGuid === undefined ? {} : { guid: componentGuid }), rules: rules as readonly SarifRule[], source };
}

/** Read the driver and extensions of the tool that made the run, or of the converter that translated it. */
function readTool(value: unknown, path: string): Pick<SarifRun, "driver" | "extensions"> {
  const tool = object(value, path);
  const guids = new Set<string>();
  const driver = readComponent(tool.driver, `${path}/driver`, guids);
  const extensions = tool.extensions === undefined ? [] : list(tool.extensions, `${path}/extensions`, SARIF_LIMITS.extensions)
    .map((extension, index) => readComponent(extension, `${path}/extensions/${index}`, guids));
  if ([driver, ...extensions].reduce((total, { rules }) => total + rules.length, 0) > SARIF_LIMITS.rules) fail("over-budget", path);
  return { driver, extensions };
}

function checkResult(result: SarifObject, path: string, seen: Set<string>): void {
  guid(result, path, seen);
  let identified = hasIndex(result.ruleIndex, `${path}/ruleIndex`);
  if (result.ruleId !== undefined) {
    identifier(result.ruleId, `${path}/ruleId`);
    identified = true;
  }
  if (result.rule !== undefined) {
    const rule = object(result.rule, `${path}/rule`);
    if (rule.id !== undefined) identifier(rule.id, `${path}/rule/id`);
    const indexed = hasIndex(rule.index, `${path}/rule/index`);
    const referenced = guid(rule, `${path}/rule`) !== undefined;
    if (rule.toolComponent !== undefined) {
      const component = object(rule.toolComponent, `${path}/rule/toolComponent`);
      if (component.name !== undefined) identifier(component.name, `${path}/rule/toolComponent/name`);
      hasIndex(component.index, `${path}/rule/toolComponent/index`);
      guid(component, `${path}/rule/toolComponent`);
    }
    identified ||= rule.id !== undefined || indexed || referenced;
  }
  // Converters may leave out the rule, but such a result has no stable identity to report or suppress it by.
  if (!identified) fail("unsupported-form", path);
}

function checkInvocation(value: unknown, path: string): void {
  const { executionSuccessful } = object(value, path);
  if (typeof executionSuccessful !== "boolean") fail("invalid-envelope", `${path}/executionSuccessful`);
  if (!executionSuccessful) fail("tool-failed", `${path}/executionSuccessful`);
}

function readRun(run: SarifObject, path: string, seenRuns: Set<string>, seenResults: Set<string>): SarifRun {
  // Externalized properties can hold the results or rules, which this reader would then report as missing or empty.
  if (run.externalPropertyFileReferences !== undefined) fail("unsupported-form", `${path}/externalPropertyFileReferences`);
  if (run.automationDetails !== undefined) {
    const details = object(run.automationDetails, `${path}/automationDetails`);
    // The format allows an empty ID here, which says no more than leaving it out.
    if (details.id !== undefined && details.id !== "") identifier(details.id, `${path}/automationDetails/id`);
    guid(details, `${path}/automationDetails`, seenRuns);
  }
  if (run.invocations !== undefined) {
    for (const [index, invocation] of list(run.invocations, `${path}/invocations`).entries()) checkInvocation(invocation, `${path}/invocations/${index}`);
  }
  if (run.conversion !== undefined) {
    const conversion = object(run.conversion, `${path}/conversion`);
    readTool(conversion.tool, `${path}/conversion/tool`);
    if (conversion.invocation !== undefined) checkInvocation(conversion.invocation, `${path}/conversion/invocation`);
  }

  const { driver, extensions } = readTool(run.tool, `${path}/tool`);

  // Absent or null results mean the scan did not produce any, which is not the same as finding nothing.
  const results = list(run.results, `${path}/results`, SARIF_LIMITS.results);
  for (const [index, result] of results.entries()) checkResult(result, `${path}/results/${index}`, seenResults);
  return { driver, extensions, results: results as readonly SarifResult[], source: run };
}

/**
 * Read a gate's SARIF 2.1.0 output. The bytes are untrusted: anything malformed, unsupported or over a bound is a
 * failure, so only a log whose every run lists its results can be read as having none. Rule references, messages and
 * locations are checked against the format but not resolved.
 */
export function readSarifEnvelope(bytes: Uint8Array): SarifReadResult {
  try {
    const log = object(parse(bytes), "");
    if (log.version !== "2.1.0") fail("unsupported-version", "/version");
    if (log.inlineExternalProperties !== undefined) fail("unsupported-form", "/inlineExternalProperties");
    const runs = list(log.runs, "/runs", SARIF_LIMITS.runs);
    // A log without runs is valid SARIF, but it does not show that a tool ran.
    if (!runs.length) fail("unsupported-form", "/runs");
    const seenRuns = new Set<string>();
    const seenResults = new Set<string>();
    const read = runs.map((run, index) => readRun(run, `/runs/${index}`, seenRuns, seenResults));
    // Metadata that no caller reads is checked too, so no malformed log can pass for one without results.
    const at = malformed(log, "log", "");
    if (at !== undefined) fail("invalid-envelope", at);
    return { status: "read", envelope: { version: "2.1.0", runs: read } };
  } catch (error) {
    if (error instanceof SarifFailure) return { status: "failed", reason: error.reason, path: error.path };
    throw error;
  }
}
