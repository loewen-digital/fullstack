import type { AuthSession } from '../auth/index.js'

/**
 * What the adapters need of an auth instance; every `AuthInstance` fits. `touchSession` is
 * optional and need not answer a `user`, so an auth of your own with only `validateSession`
 * works too: the adapters then never send the auth cookie again and set no user.
 */
export interface AdapterAuth<User = unknown> {
  validateSession(token: string): Promise<AuthSession | null>
  touchSession?(
    token: string,
  ): Promise<{ session: AuthSession | null; user?: User | null; extended: boolean }>
  /** `true` when `touchSession` answers the user (`loadUser` of `createAuth`) */
  readonly loadsUser?: boolean
}

export interface RequestAuth<User = unknown> {
  session: AuthSession | null
  user: User | null
  extended: boolean
}

/** The session and the user behind the token of a request's auth cookie, if it has one. */
export async function authOf<User>(
  auth: AdapterAuth<User>,
  token: string | undefined,
): Promise<RequestAuth<User>> {
  if (!token) return { session: null, user: null, extended: false }
  if (!auth.touchSession) {
    return { session: await auth.validateSession(token), user: null, extended: false }
  }
  const { session, user, extended } = await auth.touchSession(token)
  return { session, user: user ?? null, extended }
}
