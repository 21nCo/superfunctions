import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

import {
  CapturedCheckpointAccessibility, sensitiveCheckpointFormSelector,
} from '@probefn/core';
import type { Page } from 'playwright';

interface AriaNode {
  role: string;
  text?: string;
  ref?: string;
  children?: Array<AriaNode | string>;
}

interface CaptureArguments {
  mode: 'default' | 'ai';
  sensitiveSelector: string;
  marker: string;
}

interface FrameCapture {
  nodes: AriaNode[];
  formValues: string[];
}

interface CaptureContext {
  elements: Element[];
  injected: {
    ariaSnapshotJSON(root: Element, options: { mode: CaptureArguments['mode'] }): { json: AriaNode[] };
  };
}

interface PlaywrightFrame {
  selectors: {
    callOnSelector<Result, Arguments>(
      target: { selector: string; strict: boolean },
      evaluate: (context: CaptureContext, args: Arguments) => Result,
      args: Arguments,
    ): Promise<{ frame: PlaywrightFrame; result: Result } | undefined>;
  };
}

// Playwright reads DOM values in its isolated world. Substitute values at
// those reads so derived names and text are protected before ARIA processing.
// The overrides affect only this synchronous evaluation, never the page DOM.
function captureFrame({ elements, injected }: CaptureContext, args: CaptureArguments): FrameCapture {
  type FormField = HTMLInputElement | HTMLTextAreaElement;
  const formValues = new Set<string>();
  const restore: Array<() => void> = [];
  const sensitive = new WeakMap<Element, boolean>();
  const isSensitive = (element: Element): element is FormField => {
    let match = sensitive.get(element);
    if (match === undefined) {
      match = (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
        && element.matches(args.sensitiveSelector);
      sensitive.set(element, match);
    }
    return match;
  };
  const mask = (field: FormField, value: string) => {
    if (!value.trim() || value === '[REDACTED]') return value;
    // A choice's value is a public option name, so only its own label is masked.
    if (!['checkbox', 'file', 'radio'].includes(field.type)) formValues.add(value);
    return args.marker;
  };
  const replaceGetter = <T, V>(
    prototype: T, key: keyof T, transform: (element: T, value: V) => V,
  ) => {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
    if (!descriptor?.get) throw new Error('Checkpoint accessibility value accessor is unavailable');
    Object.defineProperty(prototype, key, {
      ...descriptor,
      get(this: T): V {
        return transform(this, descriptor.get!.call(this) as V);
      },
    });
    restore.push(() => Object.defineProperty(prototype, key, descriptor));
    return descriptor.get;
  };

  try {
    const inputValue = replaceGetter<HTMLInputElement, string>(HTMLInputElement.prototype, 'value',
      (field, value) => isSensitive(field) ? mask(field, value) : value);
    const textareaValue = replaceGetter<HTMLTextAreaElement, string>(HTMLTextAreaElement.prototype, 'value',
      (field, value) => isSensitive(field) ? mask(field, value) : value);
    const labelText = new WeakMap<HTMLLabelElement, string | null>();
    const labelNodes = new WeakMap<Node, string>();
    const normalize = (text: string) => text.trim().replace(/\s+/g, ' ');
    // A page can update a control before the name that repeats its serialized value.
    const matchingValue = (field: FormField, text: string): string | undefined => {
      const live = (field instanceof HTMLInputElement ? inputValue : textareaValue).call(field) as string;
      return [live, field.defaultValue].find(value => value.trim() && normalize(value) === normalize(text));
    };
    const protectText = (node: Node, value: string | null) => {
      const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
      if (!value || !(element instanceof Element)) return value;
      if (element instanceof HTMLTextAreaElement && isSensitive(element)) return mask(element, value);
      const label = element.closest('label');
      if (!label) return value;
      if (!labelText.has(label)) {
        const control = label.control;
        const field = control && isSensitive(control) ? control : undefined;
        const walker = document.createTreeWalker(label, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, child => {
          if (child instanceof HTMLTextAreaElement && isSensitive(child)) return NodeFilter.FILTER_REJECT;
          return child.nodeType === Node.TEXT_NODE ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        });
        let text = '';
        if (field) while (walker.nextNode()) text += originalTextContent.call(walker.currentNode) as string;
        const original = field && matchingValue(field, text);
        const replacement = field === undefined || original === undefined ? null : mask(field, original);
        labelText.set(label, replacement);
        if (replacement === args.marker) {
          walker.currentNode = label;
          // A label can split one value across several inline text nodes.
          let first = true;
          while (walker.nextNode()) {
            const child = walker.currentNode;
            if (!(originalTextContent.call(child) as string).trim()) continue;
            labelNodes.set(child, first ? replacement : '');
            first = false;
          }
        }
      }
      return node === label ? labelText.get(label) ?? value : labelNodes.get(node) ?? value;
    };
    const originalTextContent = replaceGetter<Node, string | null>(Node.prototype, 'textContent', protectText);
    replaceGetter<Node, string | null>(Node.prototype, 'nodeValue', protectText);

    const attribute = Object.getOwnPropertyDescriptor(Element.prototype, 'getAttribute');
    if (!attribute?.value) throw new Error('Checkpoint accessibility attribute accessor is unavailable');
    const getAttribute = attribute.value as Element['getAttribute'];
    Object.defineProperty(Element.prototype, 'getAttribute', {
      ...attribute,
      value(this: Element, key: string) {
        const value = getAttribute.call(this, key);
        if (!value || !isSensitive(this)) return value;
        if (key === 'value') return mask(this, value);
        if (key === 'aria-label' || key === 'title' || key === 'alt' || key === 'placeholder') {
          if (matchingValue(this, value) !== undefined) return mask(this, value);
        }
        return value;
      },
    });
    restore.push(() => Object.defineProperty(Element.prototype, 'getAttribute', attribute));

    const { json } = injected.ariaSnapshotJSON(elements[0]!, { mode: args.mode });
    return { nodes: json, formValues: [...formValues] };
  } finally {
    for (const revert of restore.reverse()) revert();
  }
}

export async function captureCheckpointAccessibility(
  page: Page, mode: CaptureArguments['mode'],
): Promise<CapturedCheckpointAccessibility> {
  // Use the local Playwright bridge to read the tree in its isolated world,
  // and its renderer to preserve the YAML format in both capture modes.
  const root = localCheckpointFrame(page);
  const require = createRequire(createRequire(import.meta.url).resolve('playwright/package.json'));
  const { iso } = require('playwright-core/lib/coreBundle') as {
    iso?: { renderAriaSnapshotAsYaml?: (nodes: AriaNode[]) => string };
  };
  if (!iso?.renderAriaSnapshotAsYaml) {
    throw new Error('Playwright cannot capture a checkpoint accessibility snapshot with control attribution');
  }

  const formValues = new Set<string>();
  const marker = `[PROBEFN-REDACTION-${randomUUID()}]`;
  async function capture(frame: PlaywrightFrame, selector: string): Promise<AriaNode[]> {
    const captured = await frame.selectors.callOnSelector({ selector, strict: true }, captureFrame, {
      mode, sensitiveSelector: sensitiveCheckpointFormSelector, marker,
    });
    if (!captured) throw new Error('Checkpoint accessibility frame detached during capture');

    for (const value of captured.result.formValues) formValues.add(value);
    if (mode === 'ai') {
      const pending: Array<AriaNode | string> = [...captured.result.nodes];
      while (pending.length) {
        const node = pending.pop()!;
        if (typeof node === 'string') continue;
        if (node.role === 'iframe' && node.ref) {
          if (!/^(?:f\d+)?e\d+$/.test(node.ref)) throw new Error('Unexpected Playwright frame reference');
          const children = await capture(captured.frame, `aria-ref=${node.ref} >> internal:control=enter-frame >> body,frameset`);
          if (children.length) {
            delete node.text;
            node.children = children;
          }
        } else {
          for (const child of node.children ?? []) pending.push(child);
        }
      }
    }
    return captured.result.nodes;
  }
  const nodes = await capture(root, 'body');
  const snapshot = iso.renderAriaSnapshotAsYaml(nodes);
  const parts = snapshot.split(marker);
  return new CapturedCheckpointAccessibility(parts.join('[REDACTED]'), [...formValues], parts.length - 1,
    parts.length > 1 ? { snapshot, marker } : undefined);
}

export function localCheckpointFrame(page: Page): PlaywrightFrame {
  const frame = page.mainFrame();
  const bridge = frame as unknown as { _connection?: { toImpl?(value: typeof frame): PlaywrightFrame } };
  const root = bridge._connection?.toImpl?.(frame);
  if (!root?.selectors.callOnSelector) throw new Error('Playwright cannot bind checkpoint snapshots to sensitive controls');
  return root;
}
