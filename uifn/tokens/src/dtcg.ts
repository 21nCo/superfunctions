import { UIFnTokenError, isDesignToken, type DesignToken, type TokenTree } from './schema';

export interface DtcgTokenOptions {
  /** Dot-separated group to import. Paths are relative to this group in the result. */
  mode?: string;
  /** When supplied, import only these absolute source paths, with the given destination paths. */
  map?: Readonly<Record<string, string>>;
}

type JsonObject = Record<string, unknown>;
type ImportedType = Exclude<DesignToken['$type'], 'shadow'>;
type Metadata = Pick<DesignToken, '$description' | '$extensions'>;

const CSS_NUMBER = String.raw`[+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?`;
const CSS_CHANNEL = `(${CSS_NUMBER})`;
const HEX = /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i;
const HEX_FALLBACK = /^#[\da-f]{6}$/i;
const ANGLE = '(?:deg|grad|rad|turn)?';
const ALPHA = `${CSS_CHANNEL}%?`;
const RGB_CHANNEL = `${CSS_CHANNEL}%?`;
const commaRgb = (channel: string) => `${channel}\\s*,\\s*${channel}\\s*,\\s*${channel}`;
const CSS_COLORS = [
  new RegExp(`^rgb\\(\\s*(?:${commaRgb(CSS_CHANNEL)}|${commaRgb(`${CSS_CHANNEL}%`)})(?:\\s*,\\s*${ALPHA})?\\s*\\)$`, 'i'),
  new RegExp(`^rgb\\(\\s*${RGB_CHANNEL}\\s+${RGB_CHANNEL}\\s+${RGB_CHANNEL}(?:\\s*/\\s*${ALPHA})?\\s*\\)$`, 'i'),
  new RegExp(`^hsl\\(\\s*${CSS_CHANNEL}${ANGLE}(?:\\s*,\\s*${CSS_CHANNEL}%\\s*,\\s*${CSS_CHANNEL}%(?:\\s*,\\s*${ALPHA})?|\\s+${CSS_CHANNEL}%\\s+${CSS_CHANNEL}%(?:\\s*/\\s*${ALPHA})?)\\s*\\)$`, 'i'),
  new RegExp(`^oklch\\(\\s*(?:${CSS_CHANNEL}%?|none)\\s+(?:${CSS_CHANNEL}%?|none)\\s+(?:${CSS_CHANNEL}${ANGLE}|none)(?:\\s*/\\s*${ALPHA})?\\s*\\)$`, 'i'),
];
const REFERENCE = /^\{([^{}]+)\}$/;
const DIMENSION = new RegExp(`^${CSS_CHANNEL}(?:px|rem)$`, 'i');
const DURATION = new RegExp(`^${CSS_CHANNEL}(?:ms|s)$`, 'i');
// https://www.w3.org/TR/css-syntax-3/#non-ascii-ident-code-point
const FONT_IDENT_START = String.raw`A-Z_\u00B7\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u037D\u037F-\u1FFF\u200C\u200D\u203F\u2040\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\u{10000}-\u{10FFFF}`;
const FONT_IDENT_CHAR = `[-0-9${FONT_IDENT_START}]`;
const FONT_WORD = `(?!(?:default|inherit|initial|unset|revert|revert-layer)(?!${FONT_IDENT_CHAR}))(?:--|-?[${FONT_IDENT_START}])${FONT_IDENT_CHAR}*`;
const FONT_IDENTIFIER = new RegExp(`^${FONT_WORD}$`, 'iu');
const CSS_FONT_NAME = String.raw`(?:"[^"\\\x00-\x1f]+"|'[^'\\\x00-\x1f]+'|${FONT_WORD}(?: +${FONT_WORD})*)`;
const FONT_FAMILY = new RegExp(String.raw`^${CSS_FONT_NAME}(?:\s*,\s*${CSS_FONT_NAME})*$`, 'iu');

function invalid(path: string, message: string): never {
  throw new UIFnTokenError('UIFN_TOKEN_TYPE_INVALID', message, { path: path || '$' });
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function matchesNumbers(value: string, pattern: RegExp): boolean {
  const match = pattern.exec(value);
  return !!match && match.slice(1).every((number) => number === undefined || finite(Number(number)));
}

function colorComponentsInRange(colorSpace: unknown, components: unknown[]): boolean {
  return Array.from(components).every((component, index) => {
    if (component === 'none') return true;
    if (!finite(component) || component < 0) return false;
    if (colorSpace === 'oklch' && index === 1) return true;
    if (colorSpace === 'oklch' && index === 2) return component < 360;
    return component <= 1;
  });
}

function color(value: unknown, path: string): string {
  if (typeof value === 'string') {
    const css = value.trim();
    if (HEX.test(css) || CSS_COLORS.some((pattern) => matchesNumbers(css, pattern))) return css;
  }
  if (isObject(value)) {
    const { colorSpace, components, hex, alpha = 1 } = value;
    if (!Array.isArray(components) || components.length !== 3
      || !colorComponentsInRange(colorSpace, components)
      || !finite(alpha) || alpha < 0 || alpha > 1
      || (hex !== undefined && (typeof hex !== 'string' || !HEX_FALLBACK.test(hex)))) {
      return invalid(path, 'Invalid DTCG color object.');
    }
    const opacity = alpha === 1 ? '' : ` / ${alpha}`;
    if (colorSpace === 'srgb' && typeof hex === 'string') {
      if (alpha === 1) return hex;
      const rgb = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
      return `rgb(${rgb.join(' ')}${opacity})`;
    }
    if (colorSpace === 'oklch') return `oklch(${components.join(' ')}${opacity})`;
    if (colorSpace === 'srgb' || colorSpace === 'srgb-linear' || colorSpace === 'display-p3') {
      return `color(${colorSpace} ${components.join(' ')}${opacity})`;
    }
  }
  return invalid(path, 'Expected a supported CSS color or DTCG color object.');
}

function amount(value: unknown, type: 'dimension' | 'duration', path: string): string {
  if (typeof value === 'string' && matchesNumbers(value.trim(), type === 'dimension' ? DIMENSION : DURATION)) {
    return value.trim();
  }
  const units = type === 'dimension' ? ['px', 'rem'] : ['ms', 's'];
  if (isObject(value) && finite(value.value) && typeof value.unit === 'string' && units.includes(value.unit)) {
    return `${value.value}${value.unit}`;
  }
  return invalid(path, `Invalid DTCG ${type}.`);
}

function fontFamilyName(value: unknown, path: string): string {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    return invalid(path, 'Invalid DTCG font family name.');
  }
  const name = value.trim();
  return FONT_IDENTIFIER.test(name) ? name : `"${name.replace(/["\\]/g, '\\$&')}"`;
}

function fontFamily(value: unknown, path: string): string {
  if (typeof value === 'string') {
    if (FONT_FAMILY.test(value.trim())) return value.trim();
    return fontFamilyName(value, path);
  }
  if (Array.isArray(value) && value.length > 0) return Array.from(value, (entry) => fontFamilyName(entry, path)).join(', ');
  return invalid(path, 'Expected a font family or an array of font family names.');
}

function normaliseValue(type: ImportedType, value: unknown, path: string): DesignToken['$value'] {
  if (type === 'color') return color(value, path);
  if (type === 'dimension' || type === 'duration') return amount(value, type, path);
  if (type === 'fontFamily') return fontFamily(value, path);
  if (type === 'number' && finite(value)) return value;
  if (type === 'cubicBezier' && Array.isArray(value) && value.length === 4 && Array.from(value).every(finite)
    && value[0] >= 0 && value[0] <= 1 && value[2] >= 0 && value[2] <= 1) {
    return `cubic-bezier(${value.join(', ')})`;
  }
  return invalid(path, `Invalid DTCG ${type}.`);
}

function readMetadata(node: JsonObject, path: string): Metadata {
  const metadata: Metadata = {};
  if (Object.hasOwn(node, '$description')) {
    if (typeof node.$description !== 'string') return invalid(path, 'Expected a string $description.');
    metadata.$description = node.$description;
  }
  if (Object.hasOwn(node, '$extensions')) {
    if (!isObject(node.$extensions)) return invalid(path, 'Expected an object for $extensions.');
    if (Object.hasOwn(node.$extensions, 'uifn')) {
      const extension = node.$extensions.uifn;
      if (!isObject(extension)
        || ('decorativeOnly' in extension && typeof extension.decorativeOnly !== 'boolean')
        || ('minimumContrast' in extension && !finite(extension.minimumContrast))
        || ('contrastAgainst' in extension && typeof extension.contrastAgainst !== 'string')
        || ('additionalContrastAgainst' in extension && (!Array.isArray(extension.additionalContrastAgainst) ||
          !Array.from(extension.additionalContrastAgainst).every((target) => typeof target === 'string')))
        || ('fallbackValue' in extension && !isExtensionValue(extension.fallbackValue))
        || ('reducedMotionValue' in extension && !isExtensionValue(extension.reducedMotionValue))) {
        return invalid(path, 'Invalid DTCG $extensions.uifn metadata.');
      }
    }
    metadata.$extensions = node.$extensions;
  }
  return metadata;
}

function isExtensionValue(value: unknown): value is string | number {
  return typeof value === 'string' || finite(value);
}

function declaredType(node: JsonObject, inherited: unknown): unknown {
  return Object.hasOwn(node, '$type') ? node.$type : inherited;
}

function supportedType(type: unknown, path: string): ImportedType {
  if (type === 'color' || type === 'dimension' || type === 'fontFamily' || type === 'duration'
    || type === 'number' || type === 'cubicBezier') return type;
  return invalid(path, 'Expected a supported DTCG $type on the token or an ancestor.');
}

function checkDirectives(node: JsonObject, path: string): void {
  for (const key of ['$root', '$extends', '$ref']) {
    if (Object.hasOwn(node, key)) invalid(path, `Unsupported DTCG property ${key}.`);
  }
}

function checkSegment(segment: string, path: string): void {
  if (!segment || segment.startsWith('$') || /[.{}]/.test(segment)) invalid(path, 'Invalid DTCG path.');
}

function childPath(parent: string, key: string): string {
  return parent ? `${parent}.${key}` : key;
}

function locate(root: JsonObject, path: string): { node: JsonObject; inherited?: unknown } {
  let node = root;
  let inherited: unknown;
  let parent = '';
  for (const key of path.split('.')) {
    checkSegment(key, path);
    checkDirectives(node, parent);
    inherited = declaredType(node, inherited);
    const child = Object.hasOwn(node, key) ? node[key] : undefined;
    if (Object.hasOwn(node, '$value') || !isObject(child)) return invalid(path, 'DTCG path does not exist.');
    node = child;
    parent = childPath(parent, key);
  }
  return { node, inherited };
}

function hasSourceToken(root: JsonObject, path: string): boolean {
  let node: unknown = root;
  for (const key of path.split('.')) {
    if (!isObject(node) || Object.hasOwn(node, '$value') || !Object.hasOwn(node, key)) return false;
    node = node[key];
  }
  return isObject(node) && Object.hasOwn(node, '$value');
}

function setChild(tree: TokenTree, key: string, value: TokenTree | DesignToken): void {
  Object.defineProperty(tree, key, { value, enumerable: true, writable: true, configurable: true });
}

function insert(tree: TokenTree, destination: string, token: DesignToken): void {
  const parts = destination.split('.');
  const leaf = parts.pop()!;
  for (const part of parts) {
    checkSegment(part, destination);
    // Read only properties created on the result tree, never inherited values.
    const existing = Object.getOwnPropertyDescriptor(tree, part);
    const child: TokenTree | DesignToken = existing ? existing.value : {};
    if (isDesignToken(child)) return invalid(destination, 'DTCG destination conflicts with another token.');
    if (!existing) setChild(tree, part, child);
    tree = child;
  }
  checkSegment(leaf, destination);
  if (Object.hasOwn(tree, leaf)) return invalid(destination, 'DTCG destination conflicts with another token.');
  setChild(tree, leaf, token);
}

interface SourceToken {
  node: JsonObject;
  inherited: unknown;
  destination: string;
  alias?: string;
  write: (token: DesignToken) => void;
}

function tokenSource(
  node: JsonObject, inherited: unknown, path: string, destination: string, write: SourceToken['write'],
): SourceToken {
  checkDirectives(node, path);
  if (Object.keys(node).some((key) => !key.startsWith('$'))) {
    return invalid(path, 'DTCG tokens cannot contain child tokens or groups.');
  }
  const value = node.$value;
  const alias = typeof value === 'string' ? REFERENCE.exec(value)?.[1] : undefined;
  if (alias) alias.split('.').forEach((segment) => checkSegment(segment, path));
  return { node, inherited, destination, alias, write };
}

function resolveType(
  path: string, sources: ReadonlyMap<string, SourceToken>, types: Map<string, ImportedType>,
): ImportedType {
  const pending = new Set<string>();
  let current = path;
  while (!types.has(current)) {
    const { node, inherited, alias } = sources.get(current)!;
    if (alias === undefined) {
      types.set(current, supportedType(declaredType(node, inherited), current));
      break;
    }
    if (pending.has(current)) return invalid(current, 'DTCG token references cannot form a cycle.');
    if (!sources.has(alias)) return invalid(current, `DTCG alias target ${alias} is outside the import.`);
    pending.add(current);
    current = alias;
  }
  const type = types.get(current)!;
  for (const alias of pending) {
    const { node } = sources.get(alias)!;
    if (Object.hasOwn(node, '$type') && node.$type !== type) {
      return invalid(alias, 'DTCG alias $type does not match its target.');
    }
    types.set(alias, type);
  }
  return type;
}

/** Import the supported DTCG primitives from JSON text or a decoded JSON object. */
export function parseDtcgTokens(json: unknown, options: DtcgTokenOptions = {}): TokenTree {
  let root = json;
  if (typeof json === 'string') {
    try {
      root = JSON.parse(json);
    } catch {
      return invalid('', 'Expected a valid DTCG JSON document.');
    }
  }
  if (!isObject(root)) return invalid('', 'Expected a DTCG token group.');

  const { mode, map } = options;
  const selected = mode === undefined ? { node: root } : locate(root, mode);
  if (Object.hasOwn(selected.node, '$value')) return invalid(mode ?? '', 'Expected a DTCG token group.');
  checkDirectives(selected.node, mode ?? '');
  const tree: TokenTree = {};
  const sources = new Map<string, SourceToken>();
  if (map) {
    const prefix = mode === undefined ? '' : `${mode}.`;
    for (const [source, target] of Object.entries(map)) {
      if (!source.startsWith(prefix)) return invalid(source, 'DTCG source is outside the selected group.');
      if (typeof target !== 'string') return invalid(source, 'Expected a DTCG destination path.');
      const { node, inherited } = locate(root, source);
      checkDirectives(node, source);
      if (!Object.hasOwn(node, '$value')) return invalid(source, 'Expected a DTCG token.');
      sources.set(source, tokenSource(node, inherited, source, target, (token) => insert(tree, target, token)));
    }
  } else {
    collectGroupTokens(selected, mode ?? '', tree, sources);
  }

  const types = new Map<string, ImportedType>();
  for (const [path, { node, alias, write }] of sources) {
    const type = resolveType(path, sources, types);
    const metadata = readMetadata(node, path);
    const extension = metadata.$extensions?.uifn;
    const remapContrastTarget = (target: string): string => {
      const destination = sources.get(target)?.destination;
      if (destination === undefined && hasSourceToken(root, target)) {
        return invalid(path, 'DTCG contrast target is outside the import.');
      }
      return destination ?? target;
    };
    if (extension?.contrastAgainst || extension?.additionalContrastAgainst) {
      const uifn = { ...extension };
      if (extension.contrastAgainst) uifn.contrastAgainst = remapContrastTarget(extension.contrastAgainst);
      if (extension.additionalContrastAgainst) {
        uifn.additionalContrastAgainst = extension.additionalContrastAgainst.map(remapContrastTarget);
      }
      metadata.$extensions = { ...metadata.$extensions, uifn };
    }
    write({
      $type: type,
      $value: alias ? `{${sources.get(alias)!.destination}}` : normaliseValue(type, node.$value, path),
      ...metadata,
    });
  }
  return tree;
}

function collectGroupTokens(
  selected: { node: JsonObject; inherited?: unknown }, mode: string,
  tree: TokenTree, sources: Map<string, SourceToken>,
): void {
  type Group = typeof selected & { path: string; result: TokenTree; exit?: true };
  const pending: Group[] = [{ ...selected, path: mode, result: tree }];
  const active = new WeakSet<JsonObject>();
  const prefixLength = mode ? mode.length + 1 : 0;
  while (pending.length) {
    const group = pending.pop()!;
    const { node, inherited, path, result } = group;
    if (group.exit) {
      active.delete(node);
      continue;
    }
    if (active.has(node)) return invalid(path, 'DTCG groups cannot be circular.');
    checkDirectives(node, path);
    active.add(node);
    pending.push({ ...group, exit: true });
    const type = declaredType(node, inherited);
    Object.assign(result, readMetadata(node, path));
    for (const [key, child] of Object.entries(node)) {
      if (key.startsWith('$')) continue;
      const source = childPath(path, key);
      checkSegment(key, source);
      if (!isObject(child)) return invalid(source, 'Expected a DTCG token or group.');
      const childResult: TokenTree = {};
      setChild(result, key, childResult);
      if (Object.hasOwn(child, '$value')) {
        sources.set(source, tokenSource(child, type, source, source.slice(prefixLength), (token) => setChild(result, key, token)));
      } else {
        pending.push({ node: child, inherited: type, path: source, result: childResult });
      }
    }
  }
}
