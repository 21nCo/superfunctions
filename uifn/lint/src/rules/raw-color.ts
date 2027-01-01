import { replaceUtility, utilityOf } from '../catalog';
import { COLOR_UTILITY, colorIn, colorSlot, keepsAffixes } from '../value';
import type { ClassRule, Problem } from './problem';

const PALETTE = /^(.+)-(?:(white|black)|(slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-([1-9]00|50|950))$/;
const ROLES: Record<string, string> = {
  red: 'danger', rose: 'danger', orange: 'warning', amber: 'warning', yellow: 'warning', lime: 'success', green: 'success', emerald: 'success',
  teal: 'info', cyan: 'info', sky: 'info', blue: 'info', indigo: 'accent', violet: 'accent', purple: 'accent', fuchsia: 'accent', pink: 'accent',
};

export const noRawColor: ClassRule = (token, catalog) => {
  const report = (utility: string | undefined, exact = false, example?: string): Problem => {
    if (utility === undefined) return {
      message: `Raw colour in ${token.raw}. Prefer UIfn colour tokens${example ? `, such as in ${example}` : ''}.`,
    };
    const replacement = replaceUtility(token, utility);
    return { suggestion: { replacement, exact }, message: `Use ${replacement} instead of the raw colour in ${token.raw}.` };
  };

  if (token.value === undefined) {
    const [, utility, , hue, shade] = PALETTE.exec(token.utility) ?? [];
    // An app's own theme may define a name such as `red-500`.
    if (utility === undefined || !COLOR_UTILITY.test(utility) || catalog.find(token.utility)) return undefined;
    if (!keepsAffixes(token, utility, true)) return report(undefined);
    return report(catalog.color(utility, ROLES[hue], utility === 'bg' && Number(shade) <= 200 ? ['subtle', 'solid'] : ['solid']));
  }

  const found = colorIn(token);
  if (!found) return undefined;
  const utility = utilityOf(token);
  const color = colorSlot(token);
  if (found === 'part') return report(undefined, false, color && /^(?:color-mix|var)\(/.test(token.value) ? catalog.color(utility) : undefined);
  if (!color || !keepsAffixes(token, utility, true)) return report(undefined);
  const same = catalog.sameColor(utility, token.value);
  // Tailwind 3 drops the opacity modifier of a colour that is a CSS variable.
  return same === undefined ? report(catalog.color(utility)) : report(same, token.modifier === undefined && utility !== 'shadow');
};
