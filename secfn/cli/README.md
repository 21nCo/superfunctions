# @secfn/cli

Command-line tools for SecFn.

```bash
secfn scan
secfn scan --path .
secfn scan --staged
secfn scan --git-history --commits 100
secfn scan --format table|json|sarif
secfn scan --fail-on high
secfn scan --baseline secfn-baseline.json

secfn env pull --endpoint https://app.example.com/secfn --api-key "$SECFN_TOKEN" --set production
secfn env run --endpoint https://app.example.com/secfn --api-key "$SECFN_TOKEN" --set production -- npm run build
```

`--staged` scans the staged content recorded in the Git index (what the next commit will contain), not the working-tree files, so unstaged local edits neither hide nor add findings.

The scanner uses the default SecFn secret rule pack and reporter interfaces from `@secfn/core`. Supply-chain and bad-code checks should be added as future rule packs using the same extension model.

Scan output never contains a raw matched secret: JSON drops the `match` field, and each finding's `context` snippet has every secret detected in that file, plus whole PEM and PGP-armored private-key blocks, redacted, including secrets whose findings a baseline filters out. Overlapping matches are redacted as one span, so no fragment of either survives.
