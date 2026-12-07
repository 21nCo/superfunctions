# @datafn/admin

`@datafn/admin` provides the DataFn administration capability for Super Console. It exposes schema and record inspection, queries, mutations, and transactions through the shared administration transport.

Install it with `npm install @datafn/admin`.

On the server, pass your DataFn executor and a function that maps the admin operation context to your DataFn context to `createDataFnDomainAdminService`. Pass the resulting service to `createDataFnAdminAdapter` to bind the capability's operations. Clients can pass their shared `AdminClient` to `createDataFnAdminClient` to call those operations from TypeScript.
