import type { FileService } from './service.js';
import type { FileFnPrincipal, AuthConfig } from '../auth.js';
import type { RateLimiter } from '@superfunctions/middleware';
import { resolvePrincipal } from '../auth.js';
import { FileFnError, authRequired, invalidRenderIntent, rateLimited } from '../errors.js';
import { rateLimitSubject, type RateLimitCategory, type RateLimitClientKey } from '../rate-limit-key.js';
import { buildDownloadHeaders, buildDownloadRangeHeaders } from '../download-headers.js';
import { resolveDownloadRange } from '../range.js';

export interface FileRouteContext {
  service: FileService;
  auth: AuthConfig;
  rateLimiter?: RateLimiter;
  rateLimits?: {
    download?: {
      windowSeconds: number;
      maxRequests: number;
    };
    list?: RateLimitCategory;
  };
  legacyGlobalRateLimit?: boolean;
  clientKey?: RateLimitClientKey;
}

function getRequestId(request: Request): string | undefined {
  return request.headers.get('x-request-id') || undefined;
}

/** Strong comparison: a weak tag never matches, and without an ETag only `*` does. */
function ifMatchFails(ifMatch: string | null, etag: string): boolean {
  if (ifMatch === null || ifMatch.trim() === '*') return false;
  // The ETag holds no comma, so splitting cannot cut it apart.
  return !etag || !ifMatch.split(',').some((tag) => tag.trim() === etag);
}

function successResponse(data: unknown, requestId?: string): Response {
  return Response.json({ ok: true, data, warnings: [], requestId }, { status: 200 });
}

function errorResponse(error: FileFnError, requestId?: string): Response {
  return Response.json({ ok: false, error: error.toJSON(), requestId }, { status: error.statusCode });
}

export function createFileRoutes(ctx: FileRouteContext) {
  const { service, auth, rateLimiter, rateLimits, legacyGlobalRateLimit = false, clientKey } = ctx;
  const validRenderIntents = new Set(['thumbnail', 'preview', 'full', 'download']);

  async function requireAuth(request: Request): Promise<FileFnPrincipal> {
    const principal = await resolvePrincipal(request, auth);
    if (!principal && auth.required !== false) {
      throw authRequired();
    }
    return principal || { principalId: 'anonymous' };
  }

  async function checkRateLimit(
    request: Request,
    categoryKey: string,
    principal: FileFnPrincipal,
    categoryLimit?: { windowSeconds: number; maxRequests: number }
  ): Promise<void> {
    if (!rateLimiter) {
      return;
    }
    if (!categoryLimit && !legacyGlobalRateLimit) {
      return;
    }

    const result = await rateLimiter.check({
      key: `${categoryKey}:${await rateLimitSubject(principal, request, clientKey)}`,
      windowSeconds: categoryLimit?.windowSeconds,
      limit: categoryLimit?.maxRequests,
    });
    if (!result.allowed) {
      throw rateLimited(result.resetAt);
    }
  }

  return {
    async listFiles(request: Request): Promise<Response> {
      const requestId = getRequestId(request);
      try {
        const principal = await requireAuth(request);
        if (rateLimits?.list) await checkRateLimit(request, 'list', principal, rateLimits.list);
        const url = new URL(request.url);
        const cursor = url.searchParams.get('cursor') || undefined;
        const rawLimit = url.searchParams.get('limit');
        const parsedLimit = rawLimit ? parseInt(rawLimit, 10) : undefined;
        const limit = typeof parsedLimit === 'number' && !Number.isNaN(parsedLimit) ? parsedLimit : undefined;

        const result = await service.listFiles(
          { principalId: principal.principalId, tenantId: principal.tenantId, roles: principal.roles, requestId },
          { cursor, limit }
        );

        return successResponse(result, requestId);
      } catch (err) {
        if (err instanceof FileFnError) return errorResponse(err, requestId);
        throw err;
      }
    },

    async getFile(request: Request, fileId: string): Promise<Response> {
      const requestId = getRequestId(request);
      try {
        const principal = await requireAuth(request);
        const file = await service.getFile(fileId, {
          principalId: principal.principalId,
          tenantId: principal.tenantId,
          roles: principal.roles,
          requestId,
        });

        return successResponse({
          fileId: file.fileId,
          currentVersionId: file.currentVersionId,
          ownerId: file.ownerId,
          tenantId: file.tenantId,
          visibility: file.visibility,
          mimeType: file.mimeType,
          size: file.size,
          name: file.name,
          createdAt: file.createdAt,
          updatedAt: file.updatedAt,
        }, requestId);
      } catch (err) {
        if (err instanceof FileFnError) return errorResponse(err, requestId);
        throw err;
      }
    },

    async downloadFile(request: Request, fileId: string, versionId?: string): Promise<Response> {
      const requestId = getRequestId(request);
      try {
        const principal = await requireAuth(request);
        await checkRateLimit(request, 'download', principal, rateLimits?.download);

        const result = await service.getDownloadUrl(fileId, versionId, {
          principalId: principal.principalId,
          tenantId: principal.tenantId,
          roles: principal.roles,
          requestId,
        });

        return successResponse({ url: result.url, headers: result.headers }, requestId);
      } catch (err) {
        if (err instanceof FileFnError) return errorResponse(err, requestId);
        throw err;
      }
    },

    async renderFile(request: Request, fileId: string): Promise<Response> {
      const requestId = getRequestId(request);
      try {
        const principal = await requireAuth(request);
        const url = new URL(request.url);
        const intent = url.searchParams.get('intent') || undefined;
        const versionId = url.searchParams.get('versionId') || undefined;

        if (!intent || !validRenderIntents.has(intent)) {
          throw invalidRenderIntent(intent);
        }

        const descriptor = await service.getRenderDescriptor(fileId, {
          intent: intent as 'thumbnail' | 'preview' | 'full' | 'download',
          versionId,
        }, {
          principalId: principal.principalId,
          tenantId: principal.tenantId,
          roles: principal.roles,
          requestId,
        });

        return successResponse(descriptor, requestId);
      } catch (err) {
        if (err instanceof FileFnError) return errorResponse(err, requestId);
        throw err;
      }
    },

    async deleteFile(request: Request, fileId: string): Promise<Response> {
      const requestId = getRequestId(request);
      try {
        const principal = await requireAuth(request);
        await service.deleteFile(fileId, {
          principalId: principal.principalId,
          tenantId: principal.tenantId,
          roles: principal.roles,
          requestId,
        });

        return successResponse({ deleted: true }, requestId);
      } catch (err) {
        if (err instanceof FileFnError) return errorResponse(err, requestId);
        throw err;
      }
    },

    async listVersions(request: Request, fileId: string): Promise<Response> {
      const requestId = getRequestId(request);
      try {
        const principal = await requireAuth(request);
        const result = await service.listVersions(fileId, {
          principalId: principal.principalId,
          tenantId: principal.tenantId,
          roles: principal.roles,
          requestId,
        });

        return successResponse({
          versions: result.versions.map(v => ({
            versionId: v.versionId,
            size: v.size,
            mimeType: v.mimeType,
            createdAt: v.createdAt,
          })),
        }, requestId);
      } catch (err) {
        if (err instanceof FileFnError) return errorResponse(err, requestId);
        throw err;
      }
    },

    async getVersion(request: Request, fileId: string, versionId: string): Promise<Response> {
      const requestId = getRequestId(request);
      try {
        const principal = await requireAuth(request);
        const version = await service.getVersion(fileId, versionId, {
          principalId: principal.principalId,
          tenantId: principal.tenantId,
          roles: principal.roles,
          requestId,
        });

        return successResponse({
          versionId: version.versionId,
          fileId: version.fileId,
          size: version.size,
          mimeType: version.mimeType,
          createdAt: version.createdAt,
        }, requestId);
      } catch (err) {
        if (err instanceof FileFnError) return errorResponse(err, requestId);
        throw err;
      }
    },

    async proxyDownloadFile(request: Request, fileId: string, versionId?: string): Promise<Response> {
      const requestId = getRequestId(request);
      try {
        const principal = await requireAuth(request);
        await checkRateLimit(request, 'download', principal, rateLimits?.download);

        const download = await service.prepareDownloadStream(fileId, versionId, {
          principalId: principal.principalId,
          tenantId: principal.tenantId,
          roles: principal.roles,
          requestId,
        });
        const { etag, size } = download;
        if (ifMatchFails(request.headers.get('if-match'), etag)) {
          return new Response(null, { status: 412, headers: etag ? { ETag: etag } : {} });
        }
        const plan = resolveDownloadRange({
          range: request.headers.get('range'),
          ifRange: request.headers.get('if-range'),
          etag,
          size,
        });
        const headers = { ...buildDownloadHeaders(download), ...buildDownloadRangeHeaders(plan, size) };
        if (etag) headers.ETag = etag;

        if (plan.status === 416) return new Response(null, { status: plan.status, headers });
        headers['X-FileFn-File-Id'] = download.fileId;
        headers['X-FileFn-Version-Id'] = download.versionId;
        const range = plan.status === 206 ? { start: plan.start, endInclusive: plan.endInclusive } : undefined;
        const stream = await download.openStream(range);
        return new Response(stream, { status: plan.status, headers });
      } catch (err) {
        if (err instanceof FileFnError) return errorResponse(err, requestId);
        throw err;
      }
    }
  };
}

export type FileRoutes = ReturnType<typeof createFileRoutes>;
