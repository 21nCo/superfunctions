# Changelog

## 0.0.5

We recommend this update to every server that holds secrets of more than one tenant.

- Each request reads its own tenant's rows. A request without a tenant reads only
  rows stored without a tenant. A request with a token that belongs to a tenant
  must name that tenant, also when it uses IDs.
- A token created for the name of a tenant's namespace must name that tenant.
  A namespace without a tenant whose label has no letters (a-z), digits or underscores
  cannot be named by that label when a token is created; its ID works.
- Upgrade: if a request without a tenant no longer finds a secret or set, reveal it
  by its ID as an operator of all tenants and save it again without a tenant.
- An audit query of a caller bound to a namespace reads that namespace's own
  events, also after a rename. Events stored without a namespace ID are listed
  for callers of the whole tenant only.
