import type { TokenSession } from './refresh'

// Keep ordinary claims small. Large signatures can require multiple cookies
// even without custom claims, so total request and response limits matter.
const SESSION_DATA_BUDGET = 2600

export function warnIfSessionTooLarge(session: { data: TokenSession }): void {
  if (import.meta.dev && JSON.stringify(session.data).length > SESSION_DATA_BUDGET) {
    console.warn(
      '[lukk] This session may span several cookies to respect the 4096-octet per-cookie limit (RFC 6265bis §5.6). '
      + 'Check aggregate header limits at each proxy. Trim custom claims (Lukk::tokenClaimsUsing) where possible.',
    )
  }
}
