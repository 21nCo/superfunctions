import { describe, expect, it } from 'vitest';

import { expectCpuTimeBelow } from '../../../test/checkpoints.js';
import { diffSemanticLayouts } from '../src/semantic-diff.js';

const row = (elementId: string, id: string, testId: string, name: string, x: number) => ({
  elementId, role: 'button', name, text: name, visible: true, disabled: false,
  selectorHints: { id, testId }, bounds: { x, y: 0, width: 100, height: 20 },
});

describe('semantic layout diff with masked identifiers', () => {
  it('reserves matching bounds when the first row with a masked ID is removed', () => {
    const baseline = [row('a', '[REDACTED]', '', 'Save', 0), row('b', '[REDACTED]', '', 'Save', 200)];
    const findings = diffSemanticLayouts({
      baselineKey: 'key', baselineLayoutPath: 'base.json', currentLayoutPath: 'cur.json', diffPath: 'diff.json',
      baselineLayout: { elements: baseline }, currentLayout: { elements: [baseline[1]!] },
    });
    expect(findings.map(finding => finding.findingId)).toEqual(['rf_missing_row_1']);
  });

  it('pairs an unchanged control by its test ID when its label is empty and its ID is masked', () => {
    const findings = diffSemanticLayouts({
      baselineKey: 'key',
      baselineLayout: { elements: [row('el_a', 'test-legacy-id', 'save', '', 0), row('el_b', 'other', 'cancel', '', 200)] },
      currentLayout: { elements: [row('el_redacted_button', '[REDACTED]', 'save', '', 0), row('el_b', 'other', 'cancel', '', 200)] },
      baselineLayoutPath: 'base.json', currentLayoutPath: 'cur.json', diffPath: 'diff.json',
      currentCheckpointRedacted: true,
    });
    expect(findings).toEqual([]);
  });

  it.each([
    { title: 'moved', current: row('field', '[REDACTED]', 'field', '[REDACTED]', 80), category: 'moved-element' },
    { title: 'missing', current: row('replacement', '', '', '[REDACTED]', 0), category: 'missing-element' },
  ])('reports a masked row as $title', ({ current, category }) => {
    const privateText = 'test-legacy-private-text';
    const testId = category === 'moved-element' ? 'field' : '';
    const findings = diffSemanticLayouts({
      baselineKey: 'key', baselineLayoutPath: 'base.json', currentLayoutPath: 'cur.json', diffPath: 'diff.json',
      baselineLayout: { elements: [row('field', '', testId, privateText, 0)] },
      currentLayout: { elements: [current] },
    });
    expect(findings.map(finding => finding.category)).toEqual([category]);
    expect(JSON.stringify(findings)).not.toContain(privateText);
  });

  it('reports a missing row when a replacement shares a mask-derived ID', () => {
    const original = { ...row('el_redacted_button', '', '', 'Redacted', 0), text: '' };
    const findings = diffSemanticLayouts({
      baselineKey: 'key', baselineLayoutPath: 'base.json', currentLayoutPath: 'cur.json', diffPath: 'diff.json',
      baselineLayout: { elements: [original] },
      currentLayout: { elements: [{ ...original, name: '[REDACTED]' }] },
    });
    expect(findings.map(finding => finding.findingId)).toEqual(['rf_missing_row_1']);
  });

  it('pairs controls whose IDs collapse to one mask one-to-one by test ID and keeps masked IDs out of evidence', () => {
    const base = { baselineKey: 'key', baselineLayoutPath: 'base.json', currentLayoutPath: 'cur.json', diffPath: 'diff.json' };
    const masked = [row('el_redacted_button', '[REDACTED]', 'first', 'A', 0), row('el_redacted_button_2', '[REDACTED]', 'second', 'B', 300)];
    const findings = diffSemanticLayouts({
      ...base,
      baselineLayout: { elements: masked },
      currentLayout: { elements: masked },
      currentCheckpointRedacted: true,
    });
    expect(findings).toEqual([]);
    const moved = diffSemanticLayouts({
      ...base,
      baselineLayout: { elements: [row('el_x', '', '', '[REDACTED]', 0)] },
      currentLayout: { elements: [row('el_x', '', '', '[REDACTED]', 100)] },
      currentCheckpointRedacted: true,
    });
    expect(moved.map(finding => finding.category)).toEqual(['moved-element']);
    expect(JSON.stringify(moved)).not.toContain('el_x');
    const same = diffSemanticLayouts({
      ...base,
      baselineLayout: { elements: [row('el_x', '', '', 'API_KEY=[REDACTED]', 0)] },
      currentLayout: { elements: [row('el_x', '', '', 'API_KEY=[REDACTED]', 0)] },
      currentCheckpointRedacted: true,
    });
    expect(same).toEqual([]);
    const lower = [row('a', '[redacted]', 'one', 'A', 0), row('b', '[redacted]', 'two', 'B', 300)];
    expect(diffSemanticLayouts({
      ...base, baselineLayout: { elements: lower }, currentLayout: { elements: lower }, currentCheckpointRedacted: true,
    })).toEqual([]);
  });

  it('reports a replaced masked control, keeps the unchanged one and pairs duplicate masked rows', () => {
    const base = { baselineKey: 'key', baselineLayoutPath: 'base.json', currentLayoutPath: 'cur.json', diffPath: 'diff.json', currentCheckpointRedacted: true };
    const replaced = diffSemanticLayouts({
      ...base,
      baselineLayout: { elements: [row('a', '[REDACTED]', 'delete', 'Delete', 0)] },
      currentLayout: { elements: [row('a', '[REDACTED]', 'cancel', 'Cancel', 0)] },
    });
    expect(replaced.map(finding => finding.category)).toEqual(['missing-element']);
    const survivor = diffSemanticLayouts({
      ...base,
      baselineLayout: { elements: [row('a', '[REDACTED]', 'one', 'A', 0), row('b', 'legacy-id', 'two', 'B', 300)] },
      currentLayout: { elements: [row('b', '[REDACTED]', 'two', 'B', 300)] },
    });
    expect(survivor.map(finding => finding.category)).toEqual(['missing-element']);
    expect(survivor[0]!.summary).toContain('Element 1');
    const duplicates = [row('a', '[REDACTED]', '', 'Remove', 0), row('b', '[REDACTED]', '', 'Remove', 200)];
    expect(diffSemanticLayouts({
      ...base, baselineLayout: { elements: duplicates }, currentLayout: { elements: duplicates },
    })).toEqual([]);
  });

  it.each([
    { title: 'moved', x: 40, expected: ['rf_moved_help'] },
    { title: 'stationary', x: 0, expected: [] },
  ])('reports a $title public control beside a masked row exactly as often as it moved', ({ x, expected }) => {
    const masked = row('el_redacted_button', '[REDACTED]', '', 'Checkout', 200);
    const findings = diffSemanticLayouts({
      baselineKey: 'key', baselineLayoutPath: 'base.json', currentLayoutPath: 'cur.json', diffPath: 'diff.json',
      baselineLayout: { elements: [row('el_help', 'help', '', 'Help', 0), masked] },
      currentLayout: { elements: [row('el_help', 'help', '', 'Help', x), masked] },
    });
    expect(findings.map(finding => finding.findingId)).toEqual(expected);
  });

  it('reports a control replaced by one with another public label under the same masked ID', () => {
    const base = { baselineKey: 'key', baselineLayoutPath: 'base.json', currentLayoutPath: 'cur.json', diffPath: 'diff.json' };
    const compare = (before: ReturnType<typeof row>[], after: ReturnType<typeof row>[]) => diffSemanticLayouts({
      ...base, baselineLayout: { elements: before }, currentLayout: { elements: after },
    }).map(finding => finding.findingId);
    const remove = row('a', '[REDACTED]', '', 'Delete', 0);
    expect(compare([remove], [row('a', '[REDACTED]', '', 'Cancel', 0)])).toEqual(['rf_missing_row_1']);
    // One side without a public label is no conflict, and neither is a changed label on one test ID.
    expect(compare([remove], [row('a', '[REDACTED]', '', '[REDACTED]', 0)])).toEqual([]);
    const tagged = (name: string, x: number) => row('a', '[REDACTED]', 'cart', name, x);
    expect(compare([tagged('Cart 1', 0), tagged('Cart 1', 200)], [tagged('Cart 2', 0), tagged('Cart 2', 200)])).toEqual([]);
  });

  it('pairs 20,000 moved rows that share a masked ID and a label in under 2 seconds of CPU time', () => {
    const rows = (y: number) => Array.from({ length: 20_000 }, (_, index) => {
      const element = row(`el_${index}`, '[REDACTED]', '', 'Remove', index);
      return { ...element, bounds: { ...element.bounds, y } };
    });
    const [before, after] = [rows(0), rows(10)];
    const start = process.cpuUsage();
    const findings = diffSemanticLayouts({
      baselineKey: 'key', baselineLayoutPath: 'base.json', currentLayoutPath: 'cur.json', diffPath: 'diff.json',
      baselineLayout: { elements: before }, currentLayout: { elements: after },
    });
    expectCpuTimeBelow(start, 2000);
    expect(findings).toEqual([]);
  });
});
