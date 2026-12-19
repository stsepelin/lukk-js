import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { createEvent, setCookie, type H3Event } from 'h3'
import { describe, expect, it } from 'vitest'
import { isSessionCookieName, isSessionPart } from '../src/runtime/shared'
import { openTokenSession, readSessionCookie, replaceRequestCookie } from '../src/runtime/server/session-chunks'
import { readSealedSessionWithId, sessionCookie, sessionSeal } from '../src/runtime/server/sealed-session'
import { withholdSessionCookie } from '../src/runtime/server/ended-sessions'

const name = '__Host-lukk-team-session'
const password = 'p'.repeat(32)
const config = { name, password, cookie: sessionCookie(true, 600), sessionHeader: false, seal: sessionSeal(600) }

function request(parts: string[] = []) {
  const req = new IncomingMessage(new Socket())
  req.headers.cookie = parts.map(c => c.split(';')[0]).join('; ')
  return createEvent(req, new ServerResponse(req))
}

function cookies(event: H3Event): string[] {
  return [event.node.res.getHeader('set-cookie')].flat().map(String)
}

async function mint(size: number) {
  const event = request()
  const s = await openTokenSession(event, config)
  const data = { access: 'A'.repeat(size), refresh: 'private-refresh', confirmation: 'private-step-up', sid: 'stable-session' }
  await s.update(data)
  return { parts: cookies(event), data, id: s.id }
}

describe('sealed BFF session transport', () => {
  it('only treats a leading count from two through six as a split seal', () => {
    for (const first of ['~1~a', '~7~a', '~12~a', 'x~2~a', '~2a']) {
      expect(readSessionCookie(request([`${name}=${first}`, `${name}.1=b`]), name)).toBe(first)
    }
    const parts = [`${name}=~2~a`, `${name}.1=b`, `${name}.2=stale`]
    expect(readSessionCookie(request(parts), name)).toBe('ab')
    expect(readSessionCookie(request([`${name}=~2~a`, `${name}.1=`]), name)).toBeUndefined()
    expect(readSessionCookie(request([`${name}.1=b`]), name)).toBeUndefined()
  })

  it('reserves exactly three bytes for the count in the first cookie', async () => {
    const data = { access: 'a'.repeat(3800) }
    const event = request()
    const fits = await openTokenSession(event, { ...config, name: 's'.repeat(293) })
    await fits.update(data)
    const first = cookies(event)[0]!.split(';')[0]!
    expect(first).toMatch(/^s{293}=~2~.{3800}$/)

    const other = request()
    const tooLong = await openTokenSession(other, { ...config, name: 's'.repeat(294) })
    await expect(tooLong.update(data)).rejects.toThrow('cookie budget')
    expect(other.node.res.hasHeader('set-cookie')).toBe(false)
  })

  it.each([[512, 1], [3800, 2], [4950, 2], [6800, 3]])('round trips a %i character access token in %i protected cookies', async (size, count) => {
    const { parts, data, id } = await mint(size!)
    expect(parts).toHaveLength(count!)
    for (const line of parts) {
      expect(Buffer.byteLength(line)).toBeLessThan(4096)
      expect(line).toContain('HttpOnly')
      expect(line).toContain('Path=/')
      expect(line).toContain('Max-Age=600')
      expect(line).toContain('Secure')
      expect(line).toContain('SameSite=Strict')
      expect(line).not.toContain('Domain=')
      expect(line).not.toContain(data.access)
      expect(line).not.toContain(data.refresh)
      expect(line).not.toContain(data.confirmation)
      expect(isSessionCookieName(line.split('=')[0]!)).toBe(true)
    }
    const next = request(parts.reverse())
    const header = next.node.req.headers.cookie
    expect(await readSealedSessionWithId(next, password, name)).toEqual({ data, id })
    expect(next.node.res.hasHeader('set-cookie')).toBe(false)
    const s = await openTokenSession(next, config)
    expect(s.data).toEqual(data)
    expect(s.id).toBe(id)
    expect(next.node.req.headers.cookie).toBe(header)
    expect(next.node.res.hasHeader('set-cookie')).toBe(false)
  })

  it('carries large access and step-up tokens together and isolates sibling namespaces', async () => {
    const event = request()
    const s = await openTokenSession(event, config)
    const pair = { access: 'a'.repeat(7200), confirmation: 'c'.repeat(7200), refresh: 'private' }
    await s.update(pair)
    const lines = cookies(event)
    expect(lines).toHaveLength(6)
    expect(lines.every(c => c.length < 4096 && isSessionCookieName(c.split('=')[0]!))).toBe(true)
    const sibling = `${name}.1-session`
    expect(isSessionPart(sibling, name)).toBe(false)
    expect(isSessionPart(`${name}.5`, name)).toBe(true)
    expect(isSessionPart(`${name}.10`, name)).toBe(false)
    const next = request([...lines, `${sibling}=sibling`])
    expect((await readSealedSessionWithId(next, password, name)).data).toEqual(pair)
    const rw = await openTokenSession(next, config)
    await rw.clear()
    expect(cookies(next).filter(c => c.includes('Max-Age=0'))).toHaveLength(5)
    expect(cookies(next).join(' ')).not.toContain(sibling)
    setCookie(event, sibling, 'stays')
    withholdSessionCookie(event.node.res, name)
    expect(cookies(event)).toEqual([`${sibling}=stays; Path=/`])
  })

  it('refuses incomplete, modified and mixed fragments without creating a session', async () => {
    const { parts } = await mint(6800)
    const other = await mint(6800)
    for (const invalid of [parts.slice(0, 2), parts.slice(1), [parts[0]!, other.parts[1]!, parts[2]!], [parts[0]!, parts[1]!, `${name}.2=broken`]]) {
      const event = request(invalid)
      expect(await readSealedSessionWithId(event, password, name)).toEqual({ data: {} })
      expect(event.node.res.hasHeader('set-cookie')).toBe(false)
    }
  })

  it('clears obsolete tails on shrink and withholds pending writes and deletions as a unit', async () => {
    const { parts } = await mint(6800)
    const e = request(parts)
    setCookie(e, 'other', 'stays')
    const s = await openTokenSession(e, config)
    await s.update({ access: 'short' })
    expect(cookies(e).filter(c => c.includes('Max-Age=0'))).toHaveLength(2)
    expect((await readSealedSessionWithId(request(cookies(e)), password, name)).data.access).toBe('short')
    withholdSessionCookie(e.node.res, name)
    expect(cookies(e)).toEqual(['other=stays; Path=/'])
    await s.update({ access: 'x'.repeat(6800) })
    expect(cookies(e)).toHaveLength(4)
    withholdSessionCookie(e.node.res, name)
    expect(cookies(e)).toEqual(['other=stays; Path=/'])
  })

  it('replaces all parts for an in-process SSR request while preserving other cookies', async () => {
    const { parts } = await mint(6800)
    const e = request([...parts, 'other=stays'])
    replaceRequestCookie(e, name, 'fresh')
    expect(e.node.req.headers.cookie).toBe(`other=stays; ${name}=fresh`)
    expect(isSessionPart(`${name}.1`, '__Host-lukk-session')).toBe(false)
  })

  it('keeps look-alikes and skips empty pairs when rewriting a request', () => {
    const e = request()
    const lookalikes = [`${name}.0`, `${name}.6`, `${name}x1`, `${name}x.1`, `${name}.1a`, `${'x'.repeat(name.length)}.1`]
    const keep = lookalikes.map(n => `${n}=value`)
    for (const n of lookalikes) expect(isSessionCookieName(n)).toBe(false)
    e.node.req.headers.cookie = ` ; ${keep.join(' ; ')}; ; ${name}.1=old; `
    replaceRequestCookie(e, name, 'a/b')
    expect(e.node.req.headers.cookie).toBe([...keep, `${name}=a%2Fb`].join('; '))
  })

  it('fails closed beyond the combined budget and never sends an oversized cookie', async () => {
    const e = request()
    const s = await openTokenSession(e, config)
    await expect(s.update({ access: 'X'.repeat(18000) })).rejects.toThrow('cookie budget')
    expect(e.node.res.hasHeader('set-cookie')).toBe(false)
  })
})
