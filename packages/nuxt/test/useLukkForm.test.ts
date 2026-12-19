import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LukkError } from 'lukk-core'

// useLukkForm submits through useLukkFetch — mock it with a controllable fake.
const { api } = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('../src/runtime/composables/useLukkFetch', () => ({ useLukkFetch: () => api }))

// eslint-disable-next-line import/first
import { useLukkForm } from '../src/runtime/composables/useLukkForm'
// eslint-disable-next-line import/first
import { useState } from './mocks/imports'

const val422 = (errors: Record<string, string[]>): LukkError => ({ status: 422, message: 'The given data was invalid.', errors })

beforeEach(() => {
  api.mockReset().mockResolvedValue({ ok: true })
  // A single character enumerates to itself. Catch accidental recursion into
  // strings in both file detection and multipart encoding at the first descent.
  for (const method of ['values', 'entries'] as const) {
    const enumerate = Object[method]
    vi.spyOn(Object, method).mockImplementation((value) => {
      if (typeof value === 'string') throw new TypeError('Form strings are leaves')
      return enumerate(value)
    })
  }
})

afterEach(() => vi.restoreAllMocks())

describe('useLukkForm', () => {
  it('starts from the initial data, clean and idle', () => {
    const form = useLukkForm({ email: 'a@b.c', password: '' })
    expect(form.data).toEqual({ email: 'a@b.c', password: '' })
    expect(form.errors).toEqual({})
    expect(form.processing).toBe(false)
    expect(form.hasErrors).toBe(false)
  })

  it('post sends the data as the body and returns the parsed response', async () => {
    const form = useLukkForm({ email: 'e', password: 'p' })
    const result = await form.post('/register')
    expect(api).toHaveBeenCalledWith('/register', expect.objectContaining({ method: 'post', body: { email: 'e', password: 'p' } }))
    expect(result).toEqual({ ok: true })
  })

  it('get sends the data as the query string', async () => {
    const form = useLukkForm({ q: 'term', page: 2 })
    await form.get('/search')
    expect(api).toHaveBeenCalledWith('/search', expect.objectContaining({ method: 'get', query: { q: 'term', page: 2 } }))
  })

  it('routes put/patch/delete and merges per-submit options', async () => {
    const form = useLukkForm({ name: 'x' })
    await form.put('/a', { headers: { 'x-h': '1' } })
    await form.patch('/b')
    await form.delete('/c')
    expect(api).toHaveBeenNthCalledWith(1, '/a', expect.objectContaining({ method: 'put', body: { name: 'x' }, headers: { 'x-h': '1' } }))
    expect(api).toHaveBeenNthCalledWith(2, '/b', expect.objectContaining({ method: 'patch', body: { name: 'x' } }))
    expect(api).toHaveBeenNthCalledWith(3, '/c', expect.objectContaining({ method: 'delete', body: { name: 'x' } }))
  })

  it('generic submit sends live (mutated) data', async () => {
    const form = useLukkForm({ name: 'x' })
    form.data.name = 'edited'
    await form.submit('post', '/save')
    expect(api).toHaveBeenCalledWith('/save', expect.objectContaining({ method: 'post', body: { name: 'edited' } }))
  })

  it('toggles processing across the request lifecycle', async () => {
    const form = useLukkForm({ a: 1 })
    let release!: (v: unknown) => void
    api.mockReturnValueOnce(new Promise((r) => { release = r }))

    const pending = form.post('/x')
    expect(form.processing).toBe(true)
    release({ ok: true })
    await pending
    expect(form.processing).toBe(false)
  })

  it('maps a 422 bag onto per-field errors (first message) and rethrows', async () => {
    const form = useLukkForm({ email: '', password: '' })
    api.mockRejectedValueOnce(val422({ email: ['Email is required.', 'and taken'], password: ['Too short.'] }))

    await expect(form.post('/register')).rejects.toMatchObject({ status: 422 })
    expect(form.errors).toEqual({ email: 'Email is required.', password: 'Too short.' })
    expect(form.hasErrors).toBe(true)
    expect(form.processing).toBe(false) // reset even on failure
  })

  it('clears previous errors before each submit (clear-then-set)', async () => {
    const form = useLukkForm({ email: '' })
    api.mockRejectedValueOnce(val422({ email: ['First.'] }))
    await expect(form.post('/x')).rejects.toBeTruthy()
    expect(form.errors.email).toBe('First.')

    // A clean second submit wipes the stale error.
    await form.post('/x')
    expect(form.errors).toEqual({})
    expect(form.hasErrors).toBe(false)
  })

  it('leaves errors untouched and still resets processing on a non-validation failure', async () => {
    const form = useLukkForm({ email: '' })
    form.setError('email', 'stale')
    api.mockRejectedValueOnce({ status: 500, message: 'Server error' } satisfies LukkError)

    await expect(form.post('/x')).rejects.toMatchObject({ status: 500 })
    // clearErrors ran (clear-then-set), and no 422 bag → nothing re-set.
    expect(form.errors).toEqual({})
    expect(form.processing).toBe(false)
  })

  it('tolerates a thrown null / non-object rejection', async () => {
    const form = useLukkForm({ a: 1 })
    api.mockRejectedValueOnce(null)
    await expect(form.post('/x')).rejects.toBeNull()
    expect(form.errors).toEqual({})
  })

  it('ignores a malformed 422 bag (empty/non-array values) without masking the LukkError', async () => {
    const form = useLukkForm({ email: '', name: '' })
    // A non-conforming server: empty array, and a null where a string[] is expected.
    api.mockRejectedValueOnce(val422({ email: [], name: null as unknown as string[] }))

    await expect(form.post('/x')).rejects.toMatchObject({ status: 422 }) // original error, not a TypeError
    expect(form.errors).toEqual({}) // no phantom keys
    expect(form.hasErrors).toBe(false)
    expect(form.processing).toBe(false)
  })

  it('setError accepts a single field or a whole bag', () => {
    const form = useLukkForm({ email: '', name: '' })
    form.setError('email', 'Bad email.')
    expect(form.errors).toEqual({ email: 'Bad email.' })
    form.setError({ name: 'Required.', email: 'Taken.' })
    expect(form.errors).toEqual({ email: 'Taken.', name: 'Required.' })
    expect(form.hasErrors).toBe(true)
  })

  it('clearErrors clears named fields, or all when called bare', () => {
    const form = useLukkForm({ email: '', name: '' })
    form.setError({ email: 'e', name: 'n' })
    form.clearErrors('email')
    expect(form.errors).toEqual({ name: 'n' })
    form.clearErrors()
    expect(form.errors).toEqual({})
  })

  it('reset restores named fields, or everything by default, with an independent deep copy', () => {
    const form = useLukkForm({ email: 'init', profile: { name: 'Ada' } })
    form.data.email = 'changed'
    form.data.profile.name = 'Bob'

    form.reset('email')
    expect(form.data.email).toBe('init')
    expect(form.data.profile.name).toBe('Bob') // untouched — only `email` reset

    form.reset()
    expect(form.data).toEqual({ email: 'init', profile: { name: 'Ada' } })

    // The restored nested object is a fresh clone, not the initial reference.
    form.data.profile.name = 'Cy'
    form.reset()
    expect(form.data.profile.name).toBe('Ada')
  })

  it('reset ignores an unknown field name (no undefined key injected)', () => {
    const form = useLukkForm({ email: 'init' })
    ;(form.reset as (...f: string[]) => void)('nope') // bypass keyof T via cast
    expect(form.data).toEqual({ email: 'init' }) // no `nope: undefined` key added
  })

  it('mutators are chainable (return the form)', () => {
    const form = useLukkForm({ a: '', b: '' })
    expect(form.setError('a', 'x')).toBe(form)
    expect(form.setError({ b: 'y' })).toBe(form)
    expect(form.clearErrors('a')).toBe(form)
    expect(form.reset()).toBe(form)
    expect(form.resetAndClearErrors()).toBe(form)
    expect(form.transform(d => d)).toBe(form)
    expect(form.defaults()).toBe(form)
  })

  it('resetAndClearErrors restores data and clears errors together', () => {
    const form = useLukkForm({ email: 'a' })
    form.data.email = 'b'
    form.setError('email', 'oops')
    form.resetAndClearErrors()
    expect(form.data.email).toBe('a')
    expect(form.errors).toEqual({})
  })

  it('tracks isDirty against the current defaults, including nested fields', () => {
    const form = useLukkForm({ email: 'a', profile: { name: 'Ada' } })
    expect(form.isDirty).toBe(false)
    form.data.email = 'b'
    expect(form.isDirty).toBe(true)
    form.reset()
    expect(form.isDirty).toBe(false)
    form.data.profile.name = 'Bob'
    expect(form.isDirty).toBe(true)
  })

  it('transform maps the payload before every submit (and is a no-op until set)', async () => {
    const form = useLukkForm({ password: 'p', password_confirmation: 'p' })
    await form.post('/a') // no transform yet → full data
    expect(api).toHaveBeenLastCalledWith('/a', expect.objectContaining({ method: 'post', body: { password: 'p', password_confirmation: 'p' } }))

    form.transform(d => ({ password: d.password }))
    await form.post('/b')
    expect(api).toHaveBeenLastCalledWith('/b', expect.objectContaining({ method: 'post', body: { password: 'p' } }))
  })

  it('defaults() re-baselines what reset restores to and isDirty compares against', () => {
    const form = useLukkForm({ email: 'a', name: '' })
    form.data.email = 'b'
    form.data.name = 'Ada'
    form.defaults() // baseline := current data
    expect(form.isDirty).toBe(false)

    form.data.email = 'c'
    form.reset('email')
    expect(form.data.email).toBe('b') // the NEW default, not the original 'a'
  })

  it('defaults(field, value) and defaults(bag) set specific baselines', () => {
    const form = useLukkForm({ email: 'a', name: 'x' })
    form.defaults('email', 'new@e.c')
    form.defaults({ name: 'Bob' })
    form.reset()
    expect(form.data).toEqual({ email: 'new@e.c', name: 'Bob' })
  })

  it('sets wasSuccessful/recentlySuccessful on success and clears the latter after the duration', async () => {
    vi.useFakeTimers()
    try {
      const form = useLukkForm({ a: 1 }, { recentlySuccessfulMs: 1000 })
      await form.post('/x')
      expect(form.wasSuccessful).toBe(true)
      expect(form.recentlySuccessful).toBe(true)
      vi.advanceTimersByTime(1000)
      expect(form.recentlySuccessful).toBe(false)
      expect(form.wasSuccessful).toBe(true) // sticks until the next submit
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('resets wasSuccessful at the start of the next submit', async () => {
    const form = useLukkForm({ a: 1 })
    await form.post('/x')
    expect(form.wasSuccessful).toBe(true)

    let release!: (v: unknown) => void
    api.mockReturnValueOnce(new Promise((r) => { release = r }))
    const pending = form.post('/y')
    expect(form.wasSuccessful).toBe(false) // reset at start, before it resolves
    release({ ok: true })
    await pending
    expect(form.wasSuccessful).toBe(true)
  })

  it('re-baselines defaults on success so isDirty clears', async () => {
    const form = useLukkForm({ title: '' })
    form.data.title = 'Hello'
    expect(form.isDirty).toBe(true)
    await form.post('/posts')
    expect(form.isDirty).toBe(false) // rebased to the submitted values
    form.data.title = 'edited'
    form.reset()
    expect(form.data.title).toBe('Hello') // reset now goes to the saved value
  })

  it('lets onSuccess reset a create form (data cleared, baseline follows)', async () => {
    const form = useLukkForm({ title: '' })
    form.data.title = 'Hello'
    await form.post('/posts', { onSuccess: () => form.reset() })
    expect(form.data.title).toBe('') // reset ran in onSuccess (before the rebase)
    expect(form.isDirty).toBe(false)
  })

  it('lets onSuccess call defaults() to own the baseline (skips the auto-rebase)', async () => {
    const form = useLukkForm({ title: 'orig' })
    form.data.title = 'edited'
    await form.post('/x', { onSuccess: () => form.defaults('title', 'custom') })
    form.reset()
    expect(form.data.title).toBe('custom') // auto-rebase skipped; explicit default won
  })

  it('fires onSuccess with the result and onFinish on success', async () => {
    const form = useLukkForm({ a: 1 })
    const onSuccess = vi.fn()
    const onFinish = vi.fn()
    api.mockResolvedValueOnce({ id: 7 })
    await form.post('/x', { onSuccess, onFinish })
    expect(onSuccess).toHaveBeenCalledWith({ id: 7 })
    expect(onFinish).toHaveBeenCalledOnce()
  })

  it('fires onError with the LukkError and onFinish on failure, then rethrows', async () => {
    const form = useLukkForm({ email: '' })
    const onError = vi.fn()
    const onFinish = vi.fn()
    api.mockRejectedValueOnce(val422({ email: ['bad'] }))
    await expect(form.post('/x', { onError, onFinish })).rejects.toMatchObject({ status: 422 })
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ status: 422 }))
    expect(onFinish).toHaveBeenCalledOnce()
    expect(form.errors.email).toBe('bad')
  })

  it('still runs onFinish (and rethrows) when onSuccess throws', async () => {
    const form = useLukkForm({ a: 1 })
    const onFinish = vi.fn()
    const boom = new Error('handler blew up')
    await expect(form.post('/x', { onSuccess: () => { throw boom }, onFinish })).rejects.toBe(boom)
    expect(onFinish).toHaveBeenCalledOnce()
    expect(form.processing).toBe(false) // not left stuck
  })

  it('ignores defaults() for a key not present in data (no phantom key, isDirty stays honest)', () => {
    const form = useLukkForm({ a: 1 })
    ;(form.defaults as (f: string, v: unknown) => void)('b', 2) // unknown field via cast
    ;(form.defaults as (bag: Record<string, unknown>) => void)({ c: 3 }) // unknown in a bag
    expect(form.isDirty).toBe(false) // baseline still just { a: 1 }
    form.reset()
    expect(form.data).toEqual({ a: 1 }) // no b/c drifted into data
  })

  it('auto-sends multipart/form-data when a field holds a File, flattening nested keys', async () => {
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' })
    const form = useLukkForm({ title: 'Hi', published: true, avatar: file, tags: ['a', 'b'], meta: { views: 3 } })
    await form.post('/posts')

    const body = (api.mock.calls.at(-1)![1] as { body: unknown }).body
    expect(body).toBeInstanceOf(FormData)
    const fd = body as FormData
    expect(fd.get('title')).toBe('Hi')
    expect(fd.get('published')).toBe('1') // boolean → Laravel truthiness
    expect(fd.get('avatar')).toBeInstanceOf(File)
    expect((fd.get('avatar') as File).name).toBe('note.txt')
    expect(fd.get('tags[0]')).toBe('a')
    expect(fd.get('tags[1]')).toBe('b')
    expect(fd.get('meta[views]')).toBe('3') // nested object → bracket key
  })

  it('serializes File, Blob, Date, booleans, null, arrays and nested objects into FormData', async () => {
    const doc = new File(['d'], 'd.pdf')
    const blob = new Blob(['x'], { type: 'text/plain' })
    const when = new Date('2020-01-02T03:04:05.000Z')
    const form = useLukkForm({
      docs: [doc], // a File nested in an array
      raw: blob, // a bare Blob (no filename)
      when, // Date → ISO string
      note: null, // null → ''
      flag: false, // boolean → '0'
      nested: { inner: 'v' }, // nested object → bracket key
    })
    await form.post('/x')

    const fd = (api.mock.calls.at(-1)![1] as { body: FormData }).body
    expect(fd).toBeInstanceOf(FormData)
    expect((fd.get('docs[0]') as File).name).toBe('d.pdf')
    expect(fd.get('raw')).toBeInstanceOf(Blob)
    expect(fd.get('when')).toBe('2020-01-02T03:04:05.000Z')
    expect(fd.get('note')).toBe('')
    expect(fd.get('flag')).toBe('0')
    expect(fd.get('nested[inner]')).toBe('v')
  })

  it('passes File/Blob fields by reference (no byte-copy) through construction, reset, and the success rebase', async () => {
    const file = new File(['x'], 'a.txt')
    const form = useLukkForm({ avatar: file, name: '' })
    expect(form.data.avatar).toBe(file) // construction cloned the data but not the File
    form.data.name = 'edited'
    form.reset()
    expect(form.data.avatar).toBe(file) // reset restored the same reference
    await form.post('/x') // success rebases the baseline
    form.reset()
    expect(form.data.avatar).toBe(file) // still the same File, never byte-copied
  })

  it('sends multipart when forceFormData is set, even without a file', async () => {
    const form = useLukkForm({ name: 'x' })
    await form.post('/a', { forceFormData: true })
    const body = (api.mock.calls.at(-1)![1] as { body: unknown }).body
    expect(body).toBeInstanceOf(FormData)
    expect((body as FormData).get('name')).toBe('x')
  })

  it('keeps a JSON body when there are no files and forceFormData is off', async () => {
    const form = useLukkForm({ name: 'x' })
    await form.post('/a')
    expect((api.mock.calls.at(-1)![1] as { body: unknown }).body).toEqual({ name: 'x' })
  })

  it('passes an AbortSignal and cancel() aborts it', async () => {
    const form = useLukkForm({ a: 1 })
    api.mockImplementationOnce((_url: string, opts: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      }),
    )
    const pending = form.post('/slow')
    form.cancel()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(form.processing).toBe(false)
  })

  it('rejects a cancelled submit with the AbortError itself — through real ofetch, which wraps it in a FetchError', async () => {
    // ofetch rejects an aborted request with its own FetchError, the AbortError only on `.cause`; the
    // docblock promised an AbortError, and `error.name === 'AbortError'` never matched.
    const { createFetch, Headers: OFetchHeaders } = await import('ofetch')
    const { createLukkFetch } = await import('../src/runtime/utils/create-lukk-fetch')
    const real = createLukkFetch({
      baseURL: '/api',
      isServer: false,
      canRefresh: false,
      getCookieHeader: () => undefined,
      getBearer: () => null,
      getConfirmation: () => null,
      confirmationHeader: 'X-Lukk-Confirmation',
      refresh: vi.fn(),
      onRedirect: vi.fn(),
      fetchImpl: createFetch({
        // Like fetch: an already-aborted signal rejects at once, a later abort when it comes.
        fetch: ((_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
          if (init?.signal?.aborted) return reject(init.signal.reason)
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
        })) as typeof globalThis.fetch,
        Headers: OFetchHeaders as unknown as typeof globalThis.Headers,
      }) as never,
    })
    api.mockImplementationOnce((url: string, opts: object) => real(url, opts as never))
    const onError = vi.fn()
    const form = useLukkForm({ a: 1 })

    const pending = form.post('/slow', { onError })
    form.cancel()

    const error = await pending.catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DOMException)
    expect((error as DOMException).name).toBe('AbortError')
    expect(onError).toHaveBeenCalledWith(error)
  })

  it('leaves any other failure as it came — a timeout is not a cancel', async () => {
    const timedOut = Object.assign(new Error('[POST] "/x": <no response> timeout'), { cause: new DOMException('timed out', 'TimeoutError') })
    api.mockRejectedValueOnce(timedOut)
    await expect(useLukkForm({ a: 1 }).post('/x')).rejects.toBe(timedOut)
  })

  it('still runs onFinish when onError throws — it is the finally-hook', async () => {
    api.mockRejectedValueOnce(val422({ name: ['Required.'] }))
    const onFinish = vi.fn()
    const form = useLukkForm({ name: '' })

    await expect(form.post('/x', { onError: () => { throw new Error('from the hook') }, onFinish })).rejects.toThrow('from the hook')
    expect(onFinish).toHaveBeenCalledOnce()
  })

  it('nestedErrors expands Laravel dotted keys into a nested object (flat errors still work)', async () => {
    const form = useLukkForm({ name: '', address: { street: '', city: '' } })
    api.mockRejectedValueOnce(val422({ 'name': ['Required.'], 'address.street': ['Street.'], 'address.city': ['City.'] }))
    await expect(form.post('/x')).rejects.toBeTruthy()

    expect(form.errors['address.street']).toBe('Street.') // flat map unchanged
    expect(form.nestedErrors.name).toBe('Required.')
    const address = form.nestedErrors.address as Record<string, string>
    expect(address.street).toBe('Street.') // `address` node created for street…
    expect(address.city).toBe('City.') // …reused for the second key
  })

  it('nestedErrors is empty when there are no errors', () => {
    expect(Object.keys(useLukkForm({ a: 1 }).nestedErrors)).toHaveLength(0)
  })

  it('nestedErrors does not throw when a key is both a leaf and a parent (conflicting rules)', async () => {
    const form = useLukkForm({ a: 1 })
    // Laravel can emit both `items` and `items.0.name`; the deeper key wins the node, no throw.
    api.mockRejectedValueOnce(val422({ 'items': ['Must be an array.'], 'items.0.name': ['Required.'] }))
    await expect(form.post('/x')).rejects.toBeTruthy()
    expect(() => form.nestedErrors).not.toThrow()
    expect((form.nestedErrors.items as Record<string, Record<string, string>>)['0'].name).toBe('Required.')
  })

  it('nestedErrors cannot pollute Object.prototype via a hostile 422 key', async () => {
    const form = useLukkForm({ a: 1 })
    api.mockRejectedValueOnce(val422({ '__proto__.polluted': ['x'], 'constructor.prototype.p2': ['y'] }))
    await expect(form.post('/x')).rejects.toBeTruthy()
    // The dangerous keys land as harmless own props on null-prototype nodes, not on the global.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(({} as Record<string, unknown>).p2).toBeUndefined()
  })

  it('keeps a remembered draft in its own namespace — a key can never alias lukk\'s (or the app\'s) state', () => {
    // `useState` keys are global to the app. Unprefixed, `rememberKey: 'lukk:user'` made the draft the
    // signed-in user's state, and any app key could be overwritten the same way.
    const user = useState<unknown>('lukk:user', () => ({ id: 1, name: 'Ada' }))
    const appState = useState<unknown>('cart', () => ['item'])

    const form = useLukkForm({ name: '' }, { rememberKey: 'lukk:user' })
    form.data.name = 'Mallory'
    useLukkForm({ items: [] as string[] }, { rememberKey: 'cart' })

    expect(user.value).toEqual({ id: 1, name: 'Ada' })
    expect(appState.value).toEqual(['item'])
    expect(useState('lukk:form:lukk:user', () => null).value).toEqual({ name: 'Mallory' })
  })

  it('rememberKey persists data across instances (survives SPA navigation)', () => {
    const a = useLukkForm({ email: '' }, { rememberKey: 'signup-A' })
    a.data.email = 'draft@x.c'
    // A second mount with the same key (e.g. navigating back) restores the draft.
    const b = useLukkForm({ email: '' }, { rememberKey: 'signup-A' })
    expect(b.data.email).toBe('draft@x.c')
    // A different key is independent; no key is per-instance.
    expect(useLukkForm({ email: '' }, { rememberKey: 'signup-B' }).data.email).toBe('')
    expect(useLukkForm({ email: '' }).data.email).toBe('')
  })
})

describe('hostile validation bag', () => {
  it('ignores a __proto__ / constructor field rather than re-parenting the error bag', async () => {
    // `__proto__` assigns through Vue's reactive proxy to Object.prototype's accessor, which
    // re-parents the bag. Nothing global is polluted, but such a field is never a real validation
    // error — it can only be an attempt.
    const form = useLukkForm({ email: '' })
    api.mockRejectedValueOnce(val422({
      __proto__: [JSON.stringify({ isAdmin: true })],
      constructor: ['x'],
      email: ['Required'],
    }))

    await expect(form.submit('post', '/save')).rejects.toMatchObject({ status: 422 })

    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined()
    expect(form.errors.email).toBe('Required')
    expect(Object.keys(form.errors)).toEqual(['email'])
  })
})

describe('useLukkForm — gaps found by mutation testing', () => {
  const bodyOf = () => api.mock.calls.at(-1)![1]!.body as FormData

  it('starts not successful — neither just now nor recently', () => {
    const form = useLukkForm({ a: 1 })
    expect(form.wasSuccessful).toBe(false)
    expect(form.recentlySuccessful).toBe(false)
  })

  it('never lets a field named __proto__ or constructor into the error bag', async () => {
    // A 422 bag is parsed JSON, where `__proto__` is an ordinary own key. Assigned through Vue's reactive
    // proxy it re-parents the bag; either name can only ever be an attempt, never a real field.
    const form = useLukkForm({ email: '' })
    // An OBJECT message is the dangerous one: a string assigned to `__proto__` is silently ignored, an
    // object becomes the bag's prototype, and every field it names then reads as an error.
    api.mockRejectedValueOnce({ status: 422, message: 'Invalid.', errors: JSON.parse('{"__proto__":[{"password":"inherited"}],"constructor":["y"],"email":["taken"]}') })

    await expect(form.post('/x')).rejects.toMatchObject({ status: 422 })

    expect({ ...form.errors }).toEqual({ email: 'taken' })
    expect(Object.getPrototypeOf(form.errors)).toBe(Object.prototype)
    expect((form.errors as Record<string, unknown>).password).toBeUndefined()
    expect(Object.keys(form.errors)).toEqual(['email'])
  })

  it('restores an array field as an array', () => {
    const form = useLukkForm({ tags: ['a', 'b'] })
    form.data.tags.push('c')
    form.reset()
    expect(Array.isArray(form.data.tags)).toBe(true)
    expect(form.data.tags).toEqual(['a', 'b'])
  })

  it('ignores a reset of a field the form does not have', () => {
    const form = useLukkForm({ a: 1 })
    form.reset('nope' as never)
    expect(Object.keys(form.data)).toEqual(['a'])
  })

  it('switches to multipart when ANY item of a list is a file, keeping the file\'s name', async () => {
    const form = useLukkForm({ docs: [new File(['x'], 'scan.pdf'), 'note'] as unknown[] })
    await form.post('/upload')
    const body = bodyOf()
    expect(body).toBeInstanceOf(FormData)
    expect((body.get('docs[0]') as File).name).toBe('scan.pdf')
    expect(body.get('docs[1]')).toBe('note')
  })

  it('sends null and undefined fields as empty strings in multipart, and handles null in a plain body', async () => {
    const form = useLukkForm({ file: new File(['x'], 'a.txt'), gone: null as string | null, unset: undefined as string | undefined })
    await form.post('/upload')
    expect(bodyOf().get('gone')).toBe('')
    expect(bodyOf().get('unset')).toBe('')

    const plain = useLukkForm({ name: 'x', middle: null as string | null })
    await plain.post('/plain')
    expect(api.mock.calls.at(-1)![1]!.body).toEqual({ name: 'x', middle: null })
  })

  it('does nothing when cancelled before anything was sent', () => {
    expect(() => useLukkForm({ a: 1 }).cancel()).not.toThrow()
  })

  it('is not "recently successful" while a later submit is still out', async () => {
    const form = useLukkForm({ a: 1 })
    await form.post('/x')
    expect(form.recentlySuccessful).toBe(true)

    api.mockImplementationOnce(() => new Promise(() => {}))
    void form.post('/x')
    expect(form.recentlySuccessful).toBe(false)
  })

  it('restarts the "recently successful" window on each success', async () => {
    vi.useFakeTimers()
    try {
      const form = useLukkForm({ a: 1 }, { recentlySuccessfulMs: 1000 })
      await form.post('/x')
      await vi.advanceTimersByTimeAsync(600)
      await form.post('/x')
      await vi.advanceTimersByTimeAsync(600) // past the FIRST window, inside the second
      expect(form.recentlySuccessful).toBe(true)
    }
    finally { vi.useRealTimers() }
  })
})

describe('overlapping submits — the newest one owns the form', () => {
  // An older submit settling late set `processing` false under the newer one, wrote its stale 422 over
  // the newer success, and could no longer be cancelled.
  const hangsUntilAborted = () => api.mockImplementationOnce((_url: string, opts: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
  }))

  it('aborts the previous submit when a new one starts', async () => {
    hangsUntilAborted()
    const form = useLukkForm({ email: 'e' })
    const first = form.post('/a')
    const second = form.post('/b')
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    await second
    expect(form.processing).toBe(false)
    expect(form.wasSuccessful).toBe(true)
  })

  it('ignores a superseded submit that settles anyway — its errors, its processing, its success', async () => {
    // A caller's own signal wins over ours, so the first one cannot be aborted: it settles late.
    let failFirst!: (error: unknown) => void
    api.mockImplementationOnce(() => new Promise((_resolve, reject) => { failFirst = reject }))
    let finishSecond!: (value: unknown) => void
    api.mockImplementationOnce(() => new Promise((resolve) => { finishSecond = resolve }))
    const form = useLukkForm({ email: 'e' })
    const own = new AbortController()

    const first = form.post('/a', { signal: own.signal })
    const second = form.post('/b', { signal: own.signal })
    failFirst(val422({ email: ['stale'] }))
    await expect(first).rejects.toMatchObject({ status: 422 })
    expect(form.processing).toBe(true) // still the second's
    expect(form.errors).toEqual({})

    finishSecond({ ok: true })
    await second
    expect(form.processing).toBe(false)
    expect(form.wasSuccessful).toBe(true)
  })

  it('a stale success does not report the form as succeeded under a newer failure', async () => {
    let finishFirst!: (value: unknown) => void
    api.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve }))
    api.mockImplementationOnce(async () => { throw val422({ email: ['taken'] }) })
    const form = useLukkForm({ email: 'e' })
    const own = new AbortController()

    const first = form.post('/a', { signal: own.signal })
    await expect(form.post('/b', { signal: own.signal })).rejects.toMatchObject({ status: 422 })
    form.data.email = 'changed'
    finishFirst({ ok: true })
    await first

    expect(form.wasSuccessful).toBe(false)
    expect(form.errors).toEqual({ email: 'taken' })
    expect(form.isDirty).toBe(true) // not rebased onto the stale submit
  })
})
