import { redactCheckpointHtml, type CheckpointTextCredential } from '../packages/core/src/checkpoint-html.js';
import { createCheckpointValueRedactor } from '../packages/core/src/checkpoint-redaction.js';

export function scanCheckpointHtml(html: string) {
  const formValues = new Set<string>();
  const credentials: CheckpointTextCredential[] = [];
  const result = redactCheckpointHtml(html, formValues, undefined, credentials);
  return { result, credentials, redact: createCheckpointValueRedactor(formValues, credentials) };
}
