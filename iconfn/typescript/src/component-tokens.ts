export const strokeProperty = "--iconfn-stroke-width";
export const inheritedStrokeProperty = "--iconfn-inherited-stroke-width";

export function componentIdPrefix(name: string, timedIds: boolean): string {
  return timedIds ? `iconfn_${name.replace(/[^a-z0-9_]/gi, "_")}_` : `iconfn-${name}-`;
}

export function svelteStrokeStyle(token: string, property = strokeProperty, revealWithVisibleStroke = false): string {
  // The private property follows caller CSS, including an earlier important
  // declaration. The referenced public UIfn token remains customizable.
  const revealed = revealWithVisibleStroke
    ? ` + (rest.style == null ? " ${inheritedStrokeProperty}: " + ${token} + " !important;" : "")` : "";
  return `style={${token} ? (rest.style ? rest.style + "; " : "") + "${property}: " + ${token} + " !important;"${revealed} : rest.style}`;
}

// Emit the lookup into each component so generated icons remain standalone.
export const sizeLookup = `function resolveSize(size: string | number) {
  switch (size) {
    case "sm": return "var(--uifn-icon-size-sm, 0.875rem)";
    case "md": return "var(--uifn-icon-size-md, 1rem)";
    case "lg": return "var(--uifn-icon-size-lg, 1.25rem)";
    default: return size;
  }
}`;

export const strokeLookup = `function resolveStroke(stroke: string | null | undefined) {
  if (stroke === "regular") return "var(--uifn-icon-stroke-regular, 1.75)";
  if (stroke === "strong") return "var(--uifn-icon-stroke-strong, 2.25)";
  return undefined;
}`;
