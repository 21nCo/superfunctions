import { isRelativePath, matchesGlob } from "./paths.js";
import type { FeatureMap } from "./types.js";
import schema from "../schema/feature-map.v1.json" with { type: "json" };

export { parseSubjectId, subjectId } from "./paths.js";
export { pathKinds } from "./types.js";
export type { FeatureMap, FeatureMapFailure, FeatureMapResult, FailureCode, PathKind, Proof, SubFeature } from "./types.js";
export { parseFeatureMap, validateFeatureMap, validateFeatureMaps } from "./validate.js";

export const featureMapSchemaV1 = schema;

export function featuresForPaths(maps: readonly FeatureMap[], changedPaths: readonly string[]): {
  features: { featureId: string; subFeatures: string[]; matchedPaths: string[] }[];
  unmapped: string[];
} {
  const paths = [...new Set(changedPaths)].sort();
  const unmatched = new Set(paths);
  const features = [...maps].sort((left, right) => left.id.localeCompare(right.id, "en"))
    .flatMap((map) => {
      const matchedPaths: string[] = [];
      const subFeatures = new Set<string>();
      for (const path of paths) {
        if (!isRelativePath(path)) continue;
        const matchesFeature = map.ownedPaths.some((glob) => matchesGlob(glob, path));
        const narrowerMatches = map.subFeatures.filter((sub) => sub.ownedPaths?.some((glob) => matchesGlob(glob, path)));
        if (!matchesFeature && narrowerMatches.length === 0) continue;
        matchedPaths.push(path);
        unmatched.delete(path);
        const matchingSubs = narrowerMatches.length ? narrowerMatches : map.subFeatures.filter((sub) => !sub.ownedPaths);
        for (const sub of matchingSubs) subFeatures.add(sub.id);
      }
      return matchedPaths.length ? [{ featureId: map.id, subFeatures: [...subFeatures].sort(), matchedPaths }] : [];
    });
  return { features, unmapped: [...unmatched] };
}
