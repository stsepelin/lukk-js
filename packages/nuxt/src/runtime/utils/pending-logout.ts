import { digest } from 'ohash/crypto'

/**
 * DIRECT mode's per-tab note that a logout was started and hasn't finished. (BFF mode notes it in a
 * cookie the server reads — see `logout-cookie`.)
 *
 * A page that navigates away right after calling `logout()` sends it on `pagehide` — but a browser fires
 * that only once the NEXT page's response has arrived, and may not deliver it at all. The note survives
 * the navigation (`sessionStorage` is per tab), so the next page finishes the logout before restoring
 * anything.
 *
 * It records a digest of the session's refresh-token family for this logout. The next
 * page ends only THAT one: it restores first, and logs out if the session it got is the same. The
 * cookie is shared by every tab, so by then it may hold a newer sign-in — from another tab, an SSO
 * callback, anything — and a note that couldn't tell them apart ended it.
 *
 * Honoured only briefly: it exists for the page load right after the logout.
 *
 * Without a family — `logout()` called before any token was known, or a custom `TokenIssuer` that leaves
 * `fid` out — the note falls back to time: it is moot once a sign-in is sent after it, in any tab. A
 * sign-in leaves the time it was SENT in `localStorage` for that. An app that clears `localStorage`, or a
 * sign-in that doesn't go through lukk-js, isn't seen by that fallback.
 *
 * Both keys are scoped to the app's base, like its lock and channel: two apps sharing an origin keep
 * separate sessions, and one's sign-in must neither cancel nor be ended by the other's logout.
 *
 * Storage can throw (disabled, some private modes); then there's simply no note.
 */
const noteKey = (scope = '/') => `lukk:logging-out:${scope}`
const signedInKey = (scope = '/') => `lukk:signed-in-at:${scope}`

/** Long enough for the navigation that follows a logout; short enough not to outlive its purpose. */
export const PENDING_LOGOUT_TTL_MS = 60_000

// Keep evidence of a replacement session past the one-minute replay window. An in-flight
// logout can still be waiting on a user returning to a suspended tab. This record has no token.
export const SIGN_IN_RETENTION_MS = 86_400_000
const expiry = new Map<string, ReturnType<typeof setTimeout>>()

function schedule(key: string, delay: number, remove: () => void): void {
  clearTimeout(expiry.get(key))
  expiry.set(key, setTimeout(() => {
    expiry.delete(key)
    remove()
  }, delay))
}

export interface PendingLogout {
  /** When the logout was asked for. */
  at: number
  /** A comparison value scoped to this logout, when the session was known. */
  familyHash?: string
}

// A navigation can start in the same turn as logout(). Derive the marker synchronously.
// The timestamp and scope keep separate logout attempts from sharing a stable identifier.
export function logoutFamilyHash(scope: string | undefined, at: number, fid: string): string {
  return digest(JSON.stringify([scope ?? '/', at, fid]))
}

function saveNote(scope: string | undefined, { at, familyHash }: PendingLogout): void {
  // A pre-upgrade reader must ignore an unfamiliar family marker. With an "at"
  // field it would fall back to time alone and could log out a replacement session.
  const stored = familyHash === undefined ? { at } : { requestedAt: at, familyHash }
  sessionStorage.setItem(noteKey(scope), JSON.stringify(stored))
}

// Storage is touched directly, inside each caller's `try`: on the server it is undeclared, and where the
// browser blocks it, reading the global throws — both land in the same `catch` as a failed read or write.

/** Note a logout asked for at `now`, for the session `fid` if known. */
export function notePendingLogout(scope?: string, fid?: string, now = Date.now()): void {
  try {
    const familyHash = fid === undefined ? undefined : logoutFamilyHash(scope, now, fid)
    saveNote(scope, { at: now, familyHash })
    schedule(noteKey(scope), PENDING_LOGOUT_TTL_MS, () => clearPendingLogout(scope, now))
  }
  catch { /* no note */ }
}

/** Drop the note — or with `upTo`, only one written no later than that: a logout asked for after it stands. */
export function clearPendingLogout(scope?: string, upTo?: number): void {
  try {
    // Without `upTo` every note goes: nothing is later than `Infinity`.
    if ((readNote(sessionStorage.getItem(noteKey(scope)))?.at ?? 0) > (upTo ?? Infinity)) return
    sessionStorage.removeItem(noteKey(scope))
  }
  catch { /* nothing to clear */ }
}

/** A sign-in in any tab, sent at `sentAt`: every family-less note written after that is moot. */
export function noteSignIn(scope: string | undefined, sentAt: number): void {
  // Never backwards: a slow sign-in answering after a later one would otherwise move the record behind a
  // note written between them, and the next page load would honour that note and end the newer session.
  // Never forwards past now either — see `signedInSince`.
  const now = Date.now()
  try {
    localStorage.setItem(signedInKey(scope), String(Math.min(Math.max(sentAt, lastSignIn(scope)), now)))
    expireSignIn(scope)
  }
  catch { /* no record */ }
}

/** On every page load and successful sign-in, arrange cleanup for this app alone. Recheck
 * the value just before removal so an older page cannot expire a later sign-in from another tab. */
export function expireSignIn(scope?: string): void {
  const key = signedInKey(scope)
  const last = lastSignIn(scope)
  if (!last) return
  const remove = () => {
    try {
      if (lastSignIn(scope) === last) localStorage.removeItem(key)
    }
    catch { /* the browser can refuse deletion */ }
  }
  const remaining = last + SIGN_IN_RETENTION_MS - Date.now()
  // Tampered and far-future timestamps must not produce an overflowing browser timer.
  if (remaining <= 0 || remaining > SIGN_IN_RETENTION_MS) remove()
  else schedule(key, remaining, remove)
}

/**
 * The logout still standing, or `undefined`: none, too old — or, for one without a family, moot since a
 * sign-in. One WITH a family is never judged by time: the session it names settles it.
 */
export function readPendingLogout(scope?: string, now = Date.now()): PendingLogout | undefined {
  // Only the storage read can throw; the rest is checked, not caught. (A missing note used to be found by
  // dereferencing it and letting the TypeError land in this catch.)
  let raw: string | null = null
  try { raw = sessionStorage.getItem(noteKey(scope)) }
  catch { /* no storage: no note */ }
  const note = readNote(raw)
  if (!note) return undefined
  // Bounded from BOTH ends. A note dated in the future — the clock moved back between writing and
  // reading it — has a negative age, so an upper bound alone honoured it forever, while `signedInSince`
  // disbelieved the equally-future sign-in record and nothing could stand it down.
  const age = now - note.at
  if (age < 0 || age >= PENDING_LOGOUT_TTL_MS) {
    clearPendingLogout(scope, note.at)
    return undefined
  }
  // Convert a live 0.13.0 note before attempting restore. Preserve its deadline
  // and continue comparing families even if the storage quota prevents a rewrite.
  let familyHash = note.familyHash
  if (note.fid !== undefined) {
    familyHash = logoutFamilyHash(scope, note.at, note.fid)
    try { saveNote(scope, { at: note.at, familyHash }) }
    catch { /* read-only storage */ }
  }
  // Navigation discards the original timer. If restore fails, the note still
  // expires at its original deadline, even without another read.
  schedule(noteKey(scope), PENDING_LOGOUT_TTL_MS - age, () => clearPendingLogout(scope, note.at))
  if (familyHash !== undefined) return { at: note.at, familyHash }
  return signedInSince(scope, note.at) ? undefined : { at: note.at }
}

/** Was a sign-in sent, in any tab, at or after `at`? */
export function signedInSince(scope: string | undefined, at: number, now = Date.now()): boolean {
  const last = lastSignIn(scope)
  // A record in the future is not evidence of anything: the clock moved (an RTC correction, a restored
  // snapshot) or someone wrote it. Believing it would veto every logout from here on — the request is
  // never sent, while local state is cleared and the next page load restores the session it names.
  //
  // No tolerance window: `noteSignIn` clamps everything IT writes to now, and every tab shares one clock,
  // so a future record is never one of ours. A window here only ever admitted a forged one — which is a
  // standing veto on logging out, handed to any script on the origin.
  if (last > now) return false
  return last >= at
}

function readNote(raw: string | null | undefined): (PendingLogout & { fid?: string }) | undefined {
  try {
    const note = JSON.parse(raw ?? '') as { requestedAt?: unknown, familyHash?: unknown, at?: unknown, fid?: unknown } | null
    if (typeof note?.requestedAt === 'number' && note.requestedAt > 0 && typeof note.familyHash === 'string') {
      return { at: note.requestedAt, familyHash: note.familyHash }
    }
    // Stryker disable next-line OptionalChaining: equivalent — for a stored `null`, `note.at` throws inside this try and reads as no note all the same.
    if (typeof note?.at !== 'number' || !(note.at > 0)) return undefined
    return typeof note.fid === 'string' ? { at: note.at, fid: note.fid } : { at: note.at }
  }
  // Stryker disable next-line BlockStatement: equivalent — an emptied catch falls off the end, which returns undefined too.
  catch { return undefined }
}

// A record that can't be read says nothing about a later sign-in, so the note stands.
function lastSignIn(scope: string | undefined): number {
  try { return Number(localStorage.getItem(signedInKey(scope))) || 0 }
  catch { return 0 }
}
