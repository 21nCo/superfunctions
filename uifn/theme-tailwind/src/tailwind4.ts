import { cssVariableName, flattenTokens, PUBLIC_TOKEN_GROUPS, UIFnTokenError, type DesignTokenTheme } from '@uifn/tokens';

const { color, elevation, radius, space, typography } = PUBLIC_TOKEN_GROUPS;
const themeNamespaces = [
  ...Object.entries(color).map(([group, names]) => ['color', ['color', group], names] as const),
  ['text', ['typography', 'size'], typography.size],
  ['radius', ['radius'], radius.value],
  ['spacing', ['space'], space.value],
  ['shadow', ['elevation', 'shadow'], elevation.shadow],
  ['font', ['typography', 'family'], typography.family],
] as const;

const componentAccentPath = ['component', 'accent'];
const accentSolidPath = ['color', 'accent', 'solid'];
const componentAccentVariable = cssVariableName(componentAccentPath);
const accentSolidVariable = cssVariableName(accentSolidPath);

/** Themes may leave the focus ring at `initial`, so it falls back to the accent colour. */
export const FOCUS_RING_COLOR =
  `var(--uifn-color-focus-ring, var(${componentAccentVariable}, var(${accentSolidVariable}, #1d4ed8)))`;

/** Emit Tailwind v4 utility aliases for the supported public tokens in a theme. */
export function themeToTailwind4Css(theme: DesignTokenTheme): string {
  const pathsByVariable = new Map<string, string[]>();
  for (const { path } of flattenTokens(theme.tokens)) {
    const variable = cssVariableName(path);
    const paths = pathsByVariable.get(variable) ?? [];
    paths.push(JSON.stringify(path));
    pathsByVariable.set(variable, paths);
  }

  function assertCanonicalVariable(cssVariable: string, path: string[]): void {
    const paths = pathsByVariable.get(cssVariable);
    if (!paths || (paths.length === 1 && paths[0] === JSON.stringify(path))) return;

    const message = paths.length > 1
      ? 'Multiple token paths map to the same CSS variable.'
      : 'A noncanonical token path maps to the same CSS variable.';
    throw new UIFnTokenError('UIFN_TOKEN_PUBLIC_NAME_INVALID', message, {
      cssVariable,
      tokenPath: path.join('.'),
    });
  }

  const lines = ['@theme inline {'];

  for (const [namespace, prefix, names] of themeNamespaces) {
    for (const name of names) {
      const path = [...prefix, name];
      const cssVariable = cssVariableName(path);
      const paths = pathsByVariable.get(cssVariable);
      if (!paths?.includes(JSON.stringify(path))) continue;
      assertCanonicalVariable(cssVariable, path);
      const suffix = namespace === 'color' ? `${prefix[1]}-${name}` : name;
      const alias = `--${namespace}-uifn-${suffix}`;
      let value = `var(${cssVariable})`;
      if (alias === '--color-uifn-focus-ring') {
        assertCanonicalVariable(componentAccentVariable, componentAccentPath);
        assertCanonicalVariable(accentSolidVariable, accentSolidPath);
        value = FOCUS_RING_COLOR;
      }
      lines.push(`  ${alias}: ${value};`);
    }
  }

  lines.push('}', '');
  return lines.join('\n');
}
