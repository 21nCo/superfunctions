import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

// ssh2 is CommonJS and its Server is not a named export for ES modules.
const { Server } = createRequire(import.meta.url)('ssh2') as typeof import('ssh2');

export interface TestKey {
  privateKey: Buffer;
  /** "<type> <base64>", as in a known_hosts line */
  line: string;
  fingerprint: string;
}

/** Make a server key for this test run; no key is ever committed. */
export function makeKey(directory: string, name: string, type = 'ed25519'): TestKey {
  const path = join(directory, name);
  execFileSync('ssh-keygen', ['-q', '-t', type, '-N', '', '-C', 'test', '-f', path]);
  return {
    privateKey: readFileSync(path),
    line: readFileSync(`${path}.pub`, 'utf-8').split(' ').slice(0, 2).join(' '),
    fingerprint: execFileSync('ssh-keygen', ['-lf', `${path}.pub`], { encoding: 'utf-8' }).split(' ')[1],
  };
}

export interface TestServer {
  port: number;
  /** Sign-in attempts the server saw, by method */
  signIns: string[];
  /** Commands the server was given */
  commands: string[];
  close(): Promise<void>;
}

/** A real SSH server on this machine that accepts any sign-in and counts them. */
export async function startServer(keys: TestKey[], port = 0, host = '127.0.0.1'): Promise<TestServer> {
  const signIns: string[] = [];
  const commands: string[] = [];
  const clients = new Set<{ end(): void }>();
  const server = new Server({ hostKeys: keys.map(key => key.privateKey) }, client => {
    clients.add(client);
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    client.on('authentication', context => {
      signIns.push(context.method);
      context.accept();
    });
    client.on('session', acceptSession => {
      acceptSession().on('exec', (acceptCommand, _reject, { command }) => {
        commands.push(command);
        const stream = acceptCommand();
        stream.exit(0);
        stream.end();
      });
    });
  });
  await new Promise<void>(resolve => server.listen(port, host, resolve));
  return {
    port: (server.address() as AddressInfo).port,
    signIns,
    commands,
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve());
      clients.forEach(client => client.end());
    }),
  };
}

export interface TestHome {
  path: string;
  /** Write the user's own ~/.ssh/known_hosts */
  writeUserFile(text: string): void;
  userFile: string;
  hostfnFile: string;
  remove(): void;
}

export function makeHome(): TestHome {
  const path = mkdtempSync(join(tmpdir(), 'hostfn-test-home-'));
  mkdirSync(join(path, '.ssh'), { mode: 0o700 });
  const userFile = join(path, '.ssh', 'known_hosts');
  return {
    path,
    userFile,
    hostfnFile: join(path, '.hostfn', 'known_hosts'),
    writeUserFile: text => writeFileSync(userFile, text, { mode: 0o600 }),
    remove: () => rmSync(path, { recursive: true, force: true }),
  };
}
