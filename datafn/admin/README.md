# @datafn/admin

`@datafn/admin` provides the DataFn administration capability for Super Console. It exposes schema and record inspection, queries, mutations, and transactions through the shared administration transport.

Install it with `npm install @datafn/admin`.

On the server, pass your DataFn executor and a function that maps the admin operation context to your DataFn context to `createDataFnDomainAdminService`. Pass the resulting service to `createDataFnAdminAdapter` to bind the capability's operations.

For TypeScript clients, pin the matching client version with `npm install --save-exact @superfunctions/admin@0.1.0`. Use `createAdminClient` to connect to your admin API.

DataFn operations require an authorized project scope. If your host does not supply one for the signed-in principal, set `installationId`, `workspaceId`, and `projectId` in the client's `scope` option.

```ts
import { createDataFnAdminClient } from "@datafn/admin";
import { createAdminClient } from "@superfunctions/admin";

const admin = createAdminClient({ baseUrl: "https://console.example.com/api/admin/v1" });
const datafn = createDataFnAdminClient(admin);
```
