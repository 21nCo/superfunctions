---
"@datafn/server": minor
"@datafn/client": minor
---

Repair refused and expired offline edits on the DataFn client. The client reads
the affected records and their related records at one server position, replaces
the local rows, replays the edits still waiting to be sent and then updates the
search index. A local write or pull during the read retries it. The server
checks the legacy-receipt attribution cutoff again after it has read the
evidence, and clone supports `strictPage` for the repair read.
