import { UIFnTokenError } from '@uifn/tokens';
import { lexer, parse, walk } from 'css-tree';
import { assertSingleCssValue } from './theme-values';

export function assertPaletteCssValue(
  property: 'color' | 'border-radius' | 'font-family',
  path: string,
  value: unknown
): asserts value is string {
  assertSingleCssValue(path, value, property === 'font-family');
  const invalid = () => new UIFnTokenError('UIFN_TOKEN_TYPE_INVALID', `Expected a CSS ${property} value.`, { path });
  let ast;
  try {
    ast = parse(value, { context: 'value' });
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw invalid();
  }
  if (property === 'color' && ast.children?.size !== 1) throw invalid();

  // Variables require the consuming CSS environment to resolve their values.
  let dependsOnVariable = false;
  walk(ast, (node) => {
    if (node.type !== 'Function' || node.name?.toLowerCase() !== 'var') return;
    const identifier = node.children?.first;
    if (identifier?.type !== 'Identifier' || !identifier.name?.startsWith('--') || identifier.name.length <= 2) {
      throw invalid();
    }
    dependsOnVariable = true;
  });
  if (!dependsOnVariable && !lexer.matchProperty(property, ast).matched) throw invalid();
}
