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
const ANGLE = '(?:deg|grad|rad|turn)?';
const ALPHA = `${CSS_CHANNEL}%?`;
const RGB_CHANNEL = `${CSS_CHANNEL}%?`;
const CSS_COLORS = [
  new RegExp(`^rgb\\(\\s*${RGB_CHANNEL}(?:\\s*,\\s*${RGB_CHANNEL}\\s*,\\s*${RGB_CHANNEL}(?:\\s*,\\s*${ALPHA})?|\\s+${RGB_CHANNEL}\\s+${RGB_CHANNEL}(?:\\s*/\\s*${ALPHA})?)\\s*\\)$`, 'i'),
  new RegExp(`^hsl\\(\\s*${CSS_CHANNEL}${ANGLE}(?:\\s*,\\s*${CSS_CHANNEL}%\\s*,\\s*${CSS_CHANNEL}%(?:\\s*,\\s*${ALPHA})?|\\s+${CSS_CHANNEL}%\\s+${CSS_CHANNEL}%(?:\\s*/\\s*${ALPHA})?)\\s*\\)$`, 'i'),
  new RegExp(`^oklch\\(\\s*${CSS_CHANNEL}%?\\s+${CSS_CHANNEL}%?\\s+${CSS_CHANNEL}${ANGLE}(?:\\s*/\\s*${ALPHA})?\\s*\\)$`, 'i'),
];
const REFERENCE = /^\{([^{}]+)\}$/;
const DIMENSION = new RegExp(`^${CSS_CHANNEL}(?:px|rem)$`, 'i');
const DURATION = new RegExp(`^${CSS_CHANNEL}(?:ms|s)$`, 'i');
const FONT_NAME = /^[-_\p{L}\p{N}]+(?: +[-_\p{L}\p{N}]+)*$/u;
const FONT_FAMILY = /^(?:"[^"\\\x00-\x1f]+"|'[^'\\\x00-\x1f]+'|[-_\p{L}\p{N}]+(?: +[-_\p{L}\p{N}]+)*)(?:\s*,\s*(?:"[^"\\\x00-\x1f]+"|'[^'\\\x00-\x1f]+'|[-_\p{L}\p{N}]+(?: +[-_\p{L}\p{N}]+)*))*$/u;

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

function color(value: unknown, path: string): string {
  if (typeof value === 'string') {
    const css = value.trim();
    if (HEX.test(css) || CSS_COLORS.some((pattern) => matchesNumbers(css, pattern))) return css;
  }
  if (isObject(value)) {
    const { colorSpace, components, hex, alpha = 1 } = value;
    if (!Array.isArray(components) || components.length !== 3 || !Array.from(components).every(finite)
      || !finite(alpha) || alpha < 0 || alpha > 1
      || (hex !== undefined && (typeof hex !== 'string' || !HEX.test(hex)))) {
      return invalid(path, 'Invalid DTCG color object.');
    }
    const opacity = alpha === 1 ? '' : ` / ${alpha}`;
    if (colorSpace === 'srgb' && typeof hex === 'string') {
      if (alpha === 1 || hex.length === 5 || hex.length === 9) return hex;
      const rgb = hex.length === 4 ? [...hex.slice(1)].map((digit) => digit + digit).join('') : hex.slice(1);
      const byte = Math.round(alpha * 255).toString(16).padStart(2, '0');
      return `#${rgb}${byte}`;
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

function fontFamily(value: unknown, path: string): string {
  if (typeof value === 'string' && FONT_FAMILY.test(value.trim())) return value.trim();
  if (Array.isArray(value) && value.length > 0) {
    return Array.from(value, (entry) => {
      if (typeof entry !== 'string' || !FONT_NAME.test(entry.trim())) {
        return invalid(path, 'Invalid DTCG font family name.');
      }
      const name = entry.trim();
      return name.includes(' ') ? `"${name}"` : name;
    }).join(', ');
  }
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
    metadata.$extensions = node.$extensions;
  }
  return metadata;
}

function readType(node: JsonObject, inherited: ImportedType | undefined, path: string): ImportedType | undefined {
  if (!Object.hasOwn(node, '$type')) return inherited;
  const type = node.$type;
  if (type === 'color' || type === 'dimension' || type === 'fontFamily' || type === 'duration'
    || type === 'number' || type === 'cubicBezier') return type;
  return invalid(path, 'Unsupported DTCG $type.');
}

function checkSegment(segment: string, path: string): void {
  if (!segment || segment.startsWith('$') || /[.{}]/.test(segment)) invalid(path, 'Invalid DTCG path.');
}

function childPath(parent: string, key: string): string {
  return parent ? `${parent}.${key}` : key;
}

function locate(root: JsonObject, path: string): { node: JsonObject; inherited?: ImportedType } {
  let node = root;
  let inherited: ImportedType | undefined;
  let parent = '';
  for (const key of path.split('.')) {
    checkSegment(key, path);
    inherited = readType(node, inherited, parent);
    const child = Object.hasOwn(node, key) ? node[key] : undefined;
    if (Object.hasOwn(node, '$value') || !isObject(child)) return invalid(path, 'DTCG path does not exist.');
    node = child;
    parent = childPath(parent, key);
  }
  return { node, inherited };
}

function setChild(tree: TokenTree, key: string, value: TokenTree | DesignToken): void {
  Object.defineProperty(tree, key, { value, enumerable: true, writable: true, configurable: true });
}

function insert(tree: TokenTree, destination: string, token: DesignToken): void {
  const parts = destination.split('.');
  const leaf = parts.pop()!;
  for (const part of parts) {
    checkSegment(part, destination);
    if (!Object.hasOwn(tree, part)) setChild(tree, part, {});
    const child = tree[part];
    if (isDesignToken(child)) return invalid(destination, 'DTCG destination conflicts with another token.');
    tree = child;
  }
  checkSegment(leaf, destination);
  if (Object.hasOwn(tree, leaf)) return invalid(destination, 'DTCG destination conflicts with another token.');
  setChild(tree, leaf, token);
}

function readToken(node: JsonObject, type: ImportedType | undefined, path: string, mapReference: (target: string) => string): DesignToken {
  if (!type) return invalid(path, 'Expected a DTCG token $type on the token or an ancestor.');
  const value = node.$value;
  const alias = typeof value === 'string' ? REFERENCE.exec(value) : null;
  if (alias) alias[1].split('.').forEach((segment) => checkSegment(segment, path));
  return {
    $type: type,
    $value: alias ? `{${mapReference(alias[1])}}` : normaliseValue(type, value, path),
    ...readMetadata(node, path),
  };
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
  const prefix = mode === undefined ? '' : `${mode}.`;
  const destination = (path: string): string => map && Object.hasOwn(map, path)
    ? map[path]
    : !map && prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
  const tree: TokenTree = {};

  if (map) {
    for (const [source, target] of Object.entries(map)) {
      if (!source.startsWith(prefix)) return invalid(source, 'DTCG source is outside the selected group.');
      const { node, inherited } = locate(root, source);
      if (!Object.hasOwn(node, '$value')) return invalid(source, 'Expected a DTCG token.');
      insert(tree, target, readToken(node, readType(node, inherited, source), source, destination));
    }
    return tree;
  }

  type Group = typeof selected & { path: string; result: TokenTree; exit?: true };
  const pending: Group[] = [{ ...selected, path: mode ?? '', result: tree }];
  const active = new WeakSet<JsonObject>();
  while (pending.length) {
    const group = pending.pop()!;
    const { node, inherited, path, result } = group;
    if (group.exit) {
      active.delete(node);
      continue;
    }
    if (active.has(node)) return invalid(path, 'DTCG groups cannot be circular.');
    active.add(node);
    pending.push({ ...group, exit: true });
    const type = readType(node, inherited, path);
    Object.assign(result, readMetadata(node, path));
    for (const [key, child] of Object.entries(node)) {
      if (key.startsWith('$')) continue;
      const source = childPath(path, key);
      checkSegment(key, source);
      if (!isObject(child)) return invalid(source, 'Expected a DTCG token or group.');
      if (Object.hasOwn(child, '$value')) {
        setChild(result, key, readToken(child, readType(child, type, source), source, destination));
      } else {
        const childResult: TokenTree = {};
        setChild(result, key, childResult);
        pending.push({ node: child, inherited: type, path: source, result: childResult });
      }
    }
  }
  return tree;
}
