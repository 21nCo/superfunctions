/**
 * Private keys: a PEM or PGP-armored private-key block from its BEGIN header through its END footer, from SecFn's
 * block masking (`redactPrivateKeyBlocks` in `secfn/core/src/scanner/utils.ts`, ported from `next`). A block with no
 * footer runs to the end of the text, so a truncated key never leaks; a key written on one line with escaped line
 * breaks (`\n` in JSON or an environment file) matches the same way.
 */

import type { Work } from "../work.js";
import type { Finding } from "./keys.js";

const BEGIN = /-----BEGIN ([A-Z0-9 ]{0,64}PRIVATE KEY(?: BLOCK)?)-----/g;

/**
 * Every private-key block in text, headers included. Only the footer with the header's own label closes a block (an
 * `END EC PRIVATE KEY` line inside an RSA block does not), and a second header with the same label opens a nested block
 * that needs its own footer first, so in `BEGIN RSA … BEGIN RSA … END RSA … tail … END RSA` the tail is inside the
 * block. A block whose footers run out runs to the end of the text. Every character searched is charged, the gaps
 * between blocks and the search past the last one included, so the work count covers a whole pass.
 */
export function privateKeyFindings(text: string, work: Work): Finding[] {
  const found: Finding[] = [];
  BEGIN.lastIndex = 0;
  for (;;) {
    const from = BEGIN.lastIndex;
    const begin = BEGIN.exec(text);
    work.step((begin ? begin.index + begin[0].length : text.length) - from);
    if (begin === null) break;
    const label = begin[1];
    const armor = new RegExp(`-----(BEGIN|END) ${label}-----`, "g");
    armor.lastIndex = begin.index + begin[0].length;
    let depth = 1;
    let stop = text.length;
    for (let line = armor.exec(text); line !== null; line = armor.exec(text)) {
      depth += line[1] === "BEGIN" ? 1 : -1;
      if (depth === 0) {
        stop = line.index + line[0].length;
        break;
      }
    }
    // The block's search is charged once: it ends where the block ends, and the next search starts there.
    work.step(stop - begin.index);
    // The block is hidden whole; its body is never a value to remember (a later echo is another block).
    found.push({ span: [begin.index, stop], capture: false });
    if (stop >= text.length) break;
    BEGIN.lastIndex = stop;
  }
  return found;
}
