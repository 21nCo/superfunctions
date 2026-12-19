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

/** Emit Tailwind v4 utility aliases for the supported public tokens in a theme. */
export function themeToTailwind4Css(theme: DesignTokenTheme): string {
  const tokenPaths = new Set(flattenTokens(theme.tokens).map(({ path }) => JSON.stringify(path)));
  const lines = ['@theme inline {'];

  for (const [namespace, prefix, names] of themeNamespaces) {
    for (const name of names) {
      const path = [...prefix, name];
      if (!tokenPaths.has(JSON.stringify(path))) continue;
      const suffix = namespace === 'color' ? `${prefix[1]}-${name}` : name;
      lines.push(`  --${namespace}-uifn-${suffix}: var(${cssVariableName(path)});`);
    }
  }

  lines.push('}', '');
  return lines.join('\n');
}
