import type { AuthDbAdapter, AuthSession, AuthToken, AuthUser } from '../types.js'

/** A document as a flatdb auto-mode collection returns it. */
export type FlatdbDocument = Record<string, unknown> & { _id: string }

/**
 * The slice of a flatdb auto-mode `Collection` this adapter uses.
 *
 * Declared here so this file never imports `@loewen-digital/flatdb` (an
 * optional peer dependency); any `Collection` from flatdb satisfies it
 * structurally, the same way `RedisClient` works for the redis session driver.
 */
export interface FlatdbCollection {
  insert(doc: Record<string, unknown>): Promise<FlatdbDocument>
  findById(id: string): Promise<FlatdbDocument | null>
  findOne(filter: Record<string, unknown>): Promise<FlatdbDocument | null>
  update(filter: Record<string, unknown>, changes: Record<string, unknown>): Promise<number>
  delete(filter: Record<string, unknown>): Promise<number>
}

export interface FlatdbAuthCollections {
  /** The app's own users collection. Documents carry `email`, `passwordHash`, `emailVerifiedAt`. */
  users: FlatdbCollection
  /**
   * Auth sessions: `userId`, `token` (the SHA-256 hash, as the auth module hands it over),
   * `expiresAt`, `createdAt`. The hash is also the document's `_id`.
   */
  sessions: FlatdbCollection
  /**
   * One-time tokens: `userId`, `token` (the hash), `type`, `expiresAt`, `createdAt`, and
   * `attempts` (a number) on login codes.
   */
  tokens: FlatdbCollection
}

/**
 * `AuthDbAdapter` on flatdb collections.
 *
 * Dates are stored as ISO 8601 strings (JSON has no `Date`; ISO strings order
 * correctly under flatdb's `$lt`) and returned as `Date`. flatdb's `_id` is the
 * `id` the auth module sees. When a collection has a zod schema, that schema
 * must declare the fields listed on `FlatdbAuthCollections`; flatdb strips
 * unknown fields on write by default.
 *
 * A session is stored under the hash of its token, so finding it reads one object where flatdb
 * reads single objects, as on R2, whatever the collection declares as `unique`
 * (docs/decisions/0044). That takes a flatdb that accepts an `_id` on insert, 0.4 or newer.
 *
 * Usage:
 *   const db = flatdb(adapter, { users: collection(userSchema), sessions: collection(), tokens: collection() })
 *   const auth = createAuth({}, { db: createFlatdbAuthAdapter(db) })
 *
 * flatdb 0.4 types each collection from its definition, so `db` passes as it is.
 */
export function createFlatdbAuthAdapter(collections: FlatdbAuthCollections): AuthDbAdapter {
  const { users, sessions, tokens } = collections

  return {
    async findUserByEmail(email) {
      const doc = await users.findOne({ email })
      return doc ? toUser(doc) : null
    },

    async findUserById(id) {
      const doc = await users.findById(String(id))
      return doc ? toUser(doc) : null
    },

    async createSession(data) {
      const doc = await sessions.insert({
        _id: data.token,
        userId: data.userId,
        token: data.token,
        expiresAt: data.expiresAt.toISOString(),
        createdAt: data.createdAt.toISOString(),
      })
      return toSession(doc)
    },

    async findSession(token) {
      const doc = await sessions.findById(token)
      return doc ? toSession(doc) : null
    },

    async deleteSession(token) {
      await sessions.delete({ token })
    },

    async updateSessionExpiry(token, expiresAt) {
      await sessions.update({ token }, { expiresAt: expiresAt.toISOString() })
    },

    async deleteExpiredSessions(userId) {
      await sessions.delete({
        userId,
        expiresAt: { $lt: new Date().toISOString() },
      })
    },

    async deleteUserSessions(userId) {
      await sessions.delete({ userId })
    },

    // One read of each collection's index, and one delete per document that has run out.
    async deleteExpired(now) {
      const expired = { expiresAt: { $lt: now.toISOString() } }
      return { sessions: await sessions.delete(expired), tokens: await tokens.delete(expired) }
    },

    async createToken(data) {
      const doc = await tokens.insert({
        userId: data.userId,
        token: data.token,
        type: data.type,
        expiresAt: data.expiresAt.toISOString(),
        createdAt: data.createdAt.toISOString(),
        ...(data.attempts === undefined ? {} : { attempts: data.attempts }),
      })
      // A schema that strips `attempts` would leave a login code without its attempt limit.
      if (data.attempts !== undefined && doc.attempts !== data.attempts) {
        await tokens.delete({ _id: doc._id })
        throw new TypeError(
          'flatdb auth adapter: the tokens schema must declare "attempts" (a number, optional); ' +
            'flatdb strips undeclared fields, and a login code without it could be guessed without limit.',
        )
      }
      return toToken(doc)
    },

    async findToken(token, type) {
      const doc = await tokens.findOne({ token, type })
      return doc ? toToken(doc) : null
    },

    async findUserToken(userId, type) {
      const doc = await tokens.findOne({ userId, type })
      return doc ? toToken(doc) : null
    },

    // Read, add one, write: flatdb has no atomic increment, so guesses that arrive in the same
    // instant can share a count. The limit is soft under concurrency; rate limit the endpoint.
    async countTokenAttempt(id) {
      const doc = await tokens.findById(id)
      if (!doc) return null
      const attempts = (typeof doc.attempts === 'number' ? doc.attempts : 0) + 1
      await tokens.update({ _id: id }, { attempts })
      return attempts
    },

    async deleteToken(id) {
      await tokens.delete({ _id: id })
    },

    async deleteTokens(userId, type) {
      await tokens.delete({ userId, type })
    },

    async updateUserPassword(id, passwordHash) {
      await users.update({ _id: String(id) }, { passwordHash })
    },

    async markEmailVerified(id) {
      await users.update({ _id: String(id) }, { emailVerifiedAt: new Date().toISOString() })
    },
  }
}

function toUser(doc: FlatdbDocument): AuthUser {
  if (typeof doc.email !== 'string') {
    throw new TypeError(
      `flatdb auth adapter: user ${doc._id} has no "email". ` +
        'The users schema must declare email, passwordHash and emailVerifiedAt; flatdb strips undeclared fields.',
    )
  }
  return {
    id: doc._id,
    email: doc.email,
    passwordHash: typeof doc.passwordHash === 'string' ? doc.passwordHash : null,
    emailVerifiedAt: toNullableDate(doc.emailVerifiedAt, 'emailVerifiedAt'),
  }
}

function toSession(doc: FlatdbDocument): AuthSession {
  return {
    id: doc._id,
    userId: toUserId(doc.userId),
    token: String(doc.token),
    expiresAt: toDate(doc.expiresAt, 'expiresAt'),
    createdAt: toDate(doc.createdAt, 'createdAt'),
  }
}

function toToken(doc: FlatdbDocument): AuthToken {
  return {
    id: doc._id,
    userId: toUserId(doc.userId),
    token: String(doc.token),
    type: String(doc.type),
    expiresAt: toDate(doc.expiresAt, 'expiresAt'),
    createdAt: toDate(doc.createdAt, 'createdAt'),
    ...(typeof doc.attempts === 'number' ? { attempts: doc.attempts } : {}),
  }
}

function toUserId(value: unknown): string | number {
  return typeof value === 'number' ? value : String(value)
}

function toDate(value: unknown, field: string): Date {
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value)
    if (!Number.isNaN(date.getTime())) return date
  }
  throw new TypeError(
    `flatdb auth adapter: "${field}" is not an ISO date string: ${JSON.stringify(value)}`,
  )
}

function toNullableDate(value: unknown, field: string): Date | null {
  return value === null || value === undefined ? null : toDate(value, field)
}
