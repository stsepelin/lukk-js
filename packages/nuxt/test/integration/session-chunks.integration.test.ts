import { createServer, request as httpRequest, type Server } from 'node:http'
import { createApp, defineEventHandler, toNodeListener } from 'h3'
import { expect, it, vi } from 'vitest'
import { __test } from '../mocks/imports'
import bff from '../../src/runtime/server/bff'
import apiProxy from '../../src/runtime/server/api-proxy'
import { resolveHydrationAccess, withholdIfReplaced } from '../../src/runtime/server/hydrate'
import { getLukkAccessToken } from '../../src/runtime/server/utils/session'
import { LUKK_BFF_PREFIX } from '../../src/runtime/shared'

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}

it('keeps large signatures sealed through sign-in, SSR and API refresh, and clears every part on logout', async () => {
  const tokens: string[] = []
  const bearers: string[] = []
  const spent: string[] = []
  const proof = 'private-step-up-'.repeat(450)
  const maxHeaderSize = 32768
  let forwardedProof: string | undefined
  const backend = createServer({ maxHeaderSize }, async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/auth/login' || req.url === '/auth/refresh') {
      if (req.url === '/auth/refresh') {
        let body = ''
        for await (const chunk of req) body += chunk
        spent.push(JSON.parse(body).refresh_token)
      }
      const exp = Math.floor(Date.now() / 1000) + (tokens.length < 2 ? -10 : 600)
      const access = `e30.${Buffer.from(JSON.stringify({ exp, i: tokens.length })).toString('base64url')}.${'A'.repeat(6800)}`
      tokens.push(access)
      res.end(JSON.stringify({ access_token: access, refresh_token: `private-${tokens.length}`, expires_in: 600 }))
      return
    }
    if (req.url === '/auth/confirm-password') {
      res.end(JSON.stringify({ confirmation_token: proof }))
      return
    }
    if (req.url === '/account') forwardedProof = req.headers['x-lukk-confirmation'] as string
    bearers.push(req.headers.authorization!)
    res.end('{"ok":true}')
  })
  const app = createApp()
  app.use('/page', defineEventHandler(async (event) => {
    const access = await resolveHydrationAccess(event)
    const mirrored = await getLukkAccessToken(event)
    await withholdIfReplaced(event)
    return { current: Boolean(access && access === mirrored && access === tokens[1]) }
  }))
  app.use(defineEventHandler(event => event.path.startsWith(LUKK_BFF_PREFIX) ? bff(event) : apiProxy(event)))
  const server = createServer({ maxHeaderSize }, toNodeListener(app))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const target = await listen(backend)
    const origin = await listen(server)
    __test.runtimeConfig.lukk = {
      apiPath: '/api', apiTarget: target, apiForceJson: true, baseURL: `${target}/auth`,
      sessionPassword: 'a'.repeat(32), cookieSecure: false, cookieNamespace: 'big',
    }
    let cookie = ''
    async function request(path: string, count = 3) {
      const method = path.startsWith(LUKK_BFF_PREFIX) ? 'POST' : 'GET'
      const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
        httpRequest(origin + path, { method, maxHeaderSize, headers: { cookie, origin } }, resolve).on('error', reject).end()
      })
      let data = ''
      for await (const chunk of response) data += chunk
      expect(response.statusCode).toBe(200)
      expect(data).not.toContain('private-')
      expect(data).not.toContain(tokens[0]!)
      const parts = (response.headers['set-cookie'] ?? []).filter(line => line.startsWith('lukk-big-session'))
      expect(parts).toHaveLength(count)
      expect(parts.every(part => Buffer.byteLength(part) < 4096 && part.includes('HttpOnly'))).toBe(true)
      if (count) cookie = parts.map(part => part.split(';')[0]).join('; ')
      return { data, parts }
    }

    await request(`${LUKK_BFF_PREFIX}/login`)
    expect(JSON.parse((await request('/page')).data)).toEqual({ current: true })
    await request('/api/account')
    expect(spent).toEqual(['private-1', 'private-2'])
    await request(`${LUKK_BFF_PREFIX}/confirm-password`, 6)
    expect(cookie.length).toBeGreaterThan(16384)
    await request('/api/account', 0)
    expect(forwardedProof).toBe(proof)
    const logout = await request(`${LUKK_BFF_PREFIX}/logout`, 6)
    expect(logout.parts.every(line => line.includes('Max-Age=0'))).toBe(true)
    expect(bearers).toEqual(Array(3).fill(`Bearer ${tokens[2]}`))
  }
  finally {
    warn.mockRestore()
    server.close()
    backend.close()
  }
})
