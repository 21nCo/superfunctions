export type TokenType =
  | 'color'
  | 'dimension'
  | 'duration'
  | 'number'
  | 'shadow'
  | 'fontFamily'
  | 'cubicBezier';

export interface DesignToken {
  $type: TokenType;
  $value: string | number;
  $description?: string;
  $extensions?: {
    uifn?: {
      decorativeOnly?: boolean;
      contrastAgainst?: string;
      additionalContrastAgainst?: readonly string[];
      minimumContrast?: number;
      fallbackValue?: string | number;
      /** A non-negative duration with an explicit `ms` or `s` unit. */
      reducedMotionValue?: string;
    };
  };
}

export type TokenTree = {
  [key: string]: TokenTree | DesignToken;
};

export interface DesignTokenTheme {
  $schema?: string;
  schemaVersion?: number;
  name: string;
  mode?: 'light' | 'dark' | 'high-contrast-light' | 'high-contrast-dark';
  tokens: TokenTree;
}

/** Theme input that can carry group metadata alongside token leaves. */
export type DesignTokenThemeInput = Omit<DesignTokenTheme, 'tokens'> & {
  tokens: Record<string, unknown>;
};

export interface TokenValidationResult {
  ok: true;
  publicNames: string[];
  resolvedReferences: number;
  motionAlternatives: number;
}

export type TokenErrorCode =
  | 'UIFN_TOKEN_PUBLIC_NAME_INVALID'
  | 'UIFN_TOKEN_GROUP_UNKNOWN'
  | 'UIFN_TOKEN_REQUIRED_GROUP_MISSING'
  | 'UIFN_TOKEN_TYPE_INVALID'
  | 'UIFN_TOKEN_CONTRAST_FAILED'
  | 'UIFN_TOKEN_REFERENCE_MISSING'
  | 'UIFN_TOKEN_REFERENCE_CYCLE'
  | 'UIFN_TOKEN_REFERENCE_FALLBACK_MISSING'
  | 'UIFN_REDUCED_MOTION_VIOLATION'
  | 'UIFN_CONTRAST_BUDGET'
  | 'UIFN_SEMANTIC_COLOR_HARDCODED'
  | 'UIFN_SWIFT_THEME_INVALID'
  | 'UIFN_SWIFT_TOKEN_UNSUPPORTED';

export class UIFnTokenError extends Error {
  readonly name = 'UIFnTokenError';
  readonly code: TokenErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: TokenErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.code = code;
    this.details = details;
  }
}

const REQUIRED_TEXT_COLORS = ['primary', 'secondary', 'muted', 'disabled'] as const;
const REQUIRED_TONE_COLORS = ['solid', 'subtle', 'contrast'] as const;
const TONE_COLORS = [...REQUIRED_TONE_COLORS, 'emphasis', 'border'] as const;

export const PUBLIC_TOKEN_GROUPS = {
  color: {
    surface: ['canvas', 'raised', 'sunken', 'overlay', 'depth-0', 'depth-1', 'depth-2', 'depth-3', 'depth-4'],
    text: [...REQUIRED_TEXT_COLORS, 'subtle'],
    border: ['subtle', 'default', 'strong'],
    accent: [...TONE_COLORS, 'hover', 'hover-contrast', 'text'],
    danger: [...TONE_COLORS],
    warning: [...TONE_COLORS],
    success: [...TONE_COLORS],
    info: [...TONE_COLORS],
    overlay: ['scrim'],
    focus: ['ring'],
    custom: [...TONE_COLORS],
  },
  radius: {
    value: ['sm', 'md', 'lg', 'xl', 'full'],
  },
  typography: {
    family: ['sans', 'mono'],
    size: ['xs', 'sm', 'md', 'lg', 'xl'],
    lineHeight: ['tight', 'normal', 'relaxed'],
    weight: ['regular', 'medium', 'semibold', 'bold'],
  },
  space: {
    value: ['1', '2', '3', '4', '5', '6', '8', '12'],
  },
  control: {
    size: ['sm', 'md', 'lg'],
    coarseSize: ['sm', 'md', 'lg'],
    gap: ['sm', 'md', 'lg'],
  },
  border: {
    width: ['hairline', 'default', 'strong'],
  },
  elevation: {
    shadow: ['sm', 'md', 'lg', 'overlay'],
  },
  icon: {
    size: ['sm', 'md', 'lg'],
    stroke: ['regular', 'strong'],
  },
  density: {
    value: ['compact', 'comfortable', 'spacious'],
  },
  motion: {
    duration: ['fast', 'normal', 'slow'],
    easing: ['standard', 'entrance', 'exit'],
  },
} as const;

export const CRYPTIC_PUBLIC_TOKEN_NAMES = new Set(['bgs1', 'fgs1', 'aps1', 'ccs1']);

export const REQUIRED_PUBLIC_TOKEN_PATHS = [
  ...PUBLIC_TOKEN_GROUPS.color.surface.map((name) => ['color', 'surface', name]),
  ...REQUIRED_TEXT_COLORS.map((name) => ['color', 'text', name]),
  ...PUBLIC_TOKEN_GROUPS.color.border.map((name) => ['color', 'border', name]),
  ...['accent', 'danger', 'warning', 'success'].flatMap((tone) =>
    REQUIRED_TONE_COLORS.map((name) => ['color', tone, name])
  ),
  ...PUBLIC_TOKEN_GROUPS.radius.value.map((name) => ['radius', name]),
  ...PUBLIC_TOKEN_GROUPS.density.value.map((name) => ['density', name]),
  ...PUBLIC_TOKEN_GROUPS.motion.duration.map((name) => ['motion', 'duration', name]),
  ...PUBLIC_TOKEN_GROUPS.motion.easing.map((name) => ['motion', 'easing', name]),
] as const;

export const PUBLIC_TOKEN_TYPES = new Set<TokenType>([
  'color',
  'dimension',
  'duration',
  'number',
  'shadow',
  'fontFamily',
  'cubicBezier',
]);

function isTokenObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPublicTokenLeafPath(path: string[]): boolean {
  const [group, section, leaf] = path;
  if (!Object.hasOwn(PUBLIC_TOKEN_GROUPS, group)) return false;
  const branches: Readonly<Record<string, readonly string[]>> = PUBLIC_TOKEN_GROUPS[group as keyof typeof PUBLIC_TOKEN_GROUPS];
  if (branches.value) return path.length === 2 && branches.value.includes(section);
  return path.length === 3 && Object.hasOwn(branches, section) && branches[section].includes(leaf);
}

function hasTokenFields(value: unknown): value is Record<string, unknown> {
  return isTokenObject(value) && '$type' in value && '$value' in value;
}

function readReducedMotionValue(token: Record<string, unknown>): unknown {
  const extensions = token.$extensions as { uifn?: { reducedMotionValue?: unknown } } | undefined;
  return extensions?.uifn?.reducedMotionValue;
}

export function isDesignToken(value: unknown): value is DesignToken {
  if (!hasTokenFields(value)) return false;
  const reducedMotionValue = readReducedMotionValue(value);
  return reducedMotionValue === undefined || typeof reducedMotionValue === 'string';
}

export function flattenTokens(
  tokens: Record<string, unknown>,
  prefix: string[] = []
): Array<{ path: string[]; token: DesignToken }> {
  const flattened: Array<{ path: string[]; token: DesignToken }> = [];
  function visitGroup(group: unknown, path: string[]): void {
    if (!isTokenObject(group)) {
      throw new UIFnTokenError('UIFN_TOKEN_PUBLIC_NAME_INVALID', 'Expected a token or token group.', {
        path: path.join('.'),
      });
    }

    for (const [key, value] of Object.entries(group)) {
      if (key.startsWith('$')) continue;
      const nextPath = [...path, key];
      if (isDesignToken(value)) {
        flattened.push({ path: nextPath, token: value });
      } else if (hasTokenFields(value)) {
        throw new UIFnTokenError('UIFN_REDUCED_MOTION_VIOLATION', 'Reduced-motion alternatives must be finite, non-negative durations with ms or s units.', {
          path: nextPath.join('.'),
          value: readReducedMotionValue(value),
        });
      } else if (isTokenObject(value) && ('$value' in value || isPublicTokenLeafPath(nextPath))) {
        throw new UIFnTokenError('UIFN_TOKEN_PUBLIC_NAME_INVALID', 'Tokens must include $type and $value.', {
          path: nextPath.join('.'),
        });
      } else {
        visitGroup(value, nextPath);
      }
    }
  }

  visitGroup(tokens, prefix);
  return flattened;
}

export function publicTokenName(path: string[]): string {
  if (path[0] === 'color') {
    return path.slice(1).join('.');
  }

  return path.join('.');
}

export function cssVariableName(path: string[]): `--uifn-${string}` {
  return `--uifn-${path.join('-')}`;
}

export function tokenPathFromName(name: string): string[] {
  return name.split('.').filter(Boolean);
}
