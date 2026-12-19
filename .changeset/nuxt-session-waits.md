---
"lukk-nuxt": patch
---

Wait for each pending session operation once during hydration and refresh. If a session store fails to apply a confirmation update, withhold the stale cookie instead of retrying indefinitely.
