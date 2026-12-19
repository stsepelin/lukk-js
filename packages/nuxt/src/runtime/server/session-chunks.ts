import type { H3Event, SessionConfig } from 'h3'
import { deleteCookie, getCookie, setCookie, useSession } from 'h3'
import { isSessionPart } from '../shared'
import { withholdSessionCookie } from './ended-sessions'
import type { TokenSession } from './refresh'

// iron's wire format is ASCII. Leave room for the name and attributes in
// each Set-Cookie and bound the combined Cookie header on the way back.
const WIDTH = 3800
const MAX_PARTS = 6

function partCount(value: string | undefined): number {
  return Number(value?.match(/^~([2-6])~/)?.[1] ?? 1)
}

// The base cookie has no suffix. At most five numbered tails follow it.
function tailIndices(count: number, start = 1): number[] {
  return Array.from({ length: count - start }, (_, offset) => start + offset)
}

// Only the first cookie carries a count. The other parts cannot contribute
// to an ordinary seal. h3 authenticates the complete seal before any use.
export function readSessionCookie(event: H3Event, name: string): string | undefined {
  const first = getCookie(event, name)
  const count = partCount(first)
  if (count === 1) return first
  let value = first!.slice(3)
  for (const i of tailIndices(count)) {
    const next = getCookie(event, `${name}.${i}`)
    if (!next) return
    value += next
  }
  return value
}

/** Only an in-process request ever needs the unsplit seal in its Cookie header. */
export function replaceRequestCookie(event: H3Event, name: string, sealed: string): void {
  const header = event.node.req.headers.cookie
  const others = header
    ? header.split(';').map(c => c.trim()).filter(c => c && !isSessionPart(c.split('=', 1)[0]!, name))
    : []
  others.push(`${name}=${encodeURIComponent(sealed)}`)
  event.node.req.headers.cookie = others.join('; ')
}

/**
 * Keep h3's lifetime, session identity and seal. Split only its encrypted
 * output, after every write (including a late confirmation or journal head).
 */
export async function openTokenSession(event: H3Event, config: SessionConfig & { name: string, cookie: Exclude<SessionConfig['cookie'], false | undefined> }) {
  const { name, cookie } = config
  let previous = partCount(getCookie(event, name))
  const complete = previous > 1 && readSessionCookie(event, name)
  async function restore() {
    if (!complete) return useSession<TokenSession>(event, config)
    const original = event.node.req.headers.cookie
    replaceRequestCookie(event, name, complete)
    try {
      return await useSession<TokenSession>(event, config)
    }
    finally {
      event.node.req.headers.cookie = original
    }
  }
  const session = await restore()

  function trim(count: number) {
    for (const i of tailIndices(previous, count)) deleteCookie(event, `${name}.${i}`, cookie)
    previous = count
  }

  return {
    get data() { return session.data },
    get id() { return session.id },
    async update(value: TokenSession) {
      await session.update(value)
      const queued = event.node.res.getHeader('set-cookie')
      const headers = Array.isArray(queued) ? queued : [String(queued)]
      const line = headers.find(header => header.startsWith(`${name}=`))
      if (!line) return
      const sealed = decodeURIComponent(line.slice(name.length + 1).split(';', 1)[0]!)
      const count = Math.ceil(sealed.length / WIDTH)
      if (count > MAX_PARTS || name.length + Math.min(WIDTH, sealed.length) + 3 > 4096) {
        withholdSessionCookie(event.node.res, name)
        throw new Error('[lukk] Sealed session exceeds the cookie budget. Reduce access-token claims.')
      }
      if (count > 1) {
        setCookie(event, name, `~${count}~${sealed.slice(0, WIDTH)}`, cookie)
        for (const i of tailIndices(count)) setCookie(event, `${name}.${i}`, sealed.slice(i * WIDTH, (i + 1) * WIDTH), cookie)
      }
      trim(count)
    },
    async clear() {
      await session.clear()
      trim(1)
    },
  }
}
