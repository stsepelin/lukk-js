import { afterEach, expect, it } from 'vitest'
import { __test } from './mocks/imports'
import configure from '../src/runtime/server/plugins/endpoint-config'

afterEach(() => __test.reset())

it.each([
  ['baseURL', 'https://u@api.test'],
  ['apiTarget', 'https://:p%40ss@api.test'],
  ['baseURL', 'https://user:private?tail@api.test/auth'],
  ['apiTarget', 'https://user:private#tail@api.test/auth'],
  ['baseURL', 'http://user:private@'],
])('rejects private runtime %s overrides without logging the rejected URL', (field, url) => {
  Object.assign(__test.runtimeConfig, { lukk: { [field]: url } })
  expect(configure).toThrow('URL credentials')
  expect(configure).not.toThrow(/private|tail|p%40ss/)
})

it.each(['baseURL', 'apiBaseURL', 'userEndpoint'])('stops Nitro before serializing a public %s runtime override', (field) => {
  Object.assign(__test.runtimeConfig, { lukk: {} })
  __test.runtimeConfig.public.lukk = { [field]: '//user:private@api.test' }
  expect(configure).toThrow('URL credentials')
  expect(configure).not.toThrow('private')
})

it.each(['https://other.test/me', '//other.test/me', '/\\other.test/me', '/\t/other.test/me', '/\r/other.test/me', '/\n/other.test/me'])('refuses a BFF user override that can change origins (%j)', (userEndpoint) => {
  Object.assign(__test.runtimeConfig, { lukk: {} })
  __test.runtimeConfig.public.lukk = { mode: 'bff', userEndpoint }
  expect(configure).toThrow('same-origin path in bff mode')
  __test.runtimeConfig.public.lukk = { mode: 'direct', userEndpoint: 'https://other.test/me' }
  expect(configure).not.toThrow()
})

it('allows BFF mode without a user endpoint or with a local one', () => {
  Object.assign(__test.runtimeConfig, { lukk: {} })
  __test.runtimeConfig.public.lukk = { mode: 'bff', userEndpoint: '' }
  expect(configure).not.toThrow()
  __test.runtimeConfig.public.lukk.userEndpoint = '/api/me?email=x@y.example'
  expect(configure).not.toThrow()
})

it.each(['?', '#'])('refuses base overrides with %s even when an incomplete password looks like a port', (separator) => {
  const value = `https://user:123${separator}private@api.test/auth`
  for (const field of ['baseURL', 'apiTarget']) {
    Object.assign(__test.runtimeConfig, { lukk: { [field]: value } })
    expect(configure).toThrow('Remove queries and fragments')
    expect(configure).not.toThrow('private')
  }
  Object.assign(__test.runtimeConfig, { lukk: {} })
  for (const field of ['baseURL', 'apiBaseURL']) {
    __test.runtimeConfig.public.lukk = { [field]: value }
    expect(configure).toThrow('Remove queries and fragments')
    expect(configure).not.toThrow('private')
  }
})

it('preserves empty endpoints, same-origin paths and credential-free URLs', () => {
  Object.assign(__test.runtimeConfig, { lukk: { baseURL: 'https://api.test' } })
  __test.runtimeConfig.public.lukk = { baseURL: '', apiBaseURL: '/api', userEndpoint: '/@me?email=x@y.example' }
  expect(configure).not.toThrow()
})
