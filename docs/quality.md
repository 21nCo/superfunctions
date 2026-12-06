# Superfunctions quality targets

1. Safe upgrades.
2. Clean dependency boundaries.
3. Nothing lost or done twice.

Targets are proposed pending a measured baseline. New checks start report-only. A **gate** is a CI or release check that can block once tuned and verified. **Nightly** means a scheduled check that runs nightly unless the row specifies another cadence. **Manual** means a drill or inspection. Existing checks and contracts still apply. Tightening targets is allowed. Loosening requires owner approval.

Use release artifacts and scrubbed fixtures. Record the commit, platform, fixture, timing boundaries and sample count. Collect at least 100 observations for p95 latency and report cold and warm runs separately. For CLI memory, sample total RSS across the invocation's live process tree at a fixed interval and record the highest simultaneous total.

## Packages

| Attribute | Proposed target | Label | Measurement |
| --- | --- | --- | --- |
| Compatibility | Zero breaking public API changes in patch or minor releases, including 0.x. | Gate | Compare packed runtime declarations and export maps with the superseded release. Use the latest patch in the current minor for a patch, or the latest patch in the preceding published minor of that major line for a new minor. Record when a release has no predecessor. Diff TypeScript APIs with API Extractor and Python APIs with Griffe. Replay the prior release's consumer fixtures across its supported runtimes, entry points, subpaths and export conditions. |
| Modularity | Zero dependency cycles or cross-function internal imports. Packages have no dependencies on 21n-specific code. Core has no dependencies on adapter SDKs. | Gate | Use dependency-cruiser and Import Linter on resolved source and runtime graphs. Resolve aliases, reject unresolved internal imports, and check cross-function and adapter-to-core imports against versioned public entry-point lists. Check product scopes, bare product packages and forbidden adapter SDKs against versioned deny lists. |
| Install size | Packed and applicable single-entry-point bundle sizes are at most 10% above baseline for each bare and core package. | Gate | Measure shipped npm tarballs and Python wheels or source distributions. Measure the JS consumer bundle with Size Limit. Collect two weeks of report-only measurements. |
| Import cost | Cold-import p95 stays within baseline plus a recorded margin. Core imports keep heavy CLI dependencies off the default path. | Gate | Time imports in 100 fresh Node.js or Python processes. Check default packed install and import graphs against a maintained CLI-only dependency list. |
| Performance | Package hot paths meet their declared adapter-specific budgets. | Gate | Run the same workload per adapter against base and candidate on the same hardware, using fixed fixtures such as 1,000 jobs for a queue. |
| Reliability | Zero lost acknowledged writes or accepted jobs and zero duplicate effects after crashes or retries. | Gate | Kill at acknowledgement or job acceptance and verify durable state and completion by ID. With real adapters, drop a reply after commit and retry with the same operation ID through the supported retry path. Separately use an idempotent job handler and crash between effect commit and job acknowledgement. Require exactly one durable effect after retry or redelivery. Record gaps where an API cannot safely retry. |
| Security | Zero cross-tenant reads or writes in packages that store data. | Gate | Run negative tests with two synthetic tenants. |
| Self-hostability | Every claimed runtime and adapter combination passes its contract suite. | Gate | Run the adapter matrix in the release lane in clean containers or the declared runtime emulator. |

## CLIs

| Attribute | Proposed target | Label | Measurement |
| --- | --- | --- | --- |
| Startup | Installed `--help` and `--version` p95 <= 200 ms, peak RSS <= 128 MiB. | Gate | Run 100 fresh invocations of the installed tarball with Hyperfine and RSS tooling on each claimed platform. Keep reporting until the CLI has a baseline and the check is tuned. |
| Responsiveness | First interactive feedback p95 <= 100 ms, key local reads p95 <= 1 s and peak RSS <= 128 MiB for both. Unreachable endpoint classification p95 <= 2 s. | Nightly | Time first usable feedback in a pseudo-terminal and local reads to exit with Hyperfine. Record peak RSS for both. Time refusal and timeout fixtures separately and verify their expected classifications and exit codes. |
| Compatibility | Breaking documented flags, defaults, JSON output, exit codes or stream separation requires a major version and a decision record. | Gate | Compare the prior release's command, flag and default snapshot and JSON schema. Replay its successful and failing cases with the packed executable. Verify schema, exit codes, streams, and the major bump and applicable decision record for any break. Use the private release lane to verify a private record. |
| Modularity | Zero import cycles. Core has no CLI or adapter implementation imports. CLIs and adapters enter core through public entry points. | Gate | Use dependency-cruiser or Import Linter on resolved source and runtime graphs. Reject unresolved internal imports. Check versioned entry-point and forbidden dependency lists against imports and the packed install graph. Verify core imports leave those modules unloaded and the bare bin loads them lazily where it also exports a core. |
| CLI contract | Zero partial published files or duplicate persistent effects. Documented local commands work offline. Failures use documented nonzero exit codes and useful stderr, with valid structured stdout. Network failures are retryable as documented or queue durably. | Gate | In a disposable home, interrupt writes and streams, retry and migrate. Check durable state and stream incompleteness signals. Disable networking for local commands. Simulate refusals and timeouts and check documented recovery and valid JSON. |
| Restore | Restore exported configuration within 5 min. | Manual | Time restore of a credentials-free backup into a disposable home through verified usable configuration. |
| Security | Zero credentials in stdout, stderr, URLs or plaintext config. Remote mutations require explicit authorization. | Gate | Scan output, config and fixture-server URLs for synthetic credentials. Exercise denied and expired credentials. With valid credentials and no explicit authorization, require zero mutating requests or state changes. |
| Self-hostability | A published install path for every claimed platform and a configurable endpoint for each service that claims self-hosting. | Gate | Install in clean environments and run local commands and locally hosted fixtures where supported. |
| Scalability | Batch processing time at 100,000 rows stays within 2x the p95 time at 50,000 rows, comparing p95 at both sizes within the declared memory budget. | Nightly | Benchmark both fixture sizes weekly. Record the CLI's declared memory budget with the measurements and verify counts, memory and cancellation. |
| Cost | $0 cloud spend for local commands. An increase over 10% in remote cost per 1,000 runs requires a revised approved budget. | Manual | Run local commands with networking disabled. Use the provider rate card to compare billable costs per 1,000 runs of a fixed remote workload. |
