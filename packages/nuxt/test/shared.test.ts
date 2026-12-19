import { describe, expect, it } from 'vitest'
import { confirmationHeaderName, isAuthRejection, isResolvableBase, isSessionCookieName, LUKK_SESSION_COOKIE, redactCredentials, sessionCookieName } from '../src/runtime/shared'

describe('redactCredentials', () => {
  it('omits configuration queries and fragments even in malformed URLs', () => {
    expect(redactCredentials('undefined/auth?code=private')).toBe('undefined/auth')
    expect(redactCredentials('https://u:pw@example.test/a#private')).toBe('https://***@example.test/a')
    expect(redactCredentials('https://user:two words@example.test/a')).toBe('https://***@example.test/a')
  })

  it('masks userinfo, matching the URL parser at the LAST @ before the path', () => {
    expect(redactCredentials('https://user:hunter2@api.example.com/auth')).toBe('https://***@api.example.com/auth')
    // A `@` inside the password is legal; stopping at the first one would leak the rest of it.
    expect(redactCredentials('https://u:p@ss@api.example.com/auth')).toBe('https://***@api.example.com/auth')
    expect(redactCredentials('https://u:p@ss@api.example.com/auth')).not.toContain('ss@api')
  })

  it.each(['?', '#'])('discards the entire malformed credential when %s precedes the @', (delimiter) => {
    expect(redactCredentials(`https://user:private${delimiter}tail@api.test/auth`)).toBe('[redacted]')
    expect(redactCredentials(`https://api.test/path${delimiter}email=foo@bar.test`)).toBe('[redacted]')
  })

  it('leaves a credential-free base untouched', () => {
    expect(redactCredentials('https://api.example.com/auth')).toBe('https://api.example.com/auth')
    expect(redactCredentials('undefined/auth')).toBe('undefined/auth')
  })
})

describe('isResolvableBase', () => {
  it('refuses private URL credentials at request time too', () => {
    expect(isResolvableBase('https://user@api.test')).toBe(false)
    expect(isResolvableBase('http://:secret@api.test')).toBe(false)
  })

  it('accepts an absolute http(s) URL, with or without a path', () => {
    expect(isResolvableBase('https://api.example.com/auth')).toBe(true)
    expect(isResolvableBase('http://localhost:3000')).toBe(true)
  })

  it('rejects the "undefined/..." shape of an unset build-time env var', () => {
    expect(isResolvableBase('undefined/admin/auth')).toBe(false)
  })

  it('rejects a relative path — the server has nothing to resolve it against', () => {
    expect(isResolvableBase('/auth')).toBe(false)
    expect(isResolvableBase('')).toBe(false)
  })

  it('rejects a base missing its scheme, even though `new URL` parses it', () => {
    // `new URL('localhost:3000/auth')` SUCCEEDS — scheme `localhost:`, null origin — so it's the
    // scheme check, not the parse, that catches a base which forgot its `https://`.
    expect(() => new URL('localhost:3000/auth')).not.toThrow()
    expect(isResolvableBase('localhost:3000/auth')).toBe(false)
    expect(isResolvableBase('ftp://files.example.com')).toBe(false)
  })
})

describe('sessionCookieName', () => {
  it('uses the hardened __Host- name when the cookie is Secure', () => {
    expect(sessionCookieName(true)).toBe(LUKK_SESSION_COOKIE)
    expect(LUKK_SESSION_COOKIE).toBe('__Host-lukk-session')
  })

  it('drops the __Host- prefix when Secure is off (dev over http)', () => {
    // __Host- REQUIRES Secure, so a Secure-less cookie must not carry the prefix.
    expect(sessionCookieName(false)).toBe('lukk-session')
  })

  it('inserts a per-app namespace, preserving the __Host- prefix rules', () => {
    expect(sessionCookieName(true, 'admin')).toBe('__Host-lukk-admin-session')
    expect(sessionCookieName(false, 'admin')).toBe('lukk-admin-session')
  })

  it('is unchanged from the default when the namespace is an empty string', () => {
    // An empty string is falsy → no `-<name>` segment, identical to the unnamespaced default.
    expect(sessionCookieName(true, '')).toBe('__Host-lukk-session')
    expect(sessionCookieName(false, '')).toBe('lukk-session')
  })
})

describe('isSessionCookieName', () => {
  it('matches every lukk session cookie name (default + namespaced, Secure + dev)', () => {
    for (const n of ['__Host-lukk-session', 'lukk-session', '__Host-lukk-admin-session', 'lukk-admin-session', 'lukk-a.b_c-session'])
      expect(isSessionCookieName(n)).toBe(true)
  })

  it('does not match a non-lukk or look-alike cookie name', () => {
    for (const n of ['locale', 'lukksession', '__Host-lukk-session-extra', 'session', 'lukk-', 'xlukk-session'])
      expect(isSessionCookieName(n)).toBe(false)
  })
})

describe('confirmationHeaderName', () => {
  it('keeps a usable configured name', () => {
    expect(confirmationHeaderName('X-Step-Up')).toBe('X-Step-Up')
  })

  it('falls back to the default for a name the build could never have seen', () => {
    // Public runtime config, so `NUXT_PUBLIC_LUKK_CONFIRMATION_HEADER` can replace it after the
    // build. An invalid name would make `Headers.set` throw on EVERY proxied request — the whole
    // app API down over a step-up typo — so degrade and lose only step-up.
    expect(confirmationHeaderName('')).toBe('X-Lukk-Confirmation')
    expect(confirmationHeaderName(undefined)).toBe('X-Lukk-Confirmation')
    expect(confirmationHeaderName('X Step Up')).toBe('X-Lukk-Confirmation')
  })

  it('falls back for a header the proxies set themselves, in either collision direction', () => {
    for (const reserved of ['Authorization', 'accept', 'Content-Type', 'cookie', 'Host', 'x-forwarded-for', 'CF-Connecting-IP'])
      expect(confirmationHeaderName(reserved)).toBe('X-Lukk-Confirmation')
  })

  it('falls back for the sealed-session request header of any app, however its cookie is named', () => {
    // h3 reads a session from `x-<cookie name>-session`, and the app-API proxy blanks it.
    for (const reserved of ['x-lukk-session-session', 'X-__Host-lukk-session-session', 'x-lukk-admin-session-session', 'x-lukk-a.b-c-session-session', 'x-lukk-a~b-session-session'])
      expect(confirmationHeaderName(reserved), reserved).toBe('X-Lukk-Confirmation')
  })

  it('does not reserve a name that merely resembles the sealed-session header', () => {
    for (const usable of ['x-x-lukk-session-session', 'x-lukk-session-session-v2', 'x-__secure-lukk-session-session'])
      expect(confirmationHeaderName(usable), usable).toBe(usable)
  })

  it('falls back for a name the transport refuses or drops — one would 502 every proxied request', () => {
    // undici throws on these even with an empty value, and the app-API proxy always sets the header.
    // A browser drops them instead (Fetch's forbidden request-header names), prefixes included.
    const forbidden = [
      'Accept-Charset', 'accept-encoding', 'access-control-request-headers', 'access-control-request-method',
      'Connection', 'content-length', 'cookie2', 'date', 'dnt', 'Expect', 'keep-alive', 'origin', 'referer',
      'set-cookie', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'Proxy-Step-Up', 'sec-step-up',
    ]
    for (const name of forbidden) expect(confirmationHeaderName(name), name).toBe('X-Lukk-Confirmation')
  })

  it('still accepts names that only begin like a forbidden prefix', () => {
    for (const usable of ['x-proxy-step-up', 'secure-step-up', 'proxystep'])
      expect(confirmationHeaderName(usable), usable).toBe(usable)
  })
})

describe('isAuthRejection', () => {
  it('is true only for a 401 or 403, on either error shape', () => {
    expect(isAuthRejection({ status: 401 })).toBe(true) // LukkError
    expect(isAuthRejection({ statusCode: 403 })).toBe(true) // ofetch
  })

  it('is false for anything that does not say "signed out"', () => {
    // 404 and 419 included: a misconfigured endpoint or an expired CSRF token is "could not tell", and
    // reading either as signed out would prompt a signed-in user to log in again.
    for (const e of [{ status: 404 }, { statusCode: 419 }, { status: 429 }, { statusCode: 500 }, { status: 503 }, new TypeError('Failed to fetch'), null, undefined])
      expect(isAuthRejection(e)).toBe(false)
  })
})
