// Drives the fixture SwiftUI app through the packaged helper for this machine's architecture: type, click, wait for
// the greeting, a passing expectation and a failing one. Prints one `fixture-flow:` line per step.
//
// Driving a real app needs Accessibility permission for the process that launches the helper. When the runner does not
// grant it, the helper answers `permission_denied`: the script then prints `fixture-flow: DEFERRED` and exits 0, so the
// job proves build and protocol smoke only and the flow is left to the acceptance run. Any other failure exits 1.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { resolveHelper } from './resolve.mjs';

const packageRoot = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '..', '..', 'bare'));
const helperPath = resolveHelper(packageRoot);
if (!existsSync(helperPath)) {
  console.error(`fixture-flow: no helper at ${helperPath}`);
  process.exit(1);
}

const child = spawn(helperPath, [], { stdio: ['pipe', 'pipe', 'inherit'] });
const pending = new Map();
let closed = false;
// One reader routes each answer to its request by id, so a late answer to a timed-out request cannot be taken for another's.
(async () => {
  for await (const line of createInterface({ input: child.stdout })) {
    const reply = JSON.parse(line);
    pending.get(reply.id)?.resolve(reply);
    pending.delete(reply.id);
  }
})().finally(() => {
  closed = true;
  for (const waiter of pending.values()) waiter.reject(new Error('helper closed its output'));
  pending.clear();
});
let counter = 0;
// A helper that stops answering must fail the job instead of hanging it. The deadline sits above the longest wait the
// helper has on its own (launch 30 s, quit 5 s, wait `timeoutMs`), so the helper's own `timeout` answer wins.
const MARGIN_MS = 15000;
const requestTimeoutMs = body => MARGIN_MS + (body.type === 'launch' ? 30000 : body.timeoutMs ?? 5000);
function request(body) {
  const id = String(++counter);
  if (closed) return Promise.reject(new Error('helper closed its output'));
  const limit = requestTimeoutMs(body);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`helper did not answer ${body.type} within ${limit} ms`)); }, limit);
    pending.set(id, { resolve: reply => { clearTimeout(timer); resolve(reply); }, reject: error => { clearTimeout(timer); reject(error); } });
    child.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
  });
}

function step(name, response, expectOk = true, errorCode) {
  const ok = response.ok === expectOk && (expectOk || response.error.code === errorCode);
  console.log(`fixture-flow: ${ok ? 'ok' : 'FAIL'} ${name}${response.ok ? '' : ` (${response.error.code})`}`);
  if (!ok) throw new Error(`${name}: ${JSON.stringify(response)}`);
}

let exitCode = 0;
let launched = false;
try {
  const ping = await request({ type: 'ping' });
  step('ping', ping);
  // A fixture left running by an earlier failed run would keep its typed text: close it, then start a fresh one.
  if ((await request({ type: 'attach', bundleId: 'dev.probefn.fixture' })).ok) {
    step('close stale fixture', await request({ type: 'quit' }));
    const deadline = Date.now() + 10000;
    while ((await request({ type: 'attach', bundleId: 'dev.probefn.fixture' })).ok) {
      if (Date.now() > deadline) throw new Error('a stale fixture did not exit');
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  // Mark the fixture as possibly running before asking for it, so a launch that times out is still cleaned up.
  launched = true;
  const launch = await request({ type: 'launch', bundleId: 'dev.probefn.fixture' });
  if (!launch.ok && launch.error.code === 'permission_denied') {
    launched = false;
    console.log('fixture-flow: DEFERRED Accessibility permission is not granted on this runner; the flow runs in the acceptance issue');
  } else {
    step('launch', launch);
    step('field ready', await request({ type: 'wait', identifier: 'name-field', condition: 'exists', timeoutMs: 10000 }));
    step('type', await request({ type: 'type', identifier: 'name-field', text: 'Ada' }));
    step('click', await request({ type: 'click', identifier: 'greet-button' }));
    step('expect passes', await request({ type: 'wait', identifier: 'greeting-label', condition: 'valueEquals', expected: 'Hello, Ada!', timeoutMs: 5000 }));
    step('expect fails', await request({ type: 'wait', identifier: 'greeting-label', condition: 'valueEquals', expected: 'Goodbye', timeoutMs: 500 }), false, 'timeout');
    step('quit', await request({ type: 'quit' }));
    launched = false;
  }
} catch (error) {
  console.error(`fixture-flow: ${error.message}`);
  exitCode = 1;
} finally {
  if (launched) {
    // A failed or timed-out launch leaves the helper without a session: attach to the fixture by bundle id, then quit it.
    const attach = await request({ type: 'attach', bundleId: 'dev.probefn.fixture' }).catch(() => undefined);
    if (attach?.ok) await request({ type: 'quit' }).catch(() => undefined);
  }
  child.stdin.end();
  child.kill();
}
process.exit(exitCode);
