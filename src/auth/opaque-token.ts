/**
 * Opaque tokens: the random secret a session cookie or a one-time mail carries.
 *
 * The store never sees the raw value. `AuthDbAdapter` receives and looks up
 * `hashToken(raw)`, so a bucket listing, a backup or a log line of the auth
 * collections holds nothing that logs in or resets a password
 * (docs/decisions/0011).
 */

const TOKEN_BYTES = 32

/** A fresh random token: 32 bytes from Web Crypto as 64 hex characters. */
export function randomToken(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES)))
}

/**
 * A fresh session token: a random token, a dot and the id of the user it is for.
 *
 * The id is there so that the user can be read at the same time as the session and not after it
 * (docs/decisions/0044). It proves nothing: the store knows the hash of the whole token, so with
 * another id in it the token belongs to no session. It is encoded, not encrypted.
 */
export function sessionToken(userId: string | number): string {
  const bytes = new TextEncoder().encode(JSON.stringify(userId))
  const id = btoa(String.fromCharCode(...bytes))
  return `${randomToken()}.${id.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')}`
}

/**
 * The user id a session token names, as the string or number it was issued for; `undefined` when
 * it names none. Whoever sends the token may have written it, so nothing may rest on this id
 * before the session is found.
 */
export function userIdIn(token: string): string | number | undefined {
  const dot = token.indexOf('.')
  if (dot === -1) return undefined
  try {
    const id = atob(
      token
        .slice(dot + 1)
        .replaceAll('-', '+')
        .replaceAll('_', '/'),
    )
    const bytes = Uint8Array.from(id, (char) => char.charCodeAt(0))
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    return typeof value === 'string' || typeof value === 'number' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * The value under which a session or one-time token is stored: SHA-256 of the
 * raw token as 64 hex characters. Every raw token carries 256 random bits, so a
 * plain hash is enough; there is no salt or pepper to keep.
 */
export async function hashToken(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw))
  return toHex(new Uint8Array(digest))
}

export function toHex(bytes: Uint8Array): string {
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return hex
}
