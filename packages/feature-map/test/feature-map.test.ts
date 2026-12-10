import Ajv2020 from "ajv/dist/2020.js";
import { stringify } from "yaml";
import { describe, expect, it } from "vitest";
import {
  featureMapSchemaV1, featuresForPaths, parseFeatureMap, parseSubjectId, pathKinds, subjectId,
  validateFeatureMap, validateFeatureMaps, type FeatureMap,
} from "../src/index.js";

const proofs = {
  success: { flow: "flows/works.yaml" },
  cancel: { manual: "Close the picker" },
  error: { notApplicable: "Uses a local fixture" },
  empty: { flow: "flows/empty.yaml" },
  persistence: { manual: "Reload the workspace" },
  "custom:retry": { notApplicable: "Non-retryable operation" },
};

const files: FeatureMap = {
  schemaVersion: 1,
  id: "files",
  title: "Files",
  ownedPaths: ["src/files/**"],
  entryPoints: ["Open Files"],
  subFeatures: [
    { id: "browse", title: "Browse", reach: "Open Files", paths: proofs },
    { id: "upload", title: "Upload", reach: "Select Upload", ownedPaths: ["src/files/**/upload?.ts"], paths: proofs },
  ],
};
const sub = files.subFeatures[0]!;
const schema = new Ajv2020({ strict: true }).compile(featureMapSchemaV1);
const markdown = (value: unknown) => `---\n${stringify(value)}---\n\nBody ignored.\n`;

describe("validate feature maps", () => {
  it.each(["\n", "\r\n"])("reads only the front matter with %j line endings", (lineEnding) => {
    const parsed = parseFeatureMap(markdown(files).replaceAll("\n", lineEnding), { path: "docs/features/files.md" });
    expect(parsed).toEqual({ ok: true, map: files, failures: [] });
    expect(schema(files)).toBe(true);
  });

  it("keeps Unicode line separators inside a quoted YAML value", () => {
    const candidate = { ...files, title: "First\u2028---\u2028Second" };
    const text = markdown(files).replace("title: Files", 'title: "First\u2028---\u2028Second"');
    expect(parseFeatureMap(text, { path: "files.md" })).toEqual({ ok: true, map: candidate, failures: [] });
  });

  it.each([
    ["FEATURE_MAP_MISSING_FIELD", "entryPoints", { ...files, entryPoints: undefined }],
    ["FEATURE_MAP_MALFORMED", "subFeatures[0].unexpected", { ...files, subFeatures: [{ ...sub, unexpected: true }] }],
    ["FEATURE_MAP_PATH_KIND_MISSING", "subFeatures[0].paths", { ...files, subFeatures: [{ ...sub, paths: { ...proofs, empty: undefined } }] }],
    ["FEATURE_MAP_PATH_KIND_UNKNOWN", "subFeatures[0].paths.partial", { ...files, subFeatures: [{ ...sub, paths: { ...proofs, partial: { manual: "Try again" } } }] }],
    ["FEATURE_MAP_PROOF_INVALID", "subFeatures[0].paths.success", { ...files, subFeatures: [{ ...sub, paths: { ...proofs, success: { flow: "../escape", manual: "Run" } } }] }],
    ["FEATURE_MAP_GLOB_UNSUPPORTED", "ownedPaths[0]", { ...files, ownedPaths: ["src/{files,views}/**"] }],
  ])("rejects %s with a path", (code, path, value) => {
    const candidate: unknown = JSON.parse(JSON.stringify(value));
    expect(validateFeatureMap(candidate).failures).toEqual([expect.objectContaining({ code, path })]);
    expect(schema(candidate)).toBe(false);
  });

  it.each(["", "/src", "./src", "../src", "src/../hello", "src/./hello", "src//file", "src/", "src\\hello", "src/\0hello", "C:/src", "line\n/../src"])(
    "rejects invalid relative path %j in globs and proof files", (path) => {
      const paths = { ...proofs, success: { flow: path } };
      const badFlow = { ...files, subFeatures: [{ ...sub, paths }] };
      const badGlob = { ...files, ownedPaths: [path] };
      expect(validateFeatureMap(badFlow).failures[0]?.code).toBe("FEATURE_MAP_PROOF_INVALID");
      expect(validateFeatureMap(badGlob).failures[0]?.code).toBe("FEATURE_MAP_GLOB_UNSUPPORTED");
      expect(schema(badFlow)).toBe(false);
      expect(schema(badGlob)).toBe(false);
    },
  );

  it.each(["!src", "src/[a-z]", "src/{one,two}"])("rejects unsupported glob %j", (glob) => {
    const candidate = { ...files, ownedPaths: [glob] };
    expect(validateFeatureMap(candidate).failures[0]?.code).toBe("FEATURE_MAP_GLOB_UNSUPPORTED");
    expect(schema(candidate)).toBe(false);
  });

  it.each([undefined, null, 7, "", [], {}, { ...files, ownedPaths: Array(1) }])("returns failures for malformed input %j", (value) => {
    expect(validateFeatureMap(value).ok).toBe(false);
  });

  it("rejects missing and null top-level members, including null optionals", () => {
    for (const key of Object.keys(files) as (keyof FeatureMap)[]) {
      const { [key]: ignored, ...missing } = files;
      expect(validateFeatureMap(missing).failures[0]?.code, key).toBe("FEATURE_MAP_MISSING_FIELD");
      expect(validateFeatureMap({ ...files, [key]: null }).failures[0]?.code, key).toBe("FEATURE_MAP_MALFORMED");
    }
    expect(validateFeatureMap({ ...files, invariants: null }).ok).toBe(false);
  });

  it("reports three independent failures from one file", () => {
    const candidate = { ...files, title: "", ownedPaths: ["!/invalid"], subFeatures: [{ ...sub, reach: "" }] };
    expect(parseFeatureMap(markdown(candidate), { path: "files.md" }).failures.map((failure) => failure.path))
      .toEqual(["title", "ownedPaths[0]", "subFeatures[0].reach"]);
  });

  it.each(["Introduction\n---\na: b\n---", "---\nvalue: [\n---", "---\na: *missing\n---", "---\nx: 1\nx: 2\n---", "---\n&k title: First\n*k : Second\n---"])(
    "reports invalid YAML or missing leading front matter", (input) => {
      expect(parseFeatureMap(input, { path: "files.md" }).failures[0]?.code).toBe("FEATURE_MAP_PARSE");
    },
  );

  it("reports the file mismatch and duplicate IDs", () => {
    expect(parseFeatureMap(markdown(files), { path: "archive.md" }).failures)
      .toEqual([{ code: "FEATURE_MAP_ID_MISMATCH", path: "id", detail: { file: "archive.md" } }]);
    expect(validateFeatureMaps([files, files])).toEqual({
      ok: false, failures: [{ code: "FEATURE_MAP_DUPLICATE_ID", path: "[1].id" }],
    });
    expect(validateFeatureMaps([files, { ...files, title: "" }]).failures).toEqual([
      { code: "FEATURE_MAP_MALFORMED", path: "[1].title" },
      { code: "FEATURE_MAP_DUPLICATE_ID", path: "[1].id" },
    ]);
    expect(validateFeatureMap({ ...files, subFeatures: [sub, sub] }).failures)
      .toEqual([{ code: "FEATURE_MAP_DUPLICATE_ID", path: "subFeatures[1].id" }]);
  });

  it("validates non-enumerable proofs and sparse map collections", () => {
    const paths = Object.defineProperty({ ...proofs }, "success", { enumerable: false, value: undefined });
    expect(validateFeatureMap({ ...files, subFeatures: [{ ...sub, paths }] }).failures)
      .toEqual([{ code: "FEATURE_MAP_PROOF_INVALID", path: "subFeatures[0].paths.success" }]);
    expect(validateFeatureMaps(Array(1)).failures).toEqual([{ code: "FEATURE_MAP_MALFORMED", path: "[0]" }]);
  });
});

describe("feature impact", () => {
  it("deduplicates and sorts paths, honors narrowing, and reports unmapped paths", () => {
    const previews: FeatureMap = { ...files, id: "previews", ownedPaths: ["src/files/upload1.ts"], subFeatures: [sub] };
    expect(featuresForPaths([previews, files], [
      "unowned.ts", "src/files/upload1.ts", "src/files/nested/upload3.ts", "src/files/index.ts", "src/files/index.ts",
    ])).toEqual({
      features: [
        { featureId: "files", subFeatures: ["browse", "upload"], matchedPaths: ["src/files/index.ts", "src/files/nested/upload3.ts", "src/files/upload1.ts"] },
        { featureId: "previews", subFeatures: ["browse"], matchedPaths: ["src/files/upload1.ts"] },
      ],
      unmapped: ["unowned.ts"],
    });
    expect(featuresForPaths([files], ["src/files/upload1.ts"]).features[0]?.subFeatures).toEqual(["upload"]);
    expect(featuresForPaths([files], ["src/files/upload😀.ts"]).features[0]?.subFeatures).toEqual(["upload"]);
  });

  it.each([...pathKinds, "custom:retry"] as const)("round-trips subject kind %s", (kind) => {
    expect(parseSubjectId(subjectId("files", "upload", kind))).toEqual({ featureId: "files", subFeatureId: "upload", kind });
  });

  it("limits sub-feature ownership to paths owned by the feature", () => {
    const map = { ...files, ownedPaths: ["src/files"], subFeatures: [files.subFeatures[1]!] };
    expect(featuresForPaths([map], ["src/files/upload1.ts"])).toEqual({
      features: [],
      unmapped: ["src/files/upload1.ts"],
    });
  });

  it.each(["files/upload", "files/upload#misc", "/files/upload#success", "files/upload#custom:", "files/upload/#success"])(
    "rejects malformed subject ID %j", (id) => expect(parseSubjectId(id)).toBeUndefined(),
  );
});
