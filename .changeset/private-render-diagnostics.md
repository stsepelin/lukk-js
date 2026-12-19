---
"lukk-nuxt": patch
---

Authenticated server renders now merge `Cookie` into `Vary` and reapply `Cache-Control: no-store` before sending the response. Existing variations such as `Accept-Language` survive. Anonymous renders keep their existing caching policy.

Proxy failure logs now use the upstream origin and a recognized network error code when available. They omit request paths and raw error messages. Rejected paths, configuration URL queries and fragments, and shared session store errors no longer appear in these diagnostics. Store timeout messages still report the wait time.
