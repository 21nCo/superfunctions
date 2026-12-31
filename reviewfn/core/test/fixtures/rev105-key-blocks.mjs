// Made-up blocks, put together at runtime so that no block stands in the repository.
const dashes = "-".repeat(5);
export const marker = (edge, label = "PRIVATE KEY") => `${dashes}${edge} ${label}${dashes}`;
const line = number => `testKeyData${number}/`.repeat(6).slice(0, 64);
export const keyData = [line(1), line(2), "test+Data=="];
const open = label => [marker("BEGIN", label), ...keyData];
export const block = label => [...open(label), marker("END", label)];
const prefixed = (lines, prefix) => lines.map(text => prefix + text).join("\n");
const hidden = "[REDACTED]";

/** Name, input and expected text. */
export const keyBlockForms = [
  ["a block", ["before", ...block(), "exit=1"].join("\n"), `before\n${hidden}\nexit=1`],
  ["a block with Windows line endings", [...block("RSA PRIVATE KEY"), "exit=1"].join("\r\n"), `${hidden}\r\nexit=1`],
  ["a block with a label of several words", [...block("PGP PRIVATE KEY BLOCK"), "exit=1"].join("\n"), `${hidden}\nexit=1`],
  ["a block with a time stamp on each line", prefixed([...block("EC PRIVATE KEY"), "exit 1"], "12:00:01 "), `12:00:01 ${hidden}\n12:00:01 exit 1`],
  ["a block in one line with escaped line breaks", `read ${block().join("\\n")} exit=1`, `read ${hidden} exit=1`],
  ["a block inside JSON", JSON.stringify({ message: block().join("\n"), exit: 1 }), `{"message":"${hidden}","exit":1}`],
  ["a block inside JSON inside JSON", JSON.stringify({ message: JSON.stringify({ text: block().join("\n") }), exit: 1 }), String.raw`{"message":"{\"text\":\"${hidden}\"}","exit":1}`],
  ["a block behind an assignment", `FIXTURE_DATA="${block().join("\n")}"\nexit=1`, `FIXTURE_DATA="${hidden}"\nexit=1`],
  ["an open block", ["before", ...open(), "fixture failed here", "exit=1"].join("\n"), `before\n${hidden}\nfixture failed here\nexit=1`],
  ["an open block with a time stamp on each line", prefixed([...open(), "fixture failed", "exit code 1"], "12:00:01 "), `12:00:01 ${hidden}\n12:00:01 fixture failed\n12:00:01 exit code 1`],
  ["an open block inside JSON", JSON.stringify({ message: [...open(), "fixture failed here"].join("\n"), exit: 1 }), String.raw`{"message":"${hidden}\nfixture failed here","exit":1}`],
  ["an open block inside JSON with escaped slashes", JSON.stringify([...open(), "fixture failed here"].join("\n")).replaceAll("/", String.raw`\/`), String.raw`"${hidden}\nfixture failed here"`],
  ["an open block with a line of JSON for each line", [...open(), "fixture failed"].map(message => JSON.stringify({ message, exit: 1 })).join("\n"), `{"message":"${hidden}","exit":1}\n{"message":"${hidden}\n{"message":"fixture failed","exit":1}`],
  ["an open block with other lines in between", [marker("BEGIN"), keyData[0], "fixture is still running", ...keyData.slice(1), "exit code 1"].join("\n"), `${hidden}\nfixture is still running\n${hidden}\nexit code 1`],
  ["an open block before a certificate", [...open(), ...block("CERTIFICATE"), "exit=1"].join("\n"), [hidden, ...block("CERTIFICATE"), "exit=1"].join("\n")],
  ["an open block before several short lines", [...open(), "exit=1", "duration=345", "finished"].join("\n"), `${hidden}\nexit=1\nduration=345\nfinished`],
  ["an open block that ends with a full line", [...open().slice(0, -1), "passed", "duration=345", "finished"].join("\n"), `${hidden}\nduration=345\nfinished`],
  ["an opening marker before short lines", `expected ${marker("BEGIN")} header\nfixture failed\nfinished`, `expected ${hidden} header\nfixture failed\nfinished`],
  ["an open block with line numbers", open().map((text, index) => `test.pem:${index + 8}:${text}`).join("\n"), `test.pem:8:${hidden}`],
  ["an open block in one line behind another line", ["fixture has started", ...prefixed([...open(), "fixture failed"], "INFO ").split("\n")].join("\\n"), String.raw`fixture has started\nINFO ${hidden}\nINFO fixture failed`],
  ["a block with another label on its last marker", [...open(), marker("END", "CERTIFICATE"), `digest ${keyData[0]}`, "finished"].join("\n"), `${hidden}\ndigest ${keyData[0]}\nfinished`],
  ["two blocks that overlap", [marker("BEGIN"), keyData[0], ...open(), marker("END"), keyData[1], "exit code 1"].join("\n"), `${hidden}\n${hidden}\n${hidden}\nexit code 1`],
];
