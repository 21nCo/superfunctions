import assert from 'node:assert/strict';
import { endianness } from 'node:os';
import { test } from 'node:test';
import { createPeerValidator } from '../dist/linux-peer.mjs';

const cgroup = '/user.slice/user-1000.slice/user@1000.service/app.slice/runfn-test.service';
const cgroupProcs = `/sys/fs/cgroup${cgroup}/cgroup.procs`;
const tcp = '/proc/net/tcp';
const loopback = endianness() === 'LE' ? '0100007F' : '7F000001';
const server = `${loopback}:1F90`;
const client = `${loopback}:C350`;
const inode = '12345';
const processDir = '/proc/101';
const descriptor = `${processDir}/fd/4`;

function tcpRow(local = server, remote = client, state = '01', socketInode = inode) {
  return `  0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  1000  0 ${socketInode} 1 0\n`;
}

function stat(pid, start = '100') {
  return `${pid} (test ) worker) S ${Array(18).fill('0').join(' ')} ${start} 0\n`;
}

function fixture() {
  const socket = {
    localAddress: '127.0.0.1', remoteAddress: '127.0.0.1',
    localPort: 50000, remotePort: 8080, readyState: 'open', destroyed: false,
    write() { assert.fail('Validation sent application data'); },
  };
  const files = new Map([[tcp, tcpRow()], [cgroupProcs, '101\n']]);
  const dirs = new Map();
  const links = new Map();
  const reads = [];
  const unexpectedReads = [];
  let elapsed = 0;

  function addProcess(pid, group, target) {
    const proc = `/proc/${pid}`;
    files.set(`${proc}/stat`, stat(pid));
    files.set(`${proc}/cgroup`, `0::${group}\n`);
    dirs.set(`${proc}/fd`, ['4']);
    links.set(`${proc}/fd/4`, target);
  }

  function reader(entries) {
    return async (path) => {
      reads.push(path);
      if (!entries.has(path)) {
        unexpectedReads.push(path);
        throw new Error(`Unexpected read of ${path}`);
      }
      const entry = entries.get(path);
      return typeof entry === 'function' ? entry() : entry;
    };
  }

  const options = {
    readFile: reader(files), readdir: reader(dirs), readlink: reader(links),
    now: () => elapsed,
    sleep: async (ms) => { elapsed += ms; },
  };
  addProcess('101', cgroup, `socket:[${inode}]`);
  const validate = createPeerValidator(options);
  return {
    socket, files, dirs, links, reads, options, addProcess,
    async validate(connection, group) {
      const verified = await validate(connection, group);
      assert.deepEqual(unexpectedReads, []);
      return verified;
    },
    expire() { elapsed = 500; },
  };
}

test('checks the reverse tuple and confirms the socket owner in the exact cgroup', async () => {
  const { validate, socket, reads, files, dirs, links } = fixture();
  files.set(tcp, tcpRow(client, server, '01', '23456') + tcpRow());
  dirs.set(`${processDir}/fd`, ['4', '5']);
  links.set(`${processDir}/fd/5`, `socket:[${inode}]`);
  assert.equal(await validate(socket, cgroup), true);
  assert.deepEqual(reads, [
    tcp, cgroupProcs, `${processDir}/stat`, `${processDir}/cgroup`, `${processDir}/fd`,
    descriptor, tcp, descriptor, `${processDir}/cgroup`, `${processDir}/stat`,
  ]);
});

test('retries while the server has yet to accept the connection', async () => {
  const { validate, socket, files } = fixture();
  let reads = 0;
  files.set(tcp, () => reads++ === 0 ? tcpRow(server, client, '01', '0') : tcpRow());
  assert.equal(await validate(socket, cgroup), true);
  assert.equal(reads, 3);
});

test('refuses mismatched or unestablished tuples without reading process descriptors', async () => {
  for (const row of [
    tcpRow(client, server), tcpRow(server, `${loopback}:C351`), tcpRow(`${loopback}:1F91`, client),
    tcpRow(`00000000:1F90`, client), tcpRow(server, client, '06'),
  ]) {
    const { validate, socket, reads, files } = fixture();
    files.set(tcp, row);
    assert.equal(await validate(socket, cgroup), false);
    assert.ok(reads.length > 1 && reads.every((path) => path === tcp));
  }
});

test('refuses a descriptor in a descendant or similarly named cgroup', async () => {
  for (const group of [`${cgroup}/worker`, `${cgroup}-other`]) {
    const { validate, socket, reads, addProcess } = fixture();
    addProcess('101', group, `socket:[${inode}]`);
    assert.equal(await validate(socket, cgroup), false);
    assert.ok(!reads.includes(descriptor));
  }
});

test('refuses ambiguous TCP rows or matching descriptors in different member processes', async () => {
  const duplicate = fixture();
  duplicate.files.set(tcp, tcpRow() + tcpRow(server, client, '01', '23456'));
  assert.equal(await duplicate.validate(duplicate.socket, cgroup), false);

  const shared = fixture();
  shared.files.set(cgroupProcs, '101\n102\n');
  shared.addProcess('102', cgroup, `socket:[${inode}]`);
  assert.equal(await shared.validate(shared.socket, cgroup), false);
});

test('refuses ownership that changes between discovery and confirmation', async () => {
  for (const [path, before, after] of [
    [tcp, tcpRow(), tcpRow(server, client, '01', '23456')],
    [descriptor, `socket:[${inode}]`, 'socket:[23456]'],
    [`${processDir}/cgroup`, `0::${cgroup}\n`, `0::${cgroup}/other\n`],
    [`${processDir}/stat`, stat('101'), stat('101', '101')],
  ]) {
    const { validate, socket, files, links } = fixture();
    const entries = path === descriptor ? links : files;
    let reads = 0;
    entries.set(path, () => reads++ === 0 ? before : after);
    assert.equal(await validate(socket, cgroup), false, path);
    assert.equal(reads, 2, path);
  }
});

test('refuses when cgroup or proc access is unavailable', async () => {
  for (const path of [tcp, cgroupProcs, `${processDir}/cgroup`, `${processDir}/fd`, descriptor]) {
    const { validate, socket, files, dirs, links } = fixture();
    const entries = path === descriptor ? links : path.endsWith('/fd') ? dirs : files;
    entries.set(path, () => { throw Object.assign(new Error('test access failure'), { code: 'EACCES' }); });
    assert.equal(await validate(socket, cgroup), false, path);
  }
});

test('skips a cgroup member that hides its files when another member owns the socket', async () => {
  for (const [hidden, owner] of [['101', '102'], ['102', '101']]) {
    for (const file of ['stat', 'cgroup', 'fd', 'fd/4']) {
      for (const code of ['EACCES', 'EPERM']) {
        const { validate, socket, files, dirs, links, addProcess } = fixture();
        const deny = () => { throw Object.assign(new Error('test access failure'), { code }); };
        files.set(cgroupProcs, '101\n102\n');
        addProcess(owner, cgroup, `socket:[${inode}]`);
        addProcess(hidden, cgroup, 'socket:[23456]');
        const entries = file === 'fd/4' ? links : file === 'fd' ? dirs : files;
        entries.set(`/proc/${hidden}/${file}`, deny);
        assert.equal(await validate(socket, cgroup), true, `${hidden} ${file} ${code}`);

        links.set(`/proc/${owner}/fd/4`, 'socket:[34567]');
        assert.equal(await validate(socket, cgroup), false, `${hidden} ${file} ${code} without an owner`);
      }
    }
  }
});

test('refuses a member whose identity cannot be parsed even when another member owns the socket', async () => {
  const { validate, socket, files, addProcess } = fixture();
  files.set(cgroupProcs, '102\n101\n');
  addProcess('102', cgroup, 'socket:[23456]');
  files.set('/proc/102/stat', 'test invalid stat');
  assert.equal(await validate(socket, cgroup), false);
});

test('refuses a closed or non-loopback socket and a noncanonical cgroup before filesystem access', async () => {
  const { validate, socket, reads } = fixture();
  assert.equal(await validate({ ...socket, destroyed: true }, cgroup), false);
  assert.equal(await validate({ ...socket, remoteAddress: '127.0.0.2' }, cgroup), false);
  for (const path of ['/', 'app.slice', `${cgroup}/`, `${cgroup}/../other.service`]) {
    assert.equal(await validate(socket, path), false);
  }
  assert.deepEqual(reads, []);
});

test('refuses a socket closed or a deadline reached during confirmation', async () => {
  for (const invalidate of [(sample) => { sample.socket.destroyed = true; }, (sample) => sample.expire()]) {
    const sample = fixture();
    let reads = 0;
    sample.files.set(`${processDir}/stat`, () => {
      if (++reads === 2) invalidate(sample);
      return stat('101');
    });
    assert.equal(await sample.validate(sample.socket, cgroup), false);
    assert.equal(reads, 2);
  }
});

test('bounds the wait for an accepting descriptor or a stalled proc read', { timeout: 3000 }, async () => {
  const pending = fixture();
  pending.links.set(descriptor, 'socket:[23456]');
  assert.equal(await pending.validate(pending.socket, cgroup), false);
  assert.equal(pending.options.now(), 500);

  const stalled = fixture();
  stalled.files.set(tcp, () => new Promise(() => {}));
  assert.equal(await stalled.validate(stalled.socket, cgroup), false);
  assert.deepEqual(stalled.reads, [tcp]);
});
