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

const componentAccentVariable = cssVariableName(['component', 'accent']);
const accentSolidVariable = cssVariableName(['color', 'accent', 'solid']);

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

  function assertUnambiguousVariable(cssVariable: string, tokenPath: string): void {
    const paths = pathsByVariable.get(cssVariable);
    if (paths && paths.length > 1) {
      throw new UIFnTokenError('UIFN_TOKEN_PUBLIC_NAME_INVALID', 'Multiple token paths map to the same CSS variable.', {
        cssVariable,
        tokenPath,
      });
    }
  }

  const lines = ['@theme inline {'];

  for (const [namespace, prefix, names] of themeNamespaces) {
    for (const name of names) {
      const path = [...prefix, name];
      const cssVariable = cssVariableName(path);
      const paths = pathsByVariable.get(cssVariable);
      if (!paths?.includes(JSON.stringify(path))) continue;
      const tokenPath = path.join('.');
      assertUnambiguousVariable(cssVariable, tokenPath);
      const suffix = namespace === 'color' ? `${prefix[1]}-${name}` : name;
      const alias = `--${namespace}-uifn-${suffix}`;
      let value = `var(${cssVariable})`;
      if (alias === '--color-uifn-focus-ring') {
        assertUnambiguousVariable(componentAccentVariable, tokenPath);
        assertUnambiguousVariable(accentSolidVariable, tokenPath);
        value = FOCUS_RING_COLOR;
      }
      lines.push(`  ${alias}: ${value};`);
    }
  }

  lines.push('}', '');
  return lines.join('\n');
}
