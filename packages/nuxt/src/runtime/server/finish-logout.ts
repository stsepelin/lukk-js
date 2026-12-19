import type { H3Event } from 'h3'
import { appendResponseHeader, defineEventHandler, deleteCookie, getCookie, getRequestHeader, getResponseHeader, setCookie, setResponseHeader } from 'h3'
import { useRuntimeConfig } from '#imports'
import { LUKK_BFF_PREFIX, isSessionPart, logoutCookieName, sessionCookieName, signedOutCookieName, underAppBase } from '../shared'
import { sessionEnded, sessionKey, sessionReplaced } from './ended-sessions'
import { varyWithCookie } from './proxy-utils'
import type { EndedHere } from './logout-note'
import { readSealedSessionWithId } from './sealed-session'

/**
 * Finish a logout the browser noted before this request — see `logoutCookieName`.
 *
 * A page that navigates away right after `logout()` sends its request on `pagehide`, which a browser
 * fires only once the NEXT page's response is in: that page's request still carried the session, and
 * the page rendered signed in. The note rides that request, so the session is ended here, before
 * anything renders — through the proxy's own `/logout`, with everything it does (the refresh token, a
 * renewal on an older lukk, the ended-session record, clearing the cookie).
 *
 * The note says nothing about WHICH session: it doesn't need to. Every response that seals a new session
 * clears it, so a note that is still here was written after the session this request carries.
 *
 * Whatever happens here, a request carrying the note is served signed out (see `logout-note`). If lukk
 * can't be reached, the note stays and the browser finishes the logout itself, as it would without this.
 *
 * Deliberately NOT under `server/utils`, so it is not auto-imported into the app.
 */

/** How long a page load waits on lukk before rendering signed out and leaving the logout to the browser. */
export const FINISH_LOGOUT_TIMEOUT_MS = 5_000

/** After a logout that didn't go through, how long requests carrying the same session leave lukk alone. */
export const RETRY_AFTER_FAILURE_MS = 10_000

// One logout per session at a time: every request a page makes before its response lands carries the note.
const inFlight = new Map<string, Promise<Response | undefined>>()
// And not one per request while it keeps failing: a page load is many requests, and each waited the timeout.
const failedUntil = new Map<string, number>()

export default defineEventHandler(async (event) => {
  const config = useRuntimeConfig(event)
  const { cookieSecure, cookieNamespace, sessionPassword } = config.lukk as { cookieSecure?: boolean, cookieNamespace?: string, sessionPassword?: string }
  const secure = cookieSecure !== false
  const note = logoutCookieName(secure, cookieNamespace)
  // Tell the browser the names THIS server reads. The module bakes them into public config at build, from
  // the build's `cookieSecure`; the server derives them from the runtime one. Overridden at runtime, the two
  // disagreed and the browser wrote a note nothing ever read. This is the per-request config copy Nuxt
  // renders into the page's payload, and this middleware runs before any render, so the page always
  // carries the names its own server will look for.
  Object.assign(config.public.lukk as object, { logoutCookie: note, signedOutCookie: signedOutCookieName(secure, cookieNamespace) })
  if (!getCookie(event, note)) return
  // The proxy's own calls: the browser finishing the logout, or signing in — which replaces the session
  // and clears the note itself.
  const path = event.path.split('?')[0]
  if (path === LUKK_BFF_PREFIX || path.startsWith(`${LUKK_BFF_PREFIX}/`)) return

  // Per-user whatever the outcome: it clears this visitor's cookies, or renders them signed out. Before the
  // early returns below, which also answer with a `Set-Cookie` a shared cache must not store — and marked
  // so `plugins/finish-logout-render` can restate it after a cached route rule overwrites it, on those
  // paths too.
  ;(event.context as { lukkPerVisitor?: boolean }).lukkPerVisitor = true
  setResponseHeader(event, 'cache-control', 'no-store')
  setResponseHeader(event, 'vary', varyWithCookie(getResponseHeader(event, 'vary')))

  const session = sessionCookieName(secure, cookieNamespace)
  const sealed = getCookie(event, session)
  // A cookie that does not UNSEAL is not a session: an unauthenticated caller could otherwise hand us any
  // string and buy a page load held for the timeout plus an upstream request, once per value they invent.
  // Its `sid` also keys the work below, so a browser cannot spend another's back-off entry.
  const { id, data } = sealed ? await readSealedSessionWithId(event, sessionPassword, session) : { id: undefined, data: {} }
  const key = sessionKey({ id, data })
  if (!key || !(data.access ?? data.refresh)) {
    deleteCookie(event, note, { path: '/', secure, sameSite: 'strict' })
    return
  }

  // Already over, as far as this server knows: nothing to finish, and the note goes. A seal outlives the
  // session it holds by up to `session.maxAge` (see `sessionSeal`), so a sealed value captured once and
  // replayed with a note would otherwise buy one upstream `/logout` plus one `/refresh` per request for
  // that long, since the back-off below only arms after a FAILURE.
  if (await sessionEnded(key)) {
    deleteCookie(event, note, { path: '/', secure, sameSite: 'strict' })
    return
  }

  if ((failedUntil.get(key) ?? 0) > Date.now()) return

  const res = await finishOnce(event, key)
  // `?.()` as well: a runtime whose `Headers` predates `getSetCookie` would throw here, in middleware,
  // and 500 every page load rather than degrade to the browser finishing its own logout.
  // Stryker disable next-line ArrayDeclaration: equivalent — any fallback that names neither cookie is inert below: it is not the note, so the logout reads as unfinished, and not the session, so nothing is forwarded.
  const forwarded = res?.headers.getSetCookie?.() ?? []
  // The proxy clears the note exactly when the session is over — not for a 401 it could still renew past,
  // nor when a renewal re-sealed it and the logout then failed.
  const ended = forwarded.some(cookie => nameOf(cookie) === note)
  if (!ended) noteFailure(key)

  // A session RE-SEALED here (a renewal before a logout that then failed) must reach the browser: it holds a
  // refresh token this server has already spent. Never the CLEARED cookie, though — this response is
  // finalised long before it lands, and a sign-in in another tab meanwhile would have its newer cookie wiped
  // by it. The browser's own logout request clears that cookie when its response lands; until then every
  // path here treats the session as ended (the record) and the visitor as signed out (the note).
  // …and not onto a response a sign-in has replaced meanwhile: it would land after the newer cookie and
  // strand the session the visitor just signed into.
  // When a seal shrinks, its obsolete tails must be deleted along with the live replacement.
  // Never send a detached tail deletion or a cleared head, which could damage a later sign-in.
  const keepCookies = !(await sessionReplaced(key))
  const liveHead = (cookie: string) => nameOf(cookie) === session && !cookie.startsWith(`${session}=;`) && cookie !== `${session}=`
  if (keepCookies && forwarded.some(liveHead)) {
    for (const cookie of forwarded) {
      const name = nameOf(cookie)
      if (name === session ? liveHead(cookie) : isSessionPart(name, session)) appendResponseHeader(event, 'set-cookie', cookie)
    }
  }
  // Checked again before the headers go out, whatever happened here: a sign-in elsewhere meanwhile must not
  // have its new cookie replaced by anything this response carries (see `withholdSignedOutCookie`).
  const marker = signedOutCookieName(secure, cookieNamespace)
  ;(event.context as { lukkEndedSession?: EndedHere }).lukkEndedSession = { key, marker, session }

  if (!ended || !keepCookies) return

  // Done: the note goes, and a short-lived cookie says so, which the page's restore reads — it then knows it
  // is signed out without asking, and tells the visitor's other tabs.
  deleteCookie(event, note, { path: '/', secure, sameSite: 'strict' })
  setCookie(event, marker, '1', { path: '/', secure, sameSite: 'strict', maxAge: 10 })
})

const nameOf = (cookie: string) => cookie.slice(0, cookie.indexOf('='))

/** At most this many sessions remembered as failing; the oldest go first. */
export const FAILURE_LIMIT = 1_000

function noteFailure(key: string, now = Date.now()): void {
  // Out first, so re-noting a session already here does not count it against the limit: two requests
  // sharing one failed logout (the single-flight) both land here, and on a full map the second would
  // otherwise evict some other session to make room for one that was already in.
  failedUntil.delete(key)
  // Bounded whatever the request rate: expired entries go first, then the oldest. Pruned on every failure
  // rather than only at the limit — at most a thousand entries, and it leaves no branch whose absence
  // could only be seen through the size seam.
  for (const [held, until] of failedUntil) if (until <= now) failedUntil.delete(held)
  // This is the only insertion site. At capacity, one eviction makes room.
  if (failedUntil.size === FAILURE_LIMIT) failedUntil.delete(failedUntil.keys().next().value!)
  failedUntil.set(key, now + RETRY_AFTER_FAILURE_MS)
}

/** Test seam. */
export function forgetLogoutFailures(): void {
  failedUntil.clear()
}

/** Test seam: how many failures are held — pruning is only observable through this. */
export function logoutFailureCount(): number {
  return failedUntil.size
}

function finishOnce(event: H3Event, sealed: string): Promise<Response | undefined> {
  let pending = inFlight.get(sealed)
  if (!pending) {
    pending = send(event).finally(() => inFlight.delete(sealed))
    inFlight.set(sealed, pending)
  }
  return pending
}

/**
 * POST the proxy's `/logout` in-process. `event.fetch` copies the page request's headers (and keeps the
 * runtime's context, which the proxy's config may need); the ones that describe how the PAGE was
 * requested are blanked — a navigation from a sibling subdomain says `sec-fetch-site: same-site`, which
 * the proxy's CSRF check rightly refuses for a POST.
 */
async function send(event: H3Event): Promise<Response | undefined> {
  const local = (event as { fetch?: (input: string, init: RequestInit) => Promise<Response> }).fetch
  if (!local) return undefined

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, FINISH_LOGOUT_TIMEOUT_MS) })
  const request = local(underAppBase((useRuntimeConfig(event) as { app?: { baseURL?: string } }).app?.baseURL, `${LUKK_BFF_PREFIX}/logout`), {
    method: 'POST',
    headers: {
      'accept': 'application/json',
      'content-type': 'application/json',
      'content-length': '2',
      'cookie': getRequestHeader(event, 'cookie')!,
      'origin': '',
      'referer': '',
      'sec-fetch-site': 'same-origin',
      'sec-fetch-mode': '',
      'sec-fetch-dest': '',
    },
    body: '{}',
  }).catch(() => undefined)
  // Past the timeout the page renders without it; the logout still completes where the runtime allows.
  ;(event as { waitUntil?: (promise: Promise<unknown>) => void }).waitUntil?.(request)

  try { return await Promise.race([request, timeout]) }
  finally { clearTimeout(timer) }
}
