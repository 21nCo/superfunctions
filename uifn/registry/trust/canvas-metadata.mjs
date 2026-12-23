import { createHash } from 'node:crypto';
import { verifyRegistrySignatureEnvelope } from '../src/trust-verify-core.mjs';

/** Verify the exact metadata bytes against a digest in the authenticated registry catalog. */
export function verifyRegistryCanvasMetadata(metadata, catalog, envelope, trustRootPem) {
  const catalogBytes = Buffer.from(catalog);
  const trust = verifyRegistrySignatureEnvelope(catalogBytes, envelope, trustRootPem);
  if (!trust.ok) return trust;

  const fail = (reason) => ({ ...trust, ok: false, code: 'UIFN_REGISTRY_CANVAS_METADATA_INVALID', reason });
  let payload;
  try {
    payload = JSON.parse(catalogBytes.toString('utf8'));
  } catch {
    return fail('catalog-malformed');
  }
  if (payload?.schemaVersion !== 2) return fail('catalog-malformed');
  if (!Object.hasOwn(payload, 'canvasMetadataSha256')) return fail('metadata-not-listed');

  const expected = payload.canvasMetadataSha256;
  if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) return fail('metadata-digest-invalid');
  const canvasMetadataSha256 = createHash('sha256').update(metadata).digest('hex');
  if (canvasMetadataSha256 !== expected) return fail('metadata-digest-mismatch');
  return { ...trust, canvasMetadataSha256 };
}
