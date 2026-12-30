# Manual live checks (RUN-16)

Use a dedicated key file and an otherwise idle free-plan slot. The ordinary live suite uses the account’s default size when `RUNFN_INSTABOX_DEFAULT_SIZE=1`. Use `agent-browser`, the documented standard Linux template. The manual script also omits explicit sizing. [InstaBox templates](https://instabox.sh/docs/machines/templates)

Run the live suite first. Start the manual script only after it passes.

```sh
npm run build --workspace @runfn/core
npm exec --no -- tsc -p runfn/instabox/tsconfig.live.json
RUNFN_INSTABOX_LIVE=1 RUNFN_INSTABOX_DEFAULT_SIZE=1 RUNFN_INSTABOX_TEMPLATE=agent-browser \
  RUNFN_INSTABOX_KEY_FILE='<key file>' npm test --workspace @runfn/instabox -- src/__tests__/live.test.ts
RUNFN_INSTABOX_KEY_FILE='<key file>' node runfn/instabox/build/live/scripts/live.js \
  --vault-name '<vault entry name>' --vault-value '<vault entry value>' \
  --secret-name '<Secret name>' --secret-value '<Secret value>'
```

Repeat `--only POINT` to select any of `killed-caller`, `credentials`, and `stopped-command`. The credentials point uses two distinct synthetic names starting with `RUNFN_` and harmless values starting with `test-`. Prepare an existing legacy Vault entry delivered as an environment variable, and an Org Secret saved with direct environment delivery. The comparison machine selects only that direct Secret and enables the legacy Vault. The credential check reads the named login environment variable, any home-relative file with that name, and the Org Secrets env delivery file. It reports presence and a verdict without printing contents or placeholder values. The comparison proves Org Secret delivery only when the expected value is in the Org Secrets delivery file. The RunFn isolation check flags the entry at any of the probed locations. An unreadable delivery location or failed search makes the probe inconclusive. [Legacy Vault SDK documentation](https://www.npmjs.com/package/@insforge/instabox-sdk) · [Org Secrets](https://instabox.sh/docs/security/secrets#vault-and-opting-out) · [Direct Secrets](https://instabox.sh/docs/security/direct-secrets#how-it-works)

RunFn creates with `vault: false` and omits Secret selection fields, so a newly created machine is excluded from both stores under the documented defaults. Explicit selection is independent of the legacy Vault flag. [Org Secrets HTTP API](https://instabox.sh/docs/security/secrets#select-secrets-over-the-http-api) · [API key security](https://instabox.sh/docs/security/api-keys)

The script makes at most four allocations, keeps one machine at a time, and begins cleanup at its ten-minute run limit or on SIGINT or SIGTERM. Each allocation requests a 60-second initial provider delete timer. The killed caller also has a three-minute RunFn hard deadline. The parent records whether the command ended with its caller or survived SIGKILL. It checks the original provider deadline shortly before lease expiry without renewing it, then has 45 seconds to confirm deletion by ID and listing. A renewal by the child before SIGKILL changes that deadline and fails the point. The stopped-command point sends a signal to the marked guest process via a second RunFn exec call and confirms its exit and absence. Cleanup starts with immediate checks and deletion and has a 45-second confirmation window. Cleanup follows an acknowledged comparison create to completion before accepting machine absence. If cleanup cannot be confirmed for an acknowledged comparison create, the error reports its machine ID and the observed deletion deadline or a request-time estimate, when available. For machines RunFn creates, the error reports that cleanup could not be confirmed. Provider deletion can wait behind an in-flight lifecycle operation. [Storage and retention](https://instabox.sh/docs/machines/storage)
