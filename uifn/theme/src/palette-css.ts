import { UIFnTokenError } from '@uifn/tokens';
import { lexer, parse, walk } from 'css-tree';
import { assertSingleCssValue } from './theme-values';

const PARSE_VALUE = { context: 'value', parseCustomProperty: true } as const;
const PROPERTY_EXAMPLES = { color: '#000', 'border-radius': '0px', 'font-family': 'serif' } as const;

export function assertPaletteCssValue(
  property: 'color' | 'border-radius' | 'font-family',
  path: string,
  value: unknown
): asserts value is string {
  assertSingleCssValue(path, value, property === 'font-family');
  const invalid = () => new UIFnTokenError('UIFN_TOKEN_TYPE_INVALID', `Expected a CSS ${property} value.`, { path });
  let ast;
  try {
    ast = parse(value, PARSE_VALUE);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw invalid();
  }
  // Validate the surrounding grammar with each declared fallback or a sample
  // of the property's type. The original variable stays in the emitted token.
  walk(ast, {
    leave(node, item, list) {
      if (node.type !== 'Function' || node.name?.toLowerCase() !== 'var') return;
      const identifier = node.children?.first;
      if (identifier?.type !== 'Identifier' || !identifier.name?.startsWith('--') || identifier.name.length <= 2) {
        throw invalid();
      }
      const fallback = node.children?.last;
      const replacement = fallback?.type === 'Value' && fallback.children?.first &&
        fallback.children.first.type !== 'WhiteSpace'
        ? fallback.children
        : parse(PROPERTY_EXAMPLES[property], PARSE_VALUE).children!;
      list.replace(item, replacement);
    },
  });
  if (!lexer.matchProperty(property, ast).matched) throw invalid();
}
