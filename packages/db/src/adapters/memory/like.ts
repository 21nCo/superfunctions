import type { LikeOperator } from '../../adapter/icontains.js';

/**
 * Match all of `text`: `%` is any sequence, `_` is one character, and every other
 * character is itself. Takes each part between two `%` at its first place that
 * fits, so no pattern makes it backtrack.
 */
export function likeMatches(text: string, pattern: string): boolean {
  const fits = (part: string, start: number): boolean => {
    for (let i = 0; i < part.length; i += 1) {
      if (part[i] !== '_' && part[i] !== text[start + i]) return false;
    }
    return true;
  };

  const [first, ...parts] = pattern.split('%');
  const last = parts.pop();
  if (last === undefined) return text.length === first.length && fits(first, 0);

  const end = text.length - last.length;
  if (first.length > end || !fits(first, 0) || !fits(last, end)) return false;
  let position = first.length;
  for (const part of parts) {
    while (position + part.length <= end && !fits(part, position)) position += 1;
    position += part.length;
    if (position > end) return false;
  }
  return true;
}

/** Memory semantics: a stored value that is not a string matches no operator, negated or not. */
export function like(stored: unknown, operator: LikeOperator, pattern: string | symbol): boolean {
  if (typeof stored !== 'string' || typeof pattern !== 'string') return false;
  const matches = operator.endsWith('ilike')
    ? likeMatches(stored.toLowerCase(), pattern.toLowerCase())
    : likeMatches(stored, pattern);
  return operator.startsWith('not_') ? !matches : matches;
}
