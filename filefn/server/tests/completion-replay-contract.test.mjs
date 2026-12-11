import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileFnClientContract, stringifyFileFnClientContract } from '../src/client-contract.ts';

function read(relativePath) {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

function completionSchema(document) {
  const response = document.paths['/upload/{uploadSessionId}/complete'].post.responses['200'];
  const envelope = response.content['application/json'].schema;
  const dataRef = envelope.allOf.find((part) => part.properties?.data)?.properties.data.$ref;
  const prefix = '#/components/schemas/';
  assert.ok(dataRef?.startsWith(prefix), 'completion success data must reference a response schema');
  return document.components.schemas[dataRef.slice(prefix.length)];
}

test('completion exposes an optional session ID in the source and both checked-in API documents', () => {
  const contract = read('../contracts/filefn-client-v1.openapi.json');
  assert.equal(contract, stringifyFileFnClientContract(), 'regenerate the server OpenAPI contract');

  const expected = completionSchema(fileFnClientContract);
  assert.equal(expected.type, 'object');
  assert.equal(expected.properties.uploadSessionId?.type, 'string');
  assert.equal(expected.properties.fileId?.type, 'string');
  assert.equal(expected.properties.versionId?.type, 'string');
  assert.deepEqual([...expected.required].sort(), ['fileId', 'versionId']);

  const docs = JSON.parse(read('../../docs/content/api/filefn.json'));
  assert.deepEqual(completionSchema(JSON.parse(contract)), expected);
  assert.deepEqual(completionSchema(docs), expected, 'regenerate the docs API document');
});
