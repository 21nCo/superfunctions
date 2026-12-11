import type { ContextManifest, ContextSource, ReviewPolicy, SourceReference } from "../types.js";

export const CODE_REFERENCES_ADAPTER_ID = "code-references";
export const CODE_REFERENCES_SOURCE_PREFIX = `${CODE_REFERENCES_ADAPTER_ID}:`;

/** Code-reference review context is never a requirement or waiver authority. */
export function isReviewContextSource(source: Pick<ContextSource, "id">): boolean {
  return source.id.startsWith(CODE_REFERENCES_SOURCE_PREFIX);
}

/**
 * A source must be available, carry content, and have a type accepted by policy.
 * The reference must cite a literal excerpt or a valid one-based line range.
 */
export function sourceReferenceChecker(context: ContextManifest | undefined, policy: ReviewPolicy): (ref: SourceReference) => boolean {
  const sources = new Map(context?.sources.map(source => [source.id, source]) ?? []);
  return (ref: SourceReference): boolean => {
    const source = sources.get(ref.sourceId);
    if (!source || isReviewContextSource(source) || source.status !== "available" || !source.content || !policy.sourceAuthority.acceptedTypes.includes(source.type) || (source.type === "comment" && !policy.sourceAuthority.commentsMayClarify)) return false;
    if (ref.excerpt) return source.content.includes(ref.excerpt) && ref.excerpt.trim().length > 0;
    const match = /^L(\d+)(?:-L?(\d+))?$/.exec(ref.anchor);
    return !!match && Number(match[1]) > 0 && Number(match[2] ?? match[1]) >= Number(match[1]) && Number(match[2] ?? match[1]) <= source.content.split(/\r?\n/).length;
  };
}
