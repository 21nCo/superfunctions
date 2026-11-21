import { errorResponse } from "./errors.js";
import type { DatafnLogger } from "../logger.js";

/**
 * Check payload size against Content-Length header.
 * Returns an error Response if over limit, or null if OK.
 */
export function checkPayloadLimit(req: Request, maxBytes: number): Response | null {
  const contentLength = req.headers.get("content-length");
  if (contentLength) {
    const length = parseInt(contentLength, 10);
    if (!isNaN(length) && length > maxBytes) {
      return errorResponse({
        code: "LIMIT_EXCEEDED",
        message: "Request payload exceeds maximum size",
        details: { path: "$", max: maxBytes },
      }, 413);
    }
  }
  return null;
}

/**
 * Read and validate request body size.
 * Reads the body text and rejects if it exceeds maxBytes.
 * Returns the body text on success, or an error Response on failure.
 */
export async function readBodyWithLimit(
  req: Request,
  maxBytes: number,
  logger?: DatafnLogger,
): Promise<{ ok: true; body: string } | { ok: false; response: Response }> {
  // Fast reject via Content-Length header
  const headerCheck = checkPayloadLimit(req, maxBytes);
  if (headerCheck) {
    return { ok: false, response: headerCheck };
  }

  const tooLarge = (): { ok: false; response: Response } => ({
    ok: false,
    response: errorResponse({
      code: "LIMIT_EXCEEDED",
      message: "Request payload exceeds maximum size",
      details: { path: "$", max: maxBytes },
    }, 413),
  });

  // DFN-08: read the body as a stream and stop at maxBytes, so a request
  // without (or with a false) Content-Length is never buffered whole.
  try {
    if (!req.body) {
      return { ok: true, body: "" };
    }
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        // Not awaited: with a tee'd body (Request.clone) cancellation can wait
        // on the other branch.
        void reader.cancel().catch(() => {});
        return tooLarge();
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, body: new TextDecoder().decode(bytes) };
  } catch (error) {
    logger?.warn("Failed to read request body", { error: String(error), operation: "readBody" });
    return {
      ok: false,
      response: errorResponse({
        code: "DFQL_INVALID",
        message: "Failed to read request body",
        details: { path: "$" },
      }, 400),
    };
  }
}

