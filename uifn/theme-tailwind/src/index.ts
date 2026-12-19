import { buttonTailwindClasses } from '@uifn/recipes';
import { PUBLIC_TOKEN_GROUPS } from '@uifn/tokens';
import selectorParser from 'postcss-selector-parser';

export { themeToTailwind4Css } from './tailwind4';

export type TailwindErrorCode = 'UIFN_TAILWIND_DYNAMIC_CLASS_UNSAFE';

export class UIFnTailwindError extends Error {
  readonly name = 'UIFnTailwindError';
  readonly code: TailwindErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: TailwindErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.code = code;
    this.details = details;
  }
}

export interface TailwindPresetOptions {
  themeSelectors?: string[];
  prefix?: string;
}

export interface TailwindPresetOutput {
  prefix?: string;
  theme: {
    extend: {
      colors: Record<string, string>;
    };
  };
  safelist: string[];
  plugins: UIFnTailwindPlugin[];
}

export interface TailwindPluginApi {
  addUtilities(
    utilities: Record<string, Record<string, string>>,
    options?: { respectImportant?: boolean }
  ): void;
  addBase?: (base: Record<string, Record<string, string>>) => void;
  config?: (path: string) => unknown;
  corePlugins?: (path: string) => boolean;
}

/**
 * Tailwind accepts plugin objects with a `handler` function. Keep the named
 * utility map on the object as public, inspectable metadata for build tools
 * and tests while also returning a preset Tailwind can execute directly.
 */
export interface UIFnTailwindPlugin {
  name: string;
  utilities: Record<string, Record<string, string>>;
  handler: (api: TailwindPluginApi) => void;
  config: Record<string, never>;
}

const UNSAFE_DYNAMIC_FRAGMENT_PATTERN = /\$\{|computed|`|\+|:\$\{|hover:\$\{|hover:\{|\[object Object\]/;
const BUTTON_VARIANTS = ['primary', 'secondary', 'ghost', 'danger'] as const;
const BUTTON_SIZES = ['sm', 'md', 'lg'] as const;
const BUTTON_SIZE_SCOPE = ':not([data-uifn-component]:not([data-uifn-unstyled="true"]))';
const BUTTON_PADDING = {
  paddingBlock: 'var(--uifn-tailwind-button-padding-block)',
  paddingInline: 'var(--uifn-tailwind-button-padding-inline)',
};
const BUTTON_LAYOUT = {
  boxSizing: 'border-box',
  minBlockSize: 'var(--uifn-tailwind-button-block-size)',
  ...BUTTON_PADDING,
};
const HOVER_CLASSES = ['uifn-hover--tint', 'uifn-hover--stripe', 'uifn-hover--border', 'uifn-hover--lift', 'uifn-hover--none'] as const;

function createSemanticColorMap(): Record<string, string> {
  const colors = Object.fromEntries(
    Object.entries(PUBLIC_TOKEN_GROUPS.color).flatMap(([group, names]) =>
      names.map((name) => [`uifn-${group}-${name}`, `var(--uifn-color-${group}-${name})`])
    )
  );
  colors['uifn-focus-ring'] = 'var(--uifn-color-focus-ring, var(--uifn-component-accent, var(--uifn-color-accent-solid, #1d4ed8)))';
  return colors;
}

function classAttributeScopes(selector: string): string[] {
  const scopes = selectorParser((root) => {
    root.walkClasses((node) => {
      const attribute = selectorParser.attribute({ attribute: 'class', operator: '~=', value: undefined, raws: {} });
      attribute.setValue(node.value, { quoteMark: '"' });
      node.replaceWith(attribute);
    });
  }).astSync(selector);
  return scopes.nodes.map((scope) => scope.toString().trim());
}

function createUtilitiesPlugin(
  name: string,
  utilities: Record<string, Record<string, string>>,
  buttonSizeClasses?: readonly string[]
): UIFnTailwindPlugin {
  return {
    name,
    utilities,
    handler({ addUtilities, addBase, config, corePlugins }) {
      addUtilities(utilities);
      if (!buttonSizeClasses || !addBase) return;

      const important = config?.('important');
      // Keep class-based scopes independent of Tailwind's content candidates.
      const scopes = typeof important === 'string' && important ? classAttributeScopes(important) : [];
      const configuredPrefix = config?.('prefix');
      const prefix = typeof configuredPrefix === 'string' && configuredPrefix
        ? (corePlugins ? configuredPrefix : `${configuredPrefix.replace(/-$/, '')}:`)
        : '';
      // Attribute selectors match markup without becoming @apply candidates.
      const selectors = buttonSizeClasses.map((name) => {
        const host = `[class~=${JSON.stringify(prefix + name)}]${BUTTON_SIZE_SCOPE}`;
        const scopedHosts = scopes.length ? scopes.map((scope) => `${scope} ${host}`).join(', ') : host;
        return `:where(${scopedHosts})`;
      });
      const layout = Object.fromEntries(selectors.map((selector) => [selector, BUTTON_LAYOUT]));
      if (!corePlugins) {
        // Tailwind 4's native base layer yields to padding in components or utilities.
        addBase(layout);
        return;
      }
      if (corePlugins('preflight')) {
        // Match Preflight's type specificity only on explicitly sized controls.
        addBase(Object.fromEntries(selectors.map((selector) => [
          `:is(button, input, optgroup, select, textarea)${selector}`, BUTTON_PADDING,
        ])));
      }
      addUtilities(layout, { respectImportant: false });
    },
    config: {},
  };
}

export function assertSafeTailwindClassFragments(fragments: string[]): void {
  fragments.forEach((fragment) => {
    if (UNSAFE_DYNAMIC_FRAGMENT_PATTERN.test(fragment)) {
      throw new UIFnTailwindError(
        'UIFN_TAILWIND_DYNAMIC_CLASS_UNSAFE',
        'Tailwind class fragments must be statically discoverable.',
        {
          fragment,
        }
      );
    }
  });
}

export function createTailwindPreset(options: TailwindPresetOptions = {}): TailwindPresetOutput {
  const selectors = options.themeSelectors ?? [
    '[data-uifn-theme="uifn-light"]',
    '[data-uifn-theme="uifn-dark"]',
    '[data-uifn-theme="uifn-high-contrast-light"]',
    '[data-uifn-theme="uifn-high-contrast-dark"]',
  ];
  const button = buttonTailwindClasses({ variant: 'primary', hoverEffect: 'tint' });
  const buttonSizeClasses = BUTTON_SIZES.map((size) => `uifn-button--${size}`);
  const safelist = [
    'uifn-button',
    ...BUTTON_VARIANTS.map((variant) => `uifn-button--${variant}`),
    ...buttonSizeClasses,
    ...HOVER_CLASSES,
    'uifn-surface',
  ];

  assertSafeTailwindClassFragments([...safelist, button.className]);

  return {
    ...(options.prefix === undefined ? {} : { prefix: options.prefix }),
    theme: {
      extend: {
        colors: createSemanticColorMap(),
      },
    },
    safelist: safelist.map((name) => `${options.prefix ?? ''}${name}`),
    plugins: [
      createUtilitiesPlugin('uifn-recipes', {
        '.uifn-surface': {
          color: 'var(--uifn-color-text-primary)',
          backgroundColor: 'var(--uifn-surface, var(--uifn-color-surface-canvas))',
        },
        '.uifn-button': {
          color: 'var(--uifn-button-foreground, var(--uifn-color-text-primary))',
          backgroundColor: 'var(--uifn-button-surface)',
          borderRadius: 'var(--uifn-button-radius, var(--uifn-radius-md))',
          transitionDuration: 'var(--uifn-motion-duration-fast)',
          transitionTimingFunction: 'var(--uifn-motion-easing-standard)',
        },
        '.uifn-button--primary': { '--uifn-button-surface': 'var(--uifn-color-accent-solid)' },
        '.uifn-button--secondary': { '--uifn-button-surface': 'var(--uifn-color-surface-raised)' },
        '.uifn-button--ghost': { '--uifn-button-surface': 'transparent' },
        '.uifn-button--danger': { '--uifn-button-surface': 'var(--uifn-color-danger-solid)' },
        '.uifn-button--sm': {
          '--uifn-button-density': 'var(--uifn-density-compact)',
          '--uifn-tailwind-button-block-size': 'var(--uifn-control-size-sm, 2rem)',
          '--uifn-tailwind-button-padding-block': 'var(--uifn-space-1, .25rem)',
          '--uifn-tailwind-button-padding-inline': 'var(--uifn-space-2, .5rem)',
        },
        '.uifn-button--md': {
          '--uifn-button-density': 'var(--uifn-density-comfortable)',
          '--uifn-tailwind-button-block-size': 'var(--uifn-control-size-md, 2.5rem)',
          '--uifn-tailwind-button-padding-block': 'var(--uifn-space-2, .5rem)',
          '--uifn-tailwind-button-padding-inline': 'var(--uifn-space-3, .75rem)',
        },
        '.uifn-button--lg': {
          '--uifn-button-density': 'var(--uifn-density-spacious)',
          '--uifn-tailwind-button-block-size': 'var(--uifn-control-size-lg, 3rem)',
          '--uifn-tailwind-button-padding-block': 'var(--uifn-space-3, .75rem)',
          '--uifn-tailwind-button-padding-inline': 'var(--uifn-space-5, 1.25rem)',
        },
        '.uifn-hover--tint': { '--uifn-hover-effect': 'tint' },
        '.uifn-hover--stripe': { '--uifn-hover-effect': 'stripe' },
        '.uifn-hover--border': { '--uifn-hover-effect': 'border' },
        '.uifn-hover--lift': { '--uifn-hover-effect': 'lift' },
        '.uifn-hover--none': { '--uifn-hover-effect': 'none' },
      }, buttonSizeClasses),
      createUtilitiesPlugin(
        'uifn-theme-selectors',
        Object.fromEntries(selectors.map((selector) => [selector, {}]))
      ),
    ],
  };
}

export function buttonTailwindOutput() {
  const output = buttonTailwindClasses({ variant: 'primary', hoverEffect: 'tint' });
  assertSafeTailwindClassFragments([output.className]);
  return output;
}

export const themeTailwindPackage = {
  name: '@uifn/theme-tailwind',
  layer: 'styling',
  status: 'ga-candidate',
  sourcePolicy: 'clean-room',
} as const;
