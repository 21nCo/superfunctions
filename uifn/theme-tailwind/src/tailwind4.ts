import { cssVariableName, flattenTokens, PUBLIC_TOKEN_GROUPS, type DesignTokenTheme } from '@uifn/tokens';

const { color, elevation, radius, space, typography } = PUBLIC_TOKEN_GROUPS;
const themeNamespaces = [
  ...Object.entries(color).map(([group, names]) => ['color', ['color', group], names] as const),
  ['text', ['typography', 'size'], typography.size],
  ['radius', ['radius'], radius.value],
  ['spacing', ['space'], space.value],
  ['shadow', ['elevation', 'shadow'], elevation.shadow],
  ['font', ['typography', 'family'], typography.family],
] as const;

/** Themes may leave the focus ring at `initial`, so it falls back to the accent colour. */
export const FOCUS_RING_COLOR =
  'var(--uifn-color-focus-ring, var(--uifn-component-accent, var(--uifn-color-accent-solid, #1d4ed8)))';

/**
 * Tailwind lists shadows and rings in one `box-shadow`, where `none` is invalid and would drop the ring.
 * This adds to the utility Tailwind generates from the alias, and follows the theme active at runtime.
 */
function noneShadowUtility(name: string, variable: string): string[] {
  return [
    `@utility shadow-uifn-${name} {`,
    `  @container style(${variable}: none) {`,
    '    --tw-shadow: 0 0 #0000;',
    '  }',
    '}',
  ];
}

/** Emit Tailwind v4 utility aliases for the supported public tokens in a theme. */
export function themeToTailwind4Css(theme: DesignTokenTheme): string {
  const tokenPaths = new Set(flattenTokens(theme.tokens).map(({ path }) => JSON.stringify(path)));
  const lines = ['@theme inline {'];
  const shadowUtilities: string[] = [];

  for (const [namespace, prefix, names] of themeNamespaces) {
    for (const name of names) {
      const path = [...prefix, name];
      if (!tokenPaths.has(JSON.stringify(path))) continue;
      const suffix = namespace === 'color' ? `${prefix[1]}-${name}` : name;
      const alias = `--${namespace}-uifn-${suffix}`;
      const value = alias === '--color-uifn-focus-ring' ? FOCUS_RING_COLOR : `var(${cssVariableName(path)})`;
      lines.push(`  ${alias}: ${value};`);
      if (namespace === 'shadow') shadowUtilities.push(...noneShadowUtility(suffix, cssVariableName(path)));
    }
  }

  lines.push('}', ...shadowUtilities, '');
  return lines.join('\n');
}
