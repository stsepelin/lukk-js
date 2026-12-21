import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { expireSignIn, clearPendingLogout, noteSignIn, notePendingLogout, PENDING_LOGOUT_TTL_MS, readPendingLogout, signedInSince } from '../src/runtime/utils/pending-logout'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

function expectedHash(scope: string, at: number, fid: string) {
  return createHash('sha256').update(JSON.stringify([scope, at, fid])).digest('base64url')
}

function memoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v) },
    removeItem: (k: string) => { store.delete(k) },
  }
}

describe('pending logout note (direct mode)', () => {
  it('writes only a time and a digest bound to this logout and app, synchronously', () => {
    const store = memoryStorage()
    vi.stubGlobal('sessionStorage', store)
    const fid = 'private-session-id'
    for (const [scope, at] of [['/', 1000], ['/shop/', 1000], ['/', 1001]] as const) {
      notePendingLogout(scope, fid, at)
      const raw = store.getItem(`lukk:logging-out:${scope}`)!
      expect(raw).not.toContain(fid)
      expect(JSON.parse(raw)).toEqual({ requestedAt: at, familyHash: expectedHash(scope, at, fid) })
    }
  })

  it('still matches a legacy note when the browser refuses its rewrite', () => {
    const setItem = vi.fn(() => { throw new Error('quota') })
    vi.stubGlobal('sessionStorage', { getItem: () => JSON.stringify({ at: 1000, fid: 'legacy' }), setItem })
    expect(readPendingLogout(undefined, 1100)).toEqual({ at: 1000, familyHash: expectedHash('/', 1000, 'legacy') })
    expect(setItem).toHaveBeenCalledOnce()
  })

  it('never treats a damaged digest as permission for a time-only logout', () => {
    const storage = memoryStorage()
    vi.stubGlobal('sessionStorage', storage)
    for (const note of [
      { requestedAt: 1000 },
      { requestedAt: 1000, familyHash: 3 },
      { requestedAt: 0, familyHash: 'invalid' },
      { requestedAt: '1000', familyHash: expectedHash('/', 1000, 'F1') },
    ]) {
      storage.setItem('lukk:logging-out:/', JSON.stringify(note))
      expect(readPendingLogout(undefined, 1100)).toBeUndefined()
    }
  })

  it('removes expired notes on read, and a delayed cleanup never erases a newer family', () => {
    vi.useFakeTimers()
    const store = memoryStorage()
    vi.stubGlobal('sessionStorage', store)
    const key = 'lukk:logging-out:/app/'
    notePendingLogout('/app/', 'first')
    vi.advanceTimersByTime(10)
    notePendingLogout('/app/', 'second')
    vi.advanceTimersByTime(59_999)
    expect(readPendingLogout('/app/')?.familyHash).toBe(expectedHash('/app/', Date.now() - 59_999, 'second'))
    vi.advanceTimersByTime(1)
    expect(store.getItem(key)).toBeNull()

    store.setItem(key, JSON.stringify({ at: Date.now() - 60_000, fid: 'old' }))
    expect(readPendingLogout('/app/')).toBeUndefined()
    expect(store.getItem(key)).toBeNull()
  })

  it('expires the original note even if the tab never navigates or reads it', () => {
    vi.useFakeTimers()
    const store = memoryStorage()
    vi.stubGlobal('sessionStorage', store)
    const key = 'lukk:logging-out:/app/'
    notePendingLogout('/app/', 'first')
    vi.advanceTimersByTime(59_999)
    expect(store.getItem(key)).not.toBeNull()
    vi.advanceTimersByTime(1)
    expect(store.getItem(key)).toBeNull()
  })

  it('resumes cleanup after navigation without extending the original deadline', () => {
    vi.useFakeTimers()
    const store = memoryStorage()
    vi.stubGlobal('sessionStorage', store)
    const key = 'lukk:logging-out:/app/'
    const note = { at: Date.now() - 50_000, fid: 'first' }
    store.setItem(key, JSON.stringify(note))
    expect(readPendingLogout('/app/')).toEqual({ at: note.at, familyHash: expectedHash('/app/', note.at, 'first') })
    vi.advanceTimersByTime(9_999)
    expect(JSON.parse(store.getItem(key)!)).toEqual({ requestedAt: note.at, familyHash: expectedHash('/app/', note.at, 'first') })
    expect(readPendingLogout('/app/')?.at).toBe(note.at)
    vi.advanceTimersByTime(1)
    expect(store.getItem(key)).toBeNull()
  })

  it('does not expire a newer logout when the timer restored on navigation fires', () => {
    vi.useFakeTimers()
    const store = memoryStorage()
    vi.stubGlobal('sessionStorage', store)
    const key = 'lukk:logging-out:/app/'
    store.setItem(key, JSON.stringify({ at: Date.now() - 59_999, fid: 'old' }))
    expect(readPendingLogout('/app/')?.familyHash).toBe(expectedHash('/app/', Date.now() - 59_999, 'old'))
    const replacement = JSON.stringify({ at: Date.now(), fid: 'new' })
    store.setItem(key, replacement)
    vi.advanceTimersByTime(1)
    expect(store.getItem(key)).toBe(replacement)
  })

  it('expires only the observed sign-in after one day, including after a page reload', () => {
    vi.useFakeTimers()
    const shared = memoryStorage()
    vi.stubGlobal('localStorage', shared)
    const key = 'lukk:signed-in-at:/shop/'
    const day = 86_400_000
    noteSignIn('/shop/', Date.now())
    vi.advanceTimersByTime(day - 1)
    expect(shared.getItem(key)).not.toBeNull()
    // A sign-in in another tab replaces this record before the older timer runs.
    shared.setItem(key, String(Date.now()))
    vi.advanceTimersByTime(1)
    expect(shared.getItem(key)).toBe(String(Date.now() - 1))
    expireSignIn('/shop/')
    vi.advanceTimersByTime(day - 2)
    expect(shared.getItem(key)).not.toBeNull()
    vi.advanceTimersByTime(1)
    expect(shared.getItem(key)).toBeNull()

    shared.setItem(key, String(Date.now() - day))
    expireSignIn('/shop/')
    expect(shared.getItem(key)).toBeNull()
    expect(() => expireSignIn('/shop/')).not.toThrow()
    shared.setItem(key, String(Date.now() + 1))
    expireSignIn('/shop/')
    expect(shared.getItem(key)).toBeNull()
    vi.stubGlobal('localStorage', { getItem: () => '1', removeItem: () => { throw new Error('denied') } })
    expect(() => expireSignIn('/shop/')).not.toThrow()
  })

  it('drops the expired timer handle and does not attempt removal for absent records', () => {
    vi.useFakeTimers()
    const shared = memoryStorage()
    const remove = vi.spyOn(shared, 'removeItem')
    vi.stubGlobal('localStorage', shared)
    expireSignIn('/expiry/')
    expect(remove).not.toHaveBeenCalled()

    noteSignIn('/expiry/', Date.now())
    vi.advanceTimersByTime(86_400_000)
    expect(remove).toHaveBeenCalledExactlyOnceWith('lukk:signed-in-at:/expiry/')
    const clear = vi.spyOn(globalThis, 'clearTimeout')
    noteSignIn('/expiry/', Date.now())
    expect(clear).toHaveBeenCalledExactlyOnceWith(undefined)
    clear.mockRestore()
  })

  it('leaves other scopes intact, ignores unavailable storage, and bounds timers on repeated sign-in', () => {
    vi.useFakeTimers()
    const shared = memoryStorage()
    vi.stubGlobal('localStorage', shared)
    noteSignIn('/app/', Date.now())
    noteSignIn('/app/', Date.now())
    noteSignIn('/admin/', Date.now())
    expect(vi.getTimerCount()).toBe(2)
    vi.stubGlobal('localStorage', undefined)
    expect(() => vi.advanceTimersByTime(86_400_000)).not.toThrow()
    expect(() => expireSignIn('/app/')).not.toThrow()
    vi.stubGlobal('localStorage', shared)
    expireSignIn('/admin/')
    expect(shared.getItem('lukk:signed-in-at:/app/')).not.toBeNull()
    expect(shared.getItem('lukk:signed-in-at:/admin/')).toBeNull()
  })

  it('notes the time and the session\'s family, reads it back, and clears it', () => {
    vi.stubGlobal('sessionStorage', memoryStorage())

    expect(readPendingLogout(undefined, 2_000)).toBeUndefined()
    notePendingLogout(undefined, 'fam-1', 1_000)
    expect(readPendingLogout(undefined, 2_000)).toEqual({ at: 1_000, familyHash: expectedHash('/', 1_000, 'fam-1') })
    notePendingLogout(undefined, undefined, 1_500) // a new logout, session unknown
    expect(readPendingLogout(undefined, 2_000)).toEqual({ at: 1_500 })
    clearPendingLogout()
    expect(readPendingLogout(undefined, 2_000)).toBeUndefined()
  })

  it('is honoured only briefly — an old note would end whatever session the tab holds by then', () => {
    vi.stubGlobal('sessionStorage', memoryStorage())
    notePendingLogout(undefined, 'fam-1', 1_000)

    expect(readPendingLogout(undefined, 1_000 + PENDING_LOGOUT_TTL_MS - 1)).toBeDefined()
    expect(readPendingLogout(undefined, 1_000 + PENDING_LOGOUT_TTL_MS)).toBeUndefined()
  })

  it('without a family, is moot once anyone sends a sign-in after it; with one, the session decides instead', () => {
    vi.stubGlobal('sessionStorage', memoryStorage())
    vi.stubGlobal('localStorage', memoryStorage())
    notePendingLogout(undefined, undefined, 1_000)

    vi.useFakeTimers({ now: 2_000 })
    noteSignIn(undefined, 999)
    expect(readPendingLogout(undefined, 2_000)).toEqual({ at: 1_000 })
    noteSignIn(undefined, 1_000)
    expect(readPendingLogout(undefined, 2_000)).toBeUndefined()
    expect(signedInSince(undefined, 1_000)).toBe(true)
    expect(signedInSince(undefined, 1_001)).toBe(false)

    notePendingLogout(undefined, 'fam-1', 1_000)
    expect(readPendingLogout(undefined, 2_000)).toEqual({ at: 1_000, familyHash: expectedHash('/', 1_000, 'fam-1') })
  })

  it('never moves the sign-in record backwards — a slow sign-in answering last would revive a moot note', () => {
    vi.stubGlobal('sessionStorage', memoryStorage())
    vi.stubGlobal('localStorage', memoryStorage())

    vi.useFakeTimers({ now: 3_000 })
    noteSignIn(undefined, 2_000) // the later sign-in answers first
    noteSignIn(undefined, 1_000) // the slow one lands after it, having been SENT earlier
    expect(signedInSince(undefined, 2_000)).toBe(true)

    notePendingLogout(undefined, undefined, 1_500) // a logout asked for between the two
    expect(readPendingLogout(undefined, 3_000)).toBeUndefined() // still moot, as it was
  })

  it('disbelieves a record from the future, and never writes one — it would veto every logout that follows', () => {
    vi.stubGlobal('sessionStorage', memoryStorage())
    const shared = memoryStorage()
    vi.stubGlobal('localStorage', shared)

    // A clock that ran ahead (an RTC correction, a restored snapshot), or a same-origin script.
    shared.setItem('lukk:signed-in-at:/', String(Date.now() + 60 * 60_000))
    expect(signedInSince(undefined, Date.now())).toBe(false)

    // Not even a little ahead. `noteSignIn` clamps its own writes to now and every tab shares one clock,
    // so a future record is never ours — a tolerance window admits only a forged one, which is a standing
    // veto on logging out for any script on the origin.
    shared.setItem('lukk:signed-in-at:/', String(Date.now() + 4_000))
    expect(signedInSince(undefined, Date.now())).toBe(false)

    // One dated exactly now is not the future: a sign-in and the logout check landing in the same
    // millisecond is the ordinary case on a fast machine, and that sign-in must still count.
    shared.setItem('lukk:signed-in-at:/', '5000')
    expect(signedInSince(undefined, 5_000, 5_000)).toBe(true)
    expect(signedInSince(undefined, 5_000, 4_999)).toBe(false)

    // Nor is one written: a send time cannot be in the future, and a value that got in must not be
    // preserved by the next write either.
    noteSignIn(undefined, Date.now() + 60 * 60_000)
    expect(Number(shared.getItem('lukk:signed-in-at:/'))).toBeLessThanOrEqual(Date.now())
  })

  it('keeps a family-less note when the sign-in record is missing, garbage or unreadable', () => {
    vi.stubGlobal('sessionStorage', memoryStorage())
    notePendingLogout(undefined, undefined, 1_000)

    vi.stubGlobal('localStorage', undefined)
    expect(() => noteSignIn(undefined, 1_500)).not.toThrow()
    expect(readPendingLogout(undefined, 2_000)).toEqual({ at: 1_000 })

    const garbage = memoryStorage()
    garbage.setItem('lukk:signed-in-at:/', 'soon')
    vi.stubGlobal('localStorage', garbage)
    expect(readPendingLogout(undefined, 2_000)).toEqual({ at: 1_000 })

    const refusing = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
    vi.stubGlobal('localStorage', refusing)
    expect(() => noteSignIn(undefined, 1_500)).not.toThrow()
    expect(readPendingLogout(undefined, 2_000)).toEqual({ at: 1_000 })

    vi.unstubAllGlobals()
    vi.stubGlobal('sessionStorage', memoryStorage())
    notePendingLogout(undefined, undefined, 1_000)
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw new Error('SecurityError') } })
    expect(readPendingLogout(undefined, 2_000)).toEqual({ at: 1_000 })
    delete (globalThis as { localStorage?: unknown }).localStorage
  })

  it('still records a sign-in when the previous record cannot be read', () => {
    // An unreadable record counts as "no sign-in yet" (0), never as a value that poisons the arithmetic:
    // `Math.max(sentAt, undefined)` is NaN, and a NaN record stands no logout down, ever.
    const written = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied') }, setItem: (k: string, v: string) => { written.set(k, v) } })

    noteSignIn(undefined, 1_500)

    expect(written.get('lukk:signed-in-at:/')).toBe('1500')
  })

  it.each([0, -5])('reads a note dated %i as no note', (at) => {
    // Not a time anything here writes: a tampered or corrupted entry must not become a standing logout.
    const store = memoryStorage()
    store.setItem('lukk:logging-out:/', JSON.stringify({ at, fid: 'f1' }))
    vi.stubGlobal('sessionStorage', store)

    expect(readPendingLogout(undefined, 1_000)).toBeUndefined()
  })

  it('ignores a note dated in the future — it would never age out, and nothing could stand it down', () => {
    // The clock moved back between writing the note and reading it (a phone waking, an RTC correction, a
    // restored VM snapshot). Bounded only from above, its age was negative and every page load for the
    // next hour honoured it — while `signedInSince` disbelieved the equally-future sign-in record.
    vi.stubGlobal('sessionStorage', memoryStorage())
    vi.stubGlobal('localStorage', memoryStorage())
    notePendingLogout(undefined, 'fam-1', 5_000)

    expect(readPendingLogout(undefined, 5_000)).toBeDefined()
    expect(readPendingLogout(undefined, 4_999)).toBeUndefined()
  })

  it('clears up to a time only a note written no later than it', () => {
    vi.stubGlobal('sessionStorage', memoryStorage())
    notePendingLogout(undefined, 'fam-1', 1_000)

    clearPendingLogout(undefined, 999)
    expect(readPendingLogout(undefined, 2_000)).toBeDefined()
    clearPendingLogout(undefined, 1_000)
    expect(readPendingLogout(undefined, 2_000)).toBeUndefined()
  })

  it('keeps each app on an origin to its own note and sign-in record', () => {
    vi.stubGlobal('sessionStorage', memoryStorage())
    vi.stubGlobal('localStorage', memoryStorage())
    notePendingLogout('/admin/', undefined, 1_000)
    notePendingLogout('/shop/', undefined, 1_000)

    expect(readPendingLogout(undefined, 2_000)).toBeUndefined()
    vi.useFakeTimers({ now: 2_000 })
    noteSignIn('/shop/', 1_500)
    expect(readPendingLogout('/shop/', 2_000)).toBeUndefined()
    expect(readPendingLogout('/admin/', 2_000)).toEqual({ at: 1_000 })
    clearPendingLogout('/admin/')
    expect(readPendingLogout('/admin/', 2_000)).toBeUndefined()
  })

  it('ignores a note that isn\'t one', () => {
    const storage = memoryStorage()
    vi.stubGlobal('sessionStorage', storage)
    // '1' and a bare number were earlier forms; a family that isn't a string is dropped, not trusted.
    for (const value of ['1', '1000', 'yes', '', 'null', '{"at":"1000"}', '{"at":0}', '{"at":-5}']) {
      storage.setItem('lukk:logging-out:/', value)
      expect(readPendingLogout(undefined, 2_000)).toBeUndefined()
    }
    storage.setItem('lukk:logging-out:/', '{"at":1000,"fid":7}')
    expect(readPendingLogout(undefined, 2_000)).toEqual({ at: 1_000 })

    storage.setItem('lukk:logging-out:/', 'yes')
    clearPendingLogout(undefined, 5) // unreadable counts as written no later
    expect(storage.getItem('lukk:logging-out:/')).toBeNull()
  })

  it('does nothing — and never throws — where storage is missing or refuses', () => {
    vi.stubGlobal('sessionStorage', undefined)
    expect(() => notePendingLogout()).not.toThrow()
    expect(readPendingLogout()).toBeUndefined()

    const refusing = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') }, removeItem: () => { throw new Error('denied') } }
    vi.stubGlobal('sessionStorage', refusing)
    expect(() => notePendingLogout()).not.toThrow()
    expect(() => clearPendingLogout()).not.toThrow()
    expect(readPendingLogout()).toBeUndefined()

    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get: () => { throw new Error('SecurityError') } })
    expect(readPendingLogout()).toBeUndefined()
    delete (globalThis as { sessionStorage?: unknown }).sessionStorage
  })
})
