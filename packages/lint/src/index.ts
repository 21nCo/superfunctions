/** Runs rule packs over the source of a project that uses Superfunctions. */
export type { Facet, FacetName, LintFile } from './facets.js';
export { formatJson } from './format/json.js';
export { formatText } from './format/text.js';
export { lex, type Entry, type Lexed, type LexOptions, type Range, type SourceAttribute } from './lexer.js';
export type { Matcher } from './match.js';
export { ENGINE_VERSION, type CheckContext, type LintProject, type Pack, type Rule } from './pack.js';
export { runLint, type Finding, type LintOptions } from './run.js';
export { LintConfigurationError } from './severity.js';
