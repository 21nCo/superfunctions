import { randomUUID } from 'node:crypto';
import { CapturedCheckpointDom, sensitiveCheckpointFormSelector, type CheckpointCaptureSource } from '@probefn/core';
import type { Page } from 'playwright';

import { captureCheckpointAccessibility, localCheckpointFrame } from './checkpoint-accessibility.js';
import { captureLayoutMetadata, captureStylesMetadata } from './page-model.js';

export function createPageCheckpointSource(
  page: Page,
  options: { ariaMode?: 'default' | 'ai'; includeStyles?: boolean; screenshot?: CheckpointCaptureSource['screenshot'] } = {},
): CheckpointCaptureSource {
  return {
    url: () => page.url(),
    viewportSize: () => page.viewportSize() ?? { width: 0, height: 0 },
    screenshot: options.screenshot ?? (() => page.screenshot({ fullPage: true })),
    domSnapshot: () => captureDom(page),
    accessibilitySnapshot: () => captureCheckpointAccessibility(page, options.ariaMode ?? 'default'),
    layoutSnapshot: () => captureLayoutMetadata(page),
    ...(options.includeStyles ? { stylesSnapshot: () => captureStylesMetadata(page) } : {}),
  };
}

async function captureDom(page: Page): Promise<CapturedCheckpointDom> {
  const captured = await localCheckpointFrame(page).selectors.callOnSelector(
    { selector: ':root', strict: true }, ({ elements }, { selector, marker }) => {
      const root = elements[0]!;
      const doc = root.ownerDocument;
      const controls = (container: Element) => Array.from(container.querySelectorAll(selector)).filter(
        (field): field is HTMLInputElement | HTMLTextAreaElement =>
          field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement,
      );
      const samples = controls(root).flatMap((field, index) => {
        const value = field.value;
        if (!value.trim() || value === field.defaultValue || value === '[REDACTED]') return [];
        if (field instanceof HTMLInputElement && ['checkbox', 'file', 'radio'].includes(field.type)) return [];
        return [{ index, value }];
      });
      // Open shadow roots and same-origin frames are absent from this markup,
      // but the page can repeat their control values in it.
      const formValues = new Set<string>();
      const nested: ParentNode[] = [];
      const enter = (container: ParentNode) => {
        for (const element of Array.from(container.querySelectorAll('*'))) {
          if (element.shadowRoot) nested.push(element.shadowRoot);
          const { contentDocument } = element as HTMLIFrameElement;
          if (contentDocument) nested.push(contentDocument);
        }
      };
      enter(doc);
      for (const container of nested) {
        enter(container);
        // Frame elements belong to another realm, so instanceof cannot identify them.
        for (const field of Array.from(container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(selector))) {
          if (['checkbox', 'file', 'radio'].includes(field.type)) continue;
          for (const value of [field.value, field.defaultValue]) {
            if (value?.trim() && value !== '[REDACTED]') formValues.add(value);
          }
        }
      }
      // Tag a detached copy to identify the serialized controls without
      // changing their values, labels, or attributes in the live page.
      const copy = samples.length ? doc.implementation.createHTMLDocument().importNode(root, true) : root;
      const fields = samples.length ? controls(copy) : [];
      const attributed = samples.map(({ index, value }, sample) => {
        const field = fields[index]!;
        field.setAttribute(marker, String(sample));
        const prefixLength = (field.cloneNode(false) as Element).outerHTML.indexOf(` ${marker}="${sample}"`);
        return { value, prefixLength };
      });
      // Serialize with the same scripting flag as Playwright's page.content().
      if (samples.length) doc.adoptNode(copy);
      const doctype = doc.doctype ? new XMLSerializer().serializeToString(doc.doctype) : '';
      const markup = doctype + copy.outerHTML;
      const offsets: Array<[number, { start: number; value: string }]> = [];
      let removed = 0;
      const html = markup.replace(new RegExp(` ${marker}="(\\d+)"(?=>)`, 'g'), (attribute, sample, offset) => {
        const { value, prefixLength } = attributed[Number(sample)]!;
        if (prefixLength < 0) throw new Error('Checkpoint DOM could not serialize a live control');
        offsets.push([offset - removed + 1, { start: offset - removed - prefixLength, value }]);
        removed += attribute.length;
        return '';
      });
      if (offsets.length !== samples.length || (samples.length && html !== doctype + root.outerHTML)) {
        throw new Error('Checkpoint DOM could not locate all live controls in its serialization');
      }
      return { html, offsets, formValues: [...formValues] };
    }, { selector: sensitiveCheckpointFormSelector, marker: `data-probefn-${randomUUID()}` },
  );
  if (!captured) throw new Error('Checkpoint DOM frame detached during capture');
  return new CapturedCheckpointDom(captured.result.html, new Map(captured.result.offsets), captured.result.formValues);
}
