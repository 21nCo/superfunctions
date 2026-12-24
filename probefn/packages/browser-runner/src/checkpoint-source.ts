import type { CheckpointCaptureSource } from '@probefn/core';
import type { Page } from 'playwright';

import { captureCheckpointAccessibility } from './checkpoint-accessibility.js';
import { captureLayoutMetadata, captureStylesMetadata } from './page-model.js';

export function createPageCheckpointSource(
  page: Page,
  options: { ariaMode?: 'default' | 'ai'; includeStyles?: boolean; screenshot?: CheckpointCaptureSource['screenshot'] } = {},
): CheckpointCaptureSource {
  return {
    url: () => page.url(),
    viewportSize: () => page.viewportSize() ?? { width: 0, height: 0 },
    screenshot: options.screenshot ?? (() => page.screenshot({ fullPage: true })),
    domSnapshot: async () => ({ html: await page.content() }),
    accessibilitySnapshot: () => captureCheckpointAccessibility(page, options.ariaMode ?? 'default'),
    layoutSnapshot: () => captureLayoutMetadata(page),
    ...(options.includeStyles ? { stylesSnapshot: () => captureStylesMetadata(page) } : {}),
  };
}
