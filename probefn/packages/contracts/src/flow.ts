import { z } from 'zod';

import { createProbefnError, type ProbefnError } from './errors.js';

const MAX_WAIT_TIMEOUT_MS = 120_000;
const MAX_TREE_DEPTH = 64;

const identifier = z.string().min(1);
const artifactName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'name must be 1-64 letters, digits, dots, dashes or underscores');

export const macosAppTargetSchema = z.strictObject({
  kind: z.literal('macos-app'),
  bundleId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'bundleId must be letters, digits, dots, dashes or underscores'),
  /** Command-line arguments passed to the application when the flow launches it. */
  arguments: z.array(z.string()).optional(),
  /** Attach to an already running application instead of launching it. */
  attach: z.boolean().optional(),
});

const clickStep = z.strictObject({ command: z.literal('app.click'), identifier });
// The helper rejects empty text and lines over 1 MiB. The cap is a first guard; the client still checks the serialized line (control characters escape to 6 bytes each).
const typeStep = z.strictObject({ command: z.literal('app.type'), identifier: identifier.optional(), text: z.string().min(1).max(200_000) });
// The helper protocol's key and modifier names (macos-helper/PROTOCOL.md, `press`); both are case-insensitive there.
const PRESS_KEY = /^(?:[a-z0-9=\-\][';\\,/.`]|return|enter|tab|space|delete|backspace|escape|esc|forwarddelete|home|end|pageup|pagedown|left|right|up|down|f(?:[1-9]|1[0-2]))$/i;
const PRESS_MODIFIER = /^(?:command|cmd|shift|option|alt|control|ctrl)$/i;
const pressStep = z.strictObject({
  command: z.literal('app.press'),
  key: z.string().regex(PRESS_KEY, 'key must be a single ANSI character or a named key from the helper protocol'),
  modifiers: z.array(z.string().regex(PRESS_MODIFIER, 'modifier must be command (cmd), shift, option (alt) or control (ctrl)')).optional(),
});
const readStep = z.strictObject({ command: z.literal('app.read'), identifier });
const waitStep = z.strictObject({
  command: z.literal('app.wait'),
  identifier,
  condition: z.enum(['exists', 'absent', 'enabled', 'valueEquals']).optional(),
  expected: z.string().min(1).max(200_000).optional(),
  timeoutMs: z.number().int().min(0).max(MAX_WAIT_TIMEOUT_MS).optional(),
}).superRefine((step, context) => {
  if (step.condition === 'valueEquals' && step.expected === undefined) {
    context.addIssue({ code: 'custom', message: 'app.wait with valueEquals requires expected.', path: ['expected'] });
  }
});
const screenshotStep = z.strictObject({ command: z.literal('app.screenshot'), name: artifactName });
const treeStep = z.strictObject({
  command: z.literal('app.tree'),
  name: artifactName,
  identifier: identifier.optional(),
  maxDepth: z.number().int().min(0).max(MAX_TREE_DEPTH).optional(),
});
const quitStep = z.strictObject({ command: z.literal('app.quit') });
const reportStep = z.strictObject({ command: z.literal('report.export'), format: z.enum(['json', 'markdown']).optional() });

export const macosFlowStepSchema = z.discriminatedUnion('command', [
  clickStep, typeStep, pressStep, readStep, waitStep, screenshotStep, treeStep, quitStep, reportStep,
]);

export const macosFlowSchema = z.strictObject({
  version: z.literal(1),
  target: macosAppTargetSchema,
  steps: z.array(macosFlowStepSchema).min(1),
}).superRefine((flow, context) => {
  // An attached application is already running, so arguments could never reach it. They may be secrets: name the field only.
  if (flow.target.attach && flow.target.arguments?.length) {
    context.addIssue({ code: 'custom', message: 'arguments cannot be combined with attach: true', path: ['target', 'arguments'] });
  }
  // Artifacts are named by step name; a repeat would overwrite earlier evidence (and collide on case-insensitive volumes).
  const seen = new Set<string>();
  flow.steps.forEach((step, index) => {
    if (step.command !== 'app.screenshot' && step.command !== 'app.tree') return;
    const key = `${step.command}:${step.name.toLowerCase()}`;
    if (seen.has(key)) context.addIssue({ code: 'custom', message: `${step.command} name "${step.name}" is used twice.`, path: ['steps', index, 'name'] });
    seen.add(key);
  });
});

export type MacosAppTarget = z.infer<typeof macosAppTargetSchema>;
/** What a run stores about its target: launch arguments may be secrets and are never persisted. */
export type PersistedMacosTarget = Omit<MacosAppTarget, 'arguments'>;

/** Projects a target onto the fields that may be written to disk. */
export function persistedMacosTarget(target: PersistedMacosTarget): PersistedMacosTarget {
  return { kind: target.kind, bundleId: target.bundleId, ...(target.attach !== undefined ? { attach: target.attach } : {}) };
}
export type MacosFlowStep = z.infer<typeof macosFlowStepSchema>;
export type MacosFlow = z.infer<typeof macosFlowSchema>;

/** The target of a flow file: browser flows have none, macOS flows name an application. */
export type FlowTarget = MacosAppTarget;

export function isMacosFlow(input: unknown): boolean {
  if (typeof input !== 'object' || input === null) return false;
  const target = (input as { target?: unknown }).target;
  return typeof target === 'object' && target !== null && (target as { kind?: unknown }).kind === 'macos-app';
}

export function parseMacosFlow(input: unknown): MacosFlow {
  const parsed = macosFlowSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw formatFlowError(parsed.error);
}

function formatFlowError(error: z.ZodError): ProbefnError {
  const first = error.issues[0];
  return createProbefnError({
    code: 'E_CONFIG_INVALID',
    message: `Invalid macOS flow: ${first?.path.length ? `${first.path.join('.')}: ` : ''}${first?.message ?? 'validation failed'}.`,
    retryable: false,
    details: { issues: error.issues.slice(0, 20).map(issue => ({ path: issue.path.join('.'), message: issue.message })) },
  });
}
