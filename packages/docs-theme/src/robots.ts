export type DocsRobots = {
  index: boolean;
  follow: boolean;
};

export type DocsSiteEnv = Readonly<Record<string, string | undefined>>;

/**
 * Whether a build of a docs site may be indexed by search engines.
 * `VITE_SITE_ENVIRONMENT` decides when it is set (only `live` is indexable; the
 * Cloudflare docs deploy sets it for every build). Without it, only a Vercel
 * production deployment is indexable; previews and local builds are not.
 */
export function isIndexableDocsBuild(env: DocsSiteEnv): boolean {
  const siteEnvironment = env.VITE_SITE_ENVIRONMENT;
  if (siteEnvironment !== undefined) return siteEnvironment === "live";
  return env.VERCEL_ENV === "production";
}

/** The `robots` value for a docs site's root Next.js metadata. */
export function docsRobots(env: DocsSiteEnv): DocsRobots {
  const indexable = isIndexableDocsBuild(env);
  return { index: indexable, follow: indexable };
}
