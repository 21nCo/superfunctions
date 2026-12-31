import { replaceUtility, utilityOf } from '../catalog';
import { COLOR_UTILITY, colorIn } from '../value';
import type { ClassRule, Problem } from './problem';

const PALETTE = /^(.+)-(?:(white|black)|(slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-([1-9]00|50|950))$/;
const ROLES: Record<string, string> = {
  red: 'danger', rose: 'danger', orange: 'warning', amber: 'warning', yellow: 'warning', lime: 'success', green: 'success', emerald: 'success',
  teal: 'info', cyan: 'info', sky: 'info', blue: 'info', indigo: 'accent', violet: 'accent', purple: 'accent', fuchsia: 'accent', pink: 'accent',
};

export const noRawColor: ClassRule = (token, catalog) => {
  const report = (utility: string | undefined, exact = false): Problem => {
    if (utility === undefined) return { message: `Use a UIfn colour utility instead of the raw colour in ${token.raw}.` };
    const replacement = replaceUtility(token, utility);
    return { suggestion: { replacement, exact }, message: `Use ${replacement} instead of the raw colour in ${token.raw}.` };
  };

  if (token.value === undefined) {
    const [, utility, , hue, shade] = PALETTE.exec(token.utility) ?? [];
    // An app's own theme may define a name such as `red-500`.
    if (utility === undefined || !COLOR_UTILITY.test(utility) || catalog.find(token.utility)) return undefined;
    return report(catalog.color(utility, ROLES[hue], utility === 'bg' && Number(shade) <= 200 ? ['subtle', 'solid'] : ['solid']));
  }

  const found = colorIn(token);
  if (!found) return undefined;
  const utility = utilityOf(token);
  if (found === 'part') {
    const suggestion = catalog.nearest(token);
    if (suggestion) return { suggestion, message: `Use ${suggestion.replacement} instead of the raw colour in ${token.raw}.` };
  }
  const same = catalog.sameColor(utility, token.value);
  // Tailwind 3 drops the opacity modifier of a colour that is a CSS variable.
  return same === undefined ? report(catalog.color(utility)) : report(same, token.modifier === undefined);
};
