import type { AuthDbAdapter, AuthSession, AuthUser, LoadUser, TouchedAuthSession } from './types.js'
import { hashToken, sessionToken, userIdIn } from './opaque-token.js'

/**
 * Create a new authenticated session for a user.
 *
 * The user's expired sessions are removed first, so the session store stays
 * bounded without a scheduled job (docs/decisions/0002). The store receives
 * the hash of the token; the returned session carries the raw token, the value
 * the cookie has to hold.
 */
export async function createAuthSession(
  db: AuthDbAdapter,
  user: AuthUser,
  ttlSeconds = 7 * 24 * 3600, // 7 days
): Promise<AuthSession> {
  await db.deleteExpiredSessions(user.id)

  const token = sessionToken(user.id)
  const now = new Date()
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000)

  const stored = await db.createSession({
    userId: user.id,
    token: await hashToken(token),
    expiresAt,
    createdAt: now,
  })
  return { ...stored, token }
}

/** When a validated session gets a later expiry: `sessionTtl` and `sessionExtendAfter` of the config. */
export interface SessionExtension {
  ttlSeconds: number
  afterSeconds: number
}

/** Where a failed extension goes when the caller names nothing: `onError` of `createAuth`. */
function reportExtensionFailure(error: unknown): void {
  console.error('auth: session extension failed', error)
}

export interface TouchOptions<User> {
  extension?: SessionExtension
  /** Called with what the store threw while the session was being extended */
  onError?: (error: unknown) => void
  /** Reads the user behind the session; a session whose user is gone is not valid */
  loadUser?: LoadUser<User>
}

/**
 * Read a user nobody may end up asking for: a failure stays in the promise for whoever awaits it
 * and is no unhandled rejection when the token turns out to belong to no session.
 */
function startLoading<User>(
  loadUser: LoadUser<User>,
  userId: string | number,
): Promise<User | null | undefined> {
  const loading = (async () => loadUser(userId))()
  loading.catch(() => {})
  return loading
}

/**
 * Validate a session token, read its user with `loadUser` and, with `extension`, move the
 * session's expiry to now plus the TTL.
 *
 * The user is read at the same time as the session, by the id the token names. That id is only a
 * guess until the session is found: the user is answered when the session is valid and says the
 * same id, and is read by the session's id when it does not. A user that is gone ends the
 * session, as an expiry does.
 *
 * The store is written when the new expiry lies at least `afterSeconds` behind the stored one.
 * A session expires one TTL after its last extension, so that distance is the time since then,
 * and the store needs no extra field. An expiry is never moved earlier: after a shorter
 * `sessionTtl` the sessions that are out run to the end they were given.
 *
 * A write that fails does not fail the request: the session was found and is valid, only the
 * bookkeeping did not happen. The error goes to `onError` and the session is returned as the
 * store holds it, `extended: false`, so the adapters send no refresh cookie for that request.
 *
 * The returned session carries the presented token, not the stored hash, so
 * `destroyAuthSession(db, session.token)` works on what this returns.
 */
export async function touchAuthSession<User = never>(
  db: AuthDbAdapter,
  token: string,
  options: TouchOptions<User> = {},
): Promise<TouchedAuthSession<User>> {
  const { extension, loadUser, onError = reportExtensionFailure } = options
  const none = { session: null, user: null, extended: false }

  const hash = await hashToken(token)
  const namedId = loadUser ? userIdIn(token) : undefined
  const loading = loadUser && namedId !== undefined ? startLoading(loadUser, namedId) : undefined

  const session = await db.findSession(hash)
  if (!session) return none
  const now = new Date()
  if (session.expiresAt < now) {
    await db.deleteSession(hash)
    return none
  }

  let user: User | null = null
  if (loadUser) {
    const sameId = loading !== undefined && namedId === session.userId
    user = (await (sameId ? loading : loadUser(session.userId))) ?? null
    if (user === null) {
      await db.deleteSession(hash)
      return none
    }
  }

  if (extension && db.updateSessionExpiry) {
    const expiresAt = new Date(now.getTime() + extension.ttlSeconds * 1000)
    if (expiresAt.getTime() - session.expiresAt.getTime() >= extension.afterSeconds * 1000) {
      try {
        await db.updateSessionExpiry(hash, expiresAt)
      } catch (error) {
        onError(error)
        return { session: { ...session, token }, user, extended: false }
      }
      return { session: { ...session, expiresAt, token }, user, extended: true }
    }
  }
  return { session: { ...session, token }, user, extended: false }
}

/**
 * Validate a session token. Returns the session if valid, null if expired or not found;
 * extends it like `touchAuthSession` without saying so. Reads the session only, never the user.
 */
export async function validateAuthSession(
  db: AuthDbAdapter,
  token: string,
  options: Omit<TouchOptions<never>, 'loadUser'> = {},
): Promise<AuthSession | null> {
  return (await touchAuthSession(db, token, options)).session
}

/**
 * Destroy a session by its raw token.
 */
export async function destroyAuthSession(db: AuthDbAdapter, token: string): Promise<void> {
  await db.deleteSession(await hashToken(token))
}

/**
 * Destroy every session of a user: logout on every device, the caller's included.
 */
export async function destroyUserSessions(
  db: AuthDbAdapter,
  userId: string | number,
): Promise<void> {
  await db.deleteUserSessions(userId)
}
