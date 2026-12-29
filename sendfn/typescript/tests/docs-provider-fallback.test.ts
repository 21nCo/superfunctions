import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as edge from '../src/edge';
import * as cloudflareEmail from '../src/email/cloudflare-email-adapter';
import * as connectedMailbox from '../src/email/connected-mailbox-adapter';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** The text under a heading, up to the next heading of the same or a higher level. */
function section(markdown: string, heading: string): string {
  const level = heading.indexOf(' ');
  const [, ...rest] = `\n${markdown}`.split(`\n${heading}\n`);
  expect(rest, `one "${heading}" heading`).toHaveLength(1);
  // Fenced code is skipped, because a comment in it can look like a heading.
  let fenced = false;
  const lines = rest[0]!.split('\n');
  const end = lines.findIndex((line) => {
    if (line.startsWith('```')) fenced = !fenced;
    return !fenced && new RegExp(`^#{1,${level}} `).test(line);
  });
  return lines.slice(0, end < 0 ? undefined : end).join('\n');
}

const codeBlocks = (markdown: string) =>
  [...markdown.matchAll(/^```(?:ts|typescript)\n([\s\S]*?)^```$/gm)].map(([, code]) => code!);

const configBlocks = (markdown: string) =>
  codeBlocks(markdown).filter((code) => code.includes('emailProviders'));

const providers = read('../../docs/content/docs/providers.md');
const cloudflareSection = section(providers, '## Email: Cloudflare Email');
const mailboxSection = section(providers, '## Email: connected mailbox');
const fallbackSection = section(read('../../docs/content/docs/channels.md'), '### Provider fallback');
const readmeFallback = section(read('../README.md'), '### Email provider failover');

describe('email provider docs', () => {
  it('covers Cloudflare Email and the connected mailbox on the providers page', () => {
    expect(codeBlocks(cloudflareSection).join()).toContain('cloudflareEmailAdapter({');
    expect(codeBlocks(mailboxSection).join()).toContain('connectedMailboxAdapter({');
    expect(cloudflareEmail.cloudflareEmailAdapter).toBeTypeOf('function');
    expect(connectedMailbox.connectedMailboxAdapter).toBeTypeOf('function');
  });

  it('shows the fallback setup with Cloudflare Email before Resend', () => {
    for (const code of configBlocks(fallbackSection)) {
      expect(code).toMatch(
        /emailProviders: \[\s*cloudflareEmailAdapter\([^\n]*\),\s*resendAdapter\([^\n]*\),\s*\]/,
      );
    }
    for (const name of ['createSendFn', 'resendAdapter', 'cloudflareEmailAdapter'] as const) {
      expect(edge[name]).toBeTypeOf('function');
    }
  });

  it('shows a Worker setup that loads only the edge entry and needs no database', () => {
    const [worker] = configBlocks(fallbackSection);
    expect([...worker!.matchAll(/ from "([^"]+)"/g)].map(([, from]) => from)).toEqual(['sendfn/edge']);
    expect(worker).not.toContain('database');
  });

  it('sends from the Worker without an idempotency key, which the edge client refuses for a list', () => {
    const sends = codeBlocks(fallbackSection).filter((code) => code.includes('.email({'));
    expect(sends).toHaveLength(1);
    expect(sends[0]).toContain('createMailClient(env).email({');
    expect(sends[0]).not.toContain('idempotencyKey');
  });

  it.each([['docs page', fallbackSection], ['README', readmeFallback]])(
    'says on the %s that mail with attachments does not fall back',
    (_name, text) => {
      expect(text.replace(/\s+/g, ' ')).toContain(
        'Mail with attachments does not fall back to the next provider, because Cloudflare Email refuses attachments',
      );
    },
  );

  it.each([['docs page', fallbackSection], ['README', readmeFallback]])(
    'says on the %s that sendfn 0.0.8 has no provider list and a plan refusal does not fall back',
    (_name, text) => {
      expect(text).toContain('`sendfn` 0.0.8 does not accept `emailProviders`');
      expect(text).toContain('`E_RECIPIENT_PLAN_RESTRICTED`');
    },
  );

  it.each([['docs page', fallbackSection], ['README', readmeFallback]])(
    'names on the %s the Worker flag of the database-backed client and the attempts of an interrupted send',
    (_name, text) => {
      expect(text).toContain('`nodejs_compat`');
      expect(text.replace(/\s+/g, ' ')).toMatch(/`SENDFN_AMBIGUOUS_PENDING`,? and no provider is called/);
    },
  );

  it('names the Cloudflare plan that sending to any recipient needs', () => {
    expect(cloudflareSection).toContain('Workers Free sends only to');
    expect(cloudflareSection).toContain('[Workers Paid]');
  });

  it('shows the same fallback configs in the README and on the docs page', () => {
    const docsConfigs = configBlocks(fallbackSection);
    expect(docsConfigs).toHaveLength(2);
    // The docs pages write double quotes, the README single ones.
    expect(configBlocks(readmeFallback).map((code) => code.replaceAll("'", '"'))).toEqual(docsConfigs);
  });

  it.each([
    ['Cloudflare Email', cloudflareSection],
    ['connected mailbox', mailboxSection],
    ['provider fallback', fallbackSection],
  ])('has code that parses in the %s section', (_name, text) => {
    const blocks = codeBlocks(text);
    expect(blocks.length).toBeGreaterThan(0);
    for (const code of blocks) {
      const { diagnostics } = ts.transpileModule(code, {
        reportDiagnostics: true,
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext },
      });
      expect(diagnostics?.map(({ messageText }) => messageText)).toEqual([]);
    }
  });
});
