/**
 * Private keys: a PEM or PGP-armored private-key block from its BEGIN header through its END footer, from SecFn's
 * block masking (`redactPrivateKeyBlocks` in `secfn/core/src/scanner/utils.ts`, ported from `next`). A block with no
 * footer runs to the end of the text, so a truncated key never leaks; a key written on one line with escaped line
 * breaks (`\n` in JSON or an environment file) matches the same way.
 */

import type { Work } from "../work.js";
import type { Finding } from "./keys.js";

const BEGIN = /-----BEGIN ([A-Z0-9 ]{0,64}PRIVATE KEY(?: BLOCK)?)-----/g;

/** Every private-key block in text, headers included. */
export function privateKeyFindings(text: string, work: Work): Finding[] {
  const found: Finding[] = [];
  BEGIN.lastIndex = 0;
  let begin: RegExpExecArray | null;
  while ((begin = BEGIN.exec(text)) !== null) {
    // Only the footer with the header's own label closes the block (an `END EC PRIVATE KEY` line inside an RSA block
    // does not), so a mixed or truncated block runs on to the end of the text. A failed search ends the loop, so the
    // text is searched at most once past the last block.
    const footer = `-----END ${begin[1]}-----`;
    const at = text.indexOf(footer, begin.index + begin[0].length);
    const stop = at < 0 ? text.length : at + footer.length;
    work.step(stop - begin.index);
    // The block is hidden whole; its body is never a value to remember (a later echo is another block).
    found.push({ span: [begin.index, stop], capture: false });
    BEGIN.lastIndex = stop;
  }
  return found;
}
