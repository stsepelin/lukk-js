# Upgrade Guide

This guide lists every change across `lukk-core` and `lukk-nuxt` that **requires action on
upgrade** — a changed default, a renamed export, a config shape change, anything that can
surprise an existing install. For the full per-release detail (features, fixes), read each
package's changelog; this file is only the "you may need to do something" subset.

- [`lukk-core` CHANGELOG](packages/core/CHANGELOG.md)
- [`lukk-nuxt` CHANGELOG](packages/nuxt/CHANGELOG.md)

**lukk-js is pre-1.0 (`0.x`).** Per [SemVer §4](https://semver.org/#spec-item-4), a **minor**
bump (`0.x.0`) may carry a breaking change; a **patch** bump (`0.x.y`) never does. The two
packages are released together, always at the same version (a fixed changesets group), so one
version number covers both. Each entry below is tagged **High / Medium / Low impact**.

Because lukk-js only ever *speaks* [lukk](https://github.com/stsepelin/lukk)'s HTTP contract,
a server upgrade can also require a client change (or vice-versa) — when it does, the entry
links the matching [lukk `UPGRADE.md`](https://github.com/stsepelin/lukk/blob/main/UPGRADE.md)
section. Upgrade the server first; it's the source of truth.

**Impact key** — _High_: action required or the client will break. _Medium_: action required
only if you use the named feature/mode. _Low_: informational; a behavior changed but the
default is safe.

---

## Upgrading to 0.13.1 from 0.13.0

### Direct-mode logout notes

The internal `lukk:logging-out:` record now stores a SHA-256 digest of the app scope, logout time and session family ID when a family is known. A reloaded page compares the restored family with the digest before finishing logout. The digest is still pseudonymous data. Keep it out of logs and analytics.

The client reads pending 0.13.0 notes and replaces their raw IDs when the browser permits storage writes. This preserves the original one-minute deadline. An older client ignores the new family-bound format, so a rollback during that minute can leave an interrupted logout unfinished. No application configuration or BFF cookie changes are required.

## Upgrading to 0.13.0 from 0.12.0

### Endpoint configuration and cookie-authenticated requests (`lukk-nuxt`)

**Medium impact.** Remove usernames and passwords from auth URLs, API targets and user endpoints, including runtime overrides. Nuxt checks these settings during setup and Nitro checks runtime overrides before serving requests. Use private server configuration for secrets. If a direct-mode build exposed credentials, rotate them and replace the published artifacts. Keep BFF user endpoints on a root-relative path and keep queries and fragments out of base URLs.

Both BFF proxies now reject cookie-bearing requests other than GET and HEAD with `403` when neither a matching `Origin` nor `Sec-Fetch-Site: same-origin` is present. Preserve the browser's real headers at the edge. For trusted server callers, supply the application's actual origin and host. Never synthesize proof for untrusted requests. Requests with a foreign origin or cross-site or same-site metadata remain blocked.

**Low impact.** Direct-mode logout notes expire after one minute. Both modes retain the sign-in timestamp for one day to avoid sending a suspended logout against a newer session. Older unsent logout attempts stand down. Active pages schedule cleanup and the next page load checks for stale records. Cleanup depends on browser scheduling and storage access.

### Large sealed sessions in BFF mode

Small sessions retain their cookie format. A larger seal uses the existing name plus up to five suffixes, `.1` through `.5`. Deploy the new reader on every Nuxt instance before issuing large signatures. An older reader cannot open a split session. Preserve separate `Set-Cookie` fields and allow the combined `Cookie` header through each proxy. Budget up to 22,800 characters of sealed data plus cookie names, attributes and unrelated headers. A larger seal fails the write. When large signatures and step-up proofs are used together, evaluate a bounded 32 KiB header budget on every hop. Node defaults to 16 KiB.

### Personalized renders and proxy diagnostics

**Low impact.** Authenticated server renders now merge `Cookie` into `Vary` and reapply
`Cache-Control: no-store`. Keep those headers at the CDN. Proxy and shared-store logs now
omit raw paths, credentials and error details. Update log rules to use recognized error
codes, upstream origins or timeout durations.

### A throttled refresh answers `429` in BFF mode, not `503` (`lukk-nuxt`)

**Low impact.** When lukk throttles a refresh, `/api/_lukk/refresh` used to answer a bare `503`. It now
answers `429` with lukk's `Retry-After`. Only code that calls the refresh itself sees the difference
(`useNuxtApp().$lukk.refreshTokens()`, or a request to that route of your own): the error has
`status: 429` and `retryAfter` set, as direct mode's already did. The composables behave as before —
the session is kept, and a restore that could not renew still reports `restoreFailed`.

### A page restored from the back/forward cache re-checks the session (`lukk-nuxt`)

**Low impact.** Pressing Back to a page the browser had frozen now reloads the user (and, in direct
mode, renews from the cookie first — one rotation per restore). A page that was showing a signed-in
user after a logout elsewhere now shows them signed out; one whose user could not be loaded just then
is left as it was.

### `mode` must be `'bff'` or `'direct'` — the build fails otherwise

**Low impact.** Any other value (`'BFF'`, a typo) used to register no proxy and report nothing, so
sign-in simply did not work. Fix the value.

### `onTokens` and `onUnauthenticated` fire once per refresh (`lukk-core`)

**Low impact.** Five requests waiting on one refresh used to call the hook five times. Only a raw
`lukk-core` binding whose hook counts its calls is affected; lukk-nuxt's are plain assignments.

### `request()` sets a JSON `Content-Type` for a string body only (`lukk-core`)

**Low impact.** A `FormData` or `URLSearchParams` body now keeps the type the platform gives it. If you
passed some other non-string body and relied on the header, set it yourself.

### Another tab's sign-in can now show `restoreFailed` instead of the previous user (`lukk-nuxt`)

**Low impact.** When another tab changes the session and this tab cannot reload the user (the endpoint
is down), `user` becomes `null` and `restoreFailed` is `true` — rather than the previous account staying
on screen while requests run as the new one. Handle it as you already do after a failed restore:
offer a retry that calls `initSession()`.

### A session secret in `runtimeConfig.lukk.sessionPassword` is checked at build (`lukk-nuxt`, BFF)

**Low impact.** A secret shorter than 32 characters set there used to pass the build and fail every
login at runtime; it now fails the build. `NUXT_LUKK_SESSION_PASSWORD` still takes precedence, so a
placeholder in the config beside a real secret in the environment is fine.

### `useLukkFetch('name:action')` no longer carries the bearer to the app's own origin (`lukk-nuxt`, direct mode)

**Low impact.** A path with no leading slash whose first segment looks like a scheme to ofetch
(`user_profiles:batchGet`) is not joined onto `api.target`; the browser resolves it against the page.
It used to get the bearer anyway. Write such paths with a leading slash (`/user_profiles:batchGet`),
which is joined and authenticated as before.

### `shapeUser` keeps an object that has an `id` (`lukk-core`, `user.key`)

**Low impact.** A user resource with a `data` attribute of its own is no longer mistaken for a wrapper.
The reverse case — an envelope that carries its own top-level `id` beside the wrapped user — is no
longer unwrapped; return the user without the envelope, or shape it yourself.

### `GET /api/_lukk/logout` answers `405` (`lukk-nuxt`, BFF)

**Low impact.** It answered `502`. Logout was always a `POST`.

### A production build warns about plain `http://` (`lukk-nuxt`)

**Low impact.** `baseURL` or `api.target` on `http://` to a host other than this machine logs a warning
at build. Nothing fails; ignore it if the network between the two encrypts the traffic itself.

### Removing a passkey or a confirmed second factor signs out other devices (lukk 0.8.0)

**Low impact.** A server change (see lukk's
[UPGRADE.md](https://github.com/stsepelin/lukk/blob/main/UPGRADE.md)): the device that removed it stays
signed in, the others get a `401` on their next refresh and are signed out cleanly. No client change is
needed; tell users if that is news to them.

## Upgrading to `lukk-nuxt` 0.12.0 / `lukk-core` 0.12.0

Everything before this release was additive. This one is not. No runtime API was renamed or removed,
but behaviour changed in ways an app can notice even without typechecking:

- passkey sign-in can return a two-factor challenge, and the `amr` values changed (lukk 0.7);
- the account export's `passkeys[].last_used_at` is an ISO-8601 string, no longer unix seconds, and
  lukk 0.7 answers a few requests it used to accept with a `409` or a `422`;
- the proxies refuse more — lukk's own routes through the app-API proxy, oversized and unsized bodies,
  cross-site subresource requests to either proxy, any `/refresh` but a POST — and sealed sessions
  expire;
- in BFF mode `$lukkRefresh()` resolves to a symbol rather than `{ ok, expires_in }`;
- SSR forwards cookies only to a relative API base, and `useLukkForm` drafts moved keys;
- `useLukkFetch` sends credentials only to a target it has judged same-origin, so a call that replaces
  its `onRequest` hook or points it at another origin goes out without them.

The published type declarations also stopped lying, which can fail a typecheck that passed before, and
one route-middleware decision changed. Each is its own entry below.

### lukk 0.7: passkey sign-in can return a two-factor challenge, and `amr` changed values

**Medium impact — if you use passkeys with two-factor, or read `amr`.**

`useLukkPasskeys().login()` now resolves to a `LoginResult`. When lukk answers a single-factor
passkey with a two-factor challenge, `pendingTwoFactor` turns true and no user is loaded: show the
same code form as after a password sign-in. `confirm()` asks the new
`POST /auth/confirm-passkey/options` and falls back to the login options on a 404. The `Amr` type is
now `'pwd' | 'otp' | 'pop' | 'user' | 'mfa'`; anything comparing against `'webauthn'` must move to
`'pop'`, or to `'mfa'` for "was this multi-factor". See lukk's
[upgrade notes](https://github.com/stsepelin/lukk/blob/main/UPGRADE.md#upgrading-to-070-from-06x).

### lukk 0.7: the export's passkey times are strings, and new refusals

**Low impact — if you read the account export's passkeys, or manage two-factor or passwords.**

- **`AccountExport.passkeys[]`** (`GET /auth/account/export`, `useLukkAccount().exportAccount()`)
  states every passkey field erasure destroys: `created_at`, `aaguid` (the authenticator model) and
  `transports` (`string[]`) join `credential_id` and `name`, and **`last_used_at` is an ISO-8601 string**
  like every other time in the export — it was unix seconds. Code that did
  `new Date(entry.last_used_at * 1000)` now fails to typecheck, and at runtime gets `NaN`: parse the
  string instead. The three new fields are optional in the type, as lukk 0.6.0 does not send them (and
  sends `last_used_at` as a number). `PasskeySummary` from `GET /auth/passkeys` is unchanged — still
  `{ id, name, last_used_at }` with unix seconds.
- **`useLukkTwoFactor().confirm()`** rejects with a `409` (on `code`) when two-factor is already on: it
  used to answer `204` and announce a new authenticator again. **`regenerateRecoveryCodes()`** rejects
  with a `409` (on `two_factor`) on an account whose two-factor is neither on nor being enrolled. Both
  are ordinary `LukkError`s — no retry, nothing signed out — for a form to show.
- **`useLukkConfirmation().confirmPassword()`** can reject with a `422` on `password` even with the right
  password, on the same terms: an account with a second factor, from a session that is not a recent
  multi-factor sign-in. There the step-up is a user-verifying passkey (`useLukkPasskeys().confirm()`) or
  a fresh sign-in with the second factor; a modal that only asks for the password should offer one.
- **`useLukkChangePassword().changePassword()`** can reject with a `422` on `current_password` even with
  the right password: on an account with an enforced TOTP or a user-verifying passkey, lukk refuses a
  change from a session that is not a recent multi-factor sign-in (NIST SP 800-63B-4 §4.1.2.1), before
  the password is checked, so no lockout attempt is spent. `useLukkForm` maps it onto the field like any
  other; the remedy is signing in again with the second factor.
- A two-factor challenge issued before the password changed (or by a lukk without the fingerprint) is
  refused with the same `422` on `challenge_token` as an expired one, before the code is checked. Nothing
  changes client-side: the user signs in again.

### The proxies refuse more, and seals expire

**Low impact — check if you relied on the old behaviour.**

- The app-API proxy answers **404** for any target under lukk's own base path, so lukk's routes are
  reachable only through the auth proxy and its route policy.
- The BFF auth proxy caps request bodies at the new `bodyLimit` (1 MiB): over it is **413**, and a
  chunked body without a length is **411**.
- Sealed sessions carry a lifetime, the new `session.maxAge` (30 days). A seal written before this
  release has none until it is next re-sealed.
- In direct mode, SSR forwards the visitor's cookies only to a relative API base. An absolute API
  no longer receives them; send what it needs explicitly.
- `useLukkForm` drafts live under `lukk:form:<rememberKey>`, so a draft remembered under the old key
  is not carried over.
- The BFF session cookie now persists for `session.maxAge` (30 days) instead of ending with the
  browser, so BFF users stay signed in across restarts, as direct-mode users already did.
- A `withConfirmation()` still waiting for a step-up is cancelled — it rejects — when the session ends
  by logout or when any sign-in replaces it, so its action can no longer run under the next account.
- In BFF mode, `$lukkRefresh()` resolves to the `REFRESHED_WITHOUT_TOKEN` symbol instead of the
  proxy's `{ ok, expires_in }`; code reading `.expires_in` from it gets `undefined`. Both are truthy on
  success. `$lukkRestore()`'s `pair` carries the same symbol.
- Every BFF auth-proxy response carries `X-Content-Type-Options: nosniff`, and a non-JSON upstream body
  goes out as `text/plain`.
- Route checks collapse repeated slashes, so `/api//auth/login` is refused like `/api/auth/login`.
- The app-API proxy refuses (`404`) any path in which a round of percent-decoding reveals a whole `.` or
  `..` segment (`/api/x/%252e%252e/y`), wherever it would lead — including one behind an ENCODED
  separator, which h3 leaves encoded: `/api/files/a%2F..%2Fb`, `/api/files/foo%2F.%2Fbar.txt`,
  `/api/..%2Fx`, `/api/a%5c..%5cb` now answer **404**, and so does a dot segment a tab, LF or CR splits
  (`.%2509.`). A dot inside a segment name (`v1.2`, `.well-known`, `..y`) is unaffected.
- The app-API proxy also refuses a path that a further round of percent-decoding would turn into one
  of lukk's routes (`/api/x/%252e%252e/auth/login`, `/api/%2561uth/login`) with **404**.
- Both proxies refuse a cross-site or same-site GET that is not a **top-level** navigation with **403** —
  the app-API proxy now too, and a navigation into an `<iframe>`, `<frame>`, `<embed>` or `<object>` no
  longer counts as one. A link the visitor follows still works.
- `/api/_lukk/refresh` answers anything but `POST` with **405** and `Allow: POST`.
- The BFF auth proxy reads an encoded `?` in the path (`%3F`) as part of the path, as the app-API proxy
  already did: `/api/_lukk/logout%3Fx` is forwarded as `/auth/logout%3Fx` (which lukk does not route), no
  longer as `/auth/logout`.
- App-API proxy responses carry `X-Content-Type-Options: nosniff`, and every response that is neither
  JSON nor a PDF also carries `Content-Security-Policy: sandbox` (added to the upstream's own policy), so
  an HTML or SVG document from your API renders without script and outside the app's origin. Serve such
  documents from another origin if they need to run script.
- Request headers the app-API proxy strips (`Origin`, `Cookie`, spoofable forwarding headers, anything
  the client named in `Connection`) are now removed rather than forwarded empty.
- `session.maxAge` must be a positive whole number of seconds: anything else fails the build, and a
  runtime override that is not one makes every write of the session throw.

### `storage` is reserved

**Low impact — if you set the `storage` module option.**

It was copied into runtime config and read by nothing: BFF tokens always lived in the sealed session
cookie, whatever it said. Any value but `'cookie'` now fails the build. Remove the option (or set
`'cookie'`); for the record of ended sessions shared across instances, use `session.sharedStore`.

### `login()`, `register()` and passkey `login()` are typed for BFF mode too

**Medium impact — if you run `vue-tsc` / `nuxi typecheck` and read `access_token` from their result.**

In BFF mode they resolve to the proxy's `{ ok: true, expires_in }` (the new `BffSignInResult`) — the
token pair stays server-side — while the types promised a token pair. They now return
`LoginResult | BffSignInResult` (`RegisterResult | BffSignInResult`), so reading `access_token` needs a
narrowing first (`'access_token' in result`, or `isTwoFactorChallenge`).

### Direct mode keeps its credentials out of `useState`

**Low impact — if you read lukk's state by its `useState` keys.**

The access token, the step-up token and a pending 2FA challenge are no longer in `useState`
(`lukk:access`, `lukk:confirmation`, `lukk:challenge`): `useState` is the payload, and Nuxt's
chunk-reload persists it to `sessionStorage`. They are held on the Nuxt app instead; use the
composables (`useLukkAuth`, `useLukkConfirmation`) rather than those keys, which are gone.
`clearNuxtState()` no longer clears them — `logout()` does.

### `useLukkFetch` sends credentials only where it has checked they belong

**Medium impact in direct mode or for a cross-origin call; low in BFF mode on the app's own origin — if you pass your own `onRequest` to `useLukkFetch()`, or a per-call `baseURL`.**

The instance used to default to `credentials: 'include'` and narrow it in its own `onRequest` hook.
ofetch merges per-call options by spreading, so a call passing its own `onRequest` **replaced** that
hook and kept `include` — sending the visitor's cookies to wherever the call pointed. The default is now
`'same-origin'`, upgraded to `include` (and the bearer attached) only once the target is known to be on
the API's origin. The same decision now also looks at a per-call `baseURL`: an absolute one is honoured
only on the API's own origin (or this app's, in BFF mode).

What changes for you: a call that replaces the hook, or that redirects the base to another origin, now
goes out **without** the bearer (direct mode) or the cookies (any cross-origin target) and gets a `401`.
In BFF mode a same-origin call still carries the session cookie — the browser sends it to its own
origin under `same-origin` — so it is unaffected. Wrap lukk's instance instead of
replacing its hook, and keep authenticated calls on the API's origin.

### Smaller changes you may notice

**Low impact.**

- **The account calls resolve to `{ status }`.** `forgotPassword`, `resetPassword`, `changePassword` and
  `sendEmailVerification` resolved to `void` in the types; they resolve to the new exported `LukkStatus`
  (`{ status: string }`), which is what lukk always sent. Code that ignored the result is unaffected.
- **`LukkError.retryAfter` (lukk-core).** An error response carrying `Retry-After` in seconds keeps it, so
  a binding can come back when the server asked.
- **`logout({ refreshToken })` (lukk-core).** Presents the refresh token in the logout body, so lukk 0.7
  ends the session even when the access token has expired (RFC 7009 §2.1). Optional; older lukk
  releases ignore it.
- **In BFF mode `user.endpoint` resolves under `app.baseURL`**, like every other BFF route. An app mounted
  under a base path that worked around this with an absolute endpoint can drop the workaround. **Action
  needed** if it worked around it with a base-prefixed RELATIVE endpoint instead — `user.endpoint:
  '/admin/api/me'` under `app.baseURL: '/admin/'` now resolves to `/admin/admin/api/me` and 404s, which
  signs everyone out on load. Drop the prefix: `user.endpoint: '/api/me'`.
- **Direct mode no longer prefixes a relative `api.target` with `app.baseURL`** in `useLukkFetch`. The
  prefix came in earlier in this release cycle and never shipped; only a direct-mode app tracking the
  branch would notice.
- **A refresh is never abandoned on a timer.** lukk commits a rotation as soon as it receives the
  request, so giving up after 15 s lost the new token and the next refresh past the grace window revoked
  the whole session. Other upstream calls keep the 15 s deadline, which now also covers reading the body.
  No request waits on a slow refresh for longer than 15 s either. What it gets then depends on the
  caller: `/api/_lukk/refresh` answers `503` with `Retry-After: 5` (the session is kept, and lukk-nuxt's
  own client retries once after it); a proxied auth call or app-API call goes ahead with the old access
  token and gets lukk's `401`; an SSR render leaves the session to the client restore. The rotation
  carries on regardless, and what it produces is journalled per session: a link from the refresh token
  it consumed to the pair it produced. A request still presenting a consumed token — any of those callers
  — is handed the newest pair in that chain and seals it, rather than replaying a spent token; if that
  pair's own token is being rotated right then, it waits and is handed the result. A link is held ten
  minutes until its pair is delivered — until a response carrying it leaves, which for an app-API
  long-poll or a slow render is well after the rotation landed — and 30 s from then, for the requests
  already out with the old cookie (so a hold lasts at most 10 min + 30 s); it is also cut to 30 s when the
  rotation of the pair it handed out lands. After that its end is only ever brought forward, and never past the end of
  the link after it. A response about to seal an adopted pair re-checks the journal first and seals the
  newest pair if the session rotated it meanwhile — or seals nothing, leaving the browser its newer cookie,
  if the session has moved past it and the links that led on are gone: for the app-API proxy and SSR, a
  response slower than the links' window (30 s from delivery, up to 10 min 30 s for one never delivered); for the
  auth proxy, which gives up on lukk after 15 s, only a journal that overflowed meanwhile. That the session
  has moved past it is known from its HEAD, its newest refresh token, which the BFF keeps 10 min past the
  latest rotation, hand-out or response — and for as long as any response that may seal a pair for the
  session is still out, however long that takes (an app-API long-poll has no deadline); only once neither
  the links nor the head are left is a pair sealed as it is. A logout, and the revoke of a session a
  sign-in replaced, present the session's current tokens from the journal rather than the cookie's spent
  ones, so lukk ends it through the bearer instead of reading a replay. A step-up
  confirmation answering on such a request is not recorded: the auth proxy answers `409` ("Your session was
  renewed meanwhile. Please confirm again.") and the user is asked to confirm again. So the journal can answer a replay well
  after lukk rotated — past lukk's own grace window, on a slow refresh or a slow response — and such a
  replay never reaches lukk: its reuse detection and `RefreshFamilyForked` do not see it. Both are deliberate
  deviations (the second from RFC 9700 §4.14.2's "replay means theft" signal), bounded to these windows,
  traded against the false logout of a slow refresh's stragglers. The journal is
  dropped when the session presents a token outside it, when lukk refuses one of its tokens outright, and
  when the session is logged out or replaced; a throttle or an outage keeps it. A response the browser has
  already gone from when it is about to leave (a navigation aborted the request, the tab closed) takes
  nothing, at every delivery point — the auth proxy's `/refresh`, its 401 retry and step-up capture, the
  app-API proxy and the end of an SSR render — so the link stays held. One limit is accepted: if the
  response is lost AFTER it left and the link's window closes first, the browser's replay of the consumed
  token revokes the session — the same exposure as any rotation whose response is lost. **The journal is per process**: behind a multi-instance BFF without sticky sessions,
  a next request that reaches another instance replays the old token, and only lukk's grace window
  (`LUKK_GRACE`, 30 s by default) keeps that from revoking the session. Use sticky sessions there, or
  raise the grace window if your lukk can be slow to rotate.
- **An unearnable step-up is remembered per app**, not per `useLukkConfirmation()` call: a modal and a
  page using separate instances now both see the refusal, and the action waiting in one is rejected.

### More of the smaller changes

**Low impact — informational.**

- **A request made for one account is not replayed as another.** In direct mode, when a `401` renewal comes
  back as a different account (another tab signed in; the refresh cookie is shared), lukk-core's client and
  `useLukkFetch` no longer retry the request: it rejects with a `401` whose `reason` is `SESSION_CHANGED`
  (`'session_changed'`, exported by lukk-core). The new session is kept and the user reloaded; repeating the
  action as that account is the caller's call. A `401` from another origin — where no credentials went —
  is no longer renewed for at all.
- **A step-up belongs to the session that earned it.** A sign-in (here or in another tab), or a renewal that
  turns out to be another account, now drops `confirmed` and the held confirmation token, so the
  `lukk-confirmed` middleware no longer lets the new account through on the old one's step-up.
- **`useLukkForm`**: a new submit aborts one still in flight, and a superseded one that settles anyway no
  longer touches `processing`, `errors` or the success state. `errors` accepts Laravel's dotted keys
  (`errors['authorization.role']`), and `nestedErrors` is typed along `data`
  (`nestedErrors.authorization?.role`, `nestedErrors.items?.[0]?.name`).
- **An expired or invalid two-factor challenge** (`422` on `challenge_token`) clears `pendingTwoFactor`, so
  the user signs in again instead of burning the throttle on it. A wrong code keeps it.
- **Types**: `isTwoFactorChallenge` and `isRegistrationPending` accept any value, so
  `isTwoFactorChallenge(await login(...))` type-checks on the composables' results. The module's nested
  options (`api`, `session`, `user`) are optional field by field, as their defaults fill them. In BFF mode
  `useNuxtApp().$lukk` is typed `LukkBffClient`: its sign-ins and renewals resolve the proxy's
  `{ ok, expires_in }`, and a step-up resolves without its token.
- **`confirmationHeader`** is validated as it ends up — one set through `runtimeConfig.public.lukk` too.
- **`experimental.restoreState`**: lukk's session state (`lukk:user`, `lukk:ready`, `lukk:confirmed`, …) is
  taken out of the snapshot Nuxt saves when it reloads the page itself (a chunk error, a new deploy), so it
  can no longer be restored over the session the new page resolved. `useLukkForm` drafts are kept.

- **`useLukkForm`**: a cancelled submit rejects with the `AbortError` itself (ofetch's `FetchError` wrapped
  it); `onFinish` runs even when `onError` throws.
- **`useLukkFetch` in direct mode attaches the held step-up token** (`confirmationHeader`) to requests on
  the API's own origin, as it does the bearer, so `withConfirmation()` can reach a `lukk.confirm`-gated
  route of your API. Never to another origin.
- **A relative path with an explicitly empty `baseURL`** (`api('/me', { baseURL: '' })`) goes to the page's
  origin; in direct mode with an absolute API base it now carries no credentials unless the page is on the
  API's origin.
- **App-API errors carry `retryAfter`** from a numeric `Retry-After`, as `lukk-core`'s do.
- **`withConfirmation()`** retries once, instead of asking again, when a confirmation landed while its
  request was out; a 2FA challenge left from an earlier attempt is dropped by any later sign-in (and when
  another tab changes the session).
- **The app-API proxy refuses lukk's routes behind a PHP front controller** (`/api/index.php/auth/login`)
  with `404` — wherever the script sits, so a Laravel app under a sub-path (`api.target` at
  `https://host/app`, lukk at `/app/auth`) is covered at `/app/index.php/auth/login` too. Every `.php` in
  the path is read as the end of a front controller's name, as Symfony strips it — with no `/` needed after
  it, so `/api/index.phpauth/login` is refused too (also after a decoding hop, and with the tab, LF and CR
  such a hop strips), in the path and in `baseURL` alike (Laravel without URL
  rewriting, `baseURL` at `https://host/index.php/auth`); the path is also judged as written, so such a
  segment never hides an encoded `/`, `?`, `#` or `..`. A script in a subdirectory is read the way Symfony
  strips it — with everything before it (`/public/index.php/auth/login`, `/x/public/index.php/auth/login`),
  and, where the path names a script without starting with its path, as Symfony's last resort cuts it: by
  the script path's LENGTH, whatever those characters are (`/xx/index.php/abc/auth/login` is `/auth/login`
  to an app whose script is `/public/index.php`). This side cannot know that length, so **a path that names
  a `.php` anywhere and holds lukk's last base segment (`auth`, followed by `/`, `\`, `?`, `#` or the end)
  anywhere is refused** — `/api/oauth/callback.php` included. So is **a path naming more than four `.php`**
  (in any decoding round), whatever it holds: each is a reading judged in full, so their number is bounded
  rather than the cost being quadratic in the path. Paths without `.php` are judged as before.
  A `baseURL` that names its script in a subdirectory (`https://host/public/index.php/auth`) is read as the
  app routes it, so `/api/auth/login` is refused there too. It cannot see lukk's extra guard mounts
  (`lukk.guards.*.path`, e.g. `admin/auth`) on the same host: keep them off `api.target`'s host, or out of
  its reach. Nor can it see the front controller's directory where no `.php` names it: shared hosting whose
  `.htaccess` rewrites into `public/index.php` routes `/public/auth/login` as `/auth/login`, and no path
  check without the deploy's `SCRIPT_NAME` contains that. The only robust layout is an `api.target` (host or
  prefix) that does not serve lukk's routes at all: lukk on its own host, or under a prefix the app API is
  not reachable through.
- **Both proxies answer `414`** for a path longer than **8 KiB** as the upstream URL serialises it (query
  aside; a `{` or `"` counts three, as `%7B`/`%22`) — nginx's and Apache's default request-line limit.
- **The app-API proxy no longer renews the session for a page render's own requests** — `useLukkFetch`,
  and Nuxt's own `useFetch('/api/…')`, `useRequestFetch()` and `event.$fetch` alike: the page request is
  marked (`x-lukk-ssr`, set by a BFF server plugin; removed before a request reaches your API). The BFF
  auth proxy (`/api/_lukk/*`) honours it too: a marked request's `401` goes back as it came, and a marked
  `/refresh` answers `401` without rotating (a logout still renews, to revoke). The session is renewed once,
  before the render — by SSR hydration, or with `ssrHydrate: false` by a renew-only step that loads no
  user (and marks the render `no-store`) — and its cookie leaves with the page. With `ssrHydrate: false` a
  page load after the access token aged out therefore rotates twice — the server's renewal, then the
  client's own restore — and both count against lukk's per-IP refresh throttle
  (`lukk.rate_limits.refresh`, 30 a minute by default). Requests a server ROUTE makes (`event.$fetch('/api/…')`
  from `server/api/*`) are not a render and are not marked: one that needs the session should read it
  with `getLukkAccessToken` rather than proxy through `/api`.
- **A rotation's straggler window starts when its cookie leaves**, not when it landed — see the refresh entry.
- **Packaging**: `refreshOnce` is no longer auto-imported into your server code; `h3` is a declared
  dependency; `LUKK_BFF_PREFIX` and `LUKK_SESSION_COOKIE` import as values again.
- **The app-API proxy** drops the upstream's `Access-Control-*` and hop-by-hop response headers, and removes
  the browser's `Origin` from the request it forwards.
- **`useLukkFetch().create({ headers })` during SSR** merges a call's own `headers` over the instance's, as
  ofetch does in the browser (by name, case-insensitively, the call winning). It used to drop the instance's
  headers on any call that passed its own, on the server only. A nested `.create({ headers })` still
  replaces the outer instance's headers — that is ofetch's behaviour too.

### Every composable now declares its return type

**High impact — if you run `vue-tsc` / `nuxi typecheck`.**

The published declarations typed most composable members `any`, so an assignment to internal
state, or a property that doesn't exist, type-checked. `useLukkAuth()` now returns `LukkAuth`,
and `useLukkAbilities`, `useLukkAccount`, `useLukkChangePassword`, `useLukkConfirmation`,
`useLukkEmailVerification`, `useLukkPasskeys`, `useLukkPasswordReset` and `useLukkTwoFactor`
each return their own declared type; `useLukkFetch()` is `$Fetch`, and `LukkForm<T>` marks its
derived members `readonly`.

Three things start failing, all of them code that was already wrong:

- **`user` is `Ref<LukkUser | null>`**, and `LukkUser` declares only what lukk itself knows
  about — so `user.value.name` fails, and so does `user.value?.name`. Augment it with your own
  user shape, once, anywhere in your app:

  ```ts
  declare module 'lukk-core' {
    interface LukkUser {
      name: string
      avatar_url: string | null
    }
  }
  ```

- **Assigning to derived state.** `loggedIn`, `useLukkConfirmation().required` and `.token`, and
  a form's `processing` / `data` are computed or internal; write through the composable's own
  methods instead.
- **Values that used to be `any`** now carry a real type at the call site, so a mismatch that
  was silently accepted surfaces where it is.

### `LukkAuth` is auto-imported as a global type

**Medium impact — if your app declares a type of the same name.**

`LukkAuth` (and the other composable return types) are registered as global types, so an app
type called `LukkAuth` now clashes. Rename yours, or import it explicitly under an alias where
you use it.

### `PasskeySummary.last_used_at` is a number, not a string

**Low impact — if you read that field.**

`GET /auth/passkeys` has always returned a unix timestamp here; the declaration said `string`.
Code that formatted it as a date string was already producing the wrong output at runtime, and
now fails to typecheck. `AccountExport` also gains an optional `lockouts` array, for lukk
releases that include the [account-lockout](https://stsepelin.github.io/lukk-docs/account-lockout)
counters in the export.

### `lukk-auth` can render a protected page for a visitor it couldn't identify

**Medium impact — behaviour change; no action if your API enforces access.**

`lukk-auth` used to redirect whenever `loggedIn` was `false`, which included a server render
that couldn't resolve the session — sending a signed-in visitor to `/login` before their client
had restored them. It now defers while `ready` is `false`, and doesn't redirect when
`restoreFailed` is `true` so the page can offer a retry. The consequence is that a protected
page can render for a visitor the server couldn't identify, before the client redirects them.
Route middleware isn't access control; your API is. Never put protected data in the page from
anything but an authenticated API response.

### Sign-in calls no longer refresh and retry on a `401`

**Low impact — informational.**

`login`, `register`, `twoFactorChallenge` and `loginWithPasskey` don't authenticate with the
current session, so a `401` from one is the server's answer (lukk returns it for a passkey whose
user no longer exists), not an expired access token. They now reject with it directly, in
lukk-core's client and in lukk-nuxt's BFF proxy. Refreshing on it rotated the refresh token of
the session being replaced and then re-sent the credentials, or an already-spent passkey
ceremony. `logout()` keeps its refresh-and-retry, and accepts `{ retry: false }` for a binding
that renews the token itself.
