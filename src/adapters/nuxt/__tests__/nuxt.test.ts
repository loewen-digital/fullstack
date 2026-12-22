import { describe, it, expect } from 'vite-plus/test'
import { createNuxtMiddleware, getCsrfToken, setAuthCookie, clearAuthCookie } from '../index.js'
import { createSession } from '../../../session/index.js'
import { createSecurity } from '../../../security/index.js'
import type { AuthInstance, AuthSession } from '../../../auth/index.js'
import { isSecureRequest } from '../index.js'
import type { H3Event } from '../types.js'

// ── Test helpers ───────────────────────────────────────────────────────────────

function makeEvent(
  overrides: Partial<{
    method: string
    path: string
    headers: Record<string, string>
  }> = {},
): H3Event & { _responseCookies: string[] } {
  const responseCookies: string[] = []
  const headers = overrides.headers ?? {}

  return {
    method: overrides.method ?? 'GET',
    path: overrides.path ?? '/',
    context: {},
    node: {
      req: {
        method: overrides.method ?? 'GET',
        url: overrides.path ?? '/',
        headers,
      },
      res: {
        statusCode: 200,
        setHeader(name: string, value: string | string[]) {
          if (name.toLowerCase() === 'set-cookie') {
            responseCookies.splice(
              0,
              responseCookies.length,
              ...(Array.isArray(value) ? value : [value]),
            )
          }
        },
        getHeader(name: string) {
          if (name.toLowerCase() === 'set-cookie') {
            return responseCookies.length > 0 ? responseCookies : undefined
          }
          return undefined
        },
      },
    },
    _responseCookies: responseCookies,
  }
}

function getSetCookies(event: ReturnType<typeof makeEvent>): string[] {
  return event._responseCookies
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('createNuxtMiddleware', () => {
  describe('session integration', () => {
    it('loads session and sets it on event.context', async () => {
      const session = createSession({ driver: 'memory' })
      const middleware = createNuxtMiddleware({ session })
      const event = makeEvent()

      await middleware(event)

      expect(event.context.session).toBeDefined()
    })

    it('sets session cookie in response when new session is created', async () => {
      const session = createSession({ driver: 'memory' })
      const middleware = createNuxtMiddleware({ session })
      const event = makeEvent()

      await middleware(event)

      const cookies = getSetCookies(event)
      const sessionCookie = cookies.find((c) => c.startsWith('fsid='))
      expect(sessionCookie).toBeDefined()
      expect(sessionCookie).toContain('HttpOnly')
      expect(sessionCookie).toContain('SameSite=Lax')
    })

    it('respects custom sessionCookie name', async () => {
      const session = createSession({ driver: 'memory' })
      const middleware = createNuxtMiddleware({ session }, { sessionCookie: 'my_sess' })
      const event = makeEvent()

      await middleware(event)

      const cookies = getSetCookies(event)
      expect(cookies.some((c) => c.startsWith('my_sess='))).toBe(true)
    })

    it('loads existing session from cookie', async () => {
      const session = createSession({ driver: 'memory' })

      // Create a session and store data in it
      const initial = await session.load()
      initial.set('key', 'value')
      await initial.save()

      const middleware = createNuxtMiddleware({ session })
      const event = makeEvent({
        headers: { cookie: `fsid=${initial.id}` },
      })

      await middleware(event)

      const loaded = event.context.session as Awaited<ReturnType<typeof session.load>>
      expect(loaded.get('key')).toBe('value')
    })
  })

  describe('CSRF protection', () => {
    it('allows GET requests without CSRF token', async () => {
      const security = createSecurity({ csrf: { secret: 'test-secret' } })
      const middleware = createNuxtMiddleware({ security })
      const event = makeEvent({ method: 'GET' })

      // Should not throw
      await expect(middleware(event)).resolves.toBeUndefined()
    })

    it('marks CSRF as unverified when POST has no token', async () => {
      const security = createSecurity({ csrf: { secret: 'test-secret' } })
      const session = createSession({ driver: 'memory' })
      const middleware = createNuxtMiddleware({ security, session })
      const event = makeEvent({ method: 'POST' })

      await middleware(event)

      expect(event.context.csrfVerified).toBe(false)
    })

    it('verifies CSRF token from x-csrf-token header', async () => {
      const security = createSecurity({ csrf: { secret: 'test-secret' } })
      const session = createSession({ driver: 'memory' })

      const sessionHandle = await session.load()
      await sessionHandle.save()
      const sessionId = sessionHandle.id

      const token = await security.generateCsrfToken(sessionId)
      const middleware = createNuxtMiddleware({ security, session })
      const event = makeEvent({
        method: 'POST',
        headers: {
          cookie: `fsid=${sessionId}`,
          'x-csrf-token': token,
        },
      })

      await middleware(event)

      expect(event.context.csrfVerified).toBe(true)
    })

    it('skips CSRF for exempt paths', async () => {
      const security = createSecurity({ csrf: { secret: 'test-secret' } })
      const middleware = createNuxtMiddleware({ security }, { csrfExemptPaths: ['/api/webhooks'] })
      const event = makeEvent({ method: 'POST', path: '/api/webhooks/stripe' })

      await middleware(event)

      expect(event.context.csrfVerified).toBe(true)
    })
  })

  describe('empty stack', () => {
    it('passes through with no modules configured', async () => {
      const middleware = createNuxtMiddleware({})
      const event = makeEvent()
      await expect(middleware(event)).resolves.toBeUndefined()
    })
  })
})

describe('getCsrfToken', () => {
  it('generates a token for the current session', async () => {
    const security = createSecurity({ csrf: { secret: 'test-secret' } })
    const session = createSession({ driver: 'memory' })
    const handle = await session.load()

    const token = await getCsrfToken({ session: handle }, security)
    expect(typeof token).toBe('string')
    expect(token.length).toBeGreaterThan(10)
  })

  it('generates a token when no session is present', async () => {
    const security = createSecurity({ csrf: { secret: 'test-secret' } })
    const token = await getCsrfToken({}, security)
    expect(typeof token).toBe('string')
  })
})

describe('setAuthCookie / clearAuthCookie', () => {
  it('sets auth cookie with correct options', () => {
    const event = makeEvent()
    setAuthCookie(event, 'my-token-abc')

    const cookies = getSetCookies(event)
    const authCookie = cookies.find((c) => c.startsWith('fs_token='))
    expect(authCookie).toBeDefined()
    expect(authCookie).toContain('HttpOnly')
    expect(authCookie).toContain('Max-Age=604800')
  })

  it('clears auth cookie by setting Max-Age=0', () => {
    const event = makeEvent()
    clearAuthCookie(event)

    const cookies = getSetCookies(event)
    const cleared = cookies.find((c) => c.startsWith('fs_token='))
    expect(cleared).toBeDefined()
    expect(cleared).toContain('Max-Age=0')
  })

  it('respects custom authCookie name', () => {
    const event = makeEvent()
    setAuthCookie(event, 'tok', { authCookie: 'custom_auth' })

    const cookies = getSetCookies(event)
    expect(cookies.some((c) => c.startsWith('custom_auth='))).toBe(true)
  })

  it('clears custom-named auth cookie', () => {
    const event = makeEvent()
    clearAuthCookie(event, { authCookie: 'custom_auth' })

    const cookies = getSetCookies(event)
    const cleared = cookies.find((c) => c.startsWith('custom_auth='))
    expect(cleared).toContain('Max-Age=0')
  })
})

describe('several cookies on one response', () => {
  it('keeps one Set-Cookie header per cookie', async () => {
    const session = createSession({ driver: 'memory' })
    const middleware = createNuxtMiddleware({ session })
    const event = makeEvent()

    await middleware(event) // writes the session cookie
    setAuthCookie(event, 'tok') // a login handler adds the auth cookie

    const cookies = getSetCookies(event)
    expect(cookies).toHaveLength(2)
    expect(cookies[0]).toMatch(/^fsid=/)
    expect(cookies[1]).toMatch(/^fs_token=tok/)
    expect(cookies.some((c) => c.includes(', '))).toBe(false)
  })
})

describe('cookie parsing', () => {
  it('parses multiple cookies from header', async () => {
    const session = createSession({ driver: 'memory' })

    const initial = await session.load()
    initial.set('ping', 'pong')
    await initial.save()

    const middleware = createNuxtMiddleware({ session })
    const event = makeEvent({
      headers: { cookie: `other=abc; fsid=${initial.id}; another=xyz` },
    })

    await middleware(event)

    const loaded = event.context.session as Awaited<ReturnType<typeof session.load>>
    expect(loaded.get('ping')).toBe('pong')
  })
})

describe('HEAD and OPTIONS bypass CSRF', () => {
  it.each(['HEAD', 'OPTIONS'])('%s requests skip CSRF check', async (method) => {
    const security = createSecurity({ csrf: { secret: 'test-secret' } })
    const middleware = createNuxtMiddleware({ security })
    const event = makeEvent({ method })

    await middleware(event)

    // csrfVerified should not be set since CSRF check is skipped for safe methods
    expect(event.context.csrfVerified).toBeUndefined()
  })
})

// ── auth: the validated session is exposed, no user object (#9) ───────────────

describe('auth integration', () => {
  const authSession: AuthSession = {
    id: 's1',
    userId: 'u1',
    token: 'good',
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(),
  }
  const auth = {
    validateSession: async (token: string) => (token === 'good' ? authSession : null),
  } as unknown as AuthInstance

  it('puts the validated session on event.context and no user object', async () => {
    const middleware = createNuxtMiddleware({ auth })
    const event = makeEvent({ headers: { cookie: 'fs_token=good' } })
    await middleware(event)
    expect(event.context.authSession).toEqual(authSession)
    expect('user' in event.context).toBe(false)
  })

  it('sets authSession to null without a valid cookie', async () => {
    const middleware = createNuxtMiddleware({ auth })
    const event = makeEvent({ headers: { cookie: 'fs_token=bad' } })
    await middleware(event)
    expect(event.context.authSession).toBeNull()
    expect('user' in event.context).toBe(false)
  })
})

describe('the user of an auth with loadUser', () => {
  const user = { id: 'u1', name: 'Olga' }
  const session = { id: 's1', userId: 'u1', token: 'good' } as AuthSession
  const auth = {
    loadsUser: true,
    validateSession: async () => null,
    touchSession: async (token: string) =>
      token === 'good'
        ? { session, user, extended: false }
        : { session: null, user: null, extended: false },
  }

  it.each([
    ['good', session, user],
    ['stale', null, null],
    [undefined, null, null],
  ])('is on the context next to the session: cookie %s', async (cookie, authSession, expected) => {
    const event = makeEvent({ headers: cookie ? { cookie: `fs_token=${cookie}` } : {} })
    await createNuxtMiddleware({ auth })(event)
    expect(event.context).toMatchObject({ authSession, user: expected })
  })
})

// ── Secure cookies (#19) ───────────────────────────────────────────────────────

describe('Secure on the cookies the adapter writes', () => {
  const session = createSession({ driver: 'memory' })

  it('session cookie is Secure behind a proxy that says https', async () => {
    const event = makeEvent({ headers: { 'x-forwarded-proto': 'https' } })
    await createNuxtMiddleware({ session })(event)
    expect(getSetCookies(event)[0]).toMatch(/; Secure/)
  })

  it('session cookie is Secure on a TLS socket, plain otherwise', async () => {
    const tls = makeEvent()
    tls.node!.req.socket = { encrypted: true }
    await createNuxtMiddleware({ session })(tls)
    expect(getSetCookies(tls)[0]).toMatch(/; Secure/)

    const plain = makeEvent()
    await createNuxtMiddleware({ session })(plain)
    expect(getSetCookies(plain)[0]).not.toMatch(/Secure/)
  })

  it('the secure option overrides the detection both ways', async () => {
    const forced = makeEvent()
    await createNuxtMiddleware({ session }, { secure: true })(forced)
    expect(getSetCookies(forced)[0]).toMatch(/; Secure/)

    const off = makeEvent({ headers: { 'x-forwarded-proto': 'https' } })
    await createNuxtMiddleware({ session }, { secure: false })(off)
    expect(getSetCookies(off)[0]).not.toMatch(/Secure/)
  })

  it('setAuthCookie agrees with the middleware', () => {
    const https = makeEvent({ headers: { 'x-forwarded-proto': 'https, http' } })
    setAuthCookie(https, 'tok')
    expect(getSetCookies(https)[0]).toMatch(/^fs_token=tok;.*; Secure/)

    const http = makeEvent()
    setAuthCookie(http, 'tok')
    expect(getSetCookies(http)[0]).not.toMatch(/Secure/)
    expect(isSecureRequest(http)).toBe(false)
  })
})
