---
title: Operations and limits
description: What a deployment needs, how long ReviewFn keeps data, and what its results do and don't prove.
---

A deployment needs its own setup for Docker images, Composio access to Linear (if you use it), GitHub publication credentials and the model's inference access. Run `reviewfn preflight --base <base-ref> --head <head-ref>` (for example `--base origin/main --head HEAD`) in the environment that runs reviews to check the review side. It doesn't check GitHub publication credentials; see [publication](/docs/publication) for what the publisher needs.

The output is advisory. A `ready` verdict requires complete coverage and validated evidence; it is not a merge authorization. Required GitHub checks need a later calibrated policy and release. The publisher uses a neutral check and one profile summary for the exact reviewed head.

ReviewFn retains content-addressed artifacts and redacted logs. Transcripts require explicit `retainTranscript: true`. The CLI applies retention cleanup when saving a new run. Idle stores need scheduled `FileArtifactStore.deleteExpired()`, and an ambiguous retention or publication lock requires operator verification before removal. See [security details](/docs/reference/security).

Evaluation examples in the repository include retrospective, agent-labeled and limited live receipts. They are schema and integration evidence, not a held-out model quality estimate. Review [evaluation](/docs/reference/evaluation) before using these numbers to choose a model or policy.
