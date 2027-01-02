import { expect, type Locator } from '@playwright/test';

type Readout = {
  locator: Locator;
  /** Apply the rendered value through the component and wait for its update. */
  setValue: (value: string) => Promise<void>;
  /** Override DOM text measurement for readouts such as generated content. */
  textWidth?: (locator: Locator) => Promise<number>;
};

function readTextWidth(locator: Locator): Promise<number> {
  return locator.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getBoundingClientRect().width;
  });
}

export async function measureChangingNumber(readout: Readout, neighbor: Locator, values: readonly string[]) {
  const samples = [];
  for (const value of values) {
    await readout.setValue(value);
    await expect(readout.locator).toBeVisible();
    await readout.locator.evaluate(async () => { await document.fonts.ready; });
    const textWidth = await (readout.textWidth ?? readTextWidth)(readout.locator);
    const box = await neighbor.boundingBox();
    if (!box) throw new Error(`The neighbor is hidden at ${JSON.stringify(value)}`);
    samples.push({ value, textWidth, neighbor: box });
  }
  return samples;
}

/** Compare equal-length text and keep the neighbor's whole box stable across length changes. */
export async function expectStableNumber(readout: Readout, neighbor: Locator, values: readonly string[]) {
  expect(new Set(values).size, 'Provide at least two distinct displayed values').toBeGreaterThan(1);
  const samples = await measureChangingNumber(readout, neighbor, values);
  const first = samples[0]!;
  const widths = new Map<number, (typeof samples)[number]>();
  // Allow subpixel layout rounding across engines.
  const tolerance = 0.125;
  for (const sample of samples) {
    const length = [...sample.value].length;
    const peer = widths.get(length);
    if (peer) {
      expect(Math.abs(sample.textWidth - peer.textWidth),
        `Text width of ${sample.value} differs from ${peer.value}`).toBeLessThanOrEqual(tolerance);
    } else {
      widths.set(length, sample);
    }
    for (const axis of ['x', 'y', 'width', 'height'] as const) {
      expect(Math.abs(sample.neighbor[axis] - first.neighbor[axis]),
        `Neighbor ${axis} changed at ${sample.value} relative to ${first.value}`).toBeLessThanOrEqual(tolerance);
    }
  }
  return samples;
}
