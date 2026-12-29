import { expect, it } from 'vitest';
import { projectControllerPartProps } from '../index';

it.each([false, true])('only uses native label compatibility when selected (%s)', (nativeLabelAssociation) => {
  const parts = {
    control: { getProps: () => ({ id: 'control', aria: { labelledby: 'label' } }) },
    label: { getProps: () => ({ id: 'label' }) },
  };
  const project = (part: string) => projectControllerPartProps(
    'Example', parts, part, undefined, {}, nativeLabelAssociation,
  );

  expect(project('label').attributes?.for).toBe(nativeLabelAssociation ? 'control' : undefined);
  expect(project('control').aria?.labelledby).toBe(nativeLabelAssociation ? undefined : 'label');
});
