import { createAuthFnOperatorAuth } from "@authfn/admin";
import { authFnPasswordPlugin } from "@authfn/password";
import { memoryAdapter } from "@superfunctions/db/adapters/memory";
import { authfn } from "authfn";
import { createSuperConsole } from "./superconsole/dist/server/index.js";

const email = "operator@example.test";
const password = "test-password-for-local-console";
const origin = "http://127.0.0.1:4178";
const defaultScope = { installationId: "local" };
const config = {
  database: memoryAdapter({ debug: false }),
  plugins: [authFnPasswordPlugin()],
  namespace: "console-local",
  cookie: { secure: false },
};

const provider = authfn(config).createServer(config);
const signup = await provider.router.handle(new Request(origin + "/auth/sign-up/password", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ email, password }),
}));
const result = await signup.json();
if (!signup.ok || !result.ok) {
  throw new Error(`Could not create the local operator: HTTP ${signup.status}`);
}

const auth = createAuthFnOperatorAuth({
  config,
  resolveOperator: ({ session }) => session.primaryEmail === email ? {
    actor: { id: session.actorId, permissions: [] },
    displayName: "Local operator",
    role: "Local operator",
    defaultScope,
  } : null,
  authorizeScope: ({ requested }) => requested.installationId === defaultScope.installationId
    && !requested.workspaceId && !requested.projectId && !requested.environmentId
    && !requested.namespace && !requested.region ? defaultScope : null,
});

export const superConsole = createSuperConsole({
  adapters: [],
  enabledModules: [],
  auth,
  shellPolicy: { authorize: ({ surface }) => surface === "registry" || surface === "overview" },
  openApiSecuritySchemes: {
    operatorSession: { type: "apiKey", in: "cookie", name: "authfn.session" },
    operatorApiKey: { type: "http", scheme: "bearer" },
  },
  openApiCsrfHeader: { name: "x-authfn-csrf" },
});
