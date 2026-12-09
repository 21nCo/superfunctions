import { attribution } from "../generate/headers.js";
import type { PreparedIcon } from "./index.js";

export function familyComponentData(family: NonNullable<PreparedIcon["family"]>) {
  const entries = Object.entries(family.variants);
  const artwork = Object.fromEntries(entries.map(([variant, { icon, instanceParts, tokenStroke }]) => [
    variant, { parts: instanceParts, viewBox: `0 0 ${icon.width} ${icon.height}`, tokenStroke },
  ]));
  const variants = entries.map(([variant]) => JSON.stringify(variant)).join(" | ");
  return {
    attribution: entries.map(([variant, { license }]) => `${variant}: ${attribution(license)}`),
    declaration: `const artwork = ${JSON.stringify(artwork)};`,
    props: ["variant", "hoverVariant", "activeVariant"].map((name) => `${name}?: ${variants};`),
    selection: `Object.prototype.hasOwnProperty.call(artwork, variant) ? artwork[variant] : artwork[${JSON.stringify(family.default)}]`,
    default: JSON.stringify(family.default),
    hasIds: entries.some(([, { instanceParts }]) => instanceParts.length > 1),
    hasXlink: entries.some(([, { icon }]) => icon.body.includes("xlink:href=")),
    hasTokenStroke: entries.some(([, { tokenStroke }]) => tokenStroke),
  };
}
