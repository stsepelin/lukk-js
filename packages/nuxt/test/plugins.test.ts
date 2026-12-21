import { createHash } from 'node:crypto'
import { REFRESHED_WITHOUT_TOKEN } from 'lukk-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { READY_KEY } from '../src/runtime/keys'
import { restoreState } from '../src/runtime/utils/restore-state'
import { __test, ssrPayload, useState } from './mocks/imports'

import clientPlugin, { REPLACED_SESSION_RETRY_DELAY_MS } from '../src/runtime/plugins/client'

import sessionPlugin from '../src/runtime/plugins/session.client'
import { notePendingLogout } from '../src/runtime/utils/pending-logout'
import { useLukkSecret } from '../src/runtime/utils/secrets'

const captured: {
  hooks?: Record<string, (...a: unknown[]) => unknown>
  client?: { refreshTokens: ReturnType<typeof vi.fn> }
} = {}
vi.mock('lukk-core', async importActual => ({
  ...(await importActual<typeof import('lukk-core')>()),
  createLukkClient: vi.fn((hooks: Record<string, (...a: unknown[]) => unknown>) => {
    captured.hooks = hooks
    captured.client = { refreshTokens: vi.fn().mockResolvedValue({ access_token: 'fresh', expires_in: 900 }) }
    return captured.client
  }),
}))

const initSession = vi.fn()
const logout = vi.fn(async () => {})
const loggedIn = { value: false }
const fetchUser = vi.fn()
const user: { value: { abilities?: string[] } | null } = { value: null }
const restoreFailed = { value: false }
vi.mock('../src/runtime/composables/useLukkAuth', () => ({ useLukkAuth: () => ({ initSession, loggedIn, fetchUser, user, logout, restoreFailed }) }))

afterEach(() => { __test.reset(); captured.hooks = undefined; loggedIn.value = false; restoreFailed.value = false; user.value = null; vi.clearAllMocks(); vi.useRealTimers() })

describe('client plugin', () => {
  it('targets the lukk URL in direct mode and wires the token hooks', async () => {
    __test.runtimeConfig.public.lukk = { mode: 'direct', baseURL: 'https://api/auth', confirmationHeader: 'X-Lukk-Confirmation' }
    const result = (clientPlugin as unknown as () => { provide: { lukk: unknown } })()
    const h = captured.hooks!

    expect(result.provide.lukk).toBeDefined()
    expect(h.baseURL).toBe('https://api/auth')
    expect(await h.getAccessToken()).toBeNull()
    expect(await h.getConfirmationToken()).toBeNull()
    useLukkSecret('confirmation').value = 'held'
    expect(await h.getConfirmationToken()).toBe('held') // the very token useLukkConfirmation records
    await h.onTokens({ access_token: 'a', expires_in: 900 })
    expect(await h.getAccessToken()).toBe('a')
    h.onUnauthenticated()
    expect(await h.getAccessToken()).toBeNull()
    expect(await h.refresh()).toEqual({ access_token: 'fresh', expires_in: 900 })
  })

  it('holds the direct-mode access token off the payload a reload persists', async () => {
    __test.runtimeConfig.public.lukk = { mode: 'direct', baseURL: 'https://api/auth', confirmationHeader: 'X-Lukk-Confirmation' }
    ;(clientPlugin as unknown as () => unknown)()
    await captured.hooks!.onTokens({ access_token: 'ACCESS-SECRET', expires_in: 900 })

    expect(await captured.hooks!.getAccessToken()).toBe('ACCESS-SECRET')
    expect(JSON.stringify(ssrPayload())).not.toContain('ACCESS-SECRET')
  })

  it('targets the local proxy in bff mode', () => {
    __test.runtimeConfig.public.lukk = { mode: 'bff', baseURL: '', confirmationHeader: 'X-Lukk-Confirmation' }
    ;(clientPlugin as unknown as () => unknown)()
    expect(captured.hooks!.baseURL).toBe('/api/_lukk')
  })

  it('targets the local proxy under the app\'s own base path', () => {
    // Nitro mounts every server route under `app.baseURL`, so with `/admin/` the proxy lives at
    // `/admin/api/_lukk`. A root-relative `/api/_lukk` sent every sign-in, refresh and logout to the
    // origin root — a 404, or another app's route.
    __test.runtimeConfig.public.lukk = { mode: 'bff', baseURL: '', confirmationHeader: 'X-Lukk-Confirmation' }
    ;(__test.runtimeConfig as { app?: unknown }).app = { baseURL: '/admin//' }
    ;(clientPlugin as unknown as () => unknown)()
    // Every trailing slash of the base goes, or the join doubles one.
    expect(captured.hooks!.baseURL).toBe('/admin/api/_lukk')
  })

  it('leaves a protocol-relative or absolute target alone under any base', async () => {
    const { underAppBase } = await import('../src/runtime/shared')
    expect(underAppBase('/admin/', '//cdn.test/x')).toBe('//cdn.test/x')
    expect(underAppBase('/admin/', 'https://api.test/auth')).toBe('https://api.test/auth')
    expect(underAppBase(undefined, '/api/_lukk')).toBe('/api/_lukk')
  })

  it('provides $lukkRefresh as ONE single-flight shared with the client (concurrent → one refresh)', async () => {
    __test.runtimeConfig.public.lukk = { mode: 'direct', baseURL: 'https://api/auth', confirmationHeader: 'X' }
    const { provide } = (clientPlugin as unknown as () => { provide: { lukkRefresh: () => Promise<unknown> } })()

    const [a, b] = await Promise.all([provide.lukkRefresh(), provide.lukkRefresh()])
    expect(a).toEqual({ access_token: 'fresh', expires_in: 900 })
    expect(b).toBe(a)
    expect(captured.client!.refreshTokens).toHaveBeenCalledTimes(1)
    // the shared refresh also updated the in-memory access token
    expect(await captured.hooks!.getAccessToken()).toBe('fresh')
  })

  it('says "renewed, no token for you" in bff mode, and holds no token — whatever the proxy answered', async () => {
    // The proxy answers `{ ok: true, expires_in }`. Typed and returned as a token pair, it failed core's
    // shape gate, so lukk-core never retried a 401 in BFF mode even right after a successful renewal.
    __test.runtimeConfig.public.lukk = { mode: 'bff', baseURL: '', confirmationHeader: 'X' }
    const { provide } = (clientPlugin as unknown as () => { provide: { lukkRefresh: () => Promise<unknown> } })()
    captured.client!.refreshTokens.mockResolvedValueOnce({ ok: true, expires_in: 900 })
    expect(await provide.lukkRefresh()).toBe(REFRESHED_WITHOUT_TOKEN)
    expect(captured.hooks!.refresh).toBe(provide.lukkRefresh)

    // Even a pair: the browser never holds a token in BFF mode.
    captured.client!.refreshTokens.mockResolvedValueOnce({ access_token: 'leaked', expires_in: 900 })
    expect(await provide.lukkRefresh()).toBe(REFRESHED_WITHOUT_TOKEN)
    expect(useLukkSecret('access').value).toBeNull()
  })

  it('reloads the user when the BFF refuses to renew a session another tab replaced', async () => {
    // This tab still shows that session. Reloading the user makes it show what the browser now holds.
    __test.runtimeConfig.public.lukk = { mode: 'bff', baseURL: '', confirmationHeader: 'X' }
    const { provide } = (clientPlugin as unknown as () => { provide: { lukkRefresh: () => Promise<unknown> } })()
    captured.client!.refreshTokens.mockRejectedValueOnce({ status: 409 })
    fetchUser.mockResolvedValue(undefined)

    expect(await provide.lukkRefresh()).toBeNull()
    expect(fetchUser).toHaveBeenCalledOnce()

    captured.client!.refreshTokens.mockRejectedValueOnce({ status: 401 })
    fetchUser.mockClear()
    expect(await provide.lukkRefresh()).toBeNull()
    expect(fetchUser).not.toHaveBeenCalled()
  })

  it('$lukkRefresh resolves null when the refresh fails', async () => {
    __test.runtimeConfig.public.lukk = { mode: 'direct', baseURL: 'https://api/auth', confirmationHeader: 'X' }
    const { provide } = (clientPlugin as unknown as () => { provide: { lukkRefresh: () => Promise<unknown> } })()
    captured.client!.refreshTokens.mockRejectedValueOnce(new Error('revoked'))
    expect(await provide.lukkRefresh()).toBeNull()
  })
})

describe('client plugin — a refresh the server asks to retry', () => {
  type Provide = { lukkRefresh: () => Promise<unknown>, lukkRestore: () => Promise<{ pair: unknown, unavailable: boolean }> }
  const setup = () => {
    __test.runtimeConfig.public.lukk = { mode: 'bff', baseURL: '', confirmationHeader: 'X' }
    return (clientPlugin as unknown as () => { provide: Provide })().provide
  }

  it('retries ONCE after the Retry-After the BFF names — a rotation still out, or landed with nobody to take it', async () => {
    // The BFF answers 503 + Retry-After when lukk is slow to rotate. Reported straight away as "couldn't
    // tell", the session's next refresh waited for the user's next action; retried, it joins the rotation
    // still out or adopts the one that landed, and the restore resolves as signed in.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const provide = setup()
    captured.client!.refreshTokens.mockRejectedValueOnce({ status: 503, message: 'Unauthenticated.', retryAfter: 5 })
    captured.client!.refreshTokens.mockResolvedValueOnce({ ok: true, expires_in: 900 })

    const outcome = provide.lukkRestore()
    await vi.advanceTimersByTimeAsync(4_999)
    expect(captured.client!.refreshTokens).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)

    expect(await outcome).toEqual({ pair: REFRESHED_WITHOUT_TOKEN, unavailable: false })
    expect(captured.client!.refreshTokens).toHaveBeenCalledTimes(2)
  })

  it('caps the wait at ten seconds, and retries only once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const provide = setup()
    captured.client!.refreshTokens
      .mockRejectedValueOnce({ status: 503, message: 'x', retryAfter: 3600 })
      .mockRejectedValueOnce({ status: 503, message: 'x', retryAfter: 1 })

    const outcome = provide.lukkRestore()
    await vi.advanceTimersByTimeAsync(10_000)

    expect(await outcome).toEqual({ pair: null, unavailable: true })
    expect(captured.client!.refreshTokens).toHaveBeenCalledTimes(2)
  })

  it('stands down when a logout wakes the wait — its half of what logout-expired.test.ts drives end to end', async () => {
    // `logout()` sets `ending` and wakes the wait before the generation moves on, so `ending` is all there
    // is to see here. (The ordering itself is pinned with the real composable in logout-expired.test.ts.)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const provide = setup()
    captured.client!.refreshTokens.mockRejectedValueOnce({ status: 503, message: 'x', retryAfter: 5 })

    const outcome = provide.lukkRestore()
    await vi.advanceTimersByTimeAsync(1_000)
    const state = restoreState(__test.nuxtApp)
    state.ending = new Promise(() => {})
    state.wakeRefreshRetry!()

    expect(await outcome).toMatchObject({ pair: null, superseded: true })
    expect(captured.client!.refreshTokens).toHaveBeenCalledOnce()
  })

  it('waits for a sign-in that never answers once, for the cap — then goes on rather than waiting again', async () => {
    // The handover stays published while its request is out. A request that never settles must not hold
    // every refresh behind it for good: each handover is waited for once.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const provide = setup()
    restoreState(__test.nuxtApp).handover = new Promise(() => {})

    const outcome = provide.lukkRestore()
    await vi.advanceTimersByTimeAsync(9_999)
    expect(captured.client!.refreshTokens).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    expect(captured.client!.refreshTokens).toHaveBeenCalledOnce()
    expect(await outcome).toMatchObject({ pair: expect.anything() })
  })

  it('stands down when a sign-in began a new session while it waited', async () => {
    // A sign-in waits on a refresh in flight only so long (REFRESH_SETTLE_TIMEOUT); one that stopped
    // waiting can land while the refresh is still answering, or sitting out its Retry-After. The retry
    // would then renew the session that sign-in replaced.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const provide = setup()
    let refuse!: (error: unknown) => void
    captured.client!.refreshTokens.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject }))

    const outcome = provide.lukkRestore()
    await vi.advanceTimersByTimeAsync(1_000)
    const { signIn } = await import('../src/runtime/utils/restore-state')
    const signingIn = signIn(__test.nuxtApp, async () => ({ access_token: 'new' }), () => true)
    await vi.advanceTimersByTimeAsync(10_000) // it stops waiting on the refresh, and lands
    await signingIn
    refuse({ status: 503, message: 'x', retryAfter: 5 })
    await vi.advanceTimersByTimeAsync(5_000)

    expect(await outcome).toMatchObject({ pair: null, superseded: true })
    expect(captured.client!.refreshTokens).toHaveBeenCalledOnce()
  })

  it('does not retry a 503 that names no Retry-After, nor another status that does', async () => {
    const provide = setup()
    captured.client!.refreshTokens.mockRejectedValueOnce({ status: 503, message: 'x' })
    expect(await provide.lukkRestore()).toEqual({ pair: null, unavailable: true })
    captured.client!.refreshTokens.mockRejectedValueOnce({ status: 429, message: 'x', retryAfter: 1 })
    expect(await provide.lukkRestore()).toEqual({ pair: null, unavailable: true })
    expect(captured.client!.refreshTokens).toHaveBeenCalledTimes(2)
  })
})

describe('client plugin — $lukkRestore', () => {
  type Provide = { lukkRefresh: () => Promise<unknown>, lukkRestore: () => Promise<{ pair: unknown, unavailable: boolean }> }
  const setup = () => {
    __test.runtimeConfig.public.lukk = { mode: 'bff', baseURL: '', confirmationHeader: 'X' }
    return (clientPlugin as unknown as () => { provide: Provide })().provide
  }

  it('hands back the renewal on success', async () => {
    // This setup is BFF mode, whose proxy never answers with a token pair — the mock's pair stood in for
    // `{ ok, expires_in }`. Expecting it back pinned the untruthful `TokenPair` this restore claimed to
    // return; it now says what happened, which is all a BFF browser can know.
    const { lukkRestore } = setup()
    await expect(lukkRestore()).resolves.toEqual({ pair: REFRESHED_WITHOUT_TOKEN, unavailable: false })
  })

  it.each([
    ['a 401', { status: 401, message: 'Unauthenticated.' }],
    ['a 403', { status: 403, message: 'Forbidden.' }],
    // ofetch's shape — what a custom `$fetch`-based transport rejects with.
    ['an ofetch 403', { statusCode: 403, statusMessage: 'Forbidden' }],
  ])('reports %s as "no session", not as unavailable', async (_, error) => {
    const { lukkRestore } = setup()
    captured.client!.refreshTokens.mockRejectedValueOnce(error)
    await expect(lukkRestore()).resolves.toEqual({ pair: null, unavailable: false })
  })

  it.each([
    ['a throttled refresh (429)', { status: 429, message: 'Too Many Attempts.' }],
    ['a BFF upstream failure (503)', { status: 503, message: 'Unauthenticated.' }],
    ['an unreachable server (no status)', new TypeError('Failed to fetch')],
  ])('reports %s as unavailable', async (_, error) => {
    const { lukkRestore } = setup()
    captured.client!.refreshTokens.mockRejectedValueOnce(error)
    await expect(lukkRestore()).resolves.toEqual({ pair: null, unavailable: true })
  })

  it('asks once more when the BFF says the session was replaced, since the browser likely holds the newer one', async () => {
    // Another tab signed in while this tab's restore was out: the proxy refuses to re-seal the old
    // session (409). The retry carries the cookie that sign-in set.
    vi.useFakeTimers()
    const { lukkRestore } = setup()
    captured.client!.refreshTokens.mockRejectedValueOnce({ status: 409, message: 'The session was replaced.' })

    const restoring = lukkRestore()
    // Not straight away: the server records the replacement before that sign-in's cookie reaches us.
    await vi.advanceTimersByTimeAsync(REPLACED_SESSION_RETRY_DELAY_MS - 1)
    expect(captured.client!.refreshTokens).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)

    // BFF mode: the renewal, never a pair (see "hands back the renewal on success").
    await expect(restoring).resolves.toEqual({ pair: REFRESHED_WITHOUT_TOKEN, unavailable: false })
    expect(captured.client!.refreshTokens).toHaveBeenCalledTimes(2)
  })

  it('reports a second replaced answer as signed out — a retry could never succeed — and stops there', async () => {
    // This browser still holds the replaced session (the sign-in's response was lost). "Couldn't tell"
    // would offer a retry that fails for as long as the server remembers the replacement.
    vi.useFakeTimers()
    const { lukkRestore } = setup()
    captured.client!.refreshTokens
      .mockRejectedValueOnce({ statusCode: 409 })
      .mockRejectedValueOnce({ status: 409 })

    const restoring = lukkRestore()
    await vi.advanceTimersByTimeAsync(REPLACED_SESSION_RETRY_DELAY_MS)

    await expect(restoring).resolves.toEqual({ pair: null, unavailable: false })
    expect(captured.client!.refreshTokens).toHaveBeenCalledTimes(2)
  })

  it('shares ONE refresh with $lukkRefresh, so a restore cannot replay the rotating token', async () => {
    // Reuse detection revokes the whole family on a replayed refresh token — two concurrent refreshes
    // from boot + a 401 retry would log the user out everywhere.
    const { lukkRefresh, lukkRestore } = setup()
    await Promise.all([lukkRestore(), lukkRefresh()])
    expect(captured.client!.refreshTokens).toHaveBeenCalledTimes(1)
  })
})

describe('plugin names consumers depend on', () => {
  it('keeps the names the docs tell apps to `dependsOn`, and the order between them', () => {
    // An unknown `dependsOn` name is ignored by Nuxt, so renaming either plugin would silently put an
    // app's `whenReady()` plugin back in front of the restore — and deadlock its startup.
    expect((clientPlugin as unknown as { meta: unknown }).meta).toEqual({ name: 'lukk:client' })
    expect((sessionPlugin as unknown as { meta: unknown }).meta).toEqual({ name: 'lukk:session-restore', dependsOn: ['lukk:client'] })
  })
})

describe('session.client plugin', () => {
  it('restores the session on load when not already logged in', async () => {
    await (sessionPlugin as unknown as () => Promise<void>)()
    expect(initSession).toHaveBeenCalledOnce()
  })

  it('skips the client restore when SSR already hydrated the user', async () => {
    loggedIn.value = true
    await (sessionPlugin as unknown as () => Promise<void>)()
    expect(initSession).not.toHaveBeenCalled()
  })
})

describe('session.client plugin — a logout the previous page never finished', () => {
  // A page that navigated away right after logout() sent it on pagehide, which a browser fires only once
  // the next page's response is in — so this page (and a BFF server render) could still carry the session.
  const store = new Map<string, string>()
  const fakeStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v) },
    removeItem: (k: string) => { store.delete(k) },
  }

  it('removes expired sign-in evidence on app startup even without a logout note', async () => {
    vi.stubGlobal('localStorage', fakeStorage)
    store.set('lukk:signed-in-at:/admin/', String(Date.now() - 86_400_000))
    restoreState(__test.nuxtApp).scope = '/admin/'
    await (sessionPlugin as unknown as () => Promise<void>)()
    expect(store.has('lukk:signed-in-at:/admin/')).toBe(false)
    vi.unstubAllGlobals()
    store.clear()
  })

  it('finishes it before restoring anything — reading this app\'s note, not another on the origin', async () => {
    vi.stubGlobal('sessionStorage', fakeStorage)
    restoreState(__test.nuxtApp).scope = '/admin/'
    store.set('lukk:logging-out:/admin/', JSON.stringify({ at: Date.now() }))
    loggedIn.value = true // the server rendered the old session

    let finishing: number | undefined
    logout.mockImplementationOnce(async () => { finishing = restoreState(__test.nuxtApp).finishingLogout })

    await (sessionPlugin as unknown as () => Promise<void>)()

    expect(logout).toHaveBeenCalledOnce()
    expect(finishing).toBe(JSON.parse(store.get('lukk:logging-out:/admin/')!).at) // finishing THAT logout, not a new one
    expect(initSession).not.toHaveBeenCalled()
    expect(useState<boolean>(READY_KEY, () => false).value).toBe(true)
    vi.unstubAllGlobals()
    store.clear()
  })

  it('restores instead when a sign-in sent meanwhile in another tab made that logout moot', async () => {
    vi.stubGlobal('sessionStorage', fakeStorage)
    const shared = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: (k: string) => shared.get(k) ?? null, setItem: (k: string, v: string) => { shared.set(k, v) } })
    const noted = Date.now()
    store.set('lukk:logging-out:/', JSON.stringify({ at: noted }))
    logout.mockImplementationOnce(async () => {
      shared.set('lukk:signed-in-at:/', String(noted)) // while it waited for the lock
      restoreState(__test.nuxtApp).logoutStoodDown = true
    })

    await (sessionPlugin as unknown as () => Promise<void>)()

    expect(logout).toHaveBeenCalledOnce()
    expect(initSession).toHaveBeenCalledOnce()
    expect(restoreState(__test.nuxtApp).logoutStoodDown).toBe(false) // not left for a later logout on this page
    vi.unstubAllGlobals()
    store.clear()
  })

  it('still resolves the session when that logout fails', async () => {
    vi.stubGlobal('sessionStorage', fakeStorage)
    store.set('lukk:logging-out:/', JSON.stringify({ at: Date.now() }))
    logout.mockRejectedValueOnce({ status: 503 })

    await expect((sessionPlugin as unknown as () => Promise<void>)()).resolves.toBeUndefined()
    expect(useState<boolean>(READY_KEY, () => false).value).toBe(true)
    vi.unstubAllGlobals()
    store.clear()
  })

  describe('direct mode, for a known session', () => {
    const run = () => (sessionPlugin as unknown as () => Promise<void>)()
    const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`
    const restoresAs = (fid: string | undefined) => initSession.mockImplementationOnce(async () => {
      loggedIn.value = fid !== undefined
      useLukkSecret('access').value = fid === undefined ? null : jwt({ sub: 1, fid })
    })
    afterEach(() => { vi.unstubAllGlobals(); store.clear() })

    it('restores, and ends what it restored when it is the session the logout was for', async () => {
      vi.stubGlobal('sessionStorage', fakeStorage)
      notePendingLogout('/', 'F1')
      restoresAs('F1')
      logout.mockRejectedValueOnce({ status: 503 }) // swallowed like the others

      await run()

      expect(initSession).toHaveBeenCalledOnce()
      expect(logout).toHaveBeenCalledOnce()
      expect(restoreState(__test.nuxtApp).finishingLogout).toBeUndefined() // a plain logout: that session, confirmed
    })

    it('clears the stood-down flag when the logout it finished stood down, so the page does not read as signed out', async () => {
      // The one restore branch that never reset the flag. Its logout CAN stand down — another tab records
      // a sign-in while this one waits on the cross-tab lock — and the session is then live and already
      // restored here, so a flag left set renders this page signed out until the next load.
      vi.stubGlobal('sessionStorage', fakeStorage)
      store.set('lukk:logging-out:/', JSON.stringify({ at: Date.now(), fid: 'F1' }))
      restoresAs('F1')
      logout.mockImplementationOnce(async () => { restoreState(__test.nuxtApp).logoutStoodDown = true })

      await run()

      expect(logout).toHaveBeenCalledOnce()
      expect(restoreState(__test.nuxtApp).logoutStoodDown).toBe(false)
    })

    it('finishes the logout for an app with no user endpoint, where nothing ever reads as logged in', async () => {
      vi.stubGlobal('sessionStorage', fakeStorage)
      store.set('lukk:logging-out:/', JSON.stringify({ at: Date.now(), fid: 'F1' }))
      // `loadUser` skips without an endpoint, so `loggedIn` stays false even though the restore rotated
      // and produced a token for exactly the session the note names.
      initSession.mockImplementationOnce(async () => {
        useLukkSecret('access').value = `h.${Buffer.from(JSON.stringify({ sub: 1, fid: 'F1' })).toString('base64url')}.s`
      })

      await run()

      expect(logout).toHaveBeenCalledOnce()
    })

    it('keeps a newer session the cookie holds by now — from another tab, an SSO callback, anywhere — and drops the note', async () => {
      vi.stubGlobal('sessionStorage', fakeStorage)
      notePendingLogout('/', 'F1')
      restoresAs('F2')
      const announce = vi.fn()
      restoreState(__test.nuxtApp).announce = announce

      await run()

      expect(logout).not.toHaveBeenCalled()
      expect(store.has('lukk:logging-out:/')).toBe(false)
      expect(announce).not.toHaveBeenCalled() // that sign-in announced itself
    })

    it('never matches a family-bound logout to a restored token without a family', async () => {
      vi.stubGlobal('sessionStorage', fakeStorage)
      const requestedAt = Date.now()
      // JSON.stringify serializes a missing array element as null. Even a note
      // matching that digest cannot identify the session without a fid claim.
      const familyHash = createHash('sha256').update(JSON.stringify(['/', requestedAt, null])).digest('base64url')
      store.set('lukk:logging-out:/', JSON.stringify({ requestedAt, familyHash }))
      initSession.mockImplementationOnce(async () => {
        loggedIn.value = true
        useLukkSecret('access').value = jwt({ sub: 1 })
      })

      await run()

      expect(initSession).toHaveBeenCalledOnce()
      expect(logout).not.toHaveBeenCalled()
      expect(store.has('lukk:logging-out:/')).toBe(false)
    })

    it('drops the note when there was no session left to restore — and tells other tabs, which still show the account', async () => {
      vi.stubGlobal('sessionStorage', fakeStorage)
      store.set('lukk:logging-out:/', JSON.stringify({ at: Date.now(), fid: 'F1' }))
      restoresAs(undefined)
      const announce = vi.fn()
      restoreState(__test.nuxtApp).announce = announce

      await run()

      expect(logout).not.toHaveBeenCalled()
      expect(store.has('lukk:logging-out:/')).toBe(false)
      expect(announce).toHaveBeenCalledOnce()
    })

    it('drops the note of a session already gone even when no other tab is listening', async () => {
      vi.stubGlobal('sessionStorage', fakeStorage)
      store.set('lukk:logging-out:/', JSON.stringify({ at: Date.now(), fid: 'F1' }))
      restoresAs(undefined)

      await run()

      expect(store.has('lukk:logging-out:/')).toBe(false)
      expect(useState<boolean>(READY_KEY, () => false).value).toBe(true)
    })

    it('keeps the note when the restore couldn\'t tell (lukk unreachable), for the next load within its minute', async () => {
      vi.stubGlobal('sessionStorage', fakeStorage)
      store.set('lukk:logging-out:/', JSON.stringify({ at: Date.now(), fid: 'F1' }))
      initSession.mockImplementationOnce(async () => { restoreFailed.value = true })

      await run()

      expect(logout).not.toHaveBeenCalled()
      expect(store.has('lukk:logging-out:/')).toBe(true)
    })
  })

  describe('BFF mode', () => {
    const run = () => (sessionPlugin as unknown as () => Promise<void>)()
    afterEach(() => { vi.unstubAllGlobals(); store.clear() })

    /** A document whose jar keeps name=value and records every write. */
    function jar(initial: Record<string, string>) {
      const cookies = new Map(Object.entries(initial))
      const writes: string[] = []
      vi.stubGlobal('document', {
        get cookie() { return [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
        set cookie(line: string) {
          writes.push(line)
          const [name, value] = line.split(';')[0]!.split('=') as [string, string]
          if (line.includes('Max-Age=0')) cookies.delete(name)
          else cookies.set(name, value)
        },
      })
      return { cookies, writes }
    }

    it('finishes a logout the server couldn\'t — its note is still pending — without holding startup, renewing the note\'s minute first', async () => {
      __test.runtimeConfig.public.lukk = { mode: 'bff', logoutCookie: '__Host-lukk-logout' }
      const askedAt = Date.now() - 30_000 // the logout was asked for on the PREVIOUS page
      const { writes } = jar({ 'theme': 'dark', '__Host-lukk-logout': String(askedAt) })
      let finishing: number | undefined
      logout.mockImplementationOnce(() => { finishing = restoreState(__test.nuxtApp).finishingLogout; return new Promise(() => {}) }) // lukk hanging

      await run()

      // A fresh minute, carrying the ORIGINAL time — not this page load's. `expect.any(Number)` here
      // passed for `0`, which `askedAt = finishing ?? Date.now()` keeps (`??`, not `||`), and
      // `signedInSince(scope, 0)` is then always true: every logout moot, never sent.
      expect(writes).toEqual([`__Host-lukk-logout=${askedAt}; Path=/; Max-Age=60; SameSite=Strict; Secure`])
      expect(logout).toHaveBeenCalledOnce()
      expect(finishing).toBe(askedAt)
      expect(initSession).not.toHaveBeenCalled()
      expect(useState<boolean>(READY_KEY, () => false).value).toBe(true)
    })

    it('falls back to this page\'s clock for a note written before notes carried a time', async () => {
      // A browser mid-upgrade still holds `=1`. It must not read as 1970, which would make every sign-in
      // ever recorded count as "since this logout" and stand every logout down.
      __test.runtimeConfig.public.lukk = { mode: 'bff', logoutCookie: '__Host-lukk-logout' }
      const { writes } = jar({ '__Host-lukk-logout': '1' })
      const before = Date.now()
      let finishing: number | undefined
      logout.mockImplementationOnce(() => { finishing = restoreState(__test.nuxtApp).finishingLogout; return new Promise(() => {}) })

      await run()

      expect(finishing).toBeGreaterThanOrEqual(before)
      expect(writes).toEqual([`__Host-lukk-logout=${finishing}; Path=/; Max-Age=60; SameSite=Strict; Secure`])
    })

    it('restores the newer session once that logout stood down for it, and swallows a failure', async () => {
      __test.runtimeConfig.public.lukk = { mode: 'bff', logoutCookie: '__Host-lukk-logout' }
      jar({ '__Host-lukk-logout': '1' })
      logout.mockImplementationOnce(async () => { restoreState(__test.nuxtApp).logoutStoodDown = true })

      await run()
      await vi.waitFor(() => expect(initSession).toHaveBeenCalledOnce())
      expect(restoreState(__test.nuxtApp).logoutStoodDown).toBe(false)

      initSession.mockClear()
      logout.mockResolvedValueOnce(undefined) // sent: nothing to restore
      await run()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(initSession).not.toHaveBeenCalled()

      logout.mockRejectedValueOnce({ status: 503 })
      await expect(run()).resolves.toBeUndefined()
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    it('restores nothing, and tells other tabs, when the server finished the logout for this page — then drops its answer', async () => {
      __test.runtimeConfig.public.lukk = { mode: 'bff', logoutCookie: '__Host-lukk-logout', signedOutCookie: '__Host-lukk-signed-out' }
      const { cookies } = jar({ 'theme': 'dark', '__Host-lukk-signed-out': '1' })
      const announce = vi.fn()
      restoreState(__test.nuxtApp).announce = announce

      await run()

      expect(initSession).not.toHaveBeenCalled()
      expect(logout).not.toHaveBeenCalled()
      expect(announce).toHaveBeenCalledOnce()
      expect(cookies.has('__Host-lukk-signed-out')).toBe(false)
    })

    it('reads no logout cookies in direct mode, even when some are configured', async () => {
      // The cookie note belongs to the BFF's server; in direct mode the per-tab note is what counts.
      __test.runtimeConfig.public.lukk = { mode: 'direct', logoutCookie: '__Host-lukk-logout', signedOutCookie: '__Host-lukk-signed-out' }
      const { cookies } = jar({ '__Host-lukk-logout': String(Date.now()), '__Host-lukk-signed-out': '1' })
      const announce = vi.fn()
      restoreState(__test.nuxtApp).announce = announce

      await run()

      expect(logout).not.toHaveBeenCalled()
      expect(announce).not.toHaveBeenCalled()
      expect(cookies.has('__Host-lukk-signed-out')).toBe(true)
      expect(initSession).toHaveBeenCalledOnce()
    })

    it('restores as usual when the signed-out answer is configured but not on this request', async () => {
      __test.runtimeConfig.public.lukk = { mode: 'bff', logoutCookie: '__Host-lukk-logout', signedOutCookie: '__Host-lukk-signed-out' }
      jar({ theme: 'dark' })
      const announce = vi.fn()
      restoreState(__test.nuxtApp).announce = announce

      await run()

      expect(announce).not.toHaveBeenCalled()
      expect(initSession).toHaveBeenCalledOnce()
    })

    it('still resolves the session when no other tab is listening for the announcement', async () => {
      // `announce` is wired by the client plugin only where tabs can talk (BroadcastChannel); without it
      // the signed-out answer must still settle this page rather than throw out of the restore.
      __test.runtimeConfig.public.lukk = { mode: 'bff', logoutCookie: '__Host-lukk-logout', signedOutCookie: '__Host-lukk-signed-out' }
      const { cookies } = jar({ '__Host-lukk-signed-out': '1' })

      await run()

      expect(cookies.has('__Host-lukk-signed-out')).toBe(false)
      expect(useState<boolean>(READY_KEY, () => false).value).toBe(true)
      expect(initSession).not.toHaveBeenCalled()
    })

    it('restores as usual without the note cookie — a per-tab note isn\'t read in BFF mode', async () => {
      __test.runtimeConfig.public.lukk = { mode: 'bff', logoutCookie: '__Host-lukk-logout' }
      vi.stubGlobal('document', { cookie: 'theme=dark' })
      vi.stubGlobal('sessionStorage', fakeStorage)
      store.set('lukk:logging-out:/', JSON.stringify({ at: Date.now() }))

      await run()

      expect(logout).not.toHaveBeenCalled()
      expect(initSession).toHaveBeenCalledOnce()
    })
  })
})

describe('session.client plugin — readiness', () => {
  const run = () => (sessionPlugin as unknown as () => Promise<void>)()
  const ready = () => useState<boolean>(READY_KEY, () => false)

  it('marks the session resolved once the restore settles', async () => {
    await run()
    expect(ready().value).toBe(true)
    // The app-scoped copy too — the one `clearNuxtState()` cannot reset.
    expect(restoreState(__test.nuxtApp).restored.value).toBe(true)
  })

  it('still restores when a cached payload claims ready but nobody is signed in', async () => {
    // `ready` alone must never short-circuit the client restore: only a hydrated USER does. A payload
    // served from a shared cache could carry a stale `ready`, and skipping on it would strand a
    // signed-in visitor as anonymous.
    ready().value = true
    await run()
    expect(initSession).toHaveBeenCalledOnce()
  })

  it('is NOT resolved while the restore is still in flight', async () => {
    // A waiter released before the refresh returns would read `loggedIn: false` for a signed-in
    // visitor — the exact ambiguity the flag exists to remove.
    let finish!: () => void
    initSession.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve }))

    const pending = run()
    // A MACROtask, not one microtask: setting `ready` a few ticks early — still mid-restore — passed
    // a single `await Promise.resolve()`.
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(ready().value).toBe(false)
    expect(restoreState(__test.nuxtApp).started).toBe(true)
    expect(restoreState(__test.nuxtApp).restored.value).toBe(false)

    finish()
    await pending
    expect(ready().value).toBe(true)
  })

  it('marks it resolved when SSR already hydrated the user, without a restore', async () => {
    loggedIn.value = true
    await run()
    expect(initSession).not.toHaveBeenCalled()
    expect(ready().value).toBe(true)
  })

  it('still marks it resolved when the restore throws, so no waiter hangs', async () => {
    // A settled-as-signed-out session is recoverable; a `whenReady()` that never resolves is not.
    initSession.mockRejectedValueOnce(new Error('boom'))

    await expect(run()).rejects.toThrow('boom')
    expect(ready().value).toBe(true)
  })
})

describe('keeping abilities in step with a refreshed token', () => {
  function boot() {
    __test.runtimeConfig.public.lukk = { mode: 'direct', baseURL: 'https://api/auth', confirmationHeader: 'X-Lukk-Confirmation' }

    return (clientPlugin as unknown as () => { provide: { lukkRefresh: () => Promise<unknown> } })()
  }

  it('reloads the user after a refresh, so a re-derived grant reaches the UI', async () => {
    // Abilities are re-derived on EVERY mint server-side — that is what makes revoking one take
    // effect within `access_ttl`. The client only learns a grant through the user resource, so
    // without this a refreshed token carried a new grant while the UI still rendered from the old
    // one: a control stayed visible until it 403'd, or a newly-granted one stayed hidden.
    user.value = { abilities: ['orders.read'] }
    const { provide } = boot()

    await provide.lukkRefresh()
    await Promise.resolve() // the resync is fire-and-forget, so let its microtask run

    expect(fetchUser).toHaveBeenCalledOnce()
  })

  it('does not reload the user for an app that does not use abilities', async () => {
    // An absent `abilities` key means the server doesn't publish them; that app must not pay an
    // extra request on every refresh for a feature it never turned on.
    user.value = {}
    const { provide } = boot()

    await provide.lukkRefresh()
    await Promise.resolve()

    expect(fetchUser).not.toHaveBeenCalled()
  })

  it('reloads the user when the refreshed token belongs to a different account than the one on screen', async () => {
    // Another tab signed in, or a refresh outlived this tab's handover: the shared refresh cookie now
    // belongs to someone else, and without this the tab kept one account's name while acting as another.
    const token = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.s`
    user.value = {} // an app that does not use abilities
    restoreState(__test.nuxtApp).subject = 'A'
    const { provide } = boot()

    captured.client!.refreshTokens.mockResolvedValueOnce({ access_token: token('A'), expires_in: 900 })
    await provide.lukkRefresh()
    await Promise.resolve()
    expect(fetchUser).not.toHaveBeenCalled()

    captured.client!.refreshTokens.mockResolvedValueOnce({ access_token: token('B'), expires_in: 900 })
    await provide.lukkRefresh()
    await Promise.resolve()
    expect(fetchUser).toHaveBeenCalledOnce()
  })

  it('reloads on every switch, not only the first — the re-entry guard is released after each', async () => {
    const token = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.s`
    user.value = {}
    restoreState(__test.nuxtApp).subject = 'A'
    fetchUser.mockResolvedValue(undefined)
    const { provide } = boot()

    captured.client!.refreshTokens.mockResolvedValueOnce({ access_token: token('B'), expires_in: 900 })
    await provide.lukkRefresh()
    await new Promise(resolve => setTimeout(resolve, 0))
    captured.client!.refreshTokens.mockResolvedValueOnce({ access_token: token('C'), expires_in: 900 })
    await provide.lukkRefresh()
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(fetchUser).toHaveBeenCalledTimes(2)
  })

  it('does not re-enter while its own user reload triggers another refresh', async () => {
    // `fetchUser`'s own 401 refreshes again; without the guard that refresh reloaded again, and again.
    const token = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.s`
    user.value = { abilities: ['orders.read'] }
    const { provide } = boot()
    // Capped here, so a broken guard fails this assertion instead of looping forever and freezing the run.
    let depth = 0
    fetchUser.mockImplementation(async () => { if (++depth < 5) await provide.lukkRefresh() })
    captured.client!.refreshTokens.mockResolvedValue({ access_token: token('A'), expires_in: 900 })

    await provide.lukkRefresh()
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(fetchUser).toHaveBeenCalledOnce()
  })

  it('does not treat a token without a subject as a switch', async () => {
    user.value = {}
    restoreState(__test.nuxtApp).subject = 'A'
    const { provide } = boot()

    captured.client!.refreshTokens.mockResolvedValueOnce({ access_token: 'not-a-jwt', expires_in: 900 })
    await provide.lukkRefresh()
    await Promise.resolve()

    expect(fetchUser).not.toHaveBeenCalled()
  })

  it('does not treat an unknown subject as a switch', async () => {
    user.value = {}
    const { provide } = boot() // no subject recorded (BFF, or a token without `sub`)

    captured.client!.refreshTokens.mockResolvedValueOnce({ access_token: `h.${Buffer.from('{"sub":"B"}').toString('base64url')}.s`, expires_in: 900 })
    await provide.lukkRefresh()
    await Promise.resolve()

    expect(fetchUser).not.toHaveBeenCalled()
  })

  it('does not reload the user when nobody is signed in', async () => {
    const { provide } = boot()

    await provide.lukkRefresh()
    await Promise.resolve()

    expect(fetchUser).not.toHaveBeenCalled()
  })
})

describe('client plugin — Nuxt\'s reload state (`experimental.restoreState`)', () => {
  // A chunk error or a new deploy's manifest makes Nuxt reload the page with `persistState`: the whole
  // `payload.state` goes to sessionStorage, and with `restoreState` on it is assigned back at `app:mounted` —
  // AFTER lukk restored the session. A stale `lukk:user` (another account, or nobody since a logout),
  // `lukk:confirmed` (a step-up the session no longer has) or `lukk:ready` then overwrote the fresh state.
  const store = new Map<string, string>()
  const fakeSession = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v) }, removeItem: (k: string) => { store.delete(k) } }
  afterEach(() => { vi.unstubAllGlobals(); store.clear() })
  const boot = () => { (clientPlugin as unknown as () => unknown)() }

  it('drops lukk\'s session state from the saved snapshot before Nuxt restores it — keeping form drafts and the app\'s own', () => {
    vi.stubGlobal('sessionStorage', fakeSession)
    store.set('nuxt:reload:state', JSON.stringify({ state: {
      '$slukk:user': { id: 'A' },
      '$slukk:ready': true,
      '$slukk:confirmed': true,
      '$slukk:confirm-required': true,
      '$slukk:restore-failed': false,
      '$slukk:form:signup': { email: 'draft@example.com' },
      '$scart': ['item'],
    } }))

    boot()

    expect(JSON.parse(store.get('nuxt:reload:state')!)).toEqual({ state: {
      '$slukk:form:signup': { email: 'draft@example.com' },
      '$scart': ['item'],
    } })
  })

  it('leaves no snapshot, a malformed one, or no sessionStorage at all alone', () => {
    vi.stubGlobal('sessionStorage', fakeSession)
    expect(boot).not.toThrow()
    expect(store.has('nuxt:reload:state')).toBe(false)
    store.set('nuxt:reload:state', '{not json')
    expect(boot).not.toThrow()
    expect(store.get('nuxt:reload:state')).toBe('{not json')
    store.set('nuxt:reload:state', JSON.stringify({ other: 1 }))
    boot()
    expect(store.get('nuxt:reload:state')).toBe(JSON.stringify({ other: 1 }))
    vi.stubGlobal('sessionStorage', undefined)
    expect(boot).not.toThrow()
  })
})
