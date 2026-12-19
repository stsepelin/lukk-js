import { defineNitroPlugin, useRuntimeConfig } from '#imports'
import { assertSafeEndpoints, isRootRelative } from '../../shared'

export default defineNitroPlugin(() => {
  const config = useRuntimeConfig()
  assertSafeEndpoints(config.lukk, config.public.lukk)
  const { baseURL, apiTarget } = config.lukk as { baseURL: string, apiTarget: string }
  const { mode, userEndpoint, baseURL: publicBase, apiBaseURL } = config.public.lukk as {
    mode: string
    userEndpoint: string
    baseURL: string
    apiBaseURL: string
  }
  // An endpoint may have a query. A base has a path appended, so it may not. A credential
  // with a numeric password and a stray ? or # can otherwise parse as a valid host and port.
  if ([baseURL, apiTarget, publicBase, apiBaseURL].some(value => /[?#]/.test(value))) {
    throw new Error('[lukk-nuxt] Remove queries and fragments from endpoint bases.')
  }
  if (mode === 'bff' && userEndpoint && !isRootRelative(userEndpoint)) {
    throw new Error('[lukk-nuxt] `user.endpoint` must be a same-origin path in bff mode.')
  }
})
