import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const packageDirectory = fileURLToPath(new URL('../', import.meta.url));
const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'));
const typeRoots = dirname(dirname(fileURLToPath(import.meta.resolve('@types/node/package.json'))));
const temporary = mkdtempSync(join(tmpdir(), 'sendfn-edge-consumer-'));
const npm = process.env.SENDFN_NPM_CLI;

function runNpm(args, cwd) {
  return execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, {
    cwd, encoding: 'utf8', timeout: 180_000,
  });
}

try {
  const [pack] = JSON.parse(runNpm(['pack', '--ignore-scripts', '--json', '--pack-destination', temporary], packageDirectory));
  writeFileSync(join(temporary, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  runNpm(['install', '--ignore-scripts', '--no-audit', './' + pack.filename], temporary);

  const lock = JSON.parse(readFileSync(join(temporary, 'package-lock.json'), 'utf8'));
  for (const path of Object.keys(lock.packages)) {
    if (path.endsWith('/uuid')) assert.match(lock.packages[path].version, /^11\./);
    assert.doesNotMatch(
      path,
      /(?:^|\/)node_modules\/(?:@aws-sdk\/[^/]+|apns2|firebase-admin|fast-jwt|zod|@superfunctions\/db)(?:\/|$)/,
    );
  }

  const filename = join(temporary, 'consumer.mts');
  writeFileSync(filename, `
    import { createSendFn } from 'sendfn/edge';
    import { cloudflareEmailAdapter } from 'sendfn/adapters/cloudflare-email';
    const emailProvider = cloudflareEmailAdapter({ binding: {
      async send() { return { messageId: 'test-message' }; },
    } });
    const client = createSendFn({ emailProvider });
    const sent = await client.email({
      userId: 'test-user', to: 'recipient@example.test', subject: 'Test',
    });
    if (sent.providerMessageId !== 'test-message') throw new Error('Unexpected delivery result');
  `);
  execFileSync(process.execPath, [tsc, '--strict', '--noEmit', '--target', 'ES2022',
    '--module', 'NodeNext', '--types', 'node', '--typeRoots', typeRoots, filename], { cwd: temporary, stdio: 'inherit', timeout: 30_000 });
  async function verifyDelivery(directory, entry) {
    const { outputFiles, metafile } = await build({
      entryPoints: [entry], bundle: true, write: false, format: 'esm', platform: 'neutral', metafile: true,
    });
    assert(!Object.keys(metafile.inputs).some(path => /(?:^|\/)node_modules\/apns2\//.test(path)));
    const bundle = join(directory, 'worker.mjs');
    writeFileSync(bundle, outputFiles[0].contents);
    execFileSync(process.execPath, [bundle], { cwd: directory, stdio: 'inherit', timeout: 30_000 });
  }

  await verifyDelivery(temporary, filename);

  const verifyProviders = `
    const cases = [
      [apnsAdapter, { bundleId: 'example.test' }, 'apns2'],
      [fcmAdapter, {}, 'firebase-admin'],
      [awsSesAdapter, {}, '@aws-sdk/client-ses'],
    ];
    for (const [factory, config, packageName] of cases) {
      assert.throws(() => factory(config), error => {
        assert(error instanceof SendFnProviderDependencyError);
        assert.equal(error.code, 'SENDFN_PROVIDER_DEPENDENCY_MISSING');
        assert.equal(error.packageName, packageName);
        return true;
      });
    }
  `;
  const adapters = [['apnsAdapter', 'apns'], ['fcmAdapter', 'fcm'], ['awsSesAdapter', 'aws-ses']];
  for (const esm of [true, false]) {
    const entry = join(temporary, esm ? 'missing.mjs' : 'missing.cjs');
    const imports = adapters.map(([factory, adapter]) => esm
      ? `import { ${factory} } from 'sendfn/adapters/${adapter}';`
      : `const { ${factory} } = require('sendfn/adapters/${adapter}');`);
    imports.push(esm
      ? "import { SendFnProviderDependencyError } from 'sendfn/errors';"
      : "const { SendFnProviderDependencyError } = require('sendfn/errors');");
    imports.unshift(esm ? "import assert from 'node:assert/strict';" : "const assert = require('node:assert/strict');");
    writeFileSync(entry, imports.join('\n') + verifyProviders);
    execFileSync(process.execPath, [entry], { cwd: temporary, stdio: 'inherit', timeout: 30_000 });
  }

  const mixed = join(temporary, 'mixed.mjs');
  writeFileSync(mixed, `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { SendFnProviderDependencyError } from 'sendfn/errors';
    const require = createRequire(import.meta.url);
    const { apnsAdapter } = require('sendfn/adapters/apns');
    assert.throws(() => apnsAdapter({ bundleId: 'example.test' }), SendFnProviderDependencyError);
  `);
  execFileSync(process.execPath, [mixed], { cwd: temporary, stdio: 'inherit', timeout: 30_000 });

  const newerApns = join(temporary, 'newer-apns');
  mkdirSync(newerApns);
  writeFileSync(join(newerApns, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  runNpm(['install', '--ignore-scripts', '--no-audit', 'apns2@14.0.0'], newerApns);
  runNpm(['install', '--ignore-scripts', '--no-audit', join(temporary, pack.filename)], newerApns);
  const withApns = JSON.parse(readFileSync(join(newerApns, 'package-lock.json'), 'utf8'));
  assert.equal(withApns.packages['node_modules/apns2'].version, '14.0.0');
  const newerApnsEntry = join(newerApns, 'consumer.mts');
  copyFileSync(filename, newerApnsEntry);
  await verifyDelivery(newerApns, newerApnsEntry);

  console.log('Fresh SendFn edge install, delivery with and without APNs, types and missing provider checks passed.');
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
