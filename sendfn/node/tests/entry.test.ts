import { describe, expect, it } from 'vitest';
import * as sendfn from 'sendfn';
import * as sendfnApns from 'sendfn/adapters/apns';
import * as sendfnAwsSes from 'sendfn/adapters/aws-ses';
import * as sendfnFcm from 'sendfn/adapters/fcm';

import manifest from '../package.json';
import * as node from '../src';
import * as nodeApns from '../src/adapters/apns';
import * as nodeAwsSes from '../src/adapters/aws-ses';
import * as nodeFcm from '../src/adapters/fcm';

type Exports = Record<string, unknown>;

const entries: Record<string, { node: Exports; sendfn: Exports; factory: string }> = {
  '.': { node, sendfn, factory: 'createSendFn' },
  './adapters/aws-ses': { node: nodeAwsSes, sendfn: sendfnAwsSes, factory: 'awsSesAdapter' },
  './adapters/apns': { node: nodeApns, sendfn: sendfnApns, factory: 'apnsAdapter' },
  './adapters/fcm': { node: nodeFcm, sendfn: sendfnFcm, factory: 'fcmAdapter' },
};

describe('@sendfn/node entries', () => {
  it('covers every entry of the package', () => {
    expect(Object.keys(entries).sort()).toEqual(Object.keys(manifest.exports).sort());
  });

  it.each(Object.entries(entries))('%s exports every name of the matching sendfn entry', (_path, entry) => {
    expect(entry.sendfn[entry.factory]).toBeTypeOf('function');
    for (const name of Object.keys(entry.sendfn)) {
      expect(entry.node, name).toHaveProperty(name);
      expect(entry.node[name], name).toBe(entry.sendfn[name]);
    }
  });

  it('shares the EmailProviderError constructor with sendfn', () => {
    expect(node.EmailProviderError).toBeTypeOf('function');
    expect(node.EmailProviderError).toBe(sendfn.EmailProviderError);
  });
});
