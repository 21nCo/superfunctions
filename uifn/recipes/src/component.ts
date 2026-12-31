import { toCssStyleString } from '../../adapter-kit/src/merge-props';

export type ComponentRecipeVariant = 'default' | 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger' | 'danger-outline' | 'destructive' | 'success' | 'link';
/** Badge also takes the warning and info tones. */
export type BadgeRecipeVariant = ComponentRecipeVariant | 'warning' | 'info';
export type ComponentRecipeSize = 'sm' | 'md' | 'lg' | 'icon-sm' | 'icon-md' | 'icon-lg' | number;
export type ComponentRecipeDensity = 'compact' | 'comfortable' | 'spacious';
type ComponentRecipeStyleObject = Record<string, string | number | undefined>;
export type ComponentRecipeStyle = string | ComponentRecipeStyleObject;
export type ComponentRecipeClasses = Readonly<Record<string, string | undefined>>;
export type ComponentRecipeStyles = Readonly<Record<string, ComponentRecipeStyleObject | undefined>>;

/** Styling props consumed by generated framework wrappers without catalog metadata. */
export interface ComponentRecipeProps<Variant extends string = ComponentRecipeVariant> {
  variant?: Variant;
  size?: ComponentRecipeSize;
  density?: ComponentRecipeDensity;
  unstyled?: boolean;
  classes?: ComponentRecipeClasses;
  styles?: ComponentRecipeStyles;
  style?: ComponentRecipeStyleObject;
}

export type BadgeRecipeProps = ComponentRecipeProps<BadgeRecipeVariant>;

export interface OpenComponentRecipeOptions extends Omit<BadgeRecipeProps, 'style'> {
  style?: ComponentRecipeStyle;
  className?: string;
  vars?: Record<`--uifn-${string}`, string>;
  state?: string;
}

type ComponentPartRecipe<Style> = Omit<ReturnType<typeof resolveComponentPartRecipe>, 'style'> & { readonly style: Style };

/** Framework-neutral recipe used by package wrappers and registry-installed source. */
export function openComponentPartRecipe(component: string, part: string, options?: OpenComponentRecipeOptions & { style?: ComponentRecipeStyleObject }): ComponentPartRecipe<ComponentRecipeStyleObject>;
export function openComponentPartRecipe(component: string, part: string, options: OpenComponentRecipeOptions & { style: string }): ComponentPartRecipe<string>;
export function openComponentPartRecipe(component: string, part: string, options?: OpenComponentRecipeOptions): ComponentPartRecipe<ComponentRecipeStyle>;
export function openComponentPartRecipe(component: string, part: string, options: OpenComponentRecipeOptions = {}) {
  return resolveComponentPartRecipe(component, part, options);
}

function resolveComponentPartRecipe(component: string, part: string, options: OpenComponentRecipeOptions) {
  const namedSize = typeof options.size === 'string' ? options.size : undefined;
  const publicClasses = options.unstyled
    ? []
    : [
        `uifn-${component}`,
        `uifn-${component}__${part}`,
        part === 'root' && options.variant ? `uifn-${component}--${options.variant}` : undefined,
        part === 'root' && namedSize ? `uifn-${component}--${namedSize}` : undefined,
        part === 'root' && options.density ? `uifn-${component}--density-${options.density}` : undefined,
      ];
  const className = [...publicClasses, options.classes?.[part], options.className].filter(Boolean).join(' ');
  const partStyle = options.styles?.[part];
  const style = typeof options.style === 'string'
    ? [toCssStyleString({ ...partStyle, ...options.vars }), options.style].filter(Boolean).join(';')
    : { ...partStyle, ...options.style, ...options.vars };
  return {
    className,
    style,
    vars: { ...(options.vars ?? {}) },
    data: {
      'data-uifn-component': component,
      'data-uifn-part': part,
      ...(options.state ? { 'data-state': options.state } : {}),
      ...(options.density ? { 'data-uifn-density': options.density } : {}),
      ...(options.variant ? { 'data-uifn-variant': options.variant } : {}),
      ...(options.size ? { 'data-uifn-size': options.size } : {}),
      ...(options.unstyled ? { 'data-uifn-unstyled': 'true' } : {}),
    },
    selector: `[data-uifn-component="${component}"][data-uifn-part="${part}"]`,
  } as const;
}
