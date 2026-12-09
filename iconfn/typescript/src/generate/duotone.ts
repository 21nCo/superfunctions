import type { StrokeElement } from "./stroke.js";

type Paint = "fill" | "stroke";
interface DuotoneRule {
  paint: Paint;
  opacity: RegExp;
  group: ReadonlyMap<string, string | undefined>;
}

const fillGroup = new Map([["fill", "currentColor"]]);
const phosphor: DuotoneRule = {
  paint: "fill",
  opacity: /^0?\.20*$/,
  group: fillGroup,
};
const solarBold: DuotoneRule = {
  paint: "fill",
  opacity: /^0?\.50*$/,
  group: new Map([...fillGroup, ["fill-rule", undefined], ["clip-rule", undefined]]),
};
const solarLine: DuotoneRule = {
  paint: "stroke",
  opacity: solarBold.opacity,
  group: new Map([["fill", "none"], ["stroke", "currentColor"], ["stroke-linecap", undefined],
    ["stroke-linejoin", undefined], ["stroke-width", undefined]]),
};

export function duotoneRule(ref: string): DuotoneRule | undefined {
  if (ref.startsWith("ph:") && ref.endsWith("-duotone")) return phosphor;
  if (ref.startsWith("solar:") && ref.endsWith("-bold-duotone")) return solarBold;
  if (ref.startsWith("solar:") && ref.endsWith("-line-duotone")) return solarLine;
}

const shapes = new Set(["path", "circle", "ellipse", "rect", "line", "polyline", "polygon"]);
const geometry = new Set([
  "d", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "points",
  "width", "height", "pathLength", "fill-rule", "clip-rule",
]);
const strokeGeometry = new Set(["stroke-linecap", "stroke-linejoin", "stroke-width", "stroke-miterlimit"]);

function paintedShape(layer: StrokeElement, rule: DuotoneRule, inheritedPaint: boolean): boolean {
  if (!shapes.has(layer.element) || layer.children?.length ||
    !layer.attributes.every(([name]) => name === rule.paint || name === "opacity" || geometry.has(name) ||
      (rule.paint === "stroke" && strokeGeometry.has(name)))) return false;
  const paint = layer.attributes.find(([name]) => name === rule.paint)?.[1];
  return paint === "currentColor" || (paint === undefined && inheritedPaint);
}

function solarGroupShapes(layer: StrokeElement, fill: string | undefined, inheritedPaint: boolean) {
  if (!layer.children?.length || (fill !== undefined && fill !== "currentColor") ||
    !layer.attributes.every(([name]) => ["fill", "opacity", "fill-rule", "clip-rule"].includes(name))) return;
  const inheritsColor = fill === "currentColor" || inheritedPaint;
  if (layer.children.every((shape) => paintedShape(shape, solarBold, inheritsColor) &&
    shape.attributes.every(([name, value]) => name !== "opacity" || value === "1"))) return layer.children;
}

export function duotoneLayers(roots: StrokeElement[], rule: DuotoneRule): Set<StrokeElement> | undefined {
  const grouped = roots.length === 1 && roots[0].element === "g";
  let layers = roots;
  if (grouped) {
    const group = roots[0];
    const rules = rule.group;
    if (!group.children?.length ||
      !group.attributes.every(([name, value]) => rules.has(name) && (rules.get(name) ?? value) === value) ||
      [...rules].some(([name, value]) => value !== undefined && !group.attributes.some(([key]) => key === name))) return;
    layers = group.children;
  } else if (rule.paint === "stroke") {
    return;
  }
  const secondary = new Set<StrokeElement>();
  let hasPrimary = false;
  for (const layer of layers) {
    const attrs = new Map(layer.attributes);
    const opacity = attrs.get("opacity");
    const isSecondary = opacity !== undefined && rule.opacity.test(opacity);
    if (rule === solarBold && layer.element === "g" && isSecondary) {
      const groupShapes = solarGroupShapes(layer, attrs.get("fill"), grouped);
      if (!groupShapes) return;
      // The group still composites its children together at the original opacity.
      for (const shape of groupShapes) secondary.add(shape);
      continue;
    }
    if (!paintedShape(layer, rule, grouped)) return;
    if (isSecondary) secondary.add(layer);
    else if (opacity === undefined || opacity === "1") hasPrimary = true;
    else return;
  }
  if (secondary.size && hasPrimary) return secondary;
}
