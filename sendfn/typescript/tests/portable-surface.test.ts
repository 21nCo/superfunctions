import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';
import * as internal from 'sendfn/internal';
import * as root from '../src';
import { ValidationError } from 'sendfn/errors';

const packageDir = fileURLToPath(new URL('../', import.meta.url));
const config = ts.readConfigFile(packageDir + 'tsconfig.json', ts.sys.readFile);
const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, packageDir);
const manifest = JSON.parse(readFileSync(packageDir + 'package.json', 'utf8'));

const rootValues = [
  'AwsSesAdapter', 'AwsSesWebhookHandler', 'CommunicationEventSchema', 'ConsoleSmsAdapter',
  'DatabaseError', 'DeviceTokenSchema', 'EmailProviderError', 'EmailTransactionSchema',
  'PayloadTooLargeError', 'PushNotificationSchema', 'PushProviderError', 'ResendAdapter',
  'SENDFN_SCHEMA_VERSION', 'SendFnProviderDependencyError', 'Sendfn', 'SendfnDatabaseAdapter',
  'SendfnError', 'SmsProviderError', 'SmsTransactionSchema', 'SuppressionError',
  'SuppressionListSchema', 'TemplateError', 'ValidationError', 'WhatsAppProviderError',
  'WhatsAppTransactionSchema', 'awsSesAdapter', 'connectedMailboxAdapter', 'consoleSmsAdapter',
  'createSendFn', 'createSendFnDeliveryProvider', 'getSchema', 'getSendFnSchema',
  'notificationTemplate', 'passwordResetTemplate', 'resendAdapter', 'sendFn', 'sendfn',
  'welcomeEmailTemplate',
];

const rootTypes = [
  'AddSuppressionParams', 'ApnsConfig', 'Attachment', 'AwsSesConfig', 'CommunicationEvent',
  'ConnectedMailboxOptions', 'CreateDeviceToken', 'CreateEmailTransaction', 'CreateEvent',
  'CreatePushNotification', 'CreateSmsTransaction', 'CreateSuppression', 'CreateWhatsAppTransaction',
  'DeviceToken', 'EmailConfig', 'EmailFailureClass', 'EmailProvider', 'EmailProviderErrorOptions',
  'EmailSendAttempt', 'EmailTemplate', 'EmailTransaction', 'FcmConfig', 'MetaWhatsAppConfig',
  'Platform', 'PushConfig', 'PushData', 'PushDataValue', 'PushNotification', 'PushProvider',
  'QueryEventsParams', 'RegisterDeviceParams', 'ResendConfig', 'SendEmailParams',
  'SendFnDeliveryProviderOptions', 'SendFnDeliveryRenderer', 'SendFnEmailClient',
  'SendFnSchemaDefinition', 'SendPushParams', 'SendSmsParams', 'SendWhatsAppParams',
  'SendfnClient', 'SendfnConfig', 'SendfnErrorDetails', 'SendfnErrorOptions', 'SendfnOptions',
  'SendfnSchemaOptions', 'SmsProvider', 'SmsTransaction', 'SuppressionCheckResult',
  'SuppressionList', 'TemplateConfig', 'WhatsAppProvider', 'WhatsAppTransaction',
];

it.each(['types', 'internal'])('%s has a portable import graph, including type imports', (entry) => {
  const visited = new Set<string>();
  const pending = [packageDir + `src/${entry}.ts`];

  while (pending.length > 0) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);

    const { importedFiles } = ts.preProcessFile(readFileSync(file, 'utf8'), true, true);
    for (const { fileName: specifier } of importedFiles) {
      const from = `${file} imports ${specifier}`;
      expect(isBuiltin(specifier), from).toBe(false);
      expect(specifier, from).not.toMatch(/^node:|^#sendfn-sdk\/|^sendfn\/adapters\//);
      expect(specifier, from).not.toMatch(/^(?:zod|@superfunctions\/db|apns2|firebase-admin)(?:\/|$)|^@aws-sdk\//);
      if (specifier.startsWith('.') || Object.hasOwn(options.paths ?? {}, specifier)) {
        const { resolvedModule } = ts.resolveModuleName(specifier, file, options, ts.sys);
        expect(resolvedModule, from).toBeDefined();
        pending.push(resolvedModule!.resolvedFileName);
      }
    }
  }
});

it('exposes the internal helpers and keeps the public error identity', () => {
  expect(Object.keys(internal).sort()).toEqual([
    'TemplateEngine', 'TemplateRegistry', 'assertCustomEmailHeaders', 'createEmailFailoverRunner',
    'isBareEmail', 'mapWithConcurrency', 'resolveConcurrency', 'resolveEmailProviderList',
  ]);
  expect(() => internal.assertCustomEmailHeaders({ 'Content-Type': 'text/plain' }))
    .toThrow(ValidationError);
});

it('declares both runtime and type entry points for sendfn/internal', () => {
  expect(manifest.exports['./internal']).toEqual({
    import: { types: './dist/internal.d.mts', default: './dist/internal.mjs' },
    require: { types: './dist/internal.d.ts', default: './dist/internal.js' },
  });
  expect(manifest.typesVersions['*'].internal).toEqual(['dist/internal.d.ts']);
});

it('preserves the root runtime and TypeScript export names', () => {
  expect(Object.keys(root).sort()).toEqual(rootValues.sort());

  const entry = packageDir + 'src/index.ts';
  const program = ts.createProgram([entry], { ...options, noLib: true, types: [] });
  const checker = program.getTypeChecker();
  const entrySymbol = checker.getSymbolAtLocation(program.getSourceFile(entry)!);

  expect(checker.getExportsOfModule(entrySymbol!).map((symbol) => symbol.name).sort())
    .toEqual([...rootValues, ...rootTypes].sort());
}, 30_000);
