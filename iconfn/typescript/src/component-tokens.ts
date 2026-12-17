export const strokeProperty = "--iconfn-stroke-width";
export const inheritedStrokeProperty = "--iconfn-inherited-stroke-width";

export function svelteStrokeStyle(token: string, scoped?: string): string {
  // The private property follows caller CSS, including an earlier important
  // declaration. The referenced public UIfn token remains customizable.
  // Scoped artwork is only selected when the caller passes no style.
  const inherited = scoped ? ` + (${scoped} ? " ${inheritedStrokeProperty}: " + ${token} + " !important;" : "")` : "";
  return `style={${token} ? (rest.style ? rest.style + "; " : "") + "${strokeProperty}: " + ${token} + " !important;"${inherited} : rest.style}`;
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
