import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sourceStyles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
const publicStyles = readFileSync(new URL('../../styles.css', import.meta.url), 'utf8');
const paintProperty = /^(?:color|background(?:-color|-image)?|border(?:-(?:block|inline|top|right|bottom|left)(?:-start|-end)?)?(?:-color)?|outline(?:-color)?|(?:box|text)-shadow|fill|stroke)$/;
const allowedValueTerm = /^(?:var|calc|min|max|clamp|none|transparent|currentColor|inherit|solid|dashed|inset|(?:repeating-)?linear-gradient|color-mix|in|srgb|Canvas|CanvasText|Highlight|HighlightText|GrayText|initial)$/i;
// Transition lists name the animated properties and their easing keyword.
const allowedTransitionTerm = /^(?:ease|background-color|border-color|color|box-shadow)$/;

function declarationBlocksFor(selector: string): string[] {
  return [...sourceStyles.matchAll(/([^{}]+)\{([^{}]+)\}/g)]
    .filter(([, selectors]) => selectors.includes(selector))
    .map(([, , declarations]) => declarations);
}

function declarationsFor(selector: string): string {
  return declarationBlocksFor(selector).join('\n');
}

// The body of the first block opened by the given at-rule prelude, matched by braces so nothing after it leaks in.
function atRuleBody(prelude: string): string {
  const styles = sourceStyles.replace(/\/\*[\s\S]*?\*\//g, '');
  const start = styles.indexOf(`${prelude} {`);
  expect(start, prelude).toBeGreaterThanOrEqual(0);
  const open = styles.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < styles.length; index += 1) {
    if (styles[index] === '{') depth += 1;
    if (styles[index] === '}' && --depth === 0) return styles.slice(open + 1, index);
  }
  throw new Error(`Unclosed block: ${prelude}`);
}

function expectTokenPaint(blocks: string[], selector: string): void {
  const declarations = blocks.flatMap(block => [...block.matchAll(/([\w-]+)\s*:\s*([^;]+)(?:;|$)/g)]);
  for (const [, property, value] of declarations) {
    if (!property.startsWith('--uifn-') && !paintProperty.test(property)) continue;
    if (property === '--uifn-component-scrim-fallback' && value.trim() === 'CanvasText') continue;
    const terms = value.match(/#[\w-]+|--[\w-]+|(?:\d+(?:\.\d+)?|\.\d+)[a-z%]*|[a-z][\w-]*/gi) ?? [];
    const unexpected = terms.filter(term => !(
      term.startsWith('--uifn-') || allowedValueTerm.test(term) || /^(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|deg|%)?$/.test(term) ||
      (property.endsWith('-transition') && (allowedTransitionTerm.test(term) || /^\d+ms$/.test(term)))
    ));
    expect(unexpected, `${selector} ${property}: ${value}`).toEqual([]);
  }
}

describe('styled presentation contract', () => {
  it('publishes the exact source stylesheet', () => {
    expect(publicStyles).toBe(sourceStyles);
  });

  it('draws checkbox states without depending on a font glyph', () => {
    expect(sourceStyles).toContain('[data-uifn-component="checkbox"][data-uifn-part="indicator"]:not(:has(svg, img))');
    expect(sourceStyles).toContain('[data-state="indeterminate"]:not(:has(svg, img))');
    expect(sourceStyles).toContain('transform: rotate(45deg)');
  });

  it('makes switch direction and unavailable state explicit', () => {
    expect(sourceStyles).toContain('[dir="rtl"] [data-uifn-component="switch"]');
    expect(sourceStyles).toContain('transform: translateX(calc(var(--uifn-switch-travel) * -1))');
    expect(declarationsFor('[data-uifn-component="switch"][data-uifn-part="control"]'))
      .toContain('--uifn-switch-travel: calc(var(--uifn-switch-inline-size) - var(--uifn-switch-block-size));');
    expect(sourceStyles).toContain('saturate(.45)');
  });

  it('uses selected tabs instead of rendering the raw indicator glyph', () => {
    expect(sourceStyles).toContain('[data-uifn-component="tabs"][data-uifn-part="trigger"][aria-selected="true"]');
    expect(sourceStyles).toMatch(/\[data-uifn-component="tabs"\]\[data-uifn-part="indicator"\][\s\S]*?clip-path: inset\(50%\)/);
  });

  it('distinguishes card surfaces and reserves a visible command search affordance', () => {
    expect(sourceStyles).toContain('[data-uifn-component="card"][data-uifn-part="root"][data-elevated]:not([data-elevated="false"])');
    expect(sourceStyles).toContain('[data-uifn-component="card"][data-uifn-part="root"][data-uifn-variant="outline"]');
    expect(declarationsFor('[data-uifn-component="card"][data-uifn-part="root"]'))
      .toContain('--uifn-card-padding: var(--uifn-space-card, calc(var(--uifn-data-row-size) - var(--uifn-space-4, 1rem)));');
    expect(sourceStyles).toContain('[data-uifn-component="command"][data-uifn-part="root"]:not([data-uifn-unstyled="true"]))::before');
    expect(sourceStyles).toContain('[data-uifn-component="command"][data-uifn-part="input"]:not([data-uifn-unstyled="true"]))::placeholder');
  });

  const dataDisplayComponents = ['table', 'pagination', 'progress', 'meter', 'card', 'separator', 'scroll-area'];

  it.each(dataDisplayComponents)('styles %s with public tokens, no colour literals and zero-specificity selectors', (component) => {
    const selector = `[data-uifn-component="${component}"]`;
    const blocks = declarationBlocksFor(selector);
    expect(blocks.length).toBeGreaterThan(0);
    expectTokenPaint(blocks, selector);
    for (const block of blocks) expect(block, block).not.toMatch(/#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|lab|lch)\(/i);
    const selectors = [...sourceStyles.matchAll(/([^{}]+)\{[^{}]+\}/g)]
      .map(([, text]) => text.replace(/\/\*[\s\S]*?\*\//g, '').trim())
      .filter(text => text.includes(selector));
    for (const text of selectors) expect(specificSelectorText(text), text).toBe('');
  });

  it('sizes data rows, tracks and card padding from the nearest density', () => {
    const shared = declarationsFor('[data-uifn-component="scroll-area"]\n  )');
    expect(shared).toContain('--uifn-data-row-size: var(--uifn-styled-controls-size, var(--uifn-control-size-md, 2.5rem));');
    expect(shared).toContain('--uifn-data-padding-inline: var(--uifn-styled-controls-padding-inline, var(--uifn-space-3, .75rem));');
    const cells = declarationsFor('[data-uifn-component="table"][data-uifn-part="head"],\n    [data-uifn-component="table"][data-uifn-part="cell"]\n  )');
    expect(cells).toContain('block-size: var(--uifn-data-row-size);');
    expect(cells).toContain('padding: var(--uifn-data-padding-block) var(--uifn-data-padding-inline);');
    expect(declarationsFor('[data-uifn-component="meter"][data-uifn-part="track"]\n  )'))
      .toContain('block-size: max(var(--uifn-space-1, .25rem), calc(var(--uifn-data-row-size) / 5));');
    expect(declarationsFor('[data-uifn-component="pagination"][data-uifn-part="ellipsis"]\n  )')).toContain('min-block-size: var(--uifn-data-row-size);');
  });

  it('keeps the column header sticky and draws the sort direction without a font glyph', () => {
    const header = declarationsFor('[data-uifn-component="table"][data-uifn-part="header"] [data-uifn-component="table"][data-uifn-part="head"]');
    expect(header).toContain('background: var(--uifn-component-bg-muted);');
    expect(header).not.toContain('position: sticky;');
    // Only the first header row sticks, so stacked header rows never share an offset.
    const sticky = declarationsFor('[data-uifn-component="table"][data-uifn-part="header"] > [data-uifn-component="table"][data-uifn-part="row"]:first-child > [data-uifn-component="table"][data-uifn-part="head"]');
    expect(sticky).toContain('position: sticky;');
    expect(sticky).toContain('inset-block-start: 0;');
    expect(declarationsFor('[data-uifn-component="table"][data-uifn-part="table"]')).toContain('border-collapse: separate;');
    const chevron = sourceStyles.match(/\[aria-sort="none"\][^{]*::after \{([^}]*)\}/)?.[1] ?? '';
    expect(chevron).toContain('content: "";');
    expect(chevron).toMatch(/border-right: [^;]+ solid currentColor;/);
    expect(sourceStyles).toMatch(/\[aria-sort="ascending"\]:not\(:has\(svg, img\)\):not\(\[data-uifn-unstyled="true"\]\)\)::after \{[^}]*rotate\(-135deg\)/);
    expect(declarationsFor('[data-uifn-component="table"][data-uifn-part="head"]:is([aria-sort="ascending"], [aria-sort="descending"])'))
      .toContain('color: var(--uifn-component-fg);');
  });

  it('highlights body rows on hover, marks selected rows and aligns numeric columns', () => {
    const hover = sourceStyles.match(/\n\s*:where\((\[data-uifn-component="table"\]\[data-uifn-part="body"\] > [^{]*:hover[^{]*)\{([^}]*)\}/);
    expect(hover?.[1]).toContain(':not([aria-disabled="true"], [data-disabled]:not([data-disabled="false"])');
    expect(hover?.[2]).toContain('background: var(--uifn-data-hover-bg);');
    const selected = declarationsFor('[data-uifn-component="table"][data-uifn-part="row"]:is([aria-selected="true"], [data-state="selected"], [data-selected]:not([data-selected="false"])))');
    expect(selected).toContain('background: var(--uifn-data-selected-bg);');
    expect(selected).toContain('color: var(--uifn-data-selected-fg);');
    const markers = sourceStyles.match(/[^\n]*:first-child\) \{\n    border-inline-start: [^\n]*data-selected-marker/g) ?? [];
    expect(markers).toHaveLength(1);
    expect(markers[0]).toContain('border-inline-start: var(--uifn-border-width-strong, 2px) solid var(--uifn-data-selected-marker');
    // Selection is declared after hover, so a hovered selected row keeps its fill.
    expect(sourceStyles.indexOf('background: var(--uifn-data-selected-bg);\n    color: var(--uifn-data-selected-fg);'))
      .toBeGreaterThan(sourceStyles.indexOf('background: var(--uifn-data-hover-bg);'));
    // Parts set their own foreground, so cells inherit the row's selected or disabled colour explicitly.
    expect(declarationsFor('[data-uifn-component="table"][data-uifn-part="row"]:is([aria-selected="true"], [data-state="selected"], [data-selected]:not([data-selected="false"]), [aria-disabled="true"], [data-disabled]:not([data-disabled="false"])):not([data-uifn-unstyled="true"]) > [data-uifn-component="table"]:is([data-uifn-part="cell"], [data-uifn-part="head"])'))
      .toContain('color: inherit;');
    // An unstyled row draws no selection marker.
    for (const marker of markers) {
      expect(marker).toContain(':not([data-uifn-unstyled="true"]) > ');
    }
    const numeric = declarationsFor('[data-uifn-component="table"][data-uifn-part="cell"]:is([data-numeric]:not([data-numeric="false"]), [data-align="end"])');
    expect(numeric).toContain('text-align: end;');
    expect(numeric).toContain('font-variant-numeric: tabular-nums;');
    expect(declarationsFor('[data-uifn-component="table"]:is([data-uifn-part="cell"], [data-uifn-part="head"]):not([data-uifn-unstyled="true"]) :is(code, kbd, samp)'))
      .toContain('font-family: var(--uifn-typography-family-mono, monospace);');
    const placeholder = declarationsFor('[data-uifn-component="table"][data-uifn-part="cell"]:is([data-state="empty"], [data-state="error"])');
    expect(placeholder).toContain('text-align: center;');
    expect(placeholder).toContain('white-space: normal;');
    expect(declarationsFor('[data-uifn-component="table"]:is([data-uifn-part="row"], [data-uifn-part="head"], [data-uifn-part="cell"]):focus-visible'))
      .toContain('outline-offset: calc(max(2px, .125rem) * -1);');
  });

  it('keeps table rows and cells square inside the rounded root and the card footer square inside its card', () => {
    const square = declarationsFor('[data-uifn-component="table"]:is([data-uifn-part="table"], [data-uifn-part="header"], [data-uifn-part="body"], [data-uifn-part="footer"], [data-uifn-part="row"], [data-uifn-part="head"], [data-uifn-part="cell"], [data-uifn-part="caption"])');
    expect(square).toContain('border-radius: 0;');
    // Both rules come after the generic part radius and the card's nested-panel radius, so they win.
    expect(sourceStyles.indexOf('[data-uifn-part="caption"])) {\n    border-radius: 0;'))
      .toBeGreaterThan(sourceStyles.indexOf(':where([data-uifn-component][data-uifn-part]) {\n    --uifn-component-panel-radius'));
    const footer = ':where([data-uifn-component="card"][data-uifn-part="root"]:not([data-uifn-unstyled="true"]) > [data-uifn-component="card"][data-uifn-part="footer"]) {\n    border-radius: 0;';
    expect(sourceStyles.indexOf(footer)).toBeGreaterThan(sourceStyles.indexOf('[data-uifn-part="content"], [data-uifn-part="footer"])) {\n    --uifn-nested-panel-radius'));
  });

  it('keeps the progress label and value on one row above the track', () => {
    expect(declarationsFor('[data-uifn-component="meter"][data-uifn-part="label"]\n  )')).toContain('grid-row: 1;');
    const value = declarationsFor('[data-uifn-component="meter"][data-uifn-part="valueText"]\n  )');
    expect(value).toContain('grid-row: 1;');
    expect(value).toContain('grid-column: 2;');
    expect(declarationsFor('[data-uifn-component="progress"][data-uifn-part="circle"]')).toContain('inline-size: var(--uifn-data-row-size);');
  });

  it('marks the current page and quiets unavailable pagination controls', () => {
    const current = declarationsFor('[data-uifn-component="pagination"][data-uifn-part="pageTrigger"]:is([aria-current="page"], [data-selected]:not([data-selected="false"]))');
    expect(current).toContain('border-color: var(--uifn-data-selected-border);');
    expect(current).toContain('background: var(--uifn-data-selected-bg);');
    expect(current).toContain('color: var(--uifn-data-selected-fg);');
    expect(declarationsFor('[data-uifn-component="pagination"][data-uifn-part="pageTrigger"]:hover:not(:disabled, [aria-disabled="true"], [aria-current="page"])'))
      .toContain('background: var(--uifn-data-hover-bg);');
    const unavailable = sourceStyles.match(/\[data-uifn-component="pagination"\]\[data-uifn-part="next"\]\n  \):where\(:disabled, \[aria-disabled="true"\]\) \{([^}]*)\}/)?.[1] ?? '';
    expect(unavailable).toContain('cursor: not-allowed;');
    expect(unavailable).toContain('background: transparent;');
  });

  it('paints progress and meter ranges by state and keeps the indeterminate segment usable without motion', () => {
    expect(declarationsFor('[data-uifn-component="progress"][data-uifn-part="range"][data-state="complete"]'))
      .toContain('background: var(--uifn-color-success-solid, var(--uifn-component-accent));');
    expect(declarationsFor('[data-uifn-component="progress"][data-uifn-part="range"][data-state="error"]'))
      .toContain('background: var(--uifn-component-danger);');
    expect(declarationsFor('[data-uifn-component="meter"][data-uifn-part="range"][data-state="suboptimum"]'))
      .toContain('background: var(--uifn-color-warning-solid, var(--uifn-component-accent));');
    expect(declarationsFor('[data-uifn-component="meter"][data-uifn-part="range"][data-state="critical"]'))
      .toContain('background: var(--uifn-component-danger);');
    expect(sourceStyles).toMatch(/@keyframes uifn-progress-indeterminate \{\n  from \{\n    margin-inline-start: -40%;/);
    const reduced = sourceStyles.slice(sourceStyles.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toMatch(/\[data-state="indeterminate"\]:not\(\[data-uifn-unstyled="true"\]\)\) \{\n      inline-size: 100%;\n      margin-inline-start: 0;\n      animation: none !important;\n      background: repeating-linear-gradient\(-45deg, var\(--uifn-component-accent\) 0 \.375rem, transparent \.375rem \.75rem\);/);
    // The steady range keeps full strength so it clears 3:1 against the track.
    expect(reduced.slice(0, reduced.indexOf('@media (forced-colors: active)'))).not.toContain('opacity:');
    // Slider keeps its own track and range rules.
    expect(declarationsFor('[data-uifn-component="slider"][data-uifn-part="range"]')).toContain('background: var(--uifn-component-accent);');
  });

  it('hides the native scrollbar only while a styled custom one replaces it, with the viewport ring inside the clipped root', () => {
    // Exactly one rule hides the native bar, and only beside a shown, styled scrollbar that holds a shown, styled thumb.
    const shown = ':not([hidden], [data-uifn-unstyled="true"])';
    const hidesNativeScrollbar = /(?:^|;)\s*scrollbar-width\s*:\s*none\s*(?:!\s*important\s*)?(?:;|$)/i;
    const hiding = [...sourceStyles.matchAll(/([^{}]+)\{([^{}]+)\}/g)].filter(([, , body]) =>
      body.includes('scrollbar-width: none;') || hidesNativeScrollbar.test(body.replace(/\/\*[\s\S]*?\*\//g, ' ')));
    expect(hiding.map(([, selector]) => selector.trim())).toEqual([
      `:where([data-uifn-component="scroll-area"][data-uifn-part="root"]:has(> [data-uifn-component="scroll-area"][data-uifn-part="scrollbar"]${shown} > [data-uifn-component="scroll-area"][data-uifn-part="thumb"]${shown}) > [data-uifn-component="scroll-area"][data-uifn-part="viewport"])`,
    ]);
    expect(hiding[0]?.[2]).toContain('scrollbar-width: none;');
    expect(declarationsFor('[data-uifn-component="scroll-area"][data-uifn-part="viewport"]')).toContain('scrollbar-width: thin;');
    expect(declarationsFor('[data-uifn-component="scroll-area"][data-uifn-part="viewport"]:focus-visible'))
      .toContain('outline-offset: calc(max(2px, .125rem) * -1);');
    expect(declarationsFor('[data-uifn-component="separator"][data-uifn-part="root"]:is([data-orientation="vertical"], [aria-orientation="vertical"])'))
      .toContain('inline-size: var(--uifn-component-border-width);');
  });

  it('keeps data display state visible in forced colors', () => {
    const forced = sourceStyles.slice(sourceStyles.indexOf('Data display state drawn with a fill')).split('\n  }\n')[0];
    expect(forced).toContain('[data-uifn-component="progress"][data-uifn-part="range"]');
    expect(forced).toContain('background: CanvasText;');
    expect(forced).toContain('[data-uifn-component="pagination"][data-uifn-part="pageTrigger"]:is([aria-current="page"]');
    expect(forced).toContain('background: Highlight;');
    // Focus on a Highlight fill switches to HighlightText, disabled rows read as GrayText and selected cards keep a marker.
    const focus = forced.match(/:where\(\n([^{]*:focus-visible\n)\s*\):where\(:not\(\[data-uifn-unstyled="true"\]\)\) \{\n\s*outline-color: HighlightText;/);
    expect(focus?.[1]).toContain('[data-uifn-component="table"][data-uifn-part="row"]');
    // The current page's ring sits outside its fill, on Canvas, so it keeps Highlight.
    expect(focus?.[1]).not.toContain('pagination');
    expect(focus?.[1]).toContain(':not([data-uifn-unstyled="true"]) > [data-uifn-component="table"]:is([data-uifn-part="cell"], [data-uifn-part="head"]):focus-visible');
    const stillForced = sourceStyles.slice(sourceStyles.indexOf('@media (forced-colors: active) and (prefers-reduced-motion: reduce)')).split('\n  }\n')[0];
    expect(stillForced).toMatch(/\[data-state="indeterminate"\]:not\(\[data-uifn-unstyled="true"\]\)\) \{\n\s*forced-color-adjust: none;\n\s*background: repeating-linear-gradient\(-45deg, CanvasText/);
    expect(forced).toMatch(/\[data-disabled="false"\]\)\):where\(:not\(\[data-uifn-unstyled="true"\]\)\) > [^{]*\{\n\s*color: GrayText;/);
    expect(forced).toMatch(/\[data-uifn-component="card"\]\[data-uifn-part="root"\]:is\([^{]*\{\n\s*border-color: Highlight;/);
    // The invalid marker is a border, so it stays on while the focus ring sits inside it and positioning is untouched.
    expect(forced).toMatch(/\[data-uifn-component="table"\]\[data-uifn-part="cell"\]\[aria-invalid="true"\]:not\(\[data-uifn-unstyled="true"\]\)\) \{\n\s*border: var\(--uifn-border-width-strong, 2px\) dashed CanvasText;\n\s*\}/);
    expect(sourceStyles).not.toMatch(/aria-invalid="true"\][^{]*\{[^}]*position: relative/);
    expect(forced).toMatch(/> \[data-uifn-component="table"\]\[data-uifn-part="cell"\]\[aria-invalid="true"\]:not\(\[data-uifn-unstyled="true"\]\)\) \{\n\s*border-color: HighlightText;/);
    expect(declarationsFor('[data-uifn-component="table"][data-uifn-part="cell"][aria-invalid="true"]:focus-visible'))
      .toContain('outline-offset: calc((max(2px, .125rem) + var(--uifn-border-width-strong, 2px)) * -1);');
    // The scrolling table root is not a containing block, so absolutely placed cell menus keep their own.
    expect(declarationsFor('[data-uifn-component="table"][data-uifn-part="root"]')).not.toContain('position:');
    expect(forced).toMatch(/:not\(:focus-visible\)\):where\(:not\(\[data-uifn-unstyled="true"\]\)\) \{\n\s*outline: var\(--uifn-border-width-strong, 2px\) solid Highlight;/);
  });

  it('keeps data display forced colors inside the media block and a disabled current page in GrayText', () => {
    const rules = [...atRuleBody('@media (forced-colors: active)').matchAll(/([^{}]+)\{([^{}]+)\}/g)]
      .map(([, selectors, declarations]) => ({ selectors, declarations }));
    const find = (part: string, declaration: string) => rules.filter(({ selectors, declarations }) =>
      selectors.includes(part) && declarations.includes(declaration));
    const pageTrigger = '[data-uifn-component="pagination"][data-uifn-part="pageTrigger"]';
    const disabled = ':disabled, [aria-disabled="true"], [data-disabled]:not([data-disabled="false"])';

    expect(find('[data-uifn-component="progress"][data-uifn-part="range"]', 'background: CanvasText;')).toHaveLength(1);
    expect(find('[data-uifn-component="table"][data-uifn-part="row"]', 'background: Highlight;')).toHaveLength(1);
    expect(find('[data-uifn-component="table"][data-uifn-part="row"]', 'outline-color: HighlightText;')).toHaveLength(1);
    expect(find('[data-uifn-component="table"][data-uifn-part="row"]', 'color: GrayText;')).toHaveLength(1);
    expect(find('[data-uifn-component="table"][data-uifn-part="cell"][aria-invalid="true"]', 'dashed CanvasText;')).toHaveLength(1);
    expect(find('[data-uifn-component="card"][data-uifn-part="root"]', 'border-color: Highlight;')).toHaveLength(1);

    const fills = find(pageTrigger, 'background: Highlight;');
    expect(fills).toHaveLength(1);
    expect(fills[0].selectors).toContain(`${pageTrigger}:is([aria-current="page"], [data-selected]:not([data-selected="false"])):where(:not(${disabled}))`);
    expect(fills[0].declarations).toMatch(/^\s*color: HighlightText;/m);
    const grayed = find(pageTrigger, 'color: GrayText;');
    expect(grayed).toHaveLength(1);
    expect(grayed[0].selectors).toContain(`${pageTrigger}:is(${disabled})`);
    expect(grayed[0].declarations).toMatch(/^\s*color: GrayText;/m);
    expect(grayed[0].declarations).not.toContain('background');
  });

  it('places the standard backdrop filter after its prefixed fallback', () => {
    const prefixed = sourceStyles.indexOf('-webkit-backdrop-filter: blur(var(--uifn-space-1');
    const standard = sourceStyles.indexOf('\n    backdrop-filter: blur(var(--uifn-space-1');

    expect(prefixed).toBeGreaterThanOrEqual(0);
    expect(standard).toBeGreaterThan(prefixed);
  });

  it('uses the theme scrim and focus ring with the legacy fallbacks', () => {
    expect(sourceStyles).toContain('background: var(--uifn-color-overlay-scrim, color-mix(in srgb, var(--uifn-component-scrim-fallback) 56%, transparent))');
    expect(sourceStyles).toContain('outline: max(2px, .125rem) solid var(--uifn-color-focus-ring, var(--uifn-component-accent))');
    expect(sourceStyles).toContain('outline-width: max(2px, var(--uifn-border-width-strong, 2px))');
    expect(sourceStyles).toContain('outline-color: var(--uifn-color-focus-ring, var(--uifn-component-accent))');
  });

  it('sizes avatars through public UIFn size tokens', () => {
    expect(sourceStyles).toContain('--uifn-avatar-size: calc(var(--uifn-styled-controls-size, var(--uifn-control-size-md, 2.5rem)) + var(--uifn-space-6, 1.5rem))');
    expect(sourceStyles).toContain('inline-size: var(--uifn-avatar-size)');
    expect(sourceStyles).toContain('[data-uifn-size="sm"], [data-uifn-size="icon-sm"]');
    expect(sourceStyles).toContain('--uifn-avatar-size: var(--uifn-control-size-sm, 2rem)');
    expect(sourceStyles).toContain('--uifn-avatar-size: var(--uifn-control-size-md, 2.5rem)');
    expect(sourceStyles).toContain('--uifn-avatar-size: var(--uifn-control-size-lg, 3rem)');
  });

  it.each([
    ['button', 'root', '--uifn-action-hover-bg'],
    ['toggle', 'root', '--uifn-action-border'],
    ['input', 'root', '--uifn-component-bg'],
    ['input-group', 'root', '--uifn-color-focus-ring'],
    ['password-input', 'input', '--uifn-component-border'],
    ['textarea', 'root', '--uifn-control-block-size'],
    ['field', 'label', '--uifn-typography-weight-semibold'],
    ['badge', 'root', '--uifn-badge-bg'],
    ['skeleton', 'root', '--uifn-motion-duration-slow'],
    ['avatar', 'root', '--uifn-avatar-size'],
  ])('styles %s using public tokens', (component, part, token) => {
    const selector = `[data-uifn-component="${component}"][data-uifn-part="${part}"]`;
    const blocks = declarationBlocksFor(selector);
    expect(blocks.join('\n')).toContain(`var(${token}`);
    expectTokenPaint(blocks, selector);
  });

  it.each([
    'alert-dialog', 'context-menu', 'dialog', 'drawer', 'hover-card',
    'menu', 'menubar', 'popover', 'toast', 'tooltip',
  ])('styles the %s overlay with public surface tokens', (component) => {
    const selector = `[data-uifn-component="${component}"]`;
    const part = component === 'toast' ? 'root' : 'content';
    expect(declarationsFor(`${selector}[data-uifn-part="${part}"]`)).toContain('var(--uifn-color-surface-overlay');
    expectTokenPaint(declarationBlocksFor(selector), selector);
  });

  const selectionComponents = [
    'select', 'combobox', 'listbox', 'command', 'tabs', 'segment-group',
    'toggle-group', 'switch', 'checkbox', 'checkbox-group', 'radio-group',
  ];

  // Removes every balanced :where(...) group and pseudo-element, leaving what adds specificity.
  function specificSelectorText(selector: string): string {
    let rest = '';
    for (let index = 0; index < selector.length;) {
      if (selector.startsWith(':where(', index)) {
        let depth = 0;
        let end = index + ':where'.length;
        do {
          if (selector[end] === '(') depth += 1;
          else if (selector[end] === ')') depth -= 1;
          end += 1;
        } while (depth > 0 && end < selector.length);
        index = end;
      } else {
        rest += selector[index];
        index += 1;
      }
    }
    return rest.replace(/::?(?:before|after|placeholder)/g, '').replace(/[\s,]/g, '');
  }

  it.each(selectionComponents)('styles %s with public tokens and zero-specificity selectors', (component) => {
    const selector = `[data-uifn-component="${component}"]`;
    const blocks = declarationBlocksFor(selector);
    expect(blocks.length).toBeGreaterThan(0);
    expectTokenPaint(blocks, selector);
    const selectors = [...sourceStyles.matchAll(/([^{}]+)\{[^{}]+\}/g)]
      .map(([, text]) => text.replace(/\/\*[\s\S]*?\*\//g, '').trim())
      .filter(text => text.includes(selector));
    for (const text of selectors) expect(specificSelectorText(text), text).toBe('');
  });

  it('sizes selection controls from the nearest density', () => {
    const shared = declarationsFor('[data-uifn-component="radio-group"]\n  )');
    expect(shared).toContain('--uifn-selection-size: var(--uifn-selection-size-override, var(--uifn-styled-controls-size, var(--uifn-control-block-size)));');
    expect(shared).toContain('--uifn-selection-padding-inline: var(--uifn-selection-padding-inline-override, var(--uifn-styled-controls-padding-inline, var(--uifn-control-padding-inline)));');
    expect(declarationsFor('[data-uifn-component="command"][data-uifn-part="item"]')).toContain('min-block-size: var(--uifn-selection-size);');
    expect(declarationsFor('[data-uifn-component="tabs"][data-uifn-part="trigger"]'))
      .toContain('min-block-size: calc(var(--uifn-selection-size) - var(--uifn-selection-inset) * 2);');
    expect(declarationsFor('[data-uifn-component="checkbox"][data-uifn-part="control"]')).toContain('inline-size: var(--uifn-selection-box);');
  });

  it('marks the keyboard-active popup option and the selected option differently', () => {
    expect(sourceStyles).toMatch(/\[data-uifn-component="command"\]\[data-uifn-part="item"\]\n  \):where\(:hover, \[tabindex="0"\]/);
    expect(sourceStyles).toMatch(/\[data-uifn-component="listbox"\]\[data-uifn-part="item"\]\):where\(:hover, :focus-visible/);
    const selected = sourceStyles.match(/\):where\(\[aria-selected="true"\], \[data-state="checked"\]\) \{([^}]+)\}/)?.[1];
    expect(selected).toContain('background: var(--uifn-selection-selected-bg);');
    expect(sourceStyles).toContain('--uifn-selection-selected-bg: var(--uifn-color-accent-subtle, var(--uifn-component-bg-muted));');
    const activeSelected = sourceStyles.match(
      /\[data-uifn-component="command"\]\[data-uifn-part="item"\]\n  \):where\(\[tabindex="0"\], \[data-highlighted\][^{]*\{([^}]+)\}/,
    )?.[1];
    expect(sourceStyles).toContain(':where([tabindex="0"], [data-highlighted]:not([data-highlighted="false"])):where(:not(:disabled, [aria-disabled="true"], [data-disabled]:not([data-disabled="false"]))) {');
    expect(activeSelected).toContain('box-shadow: inset 0 0 0 var(--uifn-border-width-strong, 2px) var(--uifn-color-focus-ring, var(--uifn-component-accent));');
  });

  it('lets an explicit size prop win over any density without changing nested controls', () => {
    const shared = declarationsFor('[data-uifn-component="radio-group"]\n  )');
    expect(shared).toContain('--uifn-selection-size: var(--uifn-selection-size-override, var(--uifn-styled-controls-size, var(--uifn-control-block-size)));');
    const sizedRules = [...sourceStyles.matchAll(/([^{}]+)\{([^{}]+)\}/g)].filter(([, selectors]) => /\):is\(\[data-uifn-part="root"\], \[data-uifn-part="positioner"\], \[data-uifn-part="content"\], \[data-uifn-portal-id\]\):is\(\[data-uifn-size="(?:sm|md|lg)"\]/.test(selectors));
    expect(sizedRules).toHaveLength(3);
    for (const [, , body] of sizedRules) {
      expect(body).toContain('--uifn-selection-size-override: var(--uifn-control-size-');
      expect(body).not.toContain('--uifn-styled-controls-');
    }
    const reset = sourceStyles.indexOf('--uifn-selection-size-override: initial;');
    expect(reset).toBeGreaterThan(0);
    expect(reset).toBeLessThan(sourceStyles.indexOf('--uifn-selection-size-override: var(--uifn-control-size-sm, 2rem);'));
    expect(sourceStyles.slice(sourceStyles.indexOf('@layer uifn.preferences {'))).not.toContain('selection-size-override');
  });

  it('keeps the size of a root on its portalled popup rows', () => {
    // Carried styling applies only when the popup has no explicit size or density.
    for (const size of ['sm', 'md', 'lg']) {
      const body = declarationsFor(`):is([data-uifn-part="root"], [data-uifn-part="positioner"], [data-uifn-part="content"], [data-uifn-portal-id]):is([data-uifn-size="${size}"], [data-uifn-portal-size="${size}"]:not([data-uifn-size]))`);
      expect(body).toContain(`--uifn-selection-size-override: var(--uifn-control-size-${size}`);
    }
    expect(declarationsFor('[data-uifn-portal-density="compact"]:not([data-uifn-density])')).toContain('--uifn-styled-controls-size: var(--uifn-control-size-sm, 2rem);');
  });

  it('draws one field border and one focus ring with a wrapper between the control and its trigger or input', () => {
    const takeover = declarationsFor('[data-uifn-component="select"][data-uifn-part="control"]:not([data-uifn-unstyled="true"]) [data-uifn-component="select"][data-uifn-part="trigger"],\n    [data-uifn-component="combobox"][data-uifn-part="control"]:not([data-uifn-unstyled="true"]) [data-uifn-component="combobox"][data-uifn-part="input"]\n  )');
    expect(takeover).toContain('border: 0;');
    const ring = declarationsFor('[data-uifn-component="select"][data-uifn-part="control"]:has([data-uifn-component="select"][data-uifn-part="trigger"]:focus-visible)');
    expect(ring).toContain('outline: max(2px, var(--uifn-border-width-strong, 2px)) solid');
    expect(declarationsFor('[data-uifn-component="combobox"][data-uifn-part="control"]:has([data-uifn-component="combobox"][data-uifn-part="input"]:focus-visible)')).toBe(ring);
    const section = sourceStyles.slice(sourceStyles.indexOf('Selection and navigation controls'), sourceStyles.indexOf('public escape hatch'));
    expect(section).not.toMatch(/\[data-uifn-part="control"\][^,{]*(?::has\()?> \[data-uifn-component="(?:select|combobox)"\]\[data-uifn-part="(?:trigger|input)"\]/);
  });

  it('shows selected and checked labels in the accent foreground when primary text matches the subtle accent fill', () => {
    // Custom palette: primary text and the subtle accent fill are both #111111; the paired accent text is #ffffff.
    const palette: Record<string, string> = {
      '--uifn-color-text-primary': '#111111',
      '--uifn-color-accent-subtle': '#111111',
      '--uifn-color-accent-text': '#ffffff',
    };
    const variable = (name: string) => sourceStyles.match(new RegExp(`\\n\\s*${name}: ([^;]+);`))?.[1];
    const resolve = (value: string): string => {
      const reference = value.trim().match(/^var\((--[\w-]+)(?:, (.+))?\)$/);
      if (!reference) return value.trim();
      const [, name, fallback] = reference;
      if (palette[name]) return palette[name];
      const declared = variable(name);
      return resolve(declared ?? fallback!);
    };
    const luminance = (hex: string) => {
      const [r, g, b] = hex.slice(1).match(/../g)!.map(pair => {
        const channel = parseInt(pair, 16) / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (first: string, second: string) => {
      const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
      return (light + 0.05) / (dark + 0.05);
    };
    const checkedRow = declarationsFor('[data-uifn-component="radio-group"][data-uifn-part="item"]:has([data-uifn-component="radio-group"][data-uifn-part="itemControl"][aria-checked="true"])');
    const selectedOption = sourceStyles.match(/\):where\(\[aria-selected="true"\], \[data-state="checked"\]\) \{([^}]+)\}/)?.[1] ?? '';
    for (const block of [checkedRow, selectedOption]) {
      const background = resolve(block.match(/(?<![\w-])background: ([^;]+);/)![1]);
      const foreground = resolve(block.match(/(?<![\w-])color: ([^;]+);/)![1]);
      expect(background).toBe('#111111');
      expect(foreground).toBe('#ffffff');
      expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
    }
    // Select.ItemText would otherwise keep the component's primary text colour.
    expect(declarationsFor('[data-uifn-component="select"][data-uifn-part="itemText"]')).toContain('color: inherit;');
  });

  it('keeps the disabled border on a checkbox or radio whose root is disabled while hovered', () => {
    const hover = [...sourceStyles.matchAll(/([^{}]+)\{([^{}]+)\}/g)]
      .find(([selectors, , body]) => selectors.includes(':hover') && selectors.includes('[data-uifn-part="itemControl"]') && body.includes('border-color: var(--uifn-component-accent);'));
    expect(hover).toBeDefined();
    const disabledRoot = ':hover:not([aria-disabled="true"], [data-disabled]:not([data-disabled="false"]))';
    for (const root of [
      '[data-uifn-component="checkbox"][data-uifn-part="root"]',
      '[data-uifn-component="checkbox-group"][data-uifn-part="item"]',
      '[data-uifn-component="radio-group"][data-uifn-part="item"]',
    ]) expect(hover![1]).toContain(`${root}${disabledRoot} `);
  });

  it('wraps and truncates tab and toggle labels in a narrow track instead of scrolling them out of view', () => {
    const track = declarationsFor('[data-uifn-component="tabs"][data-uifn-part="list"],\n    [data-uifn-component="toggle-group"][data-uifn-part="root"]\n  )');
    expect(track).not.toMatch(/overflow/);
    expect(track).toContain('flex-wrap: wrap;');
    const triggers = declarationsFor('[data-uifn-component="tabs"][data-uifn-part="trigger"],\n    [data-uifn-component="toggle-group"][data-uifn-part="item"]\n  )');
    expect(triggers).toContain('flex: 0 1 auto;');
    expect(triggers).toContain('min-inline-size: 0;');
    expect(triggers).toContain('overflow: hidden;');
  });

  it('removes the native trigger outline only inside a styled control that draws the focus ring', () => {
    const removed = [...sourceStyles.matchAll(/([^{}]+)\{([^{}]+)\}/g)]
      .filter(([selectors, , body]) => /component="(?:select|combobox)"/.test(selectors) && /outline:\s*0/.test(body))
      .map(([, selectors]) => selectors.replace(/\/\*[\s\S]*?\*\//g, '').trim());
    expect(removed).toHaveLength(1);
    const items = removed[0].replace(/^:where\(|\):where\(:hover, :focus-visible\)$/g, '').split(',').map(item => item.trim());
    for (const item of items) expect(item).toMatch(/\[data-uifn-part="control"\]:not\(\[data-uifn-unstyled="true"\]\) \[data-uifn-component="(?:select|combobox)"\]\[data-uifn-part="(?:trigger|input)"\]$/);
  });

  it('keeps a standalone select trigger or combobox input drawn as a field', () => {
    const field = declarationsFor('[data-uifn-component="select"][data-uifn-part="trigger"],\n    [data-uifn-component="combobox"][data-uifn-part="input"]\n  )');
    expect(field).toContain('border: var(--uifn-component-border-width) solid var(--uifn-component-border);');
    expect(field).toContain('background: var(--uifn-component-bg);');
  });

  it('keeps invalid and disabled field states on a trigger or input at any depth', () => {
    const invalid = declarationsFor('[data-uifn-component="combobox"][data-uifn-part="input"][aria-invalid="true"]\n  )');
    expect(invalid).toContain('border-color: var(--uifn-component-danger);');
    const invalidRule = sourceStyles.slice(0, sourceStyles.indexOf('[data-uifn-component="combobox"][data-uifn-part="input"][aria-invalid="true"]\n  )'));
    const hoverRule = invalidRule.lastIndexOf('[data-uifn-component="combobox"][data-uifn-part="input"]:is(:hover, [aria-expanded="true"])');
    expect(hoverRule).toBeGreaterThan(0);
    expect(sourceStyles).not.toMatch(/\[data-uifn-part="root"\][^,{]*> :is\(\[data-uifn-part="trigger"\], \[data-uifn-part="input"\]\)/);
    expect(declarationsFor('[data-uifn-component="select"][data-uifn-part="root"]:is([aria-disabled="true"], [data-disabled]:not([data-disabled="false"])) [data-uifn-component="select"][data-uifn-part="trigger"]'))
      .toContain('background: var(--uifn-component-bg-muted);');
  });

  it('scopes every descendant part selector in the selection section to its component', () => {
    const section = sourceStyles.slice(sourceStyles.indexOf('Selection and navigation controls'), sourceStyles.indexOf('public escape hatch'))
      .replace(/\/\*[\s\S]*?\*\//g, '');
    // A part selector inside an :is() list that follows a component group is qualified by that group.
    const insideQualifiedList = (index: number) => {
      const open = section.lastIndexOf('):is(', index);
      return open >= 0 && !/[()]/.test(section.slice(open + 5, index));
    };
    const unscoped = [...section.matchAll(/(?<![\])"\w])\[data-uifn-part="[\w-]+"\]/g)]
      .filter(match => section[match.index - 1] !== ')' && !insideQualifiedList(match.index))
      .map(match => section.slice(Math.max(0, match.index - 80), match.index + 40));
    expect(unscoped).toEqual([]);
  });

  it('the unscoped part check also rejects an unqualified direct child', () => {
    const sample = ':where([data-uifn-component="select"][data-uifn-part="control"] > [data-uifn-part="trigger"])';
    expect([...sample.matchAll(/(?<![\])"\w])\[data-uifn-part="[\w-]+"\]/g)].filter(match => sample[match.index - 1] !== ')')).toHaveLength(1);
  });

  it('keeps fill-drawn selection state visible in forced colors', () => {
    const preferences = sourceStyles.slice(sourceStyles.indexOf('@layer uifn.preferences {'));
    const forcedStart = preferences.indexOf('Selection and navigation state drawn with a fill');
    const forced = preferences.slice(forcedStart, preferences.indexOf('\n  }\n', forcedStart));
    expect(preferences.indexOf('Selection and navigation state drawn with a fill'))
      .toBeGreaterThan(preferences.indexOf(':where([data-uifn-component][data-uifn-part]) {\n      border-color: CanvasText;'));
    expect(forced).toContain('[data-uifn-component="radio-group"][data-uifn-part="itemIndicator"]');
    expect(forced).toContain('background: CanvasText;');
    expect(forced).toContain('[data-uifn-component="tabs"][data-uifn-part="trigger"][aria-selected="true"]');
    expect(forced).toContain('background: Highlight;');
    expect(forced).toContain('outline: var(--uifn-border-width-strong, 2px) solid Highlight;');
    expect(forced).toContain('color: HighlightText;');
    expect(forced).toContain('outline-color: HighlightText;');
    expect(forced).toContain('[data-uifn-component="listbox"][data-uifn-part="item"]:focus-visible:is([aria-selected="true"], [data-state="checked"])');
    for (const ancestor of forced.matchAll(/\) (\[data-uifn-component="[a-z-]+"\]\[data-uifn-part(?:="thumb")?\])/g)) {
      expect(forced.slice(Math.max(0, ancestor.index! - 45), ancestor.index! + 1)).toContain(':where(:not([data-uifn-unstyled="true"]))');
    }
    expect(forced).toMatch(/\[data-uifn-component="switch"\]\[data-uifn-part="thumb"\]:not\(\[data-uifn-unstyled="true"\]\)\) \{\n      background: HighlightText;/);
    for (const [, selectors] of forced.slice(forced.indexOf('*/') + 2).matchAll(/([^{}]+)\{[^{}]+\}/g)) expect(specificSelectorText(selectors.replace(/\/\*[\s\S]*?\*\//g, '').trim())).toBe('');
  });

  it('shows the inline command marker only while the command has focus', () => {
    const markers = sourceStyles.match(/\n[^\n]*\[data-uifn-component="command"\]\[data-uifn-part="item"\]\n\s+\):where\(\[tabindex="0"\]/g) ?? [];
    expect(markers).toHaveLength(3);
    for (const marker of markers) expect(marker).toContain('[data-uifn-component="command"][data-uifn-part="root"]:focus-within [data-uifn-component="command"]');
  });

  it('keeps icon segments and tabs or toggles with child elements on the centred flex row and ellipsizes text-only ones', () => {
    const textOnly = declarationsFor('[data-uifn-component="segment-group"][data-uifn-part="item"]:not(:has(svg, img)), :is([data-uifn-component="tabs"][data-uifn-part="trigger"], [data-uifn-component="toggle-group"][data-uifn-part="item"]):not(:has(*))');
    expect(textOnly).toContain('display: block;');
    expect(textOnly).toContain('text-overflow: ellipsis;');
    const base = sourceStyles.match(/:where\(\[data-uifn-component="segment-group"\]\[data-uifn-part="item"\]\) \{([^}]+)\}/)?.[1];
    expect(base).not.toContain('display:');
    expect(declarationsFor(':is([data-uifn-component="tabs"][data-uifn-part="trigger"], [data-uifn-component="toggle-group"][data-uifn-part="item"]):not([data-uifn-unstyled="true"]) > [data-uifn-component]')).toContain('flex: none;');
    const wrappedLabel = declarationsFor(':is([data-uifn-component="tabs"][data-uifn-part="trigger"], [data-uifn-component="toggle-group"][data-uifn-part="item"]):not([data-uifn-unstyled="true"]) > :not(svg, img, [data-uifn-component])');
    expect(wrappedLabel).toContain('min-inline-size: 0;');
    expect(wrappedLabel).toContain('text-overflow: ellipsis;');
    expect(declarationsFor('[data-uifn-component="segment-group"][data-uifn-part="item"]:has(svg, img), :is([data-uifn-component="tabs"][data-uifn-part="trigger"], [data-uifn-component="toggle-group"][data-uifn-part="item"]):has(*)')).toContain('justify-content: safe center;');
    expect(declarationsFor(':is([data-uifn-component="tabs"][data-uifn-part="trigger"], [data-uifn-component="segment-group"][data-uifn-part="item"], [data-uifn-component="toggle-group"][data-uifn-part="item"]):not([data-uifn-unstyled="true"]) > :is(svg, img)')).toContain('flex: none;');
  });

  it('skips pseudo-element decorations on unstyled parts', () => {
    const section = sourceStyles.slice(sourceStyles.indexOf('Selection and navigation controls'), sourceStyles.indexOf('public escape hatch'));
    const pseudo = [...section.matchAll(/([^{}]+)::(?:before|after) \{/g)].map(([, selectors]) => selectors.replace(/\/\*[\s\S]*?\*\//g, ''));
    expect(pseudo.length).toBeGreaterThan(5);
    for (const selectors of pseudo) {
      for (const item of selectors.split(/,\n/)) expect(item, item).toContain(':not([data-uifn-unstyled="true"])');
    }
  });

  it('keeps the checked switch track on the solid accent while hovered', () => {
    const switchRules = [...sourceStyles.matchAll(/([^{}]+)\{([^{}]+)\}/g)]
      .filter(([, selectors]) => selectors.includes('[data-uifn-component="switch"]'));
    const checkedFill = switchRules.filter(([, selectors, body]) => /checked/.test(selectors) && /\bbackground(?:-color)?\s*:/.test(body));
    expect(checkedFill.length).toBeGreaterThan(0);
    for (const [, selectors] of checkedFill) expect(selectors, selectors.trim()).not.toMatch(/:hover/);
    expect(declarationsFor('[data-uifn-component="switch"][data-uifn-part="control"]:is([data-state="checked"], [aria-checked="true"])'))
      .toContain('background: var(--uifn-component-accent);');
  });

  it('draws the command input focus ring inside the input, which the root does not clip', () => {
    const ring = declarationsFor('[data-uifn-component="command"][data-uifn-part="input"]:focus-visible');
    expect(ring).toContain('box-shadow: inset 0 0 0 var(--uifn-border-width-strong, 2px)');
    expect(ring).toContain('outline: 0;');
    const input = declarationBlocksFor('[data-uifn-component="command"][data-uifn-part="input"])').join('\n');
    expect(input).toContain('border-start-start-radius: max(0px, calc(var(--uifn-component-panel-radius');
    expect(input).toContain('border-start-end-radius: max(0px, calc(var(--uifn-component-panel-radius');
  });

  it('keeps placeholder pseudo-elements outside :where() so they match', () => {
    expect(sourceStyles).toContain(':where([data-uifn-component="combobox"][data-uifn-part="input"]:not([data-uifn-unstyled="true"]))::placeholder');
    expect(sourceStyles).toContain(':where([data-uifn-component="command"][data-uifn-part="input"]:not([data-uifn-unstyled="true"]))::placeholder');
    expect(sourceStyles).not.toMatch(/::placeholder\)/);
  });

  it('keeps radios round and bounds checkbox corners in every shape', () => {
    expect(declarationsFor('[data-uifn-component="radio-group"][data-uifn-part="itemControl"]'))
      .toContain('border-radius: var(--uifn-radius-full, 999px);');
    expect(declarationsFor('[data-uifn-component="checkbox"][data-uifn-part="control"]'))
      .toContain('border-radius: min(var(--uifn-shape-control-radius, .375rem), calc(var(--uifn-selection-box) / 4));');
  });

  it('draws option and group check indicators without a font glyph', () => {
    for (const component of ['select', 'combobox', 'listbox', 'command', 'checkbox-group']) {
      expect(sourceStyles).toContain(`[data-uifn-component="${component}"][data-uifn-part="itemIndicator"]:not([hidden], :has(svg, img))`);
    }
    // The check is a rotated corner; physical sides keep it from mirroring in RTL.
    const check = sourceStyles.match(/\[data-uifn-component="select"\]\[data-uifn-part="itemIndicator"\][^{]*\)::before \{([^}]*)\}/)?.[1] ?? '';
    expect(check).toContain('rotate(45deg)');
    expect(check).toMatch(/border-right: [^;]+ solid currentColor;/);
    expect(check).toMatch(/border-bottom: [^;]+ solid currentColor;/);
    expect(check).not.toMatch(/border-inline-(start|end):/);
  });

  it('keeps the default alert-dialog action text at 4.5:1 on the danger fill when only accent tokens are set', () => {
    const action = declarationsFor('[data-uifn-component="alert-dialog"][data-uifn-part="action"]');
    expect(action).toContain('background: var(--uifn-component-danger);');
    expect(action).toContain('color: var(--uifn-component-danger-contrast);');
    expect(action).not.toContain('accent-contrast');
    const fallback = (token: string) =>
      sourceStyles.match(new RegExp(`${token}: var\\(--uifn-color-[\\w-]+, (#[0-9a-f]{3,6})\\);`, 'i'))?.[1];
    const luminance = (hex: string) => {
      const digits = hex.length === 4 ? [...hex.slice(1)].map(digit => digit + digit) : hex.slice(1).match(/../g)!;
      const [r, g, b] = digits.map(pair => {
        const channel = parseInt(pair, 16) / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const fill = fallback('--uifn-component-danger');
    const text = fallback('--uifn-component-danger-contrast');
    expect(fill).toBeDefined();
    expect(text).toBeDefined();
    const [light, dark] = [luminance(text!), luminance(fill!)].sort((a, b) => b - a);
    expect((light + 0.05) / (dark + 0.05)).toBeGreaterThanOrEqual(4.5);
  });

  it('wraps long unbroken tooltip labels inside the capped panel', () => {
    const tooltip = declarationsFor('[data-uifn-component="tooltip"][data-uifn-part="content"]');
    expect(tooltip).toMatch(/max-inline-size: min\(calc\(var\(--uifn-space-4, 1rem\) \* 18\)/);
    expect(tooltip).toContain('overflow-wrap: anywhere;');
  });

  it('keeps the validated accent text and subtle surface together on hover', () => {
    const declarations = declarationsFor('[data-uifn-component="button"][data-uifn-part="root"][data-uifn-variant="secondary"]');
    expect(declarations).toContain('--uifn-action-bg: var(--uifn-color-accent-subtle,');
    expect(declarations).toContain('--uifn-action-fg: var(--uifn-color-accent-text,');
    // Pointed at, the fill differs from the normal one and takes the text colour worked out for it. The rendered
    // fills and their 4.5:1 text are measured in uifn/dom/browser/button-badge-feedback.spec.ts.
    expect(declarations).not.toContain('--uifn-action-hover-bg: var(--uifn-action-bg);');
    expect(declarations).toContain('--uifn-action-hover-bg: var(--uifn-action-tint-hover);');
    expect(declarations).toContain('--uifn-action-hover-fg: var(--uifn-action-tint-hover-fg);');
  });

  it('positions every public Drawer side from the core data-side contract', () => {
    for (const side of ['left', 'top', 'right', 'bottom']) {
      expect(sourceStyles).toContain(`data-side="${side}"`);
    }
    expect(sourceStyles).toMatch(/part="positioner"\]\[data-side="left"\][\s\S]*?justify-content: flex-start/);
    expect(sourceStyles).toMatch(/part="positioner"\]\[data-side="bottom"\][\s\S]*?align-items: flex-end/);
    expect(sourceStyles).toMatch(/part="content"\]\[data-side="top"\][\s\S]*?border-block-end: var/);
    expect(sourceStyles).toMatch(/part="content"\]\[data-side="bottom"\][\s\S]*?border-block-start: var/);
  });

  it.each([
    ['[data-uifn-component][data-uifn-part="trigger"]', 'control', 'var(--uifn-component-radius-md)'],
    ['[data-uifn-component][data-uifn-part="input"]', 'control', 'var(--uifn-component-radius-md)'],
    ['[data-uifn-component="number-input"][data-uifn-part="increment"]', 'control', 'var(--uifn-component-radius-md)'],
    ['[data-uifn-component="password-input"][data-uifn-part="visibilityTrigger"]', 'control', 'var(--uifn-component-radius-md)'],
    ['[data-uifn-component="switch"][data-uifn-part="control"]', 'control', '999px'],
    ['[data-uifn-component="dialog"][data-uifn-part="content"]', 'panel', 'var(--uifn-component-radius-lg)'],
    ['[data-uifn-component="tabs"][data-uifn-part="trigger"]', 'tab', 'var(--uifn-component-radius-md)'],
    ['[data-uifn-component="segment-group"][data-uifn-part="item"]', 'tab', 'var(--uifn-component-radius-md)'],
  ])('uses the %s group shape radius with its prior fallback', (selector, group, fallback) => {
    expect(declarationsFor(selector)).toContain(`border-radius: var(--uifn-shape-${group}-radius, ${fallback});`);
  });

  it.each([
    ['square', '0', '0px', '0', 'var(--uifn-space-2, .5rem)'],
    ['soft', 'var(--uifn-radius-md)', 'var(--uifn-radius-lg)', 'var(--uifn-radius-sm)', 'var(--uifn-space-3, .75rem)'],
    ['round', 'var(--uifn-radius-full)', 'var(--uifn-radius-xl)', 'var(--uifn-radius-full)', 'var(--uifn-space-4, 1rem)'],
  ])('publishes the %s shape preference tokens', (shape, control, panel, tab, gap) => {
    const declarations = declarationsFor(`[data-uifn-shape="${shape}"]`);
    expect(declarations).toContain(`--uifn-shape-control-radius: ${control};`);
    expect(declarations).toContain(`--uifn-shape-panel-radius: ${panel};`);
    expect(declarations).toContain(`--uifn-shape-tab-radius: ${tab};`);
    expect(declarations).toContain(`--uifn-shape-shell-gap: ${gap};`);
  });

  it('insets child panel corners by the padding of the enclosing surface', () => {
    expect(declarationsFor('[data-uifn-component="card"][data-uifn-part="root"]')).toContain('--uifn-panel-effective-radius: var(--uifn-component-panel-radius);');
    expect(declarationsFor('[data-uifn-component="fieldset"][data-uifn-part="content"]')).toContain('max(0px, calc(var(--uifn-panel-effective-radius) - var(--uifn-fieldset-padding)))');
    expect(declarationsFor('[data-uifn-component="fieldset"][data-uifn-part="root"]')).not.toContain('--uifn-nested-panel-radius:');
    expect(sourceStyles).toContain('max(0px, calc(var(--uifn-panel-effective-radius) - var(--uifn-card-padding)))');
    expect(sourceStyles).toContain('max(0px, calc(var(--uifn-shape-panel-radius) - var(--uifn-dialog-content-padding)))');
    expect(sourceStyles).toMatch(/--uifn-component-panel-radius: min\(\s*var\(--uifn-shape-panel-radius\),\s*var\(--uifn-nested-panel-radius, var\(--uifn-shape-panel-radius\)\)/);
    expect(declarationsFor('[data-uifn-component="accordion"][data-uifn-part="root"]')).toContain('border-radius: var(--uifn-component-panel-radius, var(--uifn-component-radius-md));');
    expect(declarationsFor('[data-uifn-component="listbox"][data-uifn-part="content"]')).toContain('border-radius: var(--uifn-component-panel-radius, var(--uifn-component-radius-lg));');
  });

  it.each([
    ['popover', 'md'],
    ['select', 'md'],
    ['navigation-menu', 'lg'],
    ['color-picker', 'lg'],
    ['date-picker', 'lg'],
    ['floating-panel', 'lg'],
    ['tour', 'lg'],
  ])('uses the enclosing panel radius for inline %s content', (component, fallback) => {
    expect(declarationsFor(`[data-uifn-component="${component}"][data-uifn-part="content"]`))
      .toContain(`border-radius: var(--uifn-component-panel-radius, var(--uifn-component-radius-${fallback}));`);
  });

  it('preserves the QR image and the geometry of the crop region', () => {
    expect(declarationsFor('[data-uifn-component][data-uifn-part])')).toContain('border-radius: var(--uifn-component-radius-md);');
    expect(declarationsFor('[data-uifn-component="qr-code"][data-uifn-part="image"]')).not.toContain('border-radius:');
    expect(declarationsFor('[data-uifn-component="image-cropper"][data-uifn-part="cropArea"]')).toContain('border-radius: .25rem;');
    expect(declarationsFor('[data-uifn-component="color-picker"][data-uifn-part="area"]')).not.toContain('border-radius:');
  });

  it.each([
    '[data-uifn-component="textarea"][data-uifn-part="root"]',
    'textarea[data-uifn-component][data-uifn-part="control"]',
    '[data-uifn-component="field"][data-uifn-part="control"] > textarea',
    '[data-uifn-component="input-group"][data-uifn-part="root"]:has(textarea)',
  ])('bounds multiline control corners by the panel radius for %s', (selector) => {
    const declarations = declarationsFor(selector);
    expect(declarations).toMatch(/border-radius: min\(\s*var\(--uifn-shape-control-radius, var\(--uifn-component-radius-md\)\),\s*var\(--uifn-shape-panel-radius, var\(--uifn-component-radius-md\)\)/);
  });
});
