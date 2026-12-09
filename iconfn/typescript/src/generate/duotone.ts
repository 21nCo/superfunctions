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
const solarBold: DuotoneRule = { paint: "fill", opacity: /^0?\.50*$/, group: fillGroup };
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
  for (const layer of layers) {
    if (!shapes.has(layer.element) || layer.children?.length ||
      !layer.attributes.every(([name]) => name === rule.paint || name === "opacity" || geometry.has(name) ||
        (rule.paint === "stroke" && strokeGeometry.has(name)))) return;
    const attrs = new Map(layer.attributes);
    const paint = attrs.get(rule.paint);
    if (paint !== "currentColor" && (paint !== undefined || !grouped)) return;
    const opacity = attrs.get("opacity");
    if (opacity !== undefined) {
      if (rule.opacity.test(opacity)) secondary.add(layer);
      else if (opacity !== "1") return;
    }
  }
  if (secondary.size && secondary.size < layers.length) return secondary;
}
