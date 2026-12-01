#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { runCli } from './cli';
import { expectedCliMismatch, isVersionRequest, type CliPackage } from './expected-cli';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as CliPackage;
const mismatch = expectedCliMismatch(pkg);
const argv = process.argv.slice(2);
if (mismatch) {
  console.error(`uifn: ${mismatch}`);
  process.exitCode = 1;
} else if (isVersionRequest(argv)) {
  console.log(pkg.version);
} else {
  void runCli(argv).then((result) => { process.exitCode = result.exitCode; });
}
