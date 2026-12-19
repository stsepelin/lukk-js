import {
  addImportsDir,
  addPlugin,
  addRouteMiddleware,
  addServerHandler,
  addServerPlugin,
  addServerImportsDir,
  addTypeTemplate,
  createResolver,
  defineNuxtModule,
} from '@nuxt/kit'
import { defu } from 'defu'
import type { LukkMode } from 'lukk-core'
import { LUKK_BFF_PREFIX, assertSafeEndpoints, isResolvableBase, isRootRelative, isUsableConfirmationHeader, isUsableSessionMaxAge, logoutCookieName, redactCredentials, sessionMaxAgeError, signedOutCookieName } from './runtime/shared'

export { LUKK_BFF_PREFIX, LUKK_SESSION_COOKIE } from './runtime/shared'

/**
 * The origin of an absolute URL (drops any path, e.g. lukk's `/auth` prefix). A validated
 * root-relative base (direct mode) has no origin to take — the app's own is `''` for a
 * same-origin fetch, and returning the path verbatim would aim the app API at lukk's prefix.
 */
function originOf(url: string): string {
  try { return new URL(url).origin }
  catch { return '' }
}

/** Whether a URL points at this machine — a dev value that shouldn't reach a production build. */
function isLoopback(url: string): boolean {
  try {
    // `URL.hostname` keeps IPv6 brackets and lowercases, so `[::1]` is the form that ever matches.
    const { hostname } = new URL(url)
    return hostname === 'localhost' || hostname.endsWith('.localhost')
      || /^127\./.test(hostname) || hostname === '[::1]' || hostname === '0.0.0.0'
  }
  // Stryker disable next-line BlockStatement: equivalent — an emptied catch returns undefined, and the one caller tests truthiness.
  catch {
    return false
  }
}

/** A base whose query/fragment would swallow the request path (`/auth?x=1` + `/login`). */
function carriesQueryOrFragment(url: string): boolean {
  try {
    const { search, hash } = new URL(url)
    return !!search || !!hash
  }
  // Stryker disable next-line BlockStatement: equivalent — an emptied catch returns undefined, and the one caller tests truthiness.
  catch {
    return false
  }
}

/**
 * Fail the BUILD on a base URL that could never work, instead of letting it surface as an opaque
 * request-time `400` (which reads as a routing bug, not a config one). The classic fault is an
 * unset build-time env var interpolating into a template string as `"undefined/auth"` — a
 * non-empty string, so a falsiness check misses it, and it's baked into the bundle, so it's
 * knowable here. See `isResolvableBase` for why a bare `new URL()` isn't enough.
 *
 * `relativeOk` covers the browser-resolved bases (`direct` mode), where a root-relative `/auth`
 * is a legitimate same-origin setup. A server-fetched base has no valid relative form.
 */
function baseError(value: string, label: string, relativeOk: boolean): string | null {
  if (!isResolvableBase(value) && !(relativeOk && isRootRelative(value))) {
    return `[lukk-nuxt] ${label} "${redactCredentials(value)}" is not a valid absolute URL. It must start with http:// or https://`
      + `${relativeOk ? ', or be a root-relative path like "/auth"' : ''}. `
      + 'A common cause is an unset build-time env var interpolating as "undefined" '
      + '(e.g. `${process.env.API_URL}/auth`). If you build once and supply the URL per environment, '
      + 'leave it empty and set NUXT_LUKK_BASE_URL at runtime instead.'
  }
  // The request path is appended to the base, so a query/fragment absorbs it: `/auth?t=1` + `/login`
  // resolves to `/auth?t=1/login`, meaning every route silently hits the same upstream endpoint —
  // including `/logout`, which would clear the local session while the token family stays live.
  // Unlike a loopback base, this has no legitimate use, so it's an error rather than a warning.
  if (carriesQueryOrFragment(value)) {
    return `[lukk-nuxt] ${label} "${redactCredentials(value)}" carries a query or fragment. `
      + 'The request path is appended after it, so every call would resolve to the wrong URL. '
      + 'Use only the scheme, host and path.'
  }
  return null
}

export interface ModuleOptions {
  /** lukk base URL incl. the route prefix, e.g. `https://api.example.com/auth`. */
  baseURL: string
  /**
   * Transport. `bff` proxies through Nitro (tokens stay server-side; needs a
   * runtime server). `direct` calls lukk from the client (works for SSG/SPA).
   * @default 'bff'
   */
  mode: LukkMode
  /**
   * BFF only: hydrate `useLukkAuth().user` on the server so authenticated pages render
   * logged-in on the first paint (no logged-out→logged-in flash, no `<ClientOnly>`). The
   * server reads the sealed session and seeds the user resource into the SSR payload — the
   * token itself never leaves the server, and the render is marked `no-store`. Set `false`
   * to have the client resolve the user instead: the server still renews an aged-out session
   * before the render — so the render's own app-API calls carry a live token — without loading
   * the user, and still marks a render carrying a session `no-store`. No effect in `direct`
   * mode (no server session).
   * @default true
   */
  ssrHydrate: boolean
  /** Header carrying the step-up token. @default 'X-Lukk-Confirmation' */
  confirmationHeader: string
  /**
   * Reserved. BFF tokens are kept in the sealed session cookie, the only store there is; any value but
   * `'cookie'` fails the build rather than be silently ignored. (A server-side token store is not
   * implemented — for the record of ended sessions shared across instances, see `session.sharedStore`.)
   * @default 'cookie'
   */
  storage: string
  /**
   * Your app's authenticated user endpoint (lukk issues the token; your app owns
   * the user resource), fetched to populate `useLukkAuth().user`.
   *  - direct: an absolute URL or path; the access token is attached as a Bearer.
   *  - bff: MUST be a **same-origin path authenticated server-side** — the app-API
   *    proxy (`api` below), or your own route using `getLukkAccessToken(event)`.
   *    The browser holds no token to attach.
   *
   * `key` (default `'data'`) unwraps a wrapper around the user — lukk auto-unwraps a clean
   * Laravel API-Resource `{ "data": {...} }` (never a paginated/error envelope). Set a different
   * key for another wrapper, or `false` to disable unwrapping and store the response as-is.
   */
  user: { endpoint?: string, key?: string | false }
  /**
   * BFF only: the secret that seals the server-side token session (≥ 32 chars).
   * Prefer setting it via the `NUXT_LUKK_SESSION_PASSWORD` env var.
   *
   * `cookieSecure` controls the session cookie's Secure attribute (and, by extension,
   * the `__Host-` name prefix, which requires Secure). It defaults to: Secure in a
   * production build, Secure under `nuxi dev --https`, and NOT Secure for `nuxi dev`
   * over plain http (a browser drops a Secure cookie even on localhost, so the session
   * wouldn't persist). Set it explicitly only for an unusual setup (e.g. dev behind
   * your own TLS proxy). Never ship `false` to production.
   *
   * `name` namespaces the session cookie so multiple lukk apps can share a host without
   * clobbering each other's session — cookies are scoped by host, not port, so dev on
   * `localhost:3000` + `:3001` (or two apps under one domain via path routing) collide on
   * the same cookie. Set a distinct slug per app (`[A-Za-z0-9._-]`):
   * `name: 'admin'` → `__Host-lukk-admin-session` (Secure) / `lukk-admin-session` (dev http).
   * Unset keeps the default `__Host-lukk-session` / `lukk-session`.
   *
   * This is de-confliction for co-hosted apps, NOT a trust boundary: apps sharing an origin
   * (same host + path routing, or `localhost` across ports) share one cookie jar. Put distinct-
   * trust apps on separate subdomains — where `__Host-` + the host-level Origin check give real
   * isolation — and give each app a distinct strong `session.password`; the seal password, not the
   * name, is the isolation boundary.
   *
   * `sharedStore` names a Nitro storage mount (`nitro.storage`) that every server instance reads, for
   * the record of sessions a sign-in replaced or a logout ended. Without it the record is per process,
   * so behind a load balancer without sticky sessions — or on serverless and edge runtimes — a late
   * refresh served by another instance can still write a replaced session back. Use a strongly
   * consistent driver that expires keys (Redis, Upstash / Vercel KV) — not an eventually consistent one.
   *
   * `maxAge` (seconds, default 2592000 = 30 days, lukk's default `refresh_ttl`) is the lifetime of each
   * seal written: a sealed cookie copied out of a browser stops unsealing that long after it was written.
   * Every refresh re-seals, so an active session is bounded by lukk's refresh family instead. Keep it at
   * least as long as lukk's `refresh_ttl`, or idle sessions end before their refresh token does. It must be a
   * positive whole number of seconds; anything else fails the build (`0` would mean a seal that never expires).
   */
  session: { password?: string, cookieSecure?: boolean, name?: string, sharedStore?: string, maxAge?: number }
  /**
   * BFF only, optional: proxy your own app API so it's authenticated out of the
   * box. Requests to `${path}/**` are forwarded to the FIXED `target` (your
   * Laravel API) with the access token injected server-side — the browser never
   * holds a token. `target` is never derived from the request (SSRF-safe).
   * @example { path: '/api', target: 'https://api.example.com' }
   *
   * Requests that would reach lukk's own routes (token pairs, step-up tokens) are refused with a `404`,
   * judged on the URL — including through a `.php` front controller written in it. The proxy cannot see
   * how the backend maps URLs to its script (`SCRIPT_NAME`): where the front controller's directory is
   * not part of the public URLs — shared hosting rewriting into `public/index.php`, so `/public/auth/login`
   * routes as `/auth/login`, or Symfony trimming any URI that contains `index.php` — a path check cannot
   * contain it. The robust layout is a `target` (host or prefix) that does not serve lukk's routes at all:
   * lukk on its own host or under a prefix the app API is not reachable through.
   *
   * `forceJson` (default `true`) sets `Accept: application/json` on forwarded
   * requests, so a JSON API renders clean `401`/`422` JSON for unauthenticated /
   * validation errors instead of Laravel's default guest-redirect (which 500s
   * behind a proxy). Set `false` to forward the browser's `Accept` instead — only
   * if a route under `path` legitimately serves a non-JSON response.
   *
   * `forwardSetCookie` (default `[]`) is an allow-list of **cookie names** the proxy
   * will pass through from your app API to the browser. By default the proxy owns
   * cookies and strips every upstream `Set-Cookie`; list a name here to let a hybrid
   * app's own cookie (a locale, a feature flag) reach the browser. The sealed session
   * cookie is never forwardable regardless of this list.
   */
  api: { path?: string, target?: string, forceJson?: boolean, forwardSetCookie?: string[] }
  /**
   * BFF only, opt-in: the request header your TRUSTED edge sets with the real client IP
   * (`'cf-connecting-ip'`, `'x-real-ip'`, …). Both proxies then forward that address upstream as
   * `X-Forwarded-For`, so your API can identify the visitor.
   *
   * Unset (the default) every browser-settable forwarding header is blanked and the socket address
   * is forwarded instead — safe, but behind ANY reverse proxy that address is the proxy, so an
   * upstream keying rate limits on it throttles all visitors as one identity (`throttle:5,1`
   * becomes 5/min globally). Enable this only when a hop you control sets the header.
   *
   * It must be a header your edge **sets**, overwriting whatever the client sent. One the edge
   * merely appends to (the usual `x-forwarded-for` chain) leaves the leftmost entry
   * client-controlled and is spoofable. The upstream must also trust this hop (Laravel's
   * `TrustProxies`) for `$request->ip()` to read it.
   * @default '' (off)
   */
  clientIpHeader: string
  /**
   * BFF only: the largest request body, in bytes, the auth proxy (`/api/_lukk/**`) reads. Larger
   * answers `413`, and a chunked body — which declares no length to check — answers `411`. Its routes
   * are reachable unauthenticated and the body is buffered, so this bounds what one request can make
   * the server hold. The app-API proxy streams and is unaffected.
   * @default 1048576 (1 MiB)
   */
  bodyLimit?: number
}

/**
 * The options as `setup` receives them: the defaults below merged in, deeply. Nuxt types what an app writes
 * as a SHALLOW `Partial<ModuleOptions>`, so the nested fields the defaults fill are optional in
 * `ModuleOptions` — required, a documented `api: { path, target }` failed the app's typecheck — and
 * required again here, where the merge guarantees them.
 */
type ResolvedModuleOptions = ModuleOptions & {
  user: { endpoint: string }
  session: { password: string }
  api: Required<ModuleOptions['api']>
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: 'lukk-nuxt',
    configKey: 'lukk',
    compatibility: { nuxt: '>=3.13.0' },
  },
  defaults: {
    baseURL: '',
    mode: 'bff',
    ssrHydrate: true,
    confirmationHeader: 'X-Lukk-Confirmation',
    storage: 'cookie',
    user: { endpoint: '' },
    session: { password: '' },
    api: { path: '', target: '', forceJson: true, forwardSetCookie: [] },
    clientIpHeader: '',
  },
  setup(input, nuxt) {
    // The defaults are merged in (defu, deeply) before `setup` runs.
    const options = input as ResolvedModuleOptions
    const resolver = createResolver(import.meta.url)
    // Normalize the app-proxy mount once (a trailing slash would make `/api//**`).
    const apiPath = options.api.path.replace(/\/$/, '')

    // Half-configured app-API proxy: one of path/target set without the other. The
    // proxy is only registered when BOTH are present, so this would silently do nothing.
    if (options.mode === 'bff' && !!apiPath !== !!options.api.target) {
      console.warn('[lukk-nuxt] The app-API proxy needs BOTH `api.path` and `api.target` — it was not registered.')
    }

    // The one real footgun in this option: an append-style header keeps the client's own entry
    // leftmost, so trusting it hands `$request->ip()` straight back to the browser — the exact
    // spoofing the default blanking exists to prevent.
    if (options.mode === 'bff' && ['x-forwarded-for', 'forwarded'].includes(options.clientIpHeader.toLowerCase())) {
      console.warn(`[lukk-nuxt] clientIpHeader "${options.clientIpHeader}" is append-style: its leftmost entry is client-controlled, so a visitor can spoof their address. Use one your own edge SETS — cf-connecting-ip behind Cloudflare, or x-real-ip if your nginx sets it.`)
    }

    // Dead config in direct mode: there is no proxy hop, so the browser reaches the API itself and
    // its own address is the one the API sees.
    if (options.mode === 'direct' && options.clientIpHeader) {
      console.warn('[lukk-nuxt] `clientIpHeader` only applies in bff mode — in direct mode the browser calls the API itself, so it has no effect.')
    }

    // A `session.name` with cookie-name separators (`;`, `=`, whitespace, …) would break the cookie.
    if (options.mode === 'bff' && options.session.name && !/^[a-z0-9._-]+$/i.test(options.session.name)) {
      console.warn(`[lukk-nuxt] session.name "${options.session.name}" should be a simple slug ([A-Za-z0-9._-]); other characters can break the session cookie.`)
    }

    // Client-visible config. In BFF mode the browser talks only to our own Nitro
    // proxy, so the lukk URL is NOT exposed to the client.
    nuxt.options.runtimeConfig.public.lukk = defu(nuxt.options.runtimeConfig.public.lukk,
      {
        mode: options.mode,
        confirmationHeader: options.confirmationHeader,
        baseURL: options.mode === 'direct' ? options.baseURL : '',
        userEndpoint: options.user.endpoint,
        // Normalize to a string for runtimeConfig: '' disables unwrapping, else the wrapper key (default 'data').
        userKey: options.user.key === false ? '' : (options.user.key ?? 'data'),
        // App-API base for `useLukkFetch`: the same-origin proxy mount (BFF) or, in
        // direct mode, the configured `api.target` else the lukk **origin** (the
        // `/auth` prefix is dropped — pass full app paths to `useLukkFetch`).
        apiBaseURL: options.mode === 'bff' ? apiPath : (options.api.target || originOf(options.baseURL)),
      },
    )

    // Secure session cookie in production; also under `nuxi dev --https` (detected via
    // the dev-server https config); relaxed only for `nuxi dev` over plain http, where a
    // browser would drop a Secure cookie. Decided once here — the runtime never sniffs
    // the request scheme (no x-forwarded-proto spoofing surface).
    const cookieSecure = options.session.cookieSecure
      ?? (!nuxt.options.dev || Boolean(nuxt.options.devServer?.https))

    if (options.session.cookieSecure === false && !nuxt.options.dev) {
      console.warn('[lukk-nuxt] session.cookieSecure is false in a production build — the session and logout cookies lose the `__Host-` prefix and the Secure attribute, so any host on this domain can plant or read them.')
    }

    // The logout note the browser writes and the server reads (BFF). Named from the same `cookieSecure` and
    // namespace as the session cookie. These are the build's names; `finish-logout` restates them per
    // request from the RUNTIME `cookieSecure`, so a runtime override cannot leave the two sides apart.
    const publicCookies = nuxt.options.runtimeConfig.public.lukk as { logoutCookie?: string, signedOutCookie?: string }
    // What scopes this app's browser-side session bookkeeping: the cross-tab lock, the broadcast channel and
    // the direct-mode notes. The router base alone was not enough — two apps path-routed on one origin with
    // distinct `session.name`s (as co-hosting requires) but the same base shared all three.
    ;(nuxt.options.runtimeConfig.public.lukk as { scope?: string }).scope ??= options.session.name ?? ''
    publicCookies.logoutCookie ??= options.mode === 'bff' ? logoutCookieName(cookieSecure, options.session.name) : ''
    publicCookies.signedOutCookie ??= options.mode === 'bff' ? signedOutCookieName(cookieSecure, options.session.name) : ''

    // Server-only config (the real lukk URL and the sealed-session settings for the BFF proxy,
    // plus the optional app-API proxy target — fixed here, never request-derived).

    nuxt.options.runtimeConfig.lukk = defu(nuxt.options.runtimeConfig.lukk,
      {
        baseURL: options.baseURL,
        sessionPassword: options.session.password,
        cookieSecure,
        // Per-app namespace (data only). The full cookie NAME is derived at each runtime site from
        // this + the runtime `cookieSecure`, so the `__Host-` prefix and the Secure attribute always
        // come from ONE source and can't diverge under an independent runtime-config override.
        cookieNamespace: options.session.name,
        sharedStore: options.session.sharedStore ?? '',
        sessionMaxAge: options.session.maxAge ?? 2592000,
        apiPath,
        apiTarget: options.api.target,
        apiForceJson: options.api.forceJson,
        apiForwardSetCookie: options.api.forwardSetCookie,
        // Canonicalised for readability in the resolved config; h3 lower-cases the lookup itself,
        // so matching does not depend on this.
        clientIpHeader: options.clientIpHeader.toLowerCase(),
        bodyLimit: options.bodyLimit ?? 1024 * 1024,
      },
    )

    // Validate the EFFECTIVE config, after the merges above — a consumer can set `runtimeConfig`
    // directly and defu gives that precedence, so checking only the module option would bless a
    // value the app never uses. (A runtime `NUXT_*` env override still lands after the build;
    // the proxies report that one honestly at request time.)
    const serverLukk = nuxt.options.runtimeConfig.lukk as { baseURL: string, apiTarget: string, sessionMaxAge: unknown, sessionPassword?: string }
    const publicLukk = nuxt.options.runtimeConfig.public.lukk as { baseURL: string, apiBaseURL: string, userEndpoint: string }
    // Direct mode's base is browser-resolved (the public copy); BFF's is server-fetched.
    const isDirect = options.mode === 'direct'
    const effectiveBase = isDirect ? publicLukk.baseURL : serverLukk.baseURL

    // `nuxt prepare` runs every module setup just to generate types — the Nuxt starters wire it into
    // `postinstall`, and it legitimately runs before a deploy's secrets exist. Throwing there would
    // make `pnpm install` fail on a fresh clone, so only a real build is fatal.
    const fail = (message: string): void => {
      if (nuxt.options._prepare) return console.error(message)
      throw new Error(message)
    }

    // Plain http to a host that is not this machine, in a production build: passwords, refresh tokens and
    // the bearer cross the network in cleartext — and in direct mode lukk's `__Host-` refresh cookie
    // cannot be set at all. A warning, not an error: an internal mesh that encrypts below HTTP is real.
    const warnIfCleartext = (url: string, option: string): void => {
      if (nuxt.options.dev || nuxt.options._prepare || !/^http:\/\//i.test(url) || isLoopback(url)) return
      console.warn(`[lukk-nuxt] ${option} is plain http (${originOf(url)}) in a production build — credentials and tokens travel unencrypted. Use https, or ignore this if the network between the two encrypts the traffic itself.`)
    }

    // Every check below, and every handler registered above, is gated on one of the two modes. Any other
    // value — `'BFF'`, a typo — matched neither: no proxy, no secret check, no error, and an app whose
    // sign-in simply did not work.
    if (options.mode !== 'bff' && options.mode !== 'direct') {
      fail(`[lukk-nuxt] \`mode\` must be 'bff' or 'direct' (got ${JSON.stringify(options.mode)}).`)
    }

    // An empty or non-token value becomes a computed header key that `Headers.set` rejects, 502ing
    // every proxied request; a name the proxies set themselves silently breaks step-up (or, in the
    // auth proxy, clobbers Accept/Content-Type). Both fail loudly here rather than at request time.
    // The EFFECTIVE value, as everything below: a consumer's own `runtimeConfig.public.lukk` wins the merge.
    const confirmationHeader = (nuxt.options.runtimeConfig.public.lukk as { confirmationHeader: string }).confirmationHeader
    if (!isUsableConfirmationHeader(confirmationHeader)) {
      fail(`[lukk-nuxt] confirmationHeader "${confirmationHeader}" must be a valid HTTP header name that neither the proxies nor the transport already own (not Authorization, Accept, Content-Type, Cookie, a forwarding header, a hop-by-hop or browser-forbidden header like Connection or Origin, or a Proxy-/Sec- name). Use a token such as X-Lukk-Confirmation.`)
    }

    // Read by nothing: refuse a value that would have meant something, rather than drop it silently.
    if (options.storage !== 'cookie') {
      fail(`[lukk-nuxt] \`storage\` is reserved: the only token store is the sealed session cookie, 'cookie' (got ${JSON.stringify(options.storage)}). For the record of ended sessions shared across instances, use \`session.sharedStore\`.`)
    }

    // BFF mode seals tokens with this secret; fail loudly at build, not per-request.
    if (options.mode === 'bff') {
      // The EFFECTIVE secret, like every other check here. The environment first, as at runtime, where
      // `NUXT_LUKK_SESSION_PASSWORD` overrides the config value; then the merged config, where a
      // consumer's own `runtimeConfig.lukk.sessionPassword` wins — a short one set there was never judged.
      const password = process.env.NUXT_LUKK_SESSION_PASSWORD || serverLukk.sessionPassword || ''

      if (!password) {
        console.warn('[lukk-nuxt] BFF mode needs a session secret (≥ 32 chars) — set `session.password` or NUXT_LUKK_SESSION_PASSWORD.')
      }
      // A SHORT password was documented as a requirement and enforced nowhere. iron rejects it at
      // write time, so the old failure mode was safe but awful: every login and refresh 500s, and
      // you find out in production rather than at build.
      // Nothing DERIVED from the secret goes into the message — not even its length. `fail` logs
      // under `nuxt prepare`, and build logs are routinely public (CI, error overlays); leaking the
      // length of a secret narrows a search space for free. CodeQL flags the taint flow too.
      else if (password.length < 32) {
        fail('[lukk-nuxt] the session secret is too short — it must be at least 32 characters. '
          + 'It is the confidentiality boundary for the sealed session cookie, the BFF equivalent of Laravel\'s APP_KEY.')
      }
    }

    // The EFFECTIVE lifetime, after the merge: a consumer's own `runtimeConfig.lukk.sessionMaxAge` wins over
    // the option. A `0` here sealed every session with no expiry at all (see `isUsableSessionMaxAge`).
    if (!isUsableSessionMaxAge(serverLukk.sessionMaxAge)) {
      fail(sessionMaxAgeError(serverLukk.sessionMaxAge))
    }

    validateEndpoints()

    function validateEndpoints(): void {
      try { assertSafeEndpoints(serverLukk, publicLukk) }
      catch (error) {
        // Preparation must still register types. Skip further URL diagnostics so they
        // cannot echo credentials from a malformed deployment setting.
        return fail((error as Error).message)
      }

      if (!effectiveBase) {
        console.warn('[lukk-nuxt] `baseURL` is not set — point it at your lukk auth URL.')
      }
      else {
        const error = baseError(effectiveBase, '`baseURL`', isDirect)
        if (error) fail(error)
        // Legitimate for local prod-mode testing, but also the shape of a dev `.env` reaching a real
        // deploy — where SSR then calls the server's own loopback. Only the operator can tell those
        // apart, so warn rather than throw.
        if (!nuxt.options.dev && !nuxt.options._prepare && isLoopback(effectiveBase)) {
          console.warn(`[lukk-nuxt] \`baseURL\` points at ${originOf(effectiveBase)} in a production build — a dev value may have leaked into this deploy.`)
        }
        warnIfCleartext(effectiveBase, '`baseURL`')
      }

      // BFF fetches `api.target` server-side through the same `resolveTarget` path as `baseURL`, so
      // it fails identically. In direct mode it's the browser's app-API base instead, where a
      // same-origin `/api` is legitimate — but `"undefined/api"` is just as broken.
      const effectiveTarget = isDirect ? options.api.target : serverLukk.apiTarget
      if (effectiveTarget && (isDirect || apiPath)) {
        const error = baseError(effectiveTarget, '`api.target`', isDirect)
        if (error) fail(error)
        warnIfCleartext(effectiveTarget, '`api.target`')
      }

      // `apiBaseURL` is what `useLukkFetch` scopes the bearer against (`isSameOrigin`), and it's
      // written through defu — so a consumer setting it directly would otherwise bypass every check
      // above and could aim credentialed requests (cookies + bearer) at another origin.
      if (publicLukk.apiBaseURL) {
        const error = baseError(publicLukk.apiBaseURL, '`api.target` (apiBaseURL)', true)
        if (error) fail(error)
      }

      // `user.endpoint` had no validation at all — not even the `"undefined/me"` unset-env-var check
      // that motivated `baseError`. It is fetched with an EMPTY base, which is the one configuration
      // where a protocol-relative value escapes, and it runs on every authenticated SSR render with
      // the sealed session cookie attached.
      if (publicLukk.userEndpoint) {
        const error = baseError(publicLukk.userEndpoint, '`user.endpoint`', true)
        if (error) fail(error)
        if (!isDirect && isResolvableBase(publicLukk.userEndpoint)) {
          fail(`[lukk-nuxt] \`user.endpoint\` "${redactCredentials(publicLukk.userEndpoint)}" must be a same-origin path in bff mode — `
            + 'it is fetched server-side with the sealed session cookie attached.')
        }
      }

      // BFF deliberately keeps the lukk URL server-side; an override would ship it in the SSR payload.
      if (!isDirect && publicLukk.baseURL) {
        console.warn('[lukk-nuxt] `runtimeConfig.public.lukk.baseURL` is set in bff mode — the lukk URL is meant to stay server-side and will be exposed to the browser.')
      }
    }

    // Auto-imported composables: useLukkAuth, useLukkTwoFactor, useLukkPasskeys, ...
    addImportsDir(resolver.resolve('./runtime/composables'))
    // The client plugin's provides, typed: the module build can't resolve `#imports`, so the plugin's own
    // declarations are `any` and consumers saw `useNuxtApp().$lukk` as `unknown`.
    addTypeTemplate({
      filename: 'types/lukk-nuxt.d.ts',
      getContents: () => [
        `import type { LukkClient, RefreshOutcome } from 'lukk-core'`,
        // By mode: in bff mode the sign-ins and renewals resolve the proxy's acknowledgement, never a pair.
        ...(options.mode === 'bff'
          ? [`import type { LukkBffClient } from '${resolver.resolve('./runtime/shared')}'`, `/** The client as this app's transport answers: bff mode's sign-ins and renewals carry no token. */`, `type LukkTransportClient = LukkBffClient`]
          : [`type LukkTransportClient = LukkClient`]),
        `declare module '#app' {`,
        `  interface NuxtApp {`,
        `    /** The lukk-core client, wired for the configured transport. */`,
        `    $lukk: LukkTransportClient`,
        `    /**`,
        `     * The shared single-flight refresh: the new pair in direct mode; \`REFRESHED_WITHOUT_TOKEN\` in bff`,
        `     * mode, where the proxy re-sealed the session and the browser holds no token; \`null\` when the`,
        `     * session can't be refreshed.`,
        `     */`,
        `    $lukkRefresh: () => Promise<RefreshOutcome>`,
        `    /** The same refresh, reporting why it failed: \`unavailable\` for "couldn't tell", not "signed out". */`,
        `    $lukkRestore: () => Promise<{ pair: RefreshOutcome, unavailable: boolean, superseded?: boolean }>`,
        `  }`,
        `}`,
        `// Templates read globals from here, not from NuxtApp, so \`$lukk\` in a <template> was untyped.`,
        `declare module 'vue' {`,
        `  interface ComponentCustomProperties {`,
        `    $lukk: LukkTransportClient`,
        `    $lukkRefresh: () => Promise<RefreshOutcome>`,
        `    $lukkRestore: () => Promise<{ pair: RefreshOutcome, unavailable: boolean, superseded?: boolean }>`,
        `  }`,
        `}`,
        `export {}`,
        ``,
      ].join('\n'),
    })

    // Server-side helpers for your own routes: getLukkAccessToken(event), useLukkSession(event).
    addServerImportsDir(resolver.resolve('./runtime/server/utils'))

    // Route guards: `lukk-auth` (require login), `lukk-guest` (bounce authed users),
    // `lukk-verified` (require a verified email), `lukk-confirmed` (require step-up confirmation).
    addRouteMiddleware({ name: 'lukk-auth', path: resolver.resolve('./runtime/middleware/auth') })
    addRouteMiddleware({ name: 'lukk-guest', path: resolver.resolve('./runtime/middleware/guest') })
    addRouteMiddleware({ name: 'lukk-verified', path: resolver.resolve('./runtime/middleware/verified') })
    addRouteMiddleware({ name: 'lukk-confirmed', path: resolver.resolve('./runtime/middleware/confirmed') })

    // Check runtime environment overrides before Nitro serves a single page in either mode.
    addServerPlugin(resolver.resolve('./runtime/server/plugins/endpoint-config'))

    // One client plugin for both modes — only the baseURL/transport differs.
    addPlugin(resolver.resolve('./runtime/plugins/client'))
    // Browser-only: silently restore an existing session on load.
    addPlugin({ src: resolver.resolve('./runtime/plugins/session.client'), mode: 'client' })
    // BFF SSR hydration: seed the user on the server so authed pages render logged-in on the
    // first paint. Default on; opt out with `ssrHydrate: false`. No-op in direct mode.
    // Marks a render's own requests, so the app-API proxy never renews the session for one — BFF, whatever
    // `ssrHydrate` says (see `render-marker.server.ts`).
    if (options.mode === 'bff') addPlugin({ src: resolver.resolve('./runtime/plugins/render-marker.server'), mode: 'server' })
    if (options.mode === 'bff') {
      // Hydration renews the session before the render; without it, the renewal alone does — a render's own
      // app-API calls never renew it (see `session-renew.server.ts`).
      if (options.ssrHydrate !== false) addPlugin({ src: resolver.resolve('./runtime/plugins/session.server'), mode: 'server' })
      else addPlugin({ src: resolver.resolve('./runtime/plugins/session-renew.server'), mode: 'server' })
      // Takes a render that must refresh the session off streaming (Nuxt 4 `experimental.ssrStreaming`), so its
      // re-sealed cookie can still be set — see `streaming-render.ts`.
      addServerPlugin(resolver.resolve('./runtime/server/plugins/streaming-render'))
    }

    // BFF mode: the same-origin Nitro proxy that holds tokens server-side.
    if (options.mode === 'bff') {
      addServerHandler({ route: `${LUKK_BFF_PREFIX}/**`, handler: resolver.resolve('./runtime/server/bff') })
      // Finishes a logout the browser noted before the request, ahead of any render (see `finish-logout`).
      addServerHandler({ middleware: true, handler: resolver.resolve('./runtime/server/finish-logout') })
      addServerPlugin(resolver.resolve('./runtime/server/plugins/finish-logout-render'))
      // Wires `session.sharedStore`, when set, into the replaced-session record.
      addServerPlugin(resolver.resolve('./runtime/server/plugins/shared-ended-sessions'))

      // Optional: proxy the app's own API so it's authenticated out of the box.
      if (apiPath && options.api.target) {
        addServerHandler({ route: `${apiPath}/**`, handler: resolver.resolve('./runtime/server/api-proxy') })
      }
    }
  },
})
