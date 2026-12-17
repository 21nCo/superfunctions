import type { DesignTokenTheme } from '../schema';

export function completeTheme(): DesignTokenTheme {
  return {
    name: 'uifn-light',
    tokens: {
      color: {
        surface: {
          canvas: { $type: 'color', $value: 'oklch(98% 0.01 250)' },
          raised: { $type: 'color', $value: 'oklch(100% 0.005 250)' },
          sunken: { $type: 'color', $value: 'oklch(94% 0.012 250)' },
          overlay: { $type: 'color', $value: 'oklch(99% 0.006 250)' },
          'depth-0': { $type: 'color', $value: 'oklch(98% 0.01 250)' },
          'depth-1': { $type: 'color', $value: 'oklch(96% 0.012 250)' },
          'depth-2': { $type: 'color', $value: 'oklch(94% 0.014 250)' },
          'depth-3': { $type: 'color', $value: 'oklch(92% 0.016 250)' },
          'depth-4': { $type: 'color', $value: 'oklch(90% 0.018 250)' },
        },
        text: {
          primary: { $type: 'color', $value: 'oklch(20% 0.02 250)' },
          secondary: { $type: 'color', $value: 'oklch(35% 0.02 250)' },
          muted: { $type: 'color', $value: 'oklch(50% 0.015 250)' },
          disabled: { $type: 'color', $value: 'oklch(64% 0.01 250)' },
        },
        border: {
          subtle: { $type: 'color', $value: 'oklch(88% 0.01 250)' },
          default: { $type: 'color', $value: 'oklch(78% 0.012 250)' },
          strong: { $type: 'color', $value: 'oklch(58% 0.014 250)' },
        },
        accent: {
          solid: { $type: 'color', $value: 'oklch(55% 0.18 250)' },
          subtle: { $type: 'color', $value: 'oklch(92% 0.05 250)' },
          contrast: { $type: 'color', $value: 'oklch(100% 0 0)' },
        },
        danger: {
          solid: { $type: 'color', $value: 'oklch(50% 0.19 25)' },
          subtle: { $type: 'color', $value: 'oklch(94% 0.04 25)' },
          contrast: { $type: 'color', $value: 'oklch(100% 0 0)' },
        },
        warning: {
          solid: { $type: 'color', $value: 'oklch(64% 0.16 80)' },
          subtle: { $type: 'color', $value: 'oklch(94% 0.05 80)' },
          contrast: { $type: 'color', $value: 'oklch(18% 0.02 80)' },
        },
        success: {
          solid: { $type: 'color', $value: 'oklch(48% 0.14 145)' },
          subtle: { $type: 'color', $value: 'oklch(93% 0.04 145)' },
          contrast: { $type: 'color', $value: 'oklch(100% 0 0)' },
        },
      },
      radius: {
        sm: { $type: 'dimension', $value: '4px' },
        md: { $type: 'dimension', $value: '6px' },
        lg: { $type: 'dimension', $value: '8px' },
        xl: { $type: 'dimension', $value: '12px' },
        full: { $type: 'dimension', $value: '9999px' },
      },
      density: {
        compact: { $type: 'number', $value: 0.875 },
        comfortable: { $type: 'number', $value: 1 },
        spacious: { $type: 'number', $value: 1.125 },
      },
      motion: {
        duration: {
          fast: { $type: 'duration', $value: '120ms', $extensions: { uifn: { reducedMotionValue: '0ms' } } },
          normal: { $type: 'duration', $value: '180ms', $extensions: { uifn: { reducedMotionValue: '0ms' } } },
          slow: { $type: 'duration', $value: '260ms', $extensions: { uifn: { reducedMotionValue: '0ms' } } },
        },
        easing: {
          standard: { $type: 'cubicBezier', $value: 'cubic-bezier(0.2, 0, 0, 1)' },
          entrance: { $type: 'cubicBezier', $value: 'cubic-bezier(0, 0, 0.2, 1)' },
          exit: { $type: 'cubicBezier', $value: 'cubic-bezier(0.4, 0, 1, 1)' },
        },
      },
    },
  };
}
