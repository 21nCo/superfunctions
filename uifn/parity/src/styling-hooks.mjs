import catalog from '../../catalog/generated/catalog.json';
import { createStylingHooks } from '../../catalog/src/styling-hooks.mjs';
import { capturePhase14Checkpoint, createPhase14HarnessRuntime, phase14TraceMarkers, runPhase14Actions } from './trace.mjs';

const { run: MARKER, part: PART } = phase14TraceMarkers;
const HARNESS = /^data-uifn-|^data-svelte/;

/** The catalog's styling hooks, by primitive id. */
export const stylingHooks = new Map(createStylingHooks(catalog).map((primitive) => [primitive.id, primitive]));

/** What is wrong with the data attributes of one rendered part. */
function partFailures(element, expected) {
  const failures = [];
  const where = `${expected.scope}.${expected.id}`;
  for (const [name, value] of [['data-scope', expected.scope], ['data-part', expected.part]]) {
    if (element.getAttribute(name) !== value) failures.push(`${where}: ${name} is ${element.getAttribute(name)}, not ${value}`);
  }
  const kinds = new Map(expected.attributes.map(({ name, kind }) => [name, kind]));
  for (const { name, value } of element.attributes) {
    if (!name.startsWith('data-') || name === 'data-scope' || name === 'data-part' || HARNESS.test(name)) continue;
    if (!kinds.has(name)) failures.push(`${where}: ${name} is not in the catalog's styling hooks`);
    else if (kinds.get(name) === 'flag' && value !== '') failures.push(`${where}: the flag ${name} has the value ${value}`);
  }
  return failures;
}

/**
 * Mounts one catalog primitive through an adapter, runs its actions, and
 * compares every rendered part with the catalog's styling hooks, then does the
 * same with the root disabled. Returns what differs.
 */
export async function checkStylingHooks(catalogVector, { mount, act }) {
  // The shared vector mounts Toast's root as `Toast.Provider`, which is the viewport.
  const vector = {
    ...catalogVector,
    anatomy: catalogVector.anatomy.map((part) => (part.component === 'Provider' ? { ...part, component: 'Root' } : part)),
  };
  const expected = stylingHooks.get(vector.primitiveId);
  const inputs = new Set(catalog.primitives.find(({ id }) => id === vector.primitiveId).inputs.map(({ name }) => name));
  const failures = new Set();
  for (const states of [[], ['disabled', 'invalid', 'readOnly'].filter((name) => inputs.has(name))]) {
    const forced = Object.fromEntries(states.map((name) => [name, true]));
    const runtime = createPhase14HarnessRuntime({ ...vector, rootFixture: { ...vector.rootFixture, ...forced } });
    runtime.invokeAction = (action, args, shouldAwait) => act(async () => {
      const result = action(...args);
      if (shouldAwait || result instanceof Promise) await result;
    });
    const check = () => {
      const elements = [...document.querySelectorAll(`[${MARKER}="${vector.id}"]`)];
      for (const part of expected.parts) {
        const rendered = elements.filter((element) => element.getAttribute(PART) === part.id);
        if (rendered.length === 0) failures.add(`${part.scope}.${part.id} is not rendered`);
        for (const element of rendered) for (const failure of partFailures(element, part)) failures.add(failure);
      }
      const [root] = expected.parts;
      const element = elements.find((candidate) => candidate.getAttribute(PART) === root.id);
      if (root.attributes.some(({ name }) => name === 'data-disabled') && element?.hasAttribute('data-disabled') !== Boolean(forced.disabled)) {
        failures.add(`${root.scope}.${root.id}: data-disabled does not follow disabled=${Boolean(forced.disabled)}`);
      }
    };
    const { bridge, unmount } = await mount(vector, runtime);
    check();
    if (states.length === 0) {
      await runPhase14Actions(vector, bridge, runtime, (checkpoint, sequence) => {
        check();
        return capturePhase14Checkpoint(runtime.token, checkpoint, bridge, sequence);
      });
    }
    await unmount();
    document.body.innerHTML = '';
  }
  return [...failures];
}
