import { colorKeywords } from "@iconify/utils";
import { inheritedStrokeProperty, rootStrokeProperty, strokeProperty, type RootWidth } from "../component-tokens.js";

export interface StrokeElement {
  element: string;
  attributes: Array<[string, string]>;
  children?: StrokeElement[];
}

const paintedElements = new Set(["path", "circle", "ellipse", "line", "polyline", "polygon", "rect"]);
const paintServers = new Set(["linearGradient", "radialGradient"]);
const nonRendering = new Set(["defs", "clipPath", "mask", "linearGradient", "radialGradient"]);
const animations = new Set(["set", "animate", "animateTransform"]);
const strokeLength = /^\+?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?(?:%|px|cm|mm|q|in|pt|pc|em|ex|cap|ch|ic|lh|rem|rex|rcap|rch|ric|rlh|[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max))?$/i;

const singleDisplay = new Set([
  "none", "contents", "inherit", "initial", "unset", "revert", "revert-layer",
  "inline-block", "inline-table", "inline-flex", "inline-grid", "inline-grid-lanes",
  "table-row-group", "table-header-group", "table-footer-group", "table-row", "table-cell",
  "table-column-group", "table-column", "table-caption", "ruby-base", "ruby-text",
  "ruby-base-container", "ruby-text-container", "-webkit-box", "-webkit-inline-box", "-webkit-flex", "-webkit-inline-flex",
]);
const displayOutside = new Set(["block", "inline", "run-in"]);
const displayInside = new Set(["flow", "flow-root", "table", "flex", "grid", "grid-lanes", "ruby", "math"]);

function validDisplay(value: string): boolean {
  const words = value.toLowerCase().split(/[ \t\r\n\f]+/);
  if (words.length === 1 && singleDisplay.has(words[0])) return true;
  const outside = words.filter((word) => displayOutside.has(word));
  const inside = words.filter((word) => displayInside.has(word));
  const listItem = words.includes("list-item");
  return outside.length <= 1 && inside.length <= 1 &&
    words.length === outside.length + inside.length + Number(listItem) &&
    (!listItem || inside.length === 0 || inside[0] === "flow" || inside[0] === "flow-root");
}

function attribute(node: StrokeElement, name: string): string | undefined {
  return node.attributes.find(([key]) => key === name)?.[1];
}

function referenceTarget(node: StrokeElement): string | undefined {
  return (attribute(node, "href") ?? attribute(node, "xlink:href"))?.slice(1);
}

function presentationDeclaration(node: StrokeElement, name: string, valid = (_value: string) => true) {
  const style = attribute(node, "style") ?? "";
  let inline: string | undefined;
  let important = false;
  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon < 0 || declaration.slice(0, colon).trim().toLowerCase() !== name) continue;
    const match = /^\s*([^!]+?)(\s*!\s*important)?\s*$/i.exec(declaration.slice(colon + 1));
    if (!match || !match[1].trim() || (important && !match[2])) continue;
    const value = match[1].trim();
    if (!valid(value) || (name === "display" && !validDisplay(value))) continue;
    // A length is a stroke width, even when written in the stroke declaration.
    if (name === "stroke" && strokeLength.test(value.replace(/^-/, ""))) continue;
    inline = value;
    important = match[2] !== undefined;
  }
  const authored = attribute(node, name)?.trim();
  return { value: inline ?? (authored !== undefined && valid(authored) ? authored : undefined), important, inline: inline !== undefined };
}

function presentationValue(node: StrokeElement, name: string) {
  return presentationDeclaration(node, name).value;
}

function usesCurrentColorStroke(
  node: StrokeElement, inherited: boolean, elementsById: ReadonlyMap<string, StrokeElement>, localUrl: RegExp,
): boolean {
  const paint = presentationValue(node, "stroke");
  if (paint === undefined || /^(inherit|unset)$/i.test(paint)) return inherited;
  if (paint.replace(localUrl, "").trim().toLowerCase() !== "currentcolor") return false;
  for (const [, , id] of paint.matchAll(localUrl)) {
    if (paintServers.has(elementsById.get(id)?.element ?? "")) return false;
  }
  return true;
}

export function hasCurrentColorStroke(
  roots: StrokeElement[], elementsById: ReadonlyMap<string, StrokeElement>, localUrl: RegExp, standalone: boolean,
): boolean {
  const visited = [new Set<StrokeElement>(), new Set<StrokeElement>()];
  const pending = roots.map((node) => ({ node, inherited: false, referenced: false }));
  while (pending.length) {
    const { node, inherited, referenced } = pending.pop()!;
    if (nonRendering.has(node.element) || (node.element === "symbol" && !referenced)) continue;
    if (presentationValue(node, "display")?.toLowerCase() === "none") continue;
    // Paint inherited through a use can differ from paint in the source tree.
    const seen = visited[Number(inherited)];
    if (seen.has(node)) continue;
    seen.add(node);
    const stroke = usesCurrentColorStroke(node, inherited, elementsById, localUrl);
    if (paintedElements.has(node.element) && stroke) return true;
    if (node.element === "use") {
      const href = referenceTarget(node);
      const target = href && elementsById.get(href);
      if (target) pending.push({ node: target, inherited: stroke, referenced: true });
      else if (href && standalone && stroke) return true;
    }
    for (const child of node.children ?? []) pending.push({ node: child, inherited: stroke, referenced: false });
  }
  return false;
}

function literalWidth(value: string): boolean {
  return strokeLength.test(value) ||
    (/^-(?:0+|0*\.0+)(?=[%a-z]|$)/i.test(value) && strokeLength.test(value.slice(1)));
}

export function tokenizedWidth(value: string, scoped = false): string {
  // Invalid widths must stay invalid so the authored cascade still works.
  const width = value.trim();
  return (scoped ? literalWidth(width) : strokeLength.test(width)) ? `var(${strokeProperty}, ${value})` : value;
}

function widthDeclaration(value: string): boolean {
  return literalWidth(value) || /^(?:calc|min|max|clamp)\(.+\)$/is.test(value) ||
    /^(?:inherit|unset|initial|revert|revert-layer)$/i.test(value);
}

function ownWidth(node: StrokeElement): string | undefined {
  const width = presentationDeclaration(node, "stroke-width", widthDeclaration).value;
  return width && !/^(?:inherit|unset)$/i.test(width) ? width : undefined;
}

function complexWidth(width: string | undefined): boolean {
  if (!width || literalWidth(width) || /^initial$/i.test(width)) return false;
  // Expressions outside simple addition or subtraction use the original
  // cascade, which lets the browser decide if a declaration is valid.
  const calc = /^calc\([ \t\r\n\f]*([^\s]+)[ \t\r\n\f]+[+-][ \t\r\n\f]+([^\s]+?)[ \t\r\n\f]*\)$/i.exec(width);
  if (!calc || !literalWidth(calc[1]) || !literalWidth(calc[2])) return true;
  const unit = /[a-z%]+$/i;
  return unit.test(calc[1]) !== unit.test(calc[2]);
}

function hasComplexStyle(value: string): boolean {
  if (/["'{}\[\]]/.test(value)) return true;
  let inFunction = false;
  for (const character of value) {
    if (character === "(") {
      if (inFunction) return true;
      inFunction = true;
    } else if (character === ")") {
      if (!inFunction) return true;
      inFunction = false;
    } else if (character === ";" && inFunction) return true;
  }
  return inFunction;
}

function hasComplexPresentation(node: StrokeElement, localUrl: RegExp, allowNonStrokeReferences = false): boolean {
  // CSS only treats ASCII space characters as whitespace. Keep the legacy
  // cascade for syntax that can mask declaration boundaries.
  return node.attributes.some(([name, value]) => {
    let checked = value;
    if (allowNonStrokeReferences && /^(?:fill|mask|clip-path)$/.test(name)) {
      checked = value.replace(localUrl, "");
    } else if (allowNonStrokeReferences && name === "style") {
      checked = value.replace(/(^|;)([ \t\r\n\f]*(?:fill|mask|clip-path)[ \t\r\n\f]*:[^;]*)/gi,
        (_match, separator: string, declaration: string) => separator + declaration.replace(localUrl, ""));
    }
    return checked.match(localUrl) || (name === "style" && hasComplexStyle(checked)) ||
      (/^(?:style|stroke|stroke-width|display)$/.test(name) && /[^\t\r\n\f\x20-\x7e]/.test(value));
  });
}

function knownStroke(paint: string | undefined): boolean {
  if (paint === undefined) return true;
  return /^(?:none|currentcolor|inherit|unset|initial|transparent|#[a-f0-9]{3,4}|#[a-f0-9]{6}|#[a-f0-9]{8})$/i.test(paint) ||
    (/^[A-Za-z]+$/.test(paint) && Object.hasOwn(colorKeywords, paint.toLowerCase()));
}

/** "root" inherits the width of the SVG root and "ancestor" inherits an authored width. */
type RevealedWidth = "authored" | "ancestor" | "root";

function revealedWidth(own: string | undefined, width: string | undefined): RevealedWidth {
  return own ? "authored" : width === undefined ? "root" : "ancestor";
}

export function revealedStrokeTargets(
  roots: StrokeElement[], elementsById: ReadonlyMap<string, StrokeElement>, localUrl: RegExp,
  definitionWidths = false,
): Map<StrokeElement, RevealedWidth> | undefined {
  type Position = { node: StrokeElement; current: boolean; hidden: boolean; blocked?: boolean; width?: string };
  const targets = new Map<StrokeElement, RevealedWidth>();
  const definitions = new Set<StrokeElement>();
  const uses: Array<Position & { own?: string; target: StrokeElement }> = [];
  const pending: Position[] = roots.map((node) => ({ node, current: false, hidden: false }));
  let includesHidden = false;
  while (pending.length) {
    const { node, current: inherited, hidden: parentHidden, blocked: parentBlocked, width: parentWidth } = pending.pop()!;
    if (node.element === "defs") {
      for (const child of node.children ?? []) {
        if (!paintedElements.has(child.element) || child.children?.length) return;
        definitions.add(child);
      }
      continue;
    }
    if (nonRendering.has(node.element) || node.element === "symbol" || hasComplexPresentation(node, localUrl)) return;
    if (animations.has(node.element)) {
      if (attribute(node, "attributeName") !== "display" || referenceTarget(node) || node.children?.length) return;
      continue;
    }
    const display = presentationDeclaration(node, "display");
    const ownHidden = display.value?.toLowerCase() === "none";
    const blocked = parentBlocked || (ownHidden && display.important);
    const hidden = parentHidden || ownHidden;
    if (!blocked && !knownStroke(presentationValue(node, "stroke"))) return;
    const current = usesCurrentColorStroke(node, inherited, elementsById, localUrl);
    const own = ownWidth(node);
    if (!blocked && complexWidth(own)) return;
    const width = own ?? parentWidth;
    if (node.element === "use") {
      const href = referenceTarget(node);
      const target = href && elementsById.get(href);
      if (!target || node.children?.some((child) => !animations.has(child.element))) return;
      uses.push({ node, current, hidden, blocked, own, width, target });
    } else if (!blocked && paintedElements.has(node.element) && current && (width === undefined || literalWidth(width))) {
      targets.set(node, revealedWidth(own, width));
      includesHidden ||= hidden;
    }
    for (const child of node.children ?? []) pending.push({ node: child, current, hidden, width, blocked });
  }

  const paintByDefinition = new Map<StrokeElement, { paint?: string; width?: string }>();
  const definitionTokens = new Map<StrokeElement, boolean>();
  for (const { node, target, current, hidden, blocked, own, width } of uses) {
    if (!definitions.has(target)) return;
    let definition = paintByDefinition.get(target);
    if (!definition) {
      const paint = presentationValue(target, "stroke");
      if (!knownStroke(paint) || hasComplexPresentation(target, localUrl) || presentationValue(target, "display")?.toLowerCase() === "none") return;
      definition = { paint, width: ownWidth(target) };
      if (complexWidth(definition.width)) return;
      paintByDefinition.set(target, definition);
    }
    const usesToken = definition.paint === undefined || /^(?:inherit|unset)$/i.test(definition.paint)
      ? current : definition.paint.toLowerCase() === "currentcolor";
    if (definition.width !== undefined) {
      // The definition owns this width, so every copy that can render must
      // accept the token before the definition can use it.
      if (!blocked) {
        definitionTokens.set(target, (definitionTokens.get(target) ?? true) && hidden && usesToken && literalWidth(definition.width));
      }
      continue;
    }
    if (!blocked && usesToken && (width === undefined || literalWidth(width))) {
      targets.set(node, revealedWidth(own, width));
      includesHidden ||= hidden;
    }
  }
  if (definitionWidths) {
    for (const [definition, usesToken] of definitionTokens) {
      if (!usesToken) continue;
      targets.set(definition, "authored");
      includesHidden = true;
    }
  }
  return includesHidden ? targets : undefined;
}

/** With stable component markup, enable widths through inline CSS and through each eligible use instance. */
export function componentStrokeTargets(
  roots: StrokeElement[],
  elementsById: ReadonlyMap<string, StrokeElement>,
  localUrl: RegExp,
  visibleToken: boolean,
) {
  type Position = { node: StrokeElement; paint: boolean; hasStroke: boolean; hidden: boolean; width?: string; ownsWidth: boolean };
  type Copy = { chain: readonly StrokeElement[]; source?: string };
  const direct = new Map<StrokeElement, string>();
  const definitions = new Map<StrokeElement, Map<StrokeElement, string>>();
  const uses = new Map<StrokeElement, Map<string, Set<string>>>();
  let inheritedSource: { owner: StrokeElement; source?: string } | undefined;
  let rootWidth: RootWidth | undefined;
  const authoredSources = new Set<string>();
  const definitionNodes = new Set<StrokeElement>();
  const animationTargets = new Set<StrokeElement>();
  let elementCount = 0;
  const collectDefinitions = (node: StrokeElement, defined = false, parent?: StrokeElement): void => {
    elementCount++;
    const insideDefinition = defined || node.element === "defs" || node.element === "symbol";
    if (insideDefinition) definitionNodes.add(node);
    if (animations.has(node.element)) {
      const href = referenceTarget(node);
      const target = href && elementsById.get(href);
      if (target && target !== parent) animationTargets.add(target);
    }
    for (const child of node.children ?? []) collectDefinitions(child, insideDefinition, node);
  };
  for (const node of roots) collectDefinitions(node);
  let hiddenTarget = false;
  let complexReference = false;
  let scopeIndex = 0;
  let gateIndex = 0;

  function position(node: StrokeElement, parent?: Position): Position | undefined {
    if (animationTargets.has(node)) return;
    const display = presentationDeclaration(node, "display");
    const hidden = display.value?.toLowerCase() === "none";
    if (hidden && display.important) return;
    const stroke = presentationValue(node, "stroke");
    if (!knownStroke(stroke) || hasComplexPresentation(node, localUrl, true)) return;
    const width = ownWidth(node);
    const hasStroke = stroke === undefined || /^(?:inherit|unset)$/i.test(stroke)
      ? parent?.hasStroke ?? false : !/^(?:none|initial)$/i.test(stroke);
    return {
      node,
      paint: usesCurrentColorStroke(node, parent?.paint ?? false, elementsById, localUrl),
      hasStroke,
      hidden: !!(parent?.hidden || hidden),
      width: width ?? parent?.width,
      ownsWidth: width !== undefined,
    };
  }

  function hasUnsupportedAnimation(node: StrokeElement) {
    return node.children?.some((child) => {
      if (!animations.has(child.element)) return false;
      const target = referenceTarget(child);
      return attribute(child, "attributeName") !== "display" || (target !== undefined && target !== attribute(node, "id"));
    });
  }

  function hasTokenWidth({ paint, width }: Position): boolean {
    return paint && (width === undefined || literalWidth(width));
  }

  function setUseProperty(node: StrokeElement, property: string, source: string) {
    const properties = uses.get(node) ?? new Map<string, Set<string>>();
    const sources = properties.get(property) ?? new Set<string>();
    sources.add(source);
    properties.set(property, sources);
    uses.set(node, properties);
  }

  function recordInherited(owner: StrokeElement, current: Position, source?: string): boolean {
    if (current.ownsWidth || !current.hasStroke) return true;
    // More than one inheriting copy can need different paint or reveal
    // handling. Keep the original cascade for shared widths, with any style.
    if (inheritedSource) return false;
    inheritedSource = { owner, source: current.width === undefined ? source : undefined };
    return true;
  }

  function traceUse(use: Position, owner: StrokeElement): boolean {
    type Reference = { position: Position; trail: ReadonlySet<StrokeElement>; chain: readonly StrokeElement[] };
    const copies = new Map<StrokeElement, Copy[]>();
    const pending: Reference[] = [{ position: use, trail: new Set(), chain: [] }];
    let remaining = elementCount;
    let complex = false;
    let hasPaint = false;
    while (pending.length) {
      // A shared graph can expand exponentially. Keep unsupported graphs on
      // their original cascade instead of walking an unbounded clone tree.
      if (--remaining < 0) return false;
      const { position: current, trail, chain } = pending.pop()!;
      const { node } = current;
      if (hasUnsupportedAnimation(node)) return false;
      if (paintedElements.has(node.element)) {
        hasPaint ||= current.paint;
        const variants = copies.get(node) ?? [];
        const source = hasTokenWidth(current) ? (current.hidden ? inheritedStrokeProperty : strokeProperty) : undefined;
        if (!recordInherited(owner, current, source)) return false;
        variants.push({ chain, source: current.ownsWidth ? source : undefined });
        copies.set(node, variants);
      }
      if (node.element === "use") {
        const href = referenceTarget(node);
        const source = href && elementsById.get(href);
        if (!source || trail.has(source)) return false;
        if (!definitionNodes.has(source)) return false;
        complex ||= !paintedElements.has(source.element) || ownWidth(source) !== undefined;
        const next = position(source, current);
        if (!next) return false;
        pending.push({ position: next, trail: new Set([...trail, source]), chain: [...chain, node] });
        continue;
      }
      for (const child of node.children ?? []) {
        if (nonRendering.has(child.element) || animations.has(child.element)) continue;
        const next = position(child, current);
        if (!next) return false;
        pending.push({ position: next, trail, chain });
      }
    }
    for (const source of [strokeProperty, inheritedStrokeProperty]) {
      const scope = `--iconfn-use-scope-${++scopeIndex}`;
      let active = false;
      for (const [node, variants] of copies) {
        const otherCopies = variants.filter((copy) => copy.source !== source);
        const otherGates = new Set(otherCopies.flatMap(({ chain }) => chain));
        for (const copy of variants) {
          if (copy.source !== source) continue;
          const { chain } = copy;
          const isolatedGate = chain.find((candidate) => !otherGates.has(candidate));
          // A direct leaf takes its token from the outer use. Nested copies
          // with different paint or visibility reset that leaf's property.
          const directLeaf = !isolatedGate && chain.length === 1 &&
            otherCopies.every((other) => other.chain.length > 1 && other.chain[0] === chain[0]);
          const gate = isolatedGate ?? (directLeaf ? chain[0] : undefined);
          if (!gate) continue;
          const gates = definitions.get(node) ?? new Map<StrokeElement, string>();
          let property = gates.get(gate);
          if (!property) {
            property = `--iconfn-use-stroke-width-${++gateIndex}`;
            gates.set(gate, property);
            definitions.set(node, gates);
          }
          setUseProperty(gate, property, scope);
          if (directLeaf) {
            for (const other of otherCopies) setUseProperty(other.chain[1], property, "initial");
          }
          active = true;
        }
      }
      if (active) {
        setUseProperty(use.node, scope, source);
        authoredSources.add(source);
        hiddenTarget ||= source === inheritedStrokeProperty;
        complexReference ||= complex;
      }
    }
    complexReference ||= complex && hasPaint && visibleToken;
    return true;
  }

  const walk = (node: StrokeElement, owner: StrokeElement, parent?: Position): boolean => {
    if (nonRendering.has(node.element) || node.element === "symbol" || animations.has(node.element)) return true;
    const current = position(node, parent);
    if (!current || hasUnsupportedAnimation(node)) return false;
    if (node.element === "use") {
      return traceUse(current, owner);
    }
    if (paintedElements.has(node.element)) {
      const source = current.hidden ? inheritedStrokeProperty : strokeProperty;
      const eligible = hasTokenWidth(current);
      if (!recordInherited(owner, current, eligible ? source : undefined)) return false;
      if (current.ownsWidth && eligible) {
        direct.set(node, source);
        authoredSources.add(source);
        hiddenTarget ||= current.hidden;
      }
    }
    return (node.children ?? []).every((child) => walk(child, owner, current));
  };
  if (!roots.every((node) => walk(node, node))) return;
  // An inherited token belongs above the paths, so host widths on groups
  // and use elements still cascade.
  if (inheritedSource?.source) {
    const { owner, source } = inheritedSource;
    if (presentationDeclaration(owner, "stroke-width", widthDeclaration).value === undefined) {
      // A caller root width turns off this token and leaves authored widths on it.
      rootWidth = { source, property: authoredSources.has(source) ? rootStrokeProperty : source };
      direct.set(owner, rootWidth.property);
      hiddenTarget ||= source === inheritedStrokeProperty;
    }
  }
  if (complexReference || (hiddenTarget && !visibleToken)) return { direct, definitions, uses, rootWidth };
}

export function scopedWidth(node: StrokeElement, properties: readonly string[]) {
  const { value, important, inline } = presentationDeclaration(node, "stroke-width", widthDeclaration);
  const width = properties.reduceRight((fallback, property) => `var(${property}, ${fallback})`, value ?? "inherit");
  return { width, important, inline };
}
