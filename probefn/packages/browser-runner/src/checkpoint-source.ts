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
      // Tag a detached copy to identify the serialized controls without
      // changing their values, labels, or attributes in the live page.
      const copy = samples.length ? doc.implementation.createHTMLDocument().importNode(root, true) : root;
      if (samples.length) {
        const fields = controls(copy);
        samples.forEach(({ index }, sample) => fields[index]!.setAttribute(marker, String(sample)));
      }
      const serializer = new XMLSerializer();
      const markup = Array.from(doc.childNodes, node => node === root ? copy.outerHTML : serializer.serializeToString(node)).join('');
      const offsets: Array<[number, string]> = [];
      let removed = 0;
      const html = markup.replace(new RegExp(` ${marker}="(\\d+)"(?=>)`, 'g'), (attribute, sample, offset) => {
        offsets.push([offset - removed + 1, samples[Number(sample)]!.value]);
        removed += attribute.length;
        return '';
      });
      if (offsets.length !== samples.length) throw new Error('Checkpoint DOM could not locate all live controls in its serialization');
      return { html, offsets };
    }, { selector: sensitiveCheckpointFormSelector, marker: `data-probefn-${randomUUID()}` },
  );
  if (!captured) throw new Error('Checkpoint DOM frame detached during capture');
  return new CapturedCheckpointDom(captured.result.html, new Map(captured.result.offsets));
}
