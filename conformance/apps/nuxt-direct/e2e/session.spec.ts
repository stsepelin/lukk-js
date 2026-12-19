import { expect, test } from '@playwright/test'

/**
 * Direct mode's half of the logout-around-a-navigation story (the BFF's is in the other app).
 *
 * There is no server here to finish the logout, so the note the page leaves names the session it was
 * for — the access token's family — and the next page load ends only THAT one. What the specs check is
 * the consequence: the session really goes, and a sign-in that happened since does not.
 */
const PASSWORD = 'password'
// Everything shares one https origin under the unifying proxy, the API included.
const API_ROOT = process.env.LUKK_API_ROOT ?? 'https://localhost:8443'
const AWAY = `${API_ROOT}/up`

type Page = import('@playwright/test').Page

async function visit(page: Page, path: string) {
  await page.goto(path)
  await page.waitForSelector('html[data-hydrated="1"]')
}

async function login(page: Page, email: string, password = PASSWORD) {
  await visit(page, '/login')
  await page.getByTestId('email').fill(email)
  await page.getByTestId('password').fill(password)
  await page.getByTestId('submit').click()
  await expect(page).toHaveURL(/\/dashboard$/)
}

async function freshUser(page: Page): Promise<{ email: string, password: string }> {
  const answer = await page.request.get(`${API_ROOT}/conformance/ephemeral-user`)
  return answer.json() as Promise<{ email: string, password: string }>
}

async function liveSessions(page: Page, email: string): Promise<number> {
  const answer = await page.request.get(`${API_ROOT}/conformance/live-sessions?email=${encodeURIComponent(email)}`)
  return (await answer.json() as { live: number }).live
}

test('a logout the page never awaited still ends the session', async ({ page }) => {
  const user = await freshUser(page)
  await login(page, user.email, user.password)

  await page.getByTestId('logout-navigate').click()
  await expect(page.getByTestId('auth-state')).toHaveText('guest')

  await expect.poll(() => liveSessions(page, user.email), { timeout: 15_000 }).toBe(0)
  await page.reload()
  await expect(page.getByTestId('auth-state')).toHaveText('guest')
})

test('the next page ends only the session that logout was for — not one signed in since', async ({ page, context }) => {
  // The case the FAMILY makes the difference for: the sign-in that happens while this tab is away does
  // not go through lukk-js at all, and the tab's own record of sign-ins is wiped. All the returning tab
  // has to go on is the note's family digest versus the session it restores — the older time-based rule would
  // see an untouched note, no recorded sign-in, and end B.
  const a = await freshUser(page)
  const b = await freshUser(page)
  await login(page, a.email, a.password)

  await visit(page, `/dashboard?away=${encodeURIComponent(AWAY)}`)
  // Keep the logout pending deterministically. On a fast backend the original request can
  // otherwise finish before the navigation and legitimately clear the note we need to test.
  const logoutURL = `${API_ROOT}/auth/logout`
  await context.route(logoutURL, route => route.fulfill({ status: 503, json: { message: 'Unavailable' } }))
  await page.getByTestId('logout-leave').click()
  await page.waitForURL(AWAY)
  await context.unroute(logoutURL) // a mistaken logout of B below must really reach the backend

  // The note is really standing, and names A. Without this the test is vacuous: every assertion below is
  // about B SURVIVING, which an implementation with no note mechanism at all satisfies too.
  const note = await page.evaluate(() => sessionStorage.getItem('lukk:logging-out:/'))
  expect(note, 'the tab left a note naming the session it was logging out of').toBeTruthy()
  expect(JSON.parse(note!)).toEqual({
    requestedAt: expect.any(Number),
    familyHash: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
  })

  // B signs in straight against lukk — no lukk-js, so nothing is recorded in this browser's storage.
  const signedIn = await page.request.post(`${API_ROOT}/auth/login`, {
    data: { email: b.email, password: b.password },
    headers: { 'content-type': 'application/json' },
  })
  expect(signedIn.ok()).toBe(true)
  await context.addCookies([]) // the refresh cookie rode the response; nothing else to do

  await visit(page, '/')
  // Consumed, not merely ignored: this load restored B, saw the note names a different family, and
  // dropped it. A note still standing here would end B on some later load.
  expect(await page.evaluate(() => sessionStorage.getItem('lukk:logging-out:/'))).toBeNull()
  await page.evaluate(() => localStorage.clear()) // the app's own logout idiom, after the fact
  await page.reload()
  await page.waitForSelector('html[data-hydrated="1"]')

  // B's session is untouched and this browser is B.
  expect(await liveSessions(page, b.email)).toBeGreaterThan(0)
  await expect(page.getByTestId('user-email')).toHaveText(b.email)
})
