---
"@datafn/server": patch
"@datafn/client": patch
---

Refuse a late retry when a legacy mutation receipt still exists after the
attribution cutoff. Bound automatic offline retries to 12 hours by default
and retain expired optimistic writes for repair. Configure the
client bound with `sync.pushMaxAgeMs` and keep it shorter than receipt retention.
