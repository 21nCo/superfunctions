import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Dev docs live in the 21n-dev Cloudflare account on the shared 21n.site zone,
// under each product's landing hostname (e.g. authfn.21n.site/docs*).
// Live docs stay on each product's own zone in the production account.
export const devAccountId = "c801efc2879825babdb9b2534199c4dd";
export const devZoneName = "21n.site";

export const docsProducts = {
  superfunctions: {
    packageName: "@superfunctions/docs",
    docsDir: "docs",
    kind: "sveltekit-cloudflare",
    zoneName: "superfunctions.com",
    liveExplicitOnly: true,
    hosts: {
      dev: "superfunctions.21n.site",
      live: "superfunctions.com",
    },
  },
  reviewfn: {
    directoryVisibility: "hidden",
    packageName: "@reviewfn/docs",
    docsDir: "reviewfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "reviewfn.com",
    hosts: {
      dev: "reviewfn.21n.site",
      live: "reviewfn.com",
    },
  },
  mailfn: {
    packageName: "@mailfn/docs",
    docsDir: "mailfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "mailfn.com",
    hosts: {
      dev: "mailfn.21n.site",
      live: "mailfn.com",
    },
  },
  memoryfn: {
    packageName: "@memoryfn/docs",
    docsDir: "memoryfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "memoryfn.com",
    hosts: {
      dev: "memoryfn.21n.site",
      live: "memoryfn.com",
    },
  },
  mcpfn: {
    packageName: "@mcpfn/docs",
    docsDir: "mcpfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "mcpfn.com",
    hosts: {
      dev: "mcpfn.21n.site",
      live: "mcpfn.com",
    },
  },
  mdfn: {
    packageName: "@mdfn/docs",
    docsDir: "mdfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "mdfn.dev",
    hosts: {
      dev: "mdfn.21n.site",
      live: "mdfn.dev",
    },
  },
  plugfn: {
    packageName: "@plugfn/docs",
    docsDir: "plugfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "plugfn.com",
    hosts: {
      dev: "plugfn.21n.site",
      live: "plugfn.com",
    },
  },
  clifn: {
    packageName: "@clifn/docs",
    docsDir: "clifn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "clifn.com",
    hosts: {
      dev: "clifn.21n.site",
      live: "clifn.com",
    },
  },
  catchfn: {
    packageName: "@catchfn/docs",
    docsDir: "catchfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "catchfn.com",
    hosts: {
      dev: "catchfn.21n.site",
      live: "catchfn.com",
    },
  },
  iconfn: {
    packageName: "@iconfn/docs",
    docsDir: "iconfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "iconfn.com",
    hosts: {
      dev: "iconfn.21n.site",
      live: "iconfn.com",
    },
  },
  logfn: {
    packageName: "@logfn/docs",
    docsDir: "logfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "logfn.com",
    hosts: {
      dev: "logfn.21n.site",
      live: "logfn.com",
    },
  },
  uifn: {
    packageName: "@uifn/docs",
    docsDir: "uifn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "uifn.dev",
    hosts: {
      dev: "uifn.21n.site",
      live: "uifn.dev",
    },
  },
  watchfn: {
    packageName: "@watchfn/docs",
    docsDir: "watchfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "watchfn.com",
    hosts: {
      dev: "watchfn.21n.site",
      live: "watchfn.com",
    },
  },
  apifn: {
    packageName: "@apifn/docs",
    docsDir: "apifn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "apifn.dev",
    hosts: {
      dev: "apifn.21n.site",
      live: "apifn.dev",
    },
  },
  botfn: {
    directoryVisibility: "hidden",
    packageName: "@superfunctions/botfn-docs",
    docsDir: "botfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "botfn.com",
    hosts: {
      dev: "botfn.21n.site",
      live: "botfn.com",
    },
  },
  secfn: {
    packageName: "@secfn/docs",
    docsDir: "secfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "secfn.com",
    hosts: {
      dev: "secfn.21n.site",
      live: "secfn.com",
    },
  },
  langfn: {
    packageName: "@langfn/docs",
    docsDir: "langfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "langfn.com",
    hosts: {
      dev: "langfn.21n.site",
      live: "langfn.com",
    },
  },
  sendfn: {
    packageName: "@sendfn/docs",
    docsDir: "sendfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "sendfn.com",
    hosts: {
      dev: "sendfn.21n.site",
      live: "sendfn.com",
    },
  },
  devfn: {
    directoryVisibility: "while-listed",
    packageName: "@devfn/docs",
    docsDir: "devfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "devfn.dev",
    hosts: {
      dev: "devfn.21n.site",
      live: "devfn.dev",
    },
  },
  extfn: {
    packageName: "@extfn/docs",
    docsDir: "extfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "extfn.com",
    hosts: {
      dev: "extfn.21n.site",
      live: "extfn.com",
    },
  },
  datafn: {
    packageName: "@datafn/docs",
    docsDir: "datafn/docs",
    kind: "next-static",
    zoneName: "datafn.dev",
    hosts: {
      dev: "datafn.21n.site",
      live: "datafn.dev",
    },
    routeAliases: {
      live: ["www.datafn.dev"],
    },
  },
  filefn: {
    packageName: "@filefn/docs",
    docsDir: "filefn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "filefn.com",
    hosts: {
      dev: "filefn.21n.site",
      live: "filefn.com",
    },
  },
  searchfn: {
    packageName: "@searchfn/docs",
    docsDir: "searchfn/docs",
    kind: "next-static",
    zoneName: "searchfn.com",
    hosts: {
      dev: "searchfn.21n.site",
      live: "searchfn.com",
    },
    routeAliases: {
      live: ["www.searchfn.com"],
    },
  },
  authfn: {
    packageName: "@authfn/docs",
    docsDir: "authfn/docs",
    kind: "sveltekit-cloudflare",
    zoneName: "authfn.com",
    hosts: {
      dev: "authfn.21n.site",
      live: "authfn.com",
    },
  },
  billfn: {
    packageName: "@billfn/docs",
    docsDir: "billfn/docs",
    kind: "next-static",
    zoneName: "billfn.com",
    hosts: {
      dev: "billfn.21n.site",
      live: "billfn.com",
    },
  },
  hostfn: {
    packageName: "@hostfn/docs",
    docsDir: "hostfn/docs",
    kind: "next-static",
    zoneName: "hostfn.com",
    hosts: {
      dev: "hostfn.21n.site",
      live: "hostfn.com",
    },
  },
};

export const environments = ["dev", "live"];

export function normalizeEnvironment(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  return environments.includes(normalized) ? normalized : null;
}

export function productIds() {
  return Object.keys(docsProducts);
}

/** With an environment, only products that have a host there. */
export function existingProductIds(environment) {
  return productIds().filter((productId) => hasDocsPackage(productId) && (!environment || hasHost(productId, environment)));
}

export function hasHost(productId, environment) {
  return typeof docsProducts[productId].hosts[environment] === "string";
}

export function parseProducts(value, { existingOnly = false, environment } = {}) {
  const raw = String(value ?? "all").trim();
  const available = (existingOnly ? existingProductIds() : productIds())
    .filter((productId) => !environment || hasHost(productId, environment));
  if (raw === "all") {
    return available.filter((productId) => environment !== "live" || !docsProducts[productId].liveExplicitOnly);
  }

  const selected = [...new Set(raw.split(",").map((entry) => entry.trim()).filter(Boolean))];
  if (selected.length === 0) {
    throw new Error("At least one docs product is required.");
  }

  for (const productId of selected) {
    if (!docsProducts[productId]) {
      throw new Error(`Invalid docs product: ${productId}`);
    }
    if (existingOnly && !hasDocsPackage(productId)) {
      throw new Error(`Docs package is missing for ${productId}: ${docsProducts[productId].docsDir}/package.json`);
    }
    if (environment && !hasHost(productId, environment)) {
      throw new Error(`${productId} docs have no ${environment} host in scripts/cloudflare-docs/config.mjs.`);
    }
    if (environment === "live" && docsProducts[productId].liveExplicitOnly && selected.length > 1) {
      throw new Error(`Select ${productId} by itself for a live operation.`);
    }
  }

  return selected;
}

export function hasDocsPackage(productId) {
  return fs.existsSync(path.join(repoRoot, docsProducts[productId].docsDir, "package.json"));
}

/**
 * The IndexNow key for a docs host. IndexNow keys are public (the key file is served at
 * https://<host>/docs/<key>.txt), so deriving one from the host keeps it stable across
 * deploys without committing a key-like literal.
 */
export function indexNowKey(host) {
  return createHash("sha256").update(`superfunctions-indexnow-${host}`).digest("hex").slice(0, 32);
}

export function workerName(productId, environment) {
  return `superfunctions-${productId}-docs-${environment}`;
}

export function routeDefinition(productId, environment) {
  const product = docsProducts[productId];
  if (!hasHost(productId, environment)) {
    throw new Error(`${productId} docs have no ${environment} host in scripts/cloudflare-docs/config.mjs.`);
  }
  return {
    product: productId,
    zoneName: zoneNameFor(productId, environment),
    pattern: `${product.hosts[environment]}/docs*`,
    script: workerName(productId, environment),
  };
}

export function zoneNameFor(productId, environment) {
  return environment === "dev" ? devZoneName : docsProducts[productId].zoneName;
}

export function routesFor(environment, products) {
  return products.flatMap((productId) => {
    const route = routeDefinition(productId, environment);
    const product = docsProducts[productId];
    const aliases = product.routeAliases?.[environment] ?? [];
    return [
      route,
      ...aliases.map((host) => ({
        ...route,
        pattern: `${host}/docs*`,
      })),
    ];
  });
}

export function jsonArray(values) {
  return JSON.stringify([...new Set(values)]);
}
