import { UIFnTokenError, validateTokenTheme, type DesignTokenThemeInput } from '@uifn/tokens';
import type { ErrorObject } from 'ajv';

import { failure, formatVersion, unsupportedVersion } from './migrations';
import type { DesignCatalog, DesignDiagnostic, DesignNode, DesignResult, DesignV1, JsonValue } from './types';
import validateSchema from './validate-schema-v1.generated.cjs';

const MAX_SLOTS = 256;

function pointer(parent: string, segment: string | number): string {
  return `${parent}/${String(segment).replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

function schemaDiagnostic(error: ErrorObject): DesignDiagnostic {
  const { instancePath, keyword, params, message } = error;
  if (keyword === 'required') return { path: pointer(instancePath, params.missingProperty), reason: 'Required field is missing.' };
  if (keyword === 'additionalProperties') return { path: pointer(instancePath, params.additionalProperty), reason: 'Unknown field.' };
  if (keyword === 'propertyNames') return { path: pointer(instancePath, params.propertyName), reason: 'Slot name must not be empty.' };
  return { path: instancePath, reason: message ?? `Invalid value (${keyword}).` };
}

function themeError(error: unknown): DesignDiagnostic {
  const reason = error instanceof Error ? error.message : 'Invalid UIfn token theme.';
  const tokenPath = error instanceof UIFnTokenError ? error.details?.path : undefined;
  const path = typeof tokenPath === 'string' && tokenPath
    ? tokenPath.split('.').reduce(pointer, '/theme/tokens')
    : '/theme/tokens';
  return { path, reason };
}

function checkTheme(theme: DesignTokenThemeInput): { ok: true; names: Set<string> } | { ok: false; diagnostic: DesignDiagnostic } {
  try {
    return { ok: true, names: new Set(validateTokenTheme(theme).publicNames) };
  } catch (error) {
    return { ok: false, diagnostic: themeError(error) };
  }
}

function isTokenReference(value: JsonValue): value is { $token: string } {
  return value !== null && typeof value === 'object' && Object.hasOwn(value, '$token');
}

function checkNodes(
  nodes: readonly DesignNode[],
  primitiveIds: ReadonlySet<string>,
  tokenNames: ReadonlySet<string> | undefined,
  diagnostics: DesignDiagnostic[],
): void {
  const slots = new Set<string>();
  function visit(children: readonly DesignNode[], parent: string): void {
    children.forEach((node, index) => {
      const path = pointer(parent, index);
      if (node.kind === 'component') {
        if (!primitiveIds.has(node.primitive)) {
          diagnostics.push({ path: `${path}/primitive`, reason: 'Unknown canonical UIfn primitive ID.' });
        }
        for (const [prop, value] of Object.entries(node.props ?? {})) {
          if (tokenNames && isTokenReference(value) && !tokenNames.has(value.$token)) {
            diagnostics.push({ path: `${pointer(`${path}/props`, prop)}/$token`, reason: 'Unknown UIfn theme token name.' });
          }
        }
        for (const [name, nested] of Object.entries(node.slots ?? {})) {
          visit(nested, pointer(`${path}/slots`, name));
        }
      } else if (node.kind === 'alternatives') {
        if (slots.has(node.slot)) {
          diagnostics.push({ path: `${path}/slot`, reason: 'Alternative slot names must be unique in the file.' });
        } else if (slots.size >= MAX_SLOTS) {
          diagnostics.push({ path: `${path}/slot`, reason: `A file supports at most ${MAX_SLOTS} alternative slots.` });
        }
        slots.add(node.slot);
        const names = new Set<string>();
        node.alternatives.forEach((alternative, alternativeIndex) => {
          const choice = `${path}/alternatives/${alternativeIndex}`;
          if (names.has(alternative.name)) {
            diagnostics.push({ path: `${choice}/name`, reason: 'Alternative names must be unique within their group.' });
          }
          names.add(alternative.name);
          visit(alternative.nodes, `${choice}/nodes`);
        });
        if (!names.has(node.default)) {
          diagnostics.push({ path: `${path}/default`, reason: 'Default must name an alternative in this group.' });
        }
      }
    });
  }
  visit(nodes, '/nodes');
}

/** Validate a parsed v1 document using a caller-supplied canonical catalog. */
export function validateDesign(input: unknown, catalog: DesignCatalog): DesignResult<DesignV1> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return failure('', 'Expected a design document object.');
  }
  if (formatVersion(input) !== 1) return unsupportedVersion();
  try {
    if (!validateSchema(input)) {
      const diagnostics = (validateSchema.errors ?? [])
        .filter((error) => error.keyword !== 'if' && error.propertyName === undefined)
        .map(schemaDiagnostic);
      return { ok: false, diagnostics };
    }
    const diagnostics: DesignDiagnostic[] = [];
    if (input.catalogVersion !== catalog.catalogVersion) {
      diagnostics.push({ path: '/catalogVersion', reason: 'Version does not match the supplied UIfn catalog.' });
    }
    const theme = checkTheme(input.theme);
    if (!theme.ok) diagnostics.push(theme.diagnostic);
    checkNodes(input.nodes, new Set(catalog.primitives.map(({ id }) => id)), theme.ok ? theme.names : undefined, diagnostics);
    return diagnostics.length ? { ok: false, diagnostics } : { ok: true, design: input };
  } catch (error) {
    if (error instanceof RangeError) return failure('', 'Design document nesting exceeds the validator capacity.');
    throw error;
  }
}
