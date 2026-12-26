/**
 * Runs a caller-supplied selector and treats a malformed one as matching nothing, so helpers
 * report their normal missing-target result instead of leaking the DOM's raw `SyntaxError`.
 * Any other failure is rethrown.
 */
export function queryUIFnSelector<T extends Element = Element>(
  root: Pick<ParentNode, 'querySelector'>,
  selector: string,
): T | null {
  try {
    return root.querySelector<T>(selector);
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'SyntaxError') return null;
    throw error;
  }
}
