---
"lukk-nuxt": patch
---

Direct-mode logout now saves a SHA-256 digest scoped to the app and logout time in `sessionStorage` instead of the raw refresh-token family ID. The next page can still distinguish a newer session. The client converts pending 0.13.0 notes on read where storage permits and keeps their original one-minute deadline. BFF cookies are unchanged.
