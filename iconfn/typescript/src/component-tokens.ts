export const strokeProperty = "--iconfn-stroke-width";
export const inheritedStrokeProperty = "--iconfn-inherited-stroke-width";
/** Separates widths inherited from the root when authored widths share their token. */
export const rootStrokeProperty = "--iconfn-root-stroke-width";
/** Carries the token from one use element to the width that its definition owns. */
export const definitionStrokeProperty = "--iconfn-definition-stroke-width";

/** The one width in a scoped component body that inherits from the SVG root. */
export interface RootWidth {
  source: string;
  property: string;
}

export interface StrokeDeclaration {
  property: string;
  /** Leave the token unset when the caller supplies a style. */
  unlessStyle?: boolean;
  /** Leave the token unset when the caller supplies a root stroke width. */
  unlessWidth?: boolean;
}

/** List the private properties that carry a stroke token into scoped artwork. */
export function strokeDeclarations(
  mode: "legacy" | "revealed" | "visible", rootWidth?: RootWidth,
): StrokeDeclaration[] {
  if (mode === "legacy") return [{ property: strokeProperty }, { property: inheritedStrokeProperty, unlessWidth: true }];
  const declarations: StrokeDeclaration[] = [
    ...(mode === "visible" ? [{ property: strokeProperty }] : []),
    // Without visible tokens, the component already checks the caller's style.
    { property: inheritedStrokeProperty, unlessStyle: mode === "visible" },
  ];
  if (!rootWidth) return declarations;
  const source = declarations.find(({ property }) => property === rootWidth.source);
  return rootWidth.property === rootWidth.source
    ? declarations.map((declaration) => declaration === source ? { ...declaration, unlessWidth: true } : declaration)
    : [...declarations, { ...source, property: rootWidth.property, unlessWidth: true }];
}

export function componentIdPrefix(name: string, timedIds: boolean): string {
  return timedIds ? `iconfn_${name.replace(/[^a-z0-9_]/gi, "_")}_` : `iconfn-${name}-`;
}

export function svelteStrokeStyle(token: string, declarations: readonly StrokeDeclaration[] = [{ property: strokeProperty }]): string {
  // The private property follows caller CSS, including an earlier important
  // declaration. The referenced public UIfn token remains customizable.
  const values = declarations.map(({ property, unlessStyle, unlessWidth }, index) => {
    const value = `"${index ? " " : ""}${property}: " + ${token} + " !important;"`;
    const conditions = [...(unlessStyle ? ["rest.style == null"] : []), ...(unlessWidth ? ['rest["stroke-width"] == null'] : [])];
    return conditions.length ? `(${conditions.join(" && ")} ? ${value} : "")` : value;
  });
  return `style={${token} ? (rest.style ? rest.style + "; " : "") + ${values.join(" + ")} : rest.style}`;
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
