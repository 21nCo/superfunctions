import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const npm = process.env.SENDFN_NPM_CLI;
const runNpm = (args, cwd) => execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, { cwd, encoding: 'utf8', timeout: 240000 });
const versions = (process.env.SENDFN_FIREBASE_VERSIONS ?? '12.7.0,14.6.0').split(',');
// Dependencies first, so each package builds against fresh declarations.
const packages = ['packages/observability', 'packages/db', 'packages/http', 'packages/delivery', 'sendfn/typescript'];

// The packs below skip lifecycle scripts, so build here or a stale dist would be verified.
for (const path of packages) runNpm(['run', 'build'], join(root, path));

for (const version of versions) {
  const temporary = mkdtempSync(join(tmpdir(), 'sendfn-fcm-consumer-'));
  try {
    const dependencies = { 'firebase-admin': version, zod: '^4.0.0' };
    for (const path of packages) {
      const directory = join(root, path);
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json')));
      const [pack] = JSON.parse(runNpm(['pack', '--ignore-scripts', '--json', '--pack-destination', temporary], directory));
      dependencies[manifest.name] = 'file:' + join(temporary, pack.filename);
    }
    const overrides = Object.fromEntries(Object.keys(dependencies).filter((name) => name.includes('/') || name === 'sendfn').map((name) => [name, '$' + name]));
    writeFileSync(join(temporary, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies, overrides }));
    runNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund'], temporary);
    // A made-up key built at run time, so no secret-shaped literal is committed.
    const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const body = `
      const key = ${JSON.stringify(privateKey)};
      const provider = fcmAdapter({ projectId: 'test-project', serviceAccountKey: { projectId: 'test-project', clientEmail: 'test@test-project.iam.example', privateKey: key } });
      const messaging = provider.app.messaging();
      assert.equal(typeof messaging.sendEachForMulticast, 'function', 'firebase-admin no longer has sendEachForMulticast');
      const sent = [];
      messaging.sendEachForMulticast = async (message) => { sent.push(message.tokens.length); return { successCount: message.tokens.length, failureCount: 0, responses: message.tokens.map(() => ({ success: true })) }; };
      const response = await provider.sendPush({ deviceTokens: ['tok-1', 'tok-2'], title: 'Hello', body: 'World' });
      assert.equal(response.successCount, 2);
      assert.deepEqual(sent, [2]);
      // Firebase unregisters an app before its services stop, so a retry must still finish the deletion.
      let stops = 0;
      messaging.app.ensureService_('failing-once', () => ({ delete: async () => { if (++stops === 1) throw new Error('test-stop-failure'); } }));
      await assert.rejects(provider.close(), /test-stop-failure/);
      await provider.close();
      await provider.close();
      assert.equal(stops, 2);
    `;
    for (const [extension, imports] of [
      ['mjs', "import assert from 'node:assert/strict';import { fcmAdapter } from 'sendfn/adapters/fcm';"],
      ['cjs', "const assert = require('node:assert/strict');const { fcmAdapter } = require('sendfn/adapters/fcm');"],
    ]) {
      const path = join(temporary, 'consumer.' + extension);
      writeFileSync(path, imports + '\n(async()=>{' + body + '})().catch(error=>{console.error(error);process.exitCode=1;});');
      execFileSync(process.execPath, [path], { cwd: temporary, stdio: 'inherit', timeout: 60000 });
    }
    console.log('Packed FCM ESM/CJS consumers passed with firebase-admin ' + version);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
