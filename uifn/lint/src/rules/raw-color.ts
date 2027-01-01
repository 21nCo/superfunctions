import { utilityOf } from '../catalog';
import { COLOR_UTILITY, colorIn, valueKind } from '../value';
import type { ClassRule } from './problem';

const PALETTE = /^(.+)-(?:(white|black)|(slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-([1-9]00|50|950))$/;
const ROLES: Record<string, string> = {
  red: 'danger', rose: 'danger', orange: 'warning', amber: 'warning', yellow: 'warning', lime: 'success', green: 'success', emerald: 'success',
  teal: 'info', cyan: 'info', sky: 'info', blue: 'info', indigo: 'accent', violet: 'accent', purple: 'accent', fuchsia: 'accent', pink: 'accent',
};

export const noRawColor: ClassRule = (token, catalog) => {
  const message = `Raw colour in ${token.raw}.`;
  if (token.value === undefined) {
    const [, utility, neutral, hue, shade] = PALETTE.exec(token.utility) ?? [];
    if (utility === undefined || !COLOR_UTILITY.test(utility) || catalog.find(token.utility)) return undefined;
    const scrim = utility === 'bg' && neutral === 'black' && token.modifier !== undefined;
    const role = scrim ? 'overlay.scrim' : ROLES[hue] && `${ROLES[hue]}.${utility === 'bg' && Number(shade) <= 200 ? 'subtle' : 'solid'}`;
    const example = catalog.color(utility, scrim ? undefined : neutral, { role, preferRole: true });
    return { message, example };
  }

  const found = colorIn(token);
  if (!found) return undefined;
  const utility = utilityOf(token);
  const kind = valueKind(token, utility);
  if (kind !== 'color') return { message, example: catalog.example(utility, kind, token.value) };
  const example = catalog.color(utility, found === 'whole' ? token.value : undefined, { preferRole: true });
  return { message, example, replacement: found === 'whole' ? catalog.exact(token, 'color', example) : undefined };
};
