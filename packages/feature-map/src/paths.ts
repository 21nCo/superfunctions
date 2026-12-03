import { pathKinds, type PathKind } from "./types.js";

export const slugPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const customKindPattern = /^custom:[a-z0-9][a-z0-9-]{0,62}$/;

export function isPathKind(kind: string): kind is PathKind {
  return (pathKinds as readonly string[]).includes(kind) || customKindPattern.test(kind);
}

export function isRelativePath(value: string): boolean {
  return !/[\\\0]/.test(value) && !/^[a-zA-Z]:/.test(value) &&
    value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

export function isGlob(value: string): boolean {
  return isRelativePath(value) && !/[{}![\]]/.test(value);
}

// Code unit order keeps path and digest ordering independent of the locale and ICU version.
export function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function subjectId(featureId: string, subFeatureId: string, kind: PathKind): string {
  const id = `${featureId}/${subFeatureId}#${kind}`;
  if (!parseSubjectId(id)) throw new TypeError("Invalid feature map subject ID");
  return id;
}

export function parseSubjectId(id: string): { featureId: string; subFeatureId: string; kind: PathKind } | undefined {
  const match = /^([^/]+)\/([^#]+)#(.+)$/.exec(id);
  if (!match) return undefined;
  const [, featureId, subFeatureId, kind] = match;
  if (!featureId || !subFeatureId || !kind ||
      !slugPattern.test(featureId) || !slugPattern.test(subFeatureId) || !isPathKind(kind)) {
    return undefined;
  }
  return { featureId, subFeatureId, kind };
}

function matchesSegment(pattern: string, value: string): boolean {
  const patternCharacters = Array.from(pattern);
  const valueCharacters = Array.from(value);
  let index = 0;
  let offset = 0;
  let lastStar = -1;
  let starEnd = 0;
  while (offset < valueCharacters.length) {
    const char = patternCharacters[index];
    if (char === "*") {
      lastStar = index++;
      starEnd = offset;
    } else if (char === "?" || char === valueCharacters[offset]) {
      index++;
      offset++;
    } else if (lastStar !== -1) {
      index = lastStar + 1;
      offset = ++starEnd;
    } else {
      return false;
    }
  }
  while (patternCharacters[index] === "*") index++;
  return index === patternCharacters.length;
}

export function matchesGlob(glob: string, path: string): boolean {
  const segments = path.split("/");
  // Entry n means the glob prefix matches the first n path segments.
  let reachable = new Array<boolean>(segments.length + 1).fill(false);
  reachable[0] = true;
  for (const pattern of glob.split("/")) {
    if (pattern === "**") {
      for (let i = 1; i < reachable.length; i++) {
        reachable[i] ||= reachable[i - 1] === true;
      }
    } else {
      const previous = reachable;
      reachable = [false, ...segments.map((segment, i) => previous[i] === true && matchesSegment(pattern, segment))];
    }
  }
  return reachable[segments.length] === true;
}
