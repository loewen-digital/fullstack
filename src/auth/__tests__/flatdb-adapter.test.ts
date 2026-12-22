import { describe, it, expect, beforeEach, afterEach, vi } from 'vite-plus/test'
import { readFileSync } from 'node:fs'
import { flatdb, collection, MemoryAdapter } from '@loewen-digital/flatdb'
import { z } from 'zod'
import { createAuth, hashToken } from '../index.js'
import { createFlatdbAuthAdapter } from '../adapters/flatdb.js'
import type { AuthDbAdapter } from '../types.js'

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function openDb(userSchema?: z.ZodType) {
  return flatdb(new MemoryAdapter(), {
    users: collection(userSchema),
    sessions: collection(),
    tokens: collection(),
  })
}

let db: ReturnType<typeof openDb>
let adapter: AuthDbAdapter
let auth: ReturnType<typeof createAuth>

beforeEach(() => {
  db = openDb()
  adapter = createFlatdbAuthAdapter(db)
  auth = createAuth({}, { db: adapter })
})

describe('full auth flow on flatdb', () => {
  it('runs sessions, one-time tokens, email verification and password reset through createAuth', async () => {
    const inserted = await db.users.insert({
      email: 'alice@example.com',
      passwordHash: null,
      emailVerifiedAt: null,
    })
    const user = await adapter.findUserByEmail('alice@example.com')
    expect(user).toEqual({
      id: inserted._id,
      email: 'alice@example.com',
      passwordHash: null,
      emailVerifiedAt: null,
    })

    // session: create, validate, destroy
    const session = await auth.createSession(user!)
    expect(session.userId).toBe(user!.id)
    const valid = await auth.validateSession(session.token)
    expect(valid?.id).toBe(session.id)
    expect(valid?.expiresAt).toBeInstanceOf(Date)
    expect(valid?.createdAt).toBeInstanceOf(Date)
    await auth.destroySession(session.token)
    expect(await auth.validateSession(session.token)).toBeNull()

    // one-time token: verifies once
    const token = await auth.generateToken(user!.id, 'invite')
    expect(await auth.verifyToken(token, 'invite')).toBe(user!.id)
    expect(await auth.verifyToken(token, 'invite')).toBeNull()
    expect(await auth.verifyToken(token, 'other-type')).toBeNull()

    // email verification
    let sent = ''
    await auth.sendVerificationEmail(user!, async (_email, t) => {
      sent = t
    })
    const verified = await auth.verifyEmail(sent)
    expect(verified?.id).toBe(user!.id)
    expect(verified?.emailVerifiedAt).toBeInstanceOf(Date)

    // password reset: returns the user, revokes the sessions
    const live = await auth.createSession(user!)
    await auth.sendPasswordResetEmail(user!, async (_email, t) => {
      sent = t
    })
    const reset = await auth.resetPassword(sent, 'new-secret')
    expect(reset?.id).toBe(user!.id)
    expect(await auth.verifyPassword('new-secret', reset!.passwordHash!)).toBe(true)
    expect(await auth.validateSession(live.token)).toBeNull()
    expect(await auth.resetPassword(sent, 'again')).toBeNull()
  })

  it('exposes flatdb _id as id and stores dates as ISO strings', async () => {
    const { _id } = await db.users.insert({ email: 'bob@example.com' })
    const user = await adapter.findUserById(_id)
    expect(user).not.toHaveProperty('_id')
    expect(user?.id).toBe(_id)

    const session = await auth.createSession(user!)
    const raw = await db.sessions.findById(session.id)
    expect(raw?.expiresAt).toMatch(ISO)
    expect(raw?.createdAt).toMatch(ISO)
    expect(new Date(raw!.expiresAt as string).getTime()).toBe(session.expiresAt.getTime())

    const token = await auth.generateToken(user!.id, 'invite')
    const rawToken = await db.tokens.findOne({ token: await hashToken(token) })
    expect(rawToken?.expiresAt).toMatch(ISO)
    expect(rawToken?.createdAt).toMatch(ISO)
    const found = await adapter.findToken(await hashToken(token), 'invite')
    expect(found?.expiresAt).toBeInstanceOf(Date)
  })

  it('a consumed token leaves the collection, a new one replaces the earlier of its type', async () => {
    const { _id } = await db.users.insert({ email: 'grace@example.com' })

    const consumed = await auth.generateToken(_id, 'invite')
    await auth.verifyToken(consumed, 'invite')
    expect(await db.tokens.findOne({ token: await hashToken(consumed) })).toBeNull()

    const first = await auth.generateToken(_id, 'invite')
    const other = await auth.generateToken(_id, 'magic_link')
    const second = await auth.generateToken(_id, 'invite')
    expect(await db.tokens.findOne({ token: await hashToken(first) })).toBeNull()
    expect(await db.tokens.findOne({ token: await hashToken(other) })).not.toBeNull()
    expect(await auth.verifyToken(second, 'invite')).toBe(_id)
  })

  it('the collections hold the SHA-256 hash of a token, never the token', async () => {
    const { _id } = await db.users.insert({ email: 'frank@example.com' })
    const user = await adapter.findUserById(_id)

    const session = await auth.createSession(user!)
    expect(await db.sessions.findOne({ token: session.token })).toBeNull()
    expect((await db.sessions.findById(session.id))?.token).toBe(await hashToken(session.token))

    const token = await auth.generateToken(_id, 'invite')
    expect(await db.tokens.findOne({ token })).toBeNull()
    expect(await db.tokens.findOne({ token: await hashToken(token) })).not.toBeNull()
  })

  it('expired sessions are rejected and removed', async () => {
    const { _id } = await db.users.insert({ email: 'carol@example.com' })
    const expired = await adapter.createSession({
      userId: _id,
      token: await hashToken('expired-token'),
      expiresAt: new Date(Date.now() - 1000),
      createdAt: new Date(Date.now() - 2000),
    })
    expect(await auth.validateSession('expired-token')).toBeNull()
    expect(await db.sessions.findById(expired.id)).toBeNull()
  })
})

describe('a signed-in request on a store that reads single objects', () => {
  /** Storage like R2: every read is a round trip. `rounds` says after how many others one began. */
  class RemoteAdapter extends MemoryAdapter {
    readonly pointReads = true
    reads: { path: string; round: number }[] = []
    private answered = 0

    private async trip<T>(path: string, answer: () => Promise<T>): Promise<T> {
      this.reads.push({ path, round: this.answered })
      await new Promise((resolve) => setTimeout(resolve, 1))
      const result = await answer()
      this.answered++
      return result
    }

    override read(path: string) {
      return this.trip(path, () => super.read(path))
    }

    override readVersioned(path: string) {
      return this.trip(path, () => super.readVersioned(path))
    }

    forget() {
      this.reads = []
      this.answered = 0
    }
  }

  let storage: RemoteAdapter

  /** A request of its own: collections that have read nothing yet, as on Workers. */
  function openRequest() {
    storage.forget()
    const db = flatdb(storage, {
      users: collection(undefined, { unique: ['email'] }),
      sessions: collection(),
      tokens: collection(),
    })
    const adapter = createFlatdbAuthAdapter(db)
    const auth = createAuth(
      { sessionTtl: 30 * 24 * 3600, sessionExtendAfter: 24 * 3600 },
      { db: adapter, loadUser: (id) => db.users.findById(String(id)) },
    )
    return { db, adapter, auth }
  }

  async function signIn() {
    const { db, adapter, auth } = openRequest()
    const { _id } = await db.users.insert({ email: 'olga@example.com', name: 'Olga' })
    const { token } = await auth.createSession((await adapter.findUserById(_id))!)
    return { userId: _id, token }
  }

  beforeEach(() => {
    storage = new RemoteAdapter()
  })

  it('has its session and its user after one round trip', async () => {
    const { userId, token } = await signIn()

    const { session, user } = await openRequest().auth.touchSession(token)

    expect(session?.userId).toBe(userId)
    expect(user?.name).toBe('Olga')
    expect(storage.reads).toEqual([
      { path: `users/${userId}.json`, round: 0 },
      { path: `sessions/${await hashToken(token)}.json`, round: 0 },
    ])
  })

  it('reads the user as it is now', async () => {
    const { userId, token } = await signIn()
    await openRequest().db.users.update({ _id: userId }, { name: 'Olga M.' })
    expect((await openRequest().auth.touchSession(token)).user?.name).toBe('Olga M.')
  })

  it('refuses a session that was ended on the next request', async () => {
    const out = await signIn()
    await openRequest().auth.destroySession(out.token)
    expect((await openRequest().auth.touchSession(out.token)).session).toBeNull()

    const everywhere = await openRequest().auth.createSession({
      id: out.userId,
      email: 'olga@example.com',
    })
    await openRequest().auth.destroyUserSessions(out.userId)
    expect((await openRequest().auth.touchSession(everywhere.token)).session).toBeNull()
  })

  it('refuses the session of an account that was deleted, and removes it', async () => {
    const { userId, token } = await signIn()
    await openRequest().db.users.delete({ _id: userId })

    expect((await openRequest().auth.touchSession(token)).session).toBeNull()
    expect(await openRequest().db.sessions.count()).toBe(0)
  })

  it('asks the store once for a token nobody was given', async () => {
    await signIn()
    expect((await openRequest().auth.touchSession('0'.repeat(64))).session).toBeNull()
    expect(storage.reads).toHaveLength(1)
  })

  it('ends the sessions stored under an id of their own, and a login clears them once expired', async () => {
    const { userId } = await signIn()
    const old = 'a'.repeat(64)
    await openRequest().db.sessions.insert({
      userId,
      token: await hashToken(old),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: new Date().toISOString(),
    })
    expect(await openRequest().auth.validateSession(old)).toBeNull()

    await openRequest().db.sessions.update(
      { token: await hashToken(old) },
      { expiresAt: new Date(Date.now() - 1).toISOString() },
    )
    await openRequest().auth.createSession({ id: userId, email: 'olga@example.com' })
    expect(await openRequest().db.sessions.count({ token: await hashToken(old) })).toBe(0)
  })
})

describe('login codes on flatdb', () => {
  const tokenSchema = z.object({
    userId: z.string(),
    token: z.string(),
    type: z.string(),
    expiresAt: z.string(),
    createdAt: z.string(),
  })

  /** The collections with a zod schema on `tokens`. */
  function openWithTokenSchema(schema: z.ZodType) {
    return flatdb(new MemoryAdapter(), {
      users: collection(),
      sessions: collection(),
      tokens: collection(schema),
    })
  }

  async function send(instance: ReturnType<typeof createAuth>, userId: string): Promise<string> {
    const user = (await adapter.findUserById(userId))!
    let sent = ''
    await instance.sendLoginCode(user, async (_email, code) => {
      sent = code
    })
    return sent
  }

  beforeEach(() => {
    auth = createAuth({ loginCodeSecret: 'login-code-secret' }, { db: adapter })
  })

  it('sends, counts wrong attempts in the document and verifies once', async () => {
    const { _id } = await db.users.insert({ email: 'heidi@example.com' })
    const user = (await adapter.findUserById(_id))!
    const code = await send(auth, _id)
    const wrong = code === '000000' ? '000001' : '000000'

    const stored = await db.tokens.findOne({ userId: _id, type: 'login_code' })
    expect(stored?.attempts).toBe(0)
    expect(stored?.token).not.toBe(code)

    expect(await auth.verifyLoginCode(user, wrong)).toBeNull()
    expect((await db.tokens.findOne({ userId: _id, type: 'login_code' }))?.attempts).toBe(1)
    expect((await adapter.findUserToken(_id, 'login_code'))?.attempts).toBe(1)

    expect(await auth.verifyLoginCode(user, code)).toBe(_id)
    expect(await db.tokens.findOne({ userId: _id, type: 'login_code' })).toBeNull()
    expect(await auth.verifyLoginCode(user, code)).toBeNull()
  })

  it('deletes the code with the fifth wrong attempt', async () => {
    const { _id } = await db.users.insert({ email: 'ivan@example.com' })
    const user = (await adapter.findUserById(_id))!
    const code = await send(auth, _id)
    const wrong = code === '000000' ? '000001' : '000000'

    for (let i = 0; i < 5; i++) expect(await auth.verifyLoginCode(user, wrong)).toBeNull()
    expect(await db.tokens.findOne({ userId: _id, type: 'login_code' })).toBeNull()
    expect(await auth.verifyLoginCode(user, code)).toBeNull()
  })

  it('finds the code of the user, not the one of another user', async () => {
    const a = await db.users.insert({ email: 'judy@example.com' })
    const b = await db.users.insert({ email: 'karl@example.com' })
    const code = await send(auth, a._id)

    expect(await adapter.findUserToken(b._id, 'login_code')).toBeNull()
    expect(await auth.verifyLoginCode((await adapter.findUserById(b._id))!, code)).toBeNull()
    expect(await auth.verifyLoginCode((await adapter.findUserById(a._id))!, code)).toBe(a._id)
  })

  it('countTokenAttempt answers null for a token that is gone', async () => {
    expect(await adapter.countTokenAttempt('missing')).toBeNull()
  })

  it('other tokens carry no attempts', async () => {
    const { _id } = await db.users.insert({ email: 'liam@example.com' })
    const token = await auth.generateToken(_id, 'invite')
    const found = await adapter.findToken(await hashToken(token), 'invite')
    expect(found).not.toBeNull()
    expect('attempts' in found!).toBe(false)
  })

  it('works through a tokens schema that declares attempts', async () => {
    db = openWithTokenSchema(tokenSchema.extend({ attempts: z.number().optional() }))
    adapter = createFlatdbAuthAdapter(db)
    auth = createAuth({ loginCodeSecret: 'login-code-secret' }, { db: adapter })

    const { _id } = await db.users.insert({ email: 'mia@example.com' })
    const code = await send(auth, _id)
    expect(await auth.verifyLoginCode((await adapter.findUserById(_id))!, code)).toBe(_id)

    const invite = await auth.generateToken(_id, 'invite')
    expect(await auth.verifyToken(invite, 'invite')).toBe(_id)
  })

  it('refuses a tokens schema that strips attempts, before a mail goes out', async () => {
    db = openWithTokenSchema(tokenSchema)
    adapter = createFlatdbAuthAdapter(db)
    auth = createAuth({ loginCodeSecret: 'login-code-secret' }, { db: adapter })

    const { _id } = await db.users.insert({ email: 'nina@example.com' })
    let mailed = false
    await expect(
      auth.sendLoginCode((await adapter.findUserById(_id))!, async () => {
        mailed = true
      }),
    ).rejects.toThrow(/must declare "attempts"/)
    expect(mailed).toBe(false)
    expect(await db.tokens.findOne({ userId: _id })).toBeNull()

    // Tokens without attempts are untouched by the check.
    const invite = await auth.generateToken(_id, 'invite')
    expect(await auth.verifyToken(invite, 'invite')).toBe(_id)
  })
})

describe('deleteUserSessions', () => {
  it('removes every session of the user and none of another', async () => {
    const future = new Date(Date.now() + 60_000)
    const base = { createdAt: new Date(), expiresAt: future }
    await adapter.createSession({ ...base, userId: 'u1', token: 'u1-a' })
    await adapter.createSession({ ...base, userId: 'u1', token: 'u1-b' })
    await adapter.createSession({ ...base, userId: 'u2', token: 'u2-a' })

    await adapter.deleteUserSessions('u1')

    expect(await adapter.findSession('u1-a')).toBeNull()
    expect(await adapter.findSession('u1-b')).toBeNull()
    expect(await adapter.findSession('u2-a')).not.toBeNull()
  })

  it('runs through destroyUserSessions', async () => {
    const { _id } = await db.users.insert({ email: 'heidi@example.com' })
    const user = await adapter.findUserById(_id)
    const session = await auth.createSession(user!)
    await auth.destroyUserSessions(_id)
    expect(await auth.validateSession(session.token)).toBeNull()
  })
})

describe('updateSessionExpiry', () => {
  it('writes the later expiry as an ISO string into the session document', async () => {
    const session = await adapter.createSession({
      userId: 'u1',
      token: 'hash-a',
      expiresAt: new Date('2026-01-08T00:00:00.000Z'),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    })

    await adapter.updateSessionExpiry!('hash-a', new Date('2026-01-09T00:00:00.000Z'))

    const doc = await db.sessions.findById(session.id)
    expect(doc?.expiresAt).toBe('2026-01-09T00:00:00.000Z')
    expect(doc?.createdAt).toBe('2026-01-01T00:00:00.000Z')
    expect((await adapter.findSession('hash-a'))?.expiresAt).toEqual(
      new Date('2026-01-09T00:00:00.000Z'),
    )
  })

  it('creates no session for a token that is gone', async () => {
    await adapter.updateSessionExpiry!('gone', new Date(Date.now() + 1000))
    expect(await adapter.findSession('gone')).toBeNull()
    expect(await db.sessions.findOne({})).toBeNull()
  })

  it('runs through createAuth with sessionExtendAfter', async () => {
    const sliding = createAuth({ sessionTtl: 3600, sessionExtendAfter: 0 }, { db: adapter })
    const { _id } = await db.users.insert({ email: 'dana@example.com' })
    const stale = await adapter.createSession({
      userId: _id,
      token: await hashToken('used-token'),
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(Date.now() - 3_540_000),
    })

    const touched = await sliding.touchSession('used-token')
    expect(touched.extended).toBe(true)
    const doc = await db.sessions.findById(stale.id)
    expect(doc?.expiresAt).toMatch(ISO)
    expect(new Date(String(doc?.expiresAt)).getTime()).toBeGreaterThan(Date.now() + 3_500_000)
  })
})

describe('deleteExpiredSessions', () => {
  it("removes only the given user's expired sessions", async () => {
    const past = new Date(Date.now() - 60_000)
    const future = new Date(Date.now() + 60_000)
    const base = { createdAt: past }
    await adapter.createSession({
      ...base,
      userId: 'u1',
      token: 'u1-expired',
      expiresAt: past,
    })
    await adapter.createSession({
      ...base,
      userId: 'u1',
      token: 'u1-live',
      expiresAt: future,
    })
    await adapter.createSession({
      ...base,
      userId: 'u2',
      token: 'u2-expired',
      expiresAt: past,
    })

    await adapter.deleteExpiredSessions('u1')

    expect(await adapter.findSession('u1-expired')).toBeNull()
    expect(await adapter.findSession('u1-live')).not.toBeNull()
    expect(await adapter.findSession('u2-expired')).not.toBeNull()
  })

  it('runs on login through createAuth', async () => {
    const { _id } = await db.users.insert({ email: 'dave@example.com' })
    await adapter.createSession({
      userId: _id,
      token: 'stale',
      expiresAt: new Date(Date.now() - 1000),
      createdAt: new Date(Date.now() - 2000),
    })
    const user = await adapter.findUserById(_id)
    await auth.createSession(user!)
    expect(await adapter.findSession('stale')).toBeNull()
  })
})

describe('deleteExpired', () => {
  const NOW = new Date('2026-06-01T12:00:00.000Z')
  const MINUTE = 60_000

  function at(offset: number): Date {
    return new Date(NOW.getTime() + offset)
  }

  function session(userId: string, token: string, expiresAt: Date) {
    return adapter.createSession({ userId, token, expiresAt, createdAt: at(-60 * MINUTE) })
  }

  function token(userId: string, type: string, expiresAt: Date, attempts?: number) {
    return adapter.createToken({
      userId,
      token: `${userId}-${type}`,
      type,
      expiresAt,
      createdAt: at(-60 * MINUTE),
      ...(attempts === undefined ? {} : { attempts }),
    })
  }

  it('removes the sessions and tokens of every user that ended before now, and counts them', async () => {
    await session('u1', 'u1-expired', at(-MINUTE))
    await session('u1', 'u1-live', at(MINUTE))
    await session('u2', 'u2-expired', at(-30 * 24 * 60 * MINUTE))
    await session('u3', 'u3-live', at(7 * 24 * 60 * MINUTE))
    await token('u1', 'email_verification', at(-MINUTE))
    await token('u1', 'password_reset', at(MINUTE))
    await token('u2', 'login_code', at(-1), 3)
    await token('u2', 'invite', at(-MINUTE))
    await token('u3', 'login_code', at(MINUTE), 0)

    expect(await adapter.deleteExpired!(NOW)).toEqual({ sessions: 2, tokens: 3 })

    expect(await adapter.findSession('u1-expired')).toBeNull()
    expect(await adapter.findSession('u2-expired')).toBeNull()
    expect(await adapter.findSession('u1-live')).not.toBeNull()
    expect(await adapter.findSession('u3-live')).not.toBeNull()
    expect(await db.sessions.count()).toBe(2)

    expect(await adapter.findUserToken('u1', 'email_verification')).toBeNull()
    expect(await adapter.findUserToken('u2', 'login_code')).toBeNull()
    expect(await adapter.findUserToken('u2', 'invite')).toBeNull()
    expect(await adapter.findUserToken('u1', 'password_reset')).not.toBeNull()
    expect((await adapter.findUserToken('u3', 'login_code'))?.attempts).toBe(0)
    expect(await db.tokens.count()).toBe(2)
  })

  it('leaves what ends at this very moment, and takes it a millisecond later', async () => {
    await session('u1', 'ends-now', NOW)
    await token('u1', 'invite', NOW)

    expect(await adapter.deleteExpired!(NOW)).toEqual({ sessions: 0, tokens: 0 })
    expect(await adapter.findSession('ends-now')).not.toBeNull()
    expect(await adapter.findUserToken('u1', 'invite')).not.toBeNull()

    expect(await adapter.deleteExpired!(at(1))).toEqual({ sessions: 1, tokens: 1 })
    expect(await db.sessions.count()).toBe(0)
    expect(await db.tokens.count()).toBe(0)
  })

  it('goes by the time it is given, not by the clock', async () => {
    const tomorrow = new Date(Date.now() + 24 * 60 * MINUTE)
    const yesterday = new Date(Date.now() - 24 * 60 * MINUTE)
    await session('u1', 'ends-tomorrow', tomorrow)
    await session('u1', 'ended-yesterday', yesterday)

    expect(await adapter.deleteExpired!(new Date(yesterday.getTime() - MINUTE))).toEqual({
      sessions: 0,
      tokens: 0,
    })
    expect(await adapter.deleteExpired!(new Date(tomorrow.getTime() + MINUTE))).toEqual({
      sessions: 2,
      tokens: 0,
    })
  })

  it('finds nothing in empty collections, and nothing twice', async () => {
    expect(await adapter.deleteExpired!(NOW)).toEqual({ sessions: 0, tokens: 0 })

    await session('u1', 'expired', at(-MINUTE))
    await token('u1', 'invite', at(-MINUTE))
    expect(await adapter.deleteExpired!(NOW)).toEqual({ sessions: 1, tokens: 1 })
    expect(await adapter.deleteExpired!(NOW)).toEqual({ sessions: 0, tokens: 0 })
  })

  it('leaves the users alone', async () => {
    const { _id } = await db.users.insert({
      email: 'judy@example.com',
      expiresAt: at(-MINUTE).toISOString(),
    })
    await session(_id, 'expired', at(-MINUTE))

    await adapter.deleteExpired!(NOW)

    expect((await adapter.findUserById(_id))?.email).toBe('judy@example.com')
  })

  describe('through auth.sweep()', () => {
    const HOUR = 60 * MINUTE
    const DAY = 24 * HOUR

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: NOW })
      auth = createAuth({ loginCodeSecret: 'login-code-secret' }, { db: adapter })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('removes what the accounts left behind that did not come back', async () => {
      const gone = (await adapter.findUserById(
        (await db.users.insert({ email: 'gone@example.com' }))._id,
      ))!
      const active = (await adapter.findUserById(
        (await db.users.insert({ email: 'active@example.com' }))._id,
      ))!

      await auth.createSession(gone)
      await auth.sendLoginCode(gone, async () => {})
      await auth.sendPasswordResetEmail(gone, async () => {})
      await auth.sendVerificationEmail(gone, async () => {})

      // The code is good for ten minutes, the reset link for an hour, the other link for a day.
      vi.setSystemTime(at(10 * MINUTE))
      expect(await auth.sweep()).toEqual({ sessions: 0, tokens: 0 })
      vi.setSystemTime(at(10 * MINUTE + 1))
      expect(await auth.sweep()).toEqual({ sessions: 0, tokens: 1 })
      expect(await db.tokens.findOne({ userId: gone.id, type: 'login_code' })).toBeNull()

      vi.setSystemTime(at(DAY + 1))
      expect(await auth.sweep()).toEqual({ sessions: 0, tokens: 2 })
      expect(await db.tokens.count()).toBe(0)

      vi.setSystemTime(at(6 * DAY + HOUR))
      const session = await auth.createSession(active)
      let link = ''
      await auth.sendVerificationEmail(active, async (_email, sent) => {
        link = sent
      })

      // A session lasts seven days: the one of the account that left has run out, no other.
      vi.setSystemTime(at(7 * DAY + 1))
      expect(await auth.sweep()).toEqual({ sessions: 1, tokens: 0 })
      expect(await db.sessions.findOne({ userId: gone.id })).toBeNull()
      expect((await auth.validateSession(session.token))?.userId).toBe(active.id)
      expect((await auth.verifyEmail(link))?.id).toBe(active.id)
    })
  })
})

describe('users collection with a zod schema', () => {
  const schema = z.object({
    email: z.string(),
    name: z.string(),
    passwordHash: z.string().nullable().optional(),
    emailVerifiedAt: z.string().nullable().optional(),
  })

  it('reads and writes the auth fields through the schema', async () => {
    db = openDb(schema)
    adapter = createFlatdbAuthAdapter(db)
    auth = createAuth({}, { db: adapter })

    const { _id } = await db.users.insert({
      email: 'erin@example.com',
      name: 'Erin',
    })
    const user = await adapter.findUserById(_id)
    expect(user).toEqual({
      id: _id,
      email: 'erin@example.com',
      passwordHash: null,
      emailVerifiedAt: null,
    })

    await adapter.markEmailVerified(_id)
    await adapter.updateUserPassword(_id, 'scrypt:hash')
    const after = await adapter.findUserById(_id)
    expect(after?.emailVerifiedAt).toBeInstanceOf(Date)
    expect(after?.passwordHash).toBe('scrypt:hash')
    expect((await db.users.findById(_id))?.name).toBe('Erin')
  })

  it('a schema that does not declare the auth fields loses them on write', async () => {
    db = openDb(z.object({ name: z.string() }))
    adapter = createFlatdbAuthAdapter(db)

    const { _id } = await db.users.insert({
      name: 'No Email',
      email: 'stripped@example.com',
    })
    await expect(adapter.findUserById(_id)).rejects.toThrow(/must declare email/)
    expect(await adapter.findUserByEmail('stripped@example.com')).toBeNull()
  })
})

describe('packaging', () => {
  it('the adapter imports neither flatdb nor node built-ins, and the auth entry does not load it', () => {
    const adapterSource = readFileSync(new URL('../adapters/flatdb.ts', import.meta.url), 'utf8')
    expect(adapterSource).not.toMatch(/from ['"]@loewen-digital\/flatdb/)
    expect(adapterSource).not.toMatch(/from ['"]node:/)

    const entrySource = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
    expect(entrySource).not.toMatch(/adapters\/flatdb/)
  })
})
