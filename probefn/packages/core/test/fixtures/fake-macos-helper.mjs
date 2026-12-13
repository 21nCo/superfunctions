// Fake probefn-macos-helper for adapter tests: speaks macos-helper/PROTOCOL.md over stdio.
// Behaviour switches: --crash-on <type>, --hang-on <type>, --garbage-on <type>, --protocol <n>.
import readline from 'node:readline';

const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const crashOn = option('--crash-on');
const hangOn = option('--hang-on');
const garbageOn = option('--garbage-on');
const protocol = Number(option('--protocol') ?? 1);
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake-png-bytes'), Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])]).toString('base64');
const known = new Set(['greet-button', 'name-field', 'greeting-label']);
let session;
let value = '';

const reply = (id, result) => process.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`);
const fail = (id, code, message) => process.stdout.write(`${JSON.stringify({ id, ok: false, error: { code, message } })}\n`);

readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  const { id, type } = request;
  if (type === crashOn) { process.stderr.write('fake helper crashing\n'); process.exit(3); }
  if (type === hangOn) return;
  if (type === garbageOn) { process.stdout.write('not json\n'); return; }
  const element = () => {
    if (!session) { fail(id, 'no_session', 'no launch or attach yet'); return false; }
    if (!known.has(request.identifier)) { fail(id, 'element_not_found', `no element with AXIdentifier '${request.identifier}'`); return false; }
    return true;
  };
  switch (type) {
    case 'ping': return reply(id, { protocol });
    case 'launch': case 'attach':
      if (request.bundleId === 'dev.probefn.missing') return fail(id, 'app_not_found', 'no such application');
      session = request.bundleId; return reply(id, { pid: 4242, bundleId: session });
    case 'click': if (request.identifier === 'echo-button' && session) return fail(id, 'action_failed', `cannot click after ${value}`); if (element()) { value = `Hello, ${value || 'World'}!`; reply(id, {}); } return;
    case 'type': if (!session) return fail(id, 'no_session', 'no launch or attach yet'); if (request.identifier === 'crashy-field') { process.stderr.write(`cannot type ${request.text}\n`); process.exit(3); } if (request.identifier === 'leaky-field') { process.stderr.write(`cannot type ${request.text}\n`); return fail(id, 'action_failed', `cannot type ${request.text}`); } if (request.identifier && !element()) return; value = request.text; return reply(id, {});
    case 'press': if (!session) return fail(id, 'no_session', 'no launch or attach yet'); return reply(id, {});
    case 'read': if (element()) reply(id, { value }); return;
    case 'wait': {
      const bad = message => fail(id, 'invalid_request', message);
      const conditions = ['exists', 'absent', 'enabled', 'valueEquals'];
      // Wrong types and an empty identifier fail before the session check, like the native decoder.
      if ('identifier' in request && (typeof request.identifier !== 'string' || !request.identifier)) return bad('identifier must be a non-empty string');
      if ('condition' in request && typeof request.condition !== 'string') return bad('condition must be a string');
      if ('timeoutMs' in request && !Number.isInteger(request.timeoutMs)) return bad('timeoutMs must be an integer');
      if ('expected' in request && typeof request.expected !== 'string') return bad('expected must be a string');
      if (!session) return fail(id, 'no_session', 'no launch or attach yet');
      // Values are checked after the session, in the native handler's order.
      if ('condition' in request && !conditions.includes(request.condition)) return bad('unknown condition');
      if (!('identifier' in request)) return bad('identifier is required');
      const condition = request.condition ?? 'exists';
      if (condition === 'valueEquals' && !request.expected) return bad('valueEquals requires expected');
      if ('timeoutMs' in request && (request.timeoutMs < 0 || request.timeoutMs > 120000)) return bad('timeoutMs must be 0-120000');
      const present = known.has(request.identifier);
      if (condition === 'absent') return present ? fail(id, 'timeout', 'condition not met') : reply(id, {});
      if (!present) return fail(id, 'timeout', 'condition not met');
      if (condition === 'valueEquals' && request.expected !== value) return fail(id, 'timeout', `condition not met, wanted ${request.expected}`);
      return reply(id, {});
    }
    case 'screenshot': if (!session) return fail(id, 'no_session', 'no launch or attach yet'); return reply(id, { width: 2, height: 2, png });
    case 'tree': if (!session) return fail(id, 'no_session', 'no launch or attach yet'); return reply(id, { tree: { role: 'AXApplication', enabled: true, children: [] } });
    case 'quit': if (!session) return fail(id, 'no_session', 'no launch or attach yet'); session = undefined; return reply(id, {});
    case 'shutdown': reply(id, {}); return process.exit(0);
    default: return fail(id, 'unknown_type', type);
  }
});
