import { randomUUID } from 'node:crypto';
import type { Locator, Page } from 'playwright';
import { recordCheckpointMetadataRedactions, sensitiveCheckpointFormSelector } from '@probefn/core';

import { localCheckpointFrame } from './checkpoint-accessibility.js';

export interface PageElementBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PageModelElement {
  elementId: string;
  role: string;
  name: string;
  text: string;
  visible: boolean;
  disabled: boolean;
  bounds: PageElementBounds;
  selectorHints: {
    id?: string;
    testId?: string;
    role?: string;
    name?: string;
  };
}

export interface PageModel {
  url: string;
  viewport: {
    width: number;
    height: number;
  };
  elements: PageModelElement[];
}

interface RawPageElement {
  role: string;
  name: string;
  text: string;
  visible: boolean;
  disabled?: boolean;
  bounds: PageElementBounds;
  id?: string | undefined;
  testId?: string | undefined;
}

export async function extractPageModel(page: Page): Promise<PageModel> {
  const { elements } = await capturePageRows(page, false, false);
  return {
    url: page.url(),
    viewport: page.viewportSize() ?? { width: 0, height: 0 },
    elements: assignElementIds(elements),
  };
}

export async function snapshotLocatorElement(locator: Locator): Promise<PageModelElement> {
  const rawElement = (await locator.first().evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    const role =
      element.getAttribute('role') ??
      (element instanceof HTMLButtonElement
        ? 'button'
        : element instanceof HTMLAnchorElement && element.href
          ? 'link'
          : element instanceof HTMLSelectElement
            ? 'combobox'
            : element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
              ? 'textbox'
              : 'generic');
    const name =
      element.getAttribute('aria-label') ??
      ((element instanceof HTMLInputElement ||
        element instanceof HTMLSelectElement ||
        element instanceof HTMLTextAreaElement)
        ? Array.from(element.labels ?? [])
            .map((label) => label.textContent?.trim() ?? '')
            .filter(Boolean)
            .join(' ')
        : '') ??
      '';
    const text = (element.textContent ?? '').trim().replace(/\s+/g, ' ');
    return {
      role,
      name: name || text,
      text,
      visible:
        style.visibility !== 'hidden' &&
        style.display !== 'none' &&
        Number(style.opacity || '1') > 0 &&
        rect.width > 0 &&
        rect.height > 0,
      disabled:
        'disabled' in element &&
        Boolean((element as HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).disabled),
      bounds: {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      },
      id: element.getAttribute('id') ?? undefined,
      testId:
        element.getAttribute('data-testid') ??
        element.getAttribute('data-test-id') ??
        undefined,
    };
  })) as RawPageElement;

  const [element] = assignElementIds([rawElement]);
  if (!element) {
    throw new Error('Failed to snapshot locator element.');
  }

  return element;
}

export async function captureLayoutMetadata(page: Page): Promise<Record<string, unknown>> {
  const { elements, documentMetrics, redactionCount, formValues, marker } = await capturePageRows(page, false, true);
  const viewport = page.viewportSize() ?? { width: 0, height: 0 };

  return recordCheckpointMetadataRedactions({
    url: page.url(),
    viewport,
    document: documentMetrics,
    elements: assignElementIds(elements, marker),
  }, redactionCount, formValues, marker);
}

export async function captureStylesMetadata(page: Page): Promise<Record<string, unknown>> {
  const { pageStyles, elements, redactionCount, formValues, marker } = await capturePageRows(page, true, true);
  return recordCheckpointMetadataRedactions({ ...pageStyles, elements }, redactionCount, formValues, marker);
}

interface PageRowArguments {
  includeStyles: boolean;
  sensitiveSelector: string;
  marker: string;
}

async function capturePageRows(page: Page, includeStyles: boolean, redactFormValues: boolean) {
  const marker = redactFormValues ? randomUUID() : '';
  // Serialized into the page, so it can only use its arguments and browser globals.
  const readPageRows = (_target: unknown, { includeStyles, sensitiveSelector, marker }: PageRowArguments) => {
    type FormField = HTMLInputElement | HTMLTextAreaElement;
    const values = new Map<Element, Set<string>>();
    const sampledValues = new Set<string>();
    const omitted = new Set<Element>();
    const maskedLabels = new Set<Element>();
    const affected = new Set<Element>();
    const normalize = (text: string) => text.trim().replace(/\s+/g, ' ');
    const markAffected = (source: Element) => {
      for (let element: Element | null = source; element && !affected.has(element); element = element.parentElement) {
        affected.add(element);
      }
    };
    if (sensitiveSelector) {
      for (const fallback of Array.from(document.getElementsByTagName('noscript'))) {
        if (fallback.firstElementChild) continue;
        const text = fallback.textContent;
        // Scripting-enabled browsers can serialize the inert fallback as literal
        // markup. Capture it in the redacted DOM without feeding it into names or IDs.
        if (!text?.includes('<') || fallback.innerHTML !== text) continue;
        omitted.add(fallback);
        markAffected(fallback);
      }
    }
    const fields = sensitiveSelector ? Array.from(document.querySelectorAll(sensitiveSelector)).filter(
      (element): element is FormField => element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement,
    ) : [];
    for (const field of fields) {
      // A name can still repeat the serialized value after the live value changes.
      const known = new Set<string>();
      // A choice's value is a public option name, so only its own label is masked.
      const choice = ['checkbox', 'file', 'radio'].includes(field.type);
      for (const sampled of [field.value, field.defaultValue]) {
        const value = normalize(sampled);
        if (!value || value === '[REDACTED]') continue;
        known.add(value);
        if (!choice) sampledValues.add(sampled);
      }
      values.set(field, known);
      if (field instanceof HTMLTextAreaElement) {
        omitted.add(field);
        markAffected(field);
      }
    }
    const mask = (element: Element, text: string) => values.get(element)?.has(normalize(text)) ? marker : text;
    const textContent = (element: Element): string => {
      if (!affected.has(element)) return element.textContent ?? '';
      if (omitted.has(element)) return '';
      if (maskedLabels.has(element)) return marker;
      const text: string[] = [];
      // Skip sensitive subtrees before their text can feed ancestor names and IDs.
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
        node => {
          if (node instanceof Element && (omitted.has(node) || maskedLabels.has(node))) {
            if (maskedLabels.has(node)) text.push(marker);
            return NodeFilter.FILTER_REJECT;
          }
          return node.nodeType === Node.TEXT_NODE ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        });
      while (walker.nextNode()) text.push(walker.currentNode.textContent ?? '');
      return text.join('');
    };
    for (const field of fields) {
      for (const label of Array.from(field.labels ?? [])) {
        if (mask(field, textContent(label)) === marker) {
          maskedLabels.add(label);
          markAffected(label);
          const walker = document.createTreeWalker(label, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, node => {
            if (node instanceof Element && omitted.has(node)) return NodeFilter.FILTER_REJECT;
            return node.nodeType === Node.TEXT_NODE ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
          });
          while (walker.nextNode()) {
            if (!walker.currentNode.textContent?.trim()) continue;
            for (let row = walker.currentNode.parentElement; row && !maskedLabels.has(row); row = row.parentElement) {
              maskedLabels.add(row);
              affected.add(row);
            }
          }
        }
      }
    }
    const captureAttribute = (element: Element, attribute: string) => {
      const value = element.getAttribute(attribute);
      return value === null ? undefined : mask(element, value);
    };
    const isVisible = (element: Element, rect: DOMRect): boolean => {
      const style = window.getComputedStyle(element);
      return (
        style.visibility !== 'hidden' &&
        style.display !== 'none' &&
        Number(style.opacity || '1') > 0 &&
        rect.width > 0 &&
        rect.height > 0
      );
    };

    const inferRole = (element: Element): string => {
      const explicitRole = captureAttribute(element, 'role');
      if (explicitRole) {
        return explicitRole;
      }

      if (element instanceof HTMLButtonElement) {
        return 'button';
      }
      if (element instanceof HTMLAnchorElement && element.href) {
        return 'link';
      }
      if (element instanceof HTMLSelectElement) {
        return 'combobox';
      }
      if (element instanceof HTMLTextAreaElement) {
        return 'textbox';
      }
      if (element instanceof HTMLInputElement) {
        if (element.type === 'checkbox') {
          return 'checkbox';
        }
        if (element.type === 'radio') {
          return 'radio';
        }
        if (element.type === 'button' || element.type === 'submit') {
          return 'button';
        }
        return 'textbox';
      }

      return 'generic';
    };

    const inferName = (element: Element): string => {
      const ariaLabel = captureAttribute(element, 'aria-label');
      if (ariaLabel?.trim()) {
        return ariaLabel.trim();
      }

      if (element instanceof HTMLInputElement || element instanceof HTMLSelectElement || element instanceof HTMLTextAreaElement) {
        const labels = Array.from(element.labels ?? [])
          .map((label) => textContent(label).trim())
          .filter(Boolean);
        if (labels.length > 0) {
          return mask(element, labels.join(' '));
        }
      }

      const text = normalize(textContent(element));
      if (text.length > 0) {
        return mask(element, text);
      }

      return captureAttribute(element, 'title')?.trim() ?? '';
    };

    const isFocusable = (element: Element): boolean =>
      element instanceof HTMLElement &&
      (
        element.matches('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')
      );

    const detectFocusIndicator = (element: HTMLElement): boolean => {
      const beforeStyle = window.getComputedStyle(element);
      const beforeOutline = `${beforeStyle.outlineStyle}|${beforeStyle.outlineWidth}|${beforeStyle.outlineColor}|${beforeStyle.boxShadow}|${beforeStyle.borderColor}`;
      element.focus({ preventScroll: true });
      const focusedStyle = window.getComputedStyle(element);
      const afterOutline = `${focusedStyle.outlineStyle}|${focusedStyle.outlineWidth}|${focusedStyle.outlineColor}|${focusedStyle.boxShadow}|${focusedStyle.borderColor}`;
      element.blur();

      const outlineWidth = Number.parseFloat(focusedStyle.outlineWidth || '0');
      const hasOutline = focusedStyle.outlineStyle !== 'none' && outlineWidth > 0;
      const hasShadow = focusedStyle.boxShadow !== 'none';
      const borderChanged = beforeOutline !== afterOutline && focusedStyle.borderColor !== beforeStyle.borderColor;

      return hasOutline || hasShadow || borderChanged;
    };

    const summarizeStyle = (element: Element) => {
      const { fontFamily, color, backgroundColor } = window.getComputedStyle(element);
      return { fontFamily, color, backgroundColor };
    };
    const pageStyles = includeStyles ? {
      root: summarizeStyle(document.documentElement),
      body: summarizeStyle(document.body),
    } : undefined;
    // Derive every text/name before the style pass temporarily changes focus.
    const rows = Array.from(document.querySelectorAll('*')).map(element => {
      const rect = element.getBoundingClientRect();
      return {
        element,
        metadata: {
          role: inferRole(element),
          name: inferName(element),
          text: mask(element, normalize(textContent(element))),
          id: captureAttribute(element, 'id'),
          testId: captureAttribute(element, 'data-testid') ?? captureAttribute(element, 'data-test-id'),
          bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          visible: isVisible(element, rect),
        },
      };
    });
    // Measure every row before a focus probe can run page handlers that change the layout.
    const measured = rows.map(({ element, metadata }) => {
      if (!includeStyles) return {
        ...metadata,
        disabled: 'disabled' in element && Boolean(element.disabled),
      };
      const style = window.getComputedStyle(element);
      return {
        ...metadata,
        clientWidth: element instanceof HTMLElement ? element.clientWidth : 0,
        clientHeight: element instanceof HTMLElement ? element.clientHeight : 0,
        scrollWidth: element instanceof HTMLElement ? element.scrollWidth : 0,
        scrollHeight: element instanceof HTMLElement ? element.scrollHeight : 0,
        color: style.color,
        backgroundColor: style.backgroundColor,
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        outlineColor: style.outlineColor,
        boxShadow: style.boxShadow,
        borderColor: style.borderColor,
        borderWidth: style.borderWidth,
        fontSize: style.fontSize,
        lineHeight: style.lineHeight,
        whiteSpace: style.whiteSpace,
        overflowX: style.overflowX,
        overflowY: style.overflowY,
        textOverflow: style.textOverflow,
        focusable: isFocusable(element),
      };
    });
    const elements = measured.map((row, index) => {
      if (!('focusable' in row)) return row;
      const { element } = rows[index]!;
      return {
        ...row,
        focusIndicatorVisible: row.focusable && element instanceof HTMLElement ? detectFocusIndicator(element) : false,
      };
    }).filter(element => element.visible || element.name || element.text || element.role !== 'generic');
    const { scrollWidth, scrollHeight, clientWidth, clientHeight } = document.documentElement;
    return {
      pageStyles, elements, formValues: [...sampledValues],
      documentMetrics: { scrollWidth, scrollHeight, clientWidth, clientHeight },
    };
  };
  const args = { includeStyles, sensitiveSelector: redactFormValues ? sensitiveCheckpointFormSelector : '', marker };
  // A page can replace the DOM methods of its own world, but not those of the isolated one.
  const captured = redactFormValues
    ? (await localCheckpointFrame(page).selectors.callOnSelector({ selector: ':root', strict: true }, readPageRows, args))?.result
    : await page.locator(':root').evaluate(readPageRows, args);
  if (!captured) throw new Error('Checkpoint metadata frame detached during capture');
  const { pageStyles, elements, formValues, documentMetrics } = captured;

  let redactionCount = 0;
  if (marker) {
    for (const element of elements) {
      for (const key of ['role', 'name', 'text', 'id', 'testId'] as const) {
        const value = element[key];
        if (!value?.includes(marker)) continue;
        const parts = value.split(marker);
        // Layout writes role and name both on the row and in selectorHints.
        const copies = !includeStyles && (key === 'role' || key === 'name') ? 2 : 1;
        redactionCount += (parts.length - 1) * copies;
      }
    }
  }
  return { pageStyles, elements, documentMetrics, redactionCount, formValues, marker };
}

function assignElementIds(rawElements: RawPageElement[], marker?: string): PageModelElement[] {
  const baseIds = rawElements.map(element => createBaseElementId(element, marker));
  // Every base ID is reserved before any suffix is allocated, so a suffixed
  // duplicate can never take another row's base ID.
  const used = new Set(baseIds);
  const counters = new Map<string, number>();
  const seen = new Set<string>();
  return rawElements.map((rawElement, index) => {
    const baseId = baseIds[index]!;
    let elementId = baseId;
    if (seen.has(baseId)) {
      let count = counters.get(baseId) ?? 1;
      do { count += 1; elementId = `${baseId}_${count}`; } while (used.has(elementId));
      counters.set(baseId, count);
      used.add(elementId);
    }
    seen.add(baseId);

    return {
      elementId,
      role: rawElement.role,
      name: rawElement.name,
      text: rawElement.text,
      visible: rawElement.visible,
      disabled: rawElement.disabled ?? false,
      bounds: rawElement.bounds,
      selectorHints: {
        ...(rawElement.id ? { id: rawElement.id } : {}),
        ...(rawElement.testId ? { testId: rawElement.testId } : {}),
        ...(rawElement.role ? { role: rawElement.role } : {}),
        ...(rawElement.name ? { name: rawElement.name } : {}),
      },
    };
  });
}

function createBaseElementId(element: RawPageElement, marker?: string): string {
  const source = element.testId || element.id || element.name || element.text || element.role || 'element';
  const visible = (text: string) => marker ? text.replaceAll(marker, '[REDACTED]') : text;
  const slug = visible(source)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'element';
  const roleSlug = visible(element.role || 'generic')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'generic';
  const baseSlug = slug.endsWith(`_${roleSlug}`) || slug === roleSlug
    ? slug
    : `${slug}_${roleSlug}`;

  return `el_${baseSlug}`;
}
