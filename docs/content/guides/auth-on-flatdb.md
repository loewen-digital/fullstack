---
title: Auth on flatdb
description: Run the auth module on @loewen-digital/flatdb collections with the session module on the cookie driver, locally and on Cloudflare Workers
---

# Auth on flatdb

This guide wires `auth` to [`@loewen-digital/flatdb`](https://github.com/loewen-digital/flatdb) and puts the `session` module on the cookie driver. It is the setup `sveltekit-ai-starter-template` uses: JSON documents in a folder locally, in an R2 bucket on Cloudflare Workers, no SQL database.

Where things live:

| | Storage | Holds |
|---|---|---|
| `auth` | flatdb collections `users`, `sessions`, `tokens` | Login state: password hashes, server-side sessions, one-time tokens. Revocable by deleting the document. |
| `session` | signed cookie | Flash messages and old input. Nothing else, and nothing from it touches R2. |

Design and reasoning: [ADR 0001](https://github.com/loewen-digital/fullstack/blob/main/docs/adr/0001-flatdb-driver.md).

## Install

```bash
npm install @loewen-digital/flatdb zod
```

flatdb is an optional peer dependency of fullstack; `@loewen-digital/fullstack/auth/flatdb` imports nothing from it, so the version you install is the one you use: 0.4 or newer. flatdb requires Node 24.

## Collections

`auth` needs three auto-mode collections. `users` is your own users collection with the auth fields added; `sessions` and `tokens` belong to `auth`. Their `token` field holds the SHA-256 hash of the token the cookie or the mail carries, never the token itself, so the bucket's contents log nobody in. Dates are stored as ISO 8601 strings (JSON has no `Date`; ISO strings sort correctly under flatdb's `$lt`) and come back as `Date` from the adapter. flatdb strips fields a zod schema does not declare, so every schema declares what the adapter writes.

```ts
// src/lib/server/db.ts
import { flatdb, collection, type StorageAdapter } from '@loewen-digital/flatdb'
import { z } from 'zod'

export const userSchema = z.object({
  email: z.string().email(),
  name: z.string().optional(),
  passwordHash: z.string().nullable().optional(),
  emailVerifiedAt: z.string().datetime().nullable().optional(),
})

const sessionSchema = z.object({
  userId: z.string(),
  token: z.string(),
  expiresAt: z.string().datetime(),
  createdAt: z.string().datetime(),
})

const tokenSchema = z.object({
  userId: z.string(),
  token: z.string(),
  type: z.string(),
  expiresAt: z.string().datetime(),
  createdAt: z.string().datetime(),
  attempts: z.number().optional(), // login codes count their verifications here
})

export function createDb(adapter: StorageAdapter) {
  return flatdb(adapter, {
    users: collection(userSchema),
    sessions: collection(sessionSchema),
    tokens: collection(tokenSchema),
  })
}

export type AppDb = ReturnType<typeof createDb>
```

Add your own fields to `userSchema` as you like; `auth` reads and writes only `email`, `passwordHash` and `emailVerifiedAt`. flatdb's `_id` is the user id `auth` sees. Every collection is a folder (`data/users/<id>.json`) plus an `_index.json` that holds all documents of the collection; on R2 the keys mirror that layout.

## Auth

`createFlatdbAuthAdapter` turns the three collections into the `AuthDbAdapter` that `createAuth` takes. Keep the adapter around as well: `findUserByEmail` returns the `AuthUser` a login needs. The auth cookie carries the opaque session token; the SvelteKit adapter's `createHandle`, `setAuthCookie` and `clearAuthCookie` agree on its name (`fs_token`), only the lifetime is yours.

```ts
// src/lib/server/auth.ts
import { createAuth } from '@loewen-digital/fullstack/auth'
import { createFlatdbAuthAdapter } from '@loewen-digital/fullstack/auth/flatdb'
import type { AppDb } from './db'

/** Auth sessions and their cookie live this long, in seconds. */
export const SESSION_TTL = 7 * 24 * 3600

/** The signed-in user as pages and endpoints see it. The password hash stays in the collection. */
export interface SessionUser {
  id: string
  email: string
  name: string | null
}

export function createAppAuth(db: AppDb) {
  const authDb = createFlatdbAuthAdapter(db)
  const auth = createAuth(
    { sessionTtl: SESSION_TTL },
    {
      db: authDb,
      async loadUser(id): Promise<SessionUser | null> {
        const user = await db.users.findById(String(id))
        return user && { id: user._id, email: user.email, name: user.name ?? null }
      },
    },
  )
  return { authDb, auth }
}
```

`loadUser` decides what the app knows about the signed-in user on every request. It is read at the same time as the session ([auth](/modules/auth#the-current-user)); a session whose user is gone is ended.

Both factories hold no state and cost nothing to create, which matters below: on Workers they are built per request. To keep users signed in while they use the app, add `sessionExtendAfter` next to `sessionTtl` ([auth](/modules/auth#signed-in-while-in-use)); the adapter writes the later `expiresAt` into the session document and the hook below sends the cookie again.

## Session on the cookie driver

The cookie driver signs the session payload with HMAC-SHA256 and stores it in the cookie. Its limits:

- **About 4 KB.** Browsers drop larger cookies, and the session then comes back empty. Flash messages and a form's old input fit; a long textarea may not.
- **Signed, not encrypted.** Anyone with the cookie can read its JSON. Nothing secret goes in: no tokens, no password hashes, no personal data you would not show the user.
- **The login state is not in it.** Who is logged in is the `fs_token` cookie plus the session document in `sessions`, validated on every request by the hook below. The flash cookie can be lost or cleared without logging anyone out.

`createSession({ driver: 'cookie', secret })` is the whole setup. `createHandle` opens the session from the `fsid` cookie and writes the signed payload back after the response, whenever it changed. A tampered cookie fails the signature check and yields an empty session; so does one older than `maxAge` (two hours by default). The secret comes from `SESSION_SECRET`: a Workers secret in production (`wrangler secret put SESSION_SECRET`), `.env` locally.

## Wiring it in SvelteKit

Everything is built inside the request. flatdb caches a collection's index in memory and refreshes it only on its own writes, so a module-level database serves stale reads on Workers as soon as another isolate has written. The auth factories and the session manager follow the same rule because they are free to build and the session's data comes from the cookie, not from memory.

The hook builds the stack and hands the request to the adapter's `createHandle`: it opens the flash session from its cookie, validates the auth cookie, sets `locals.session`, `locals.authSession` and `locals.user`, and writes the session cookie after the response. Building the handle per request costs nothing: it is a closure over the stack.

```ts
// src/hooks.server.ts
import type { Handle } from '@sveltejs/kit/hooks'
import { env } from '$env/dynamic/private'
import { FsAdapter, R2Adapter } from '@loewen-digital/flatdb'
import { createHandle } from '@loewen-digital/fullstack/adapters/sveltekit'
import { createSession } from '@loewen-digital/fullstack/session'
import { createDb } from '#lib/server/db.js'
import { createAppAuth } from '#lib/server/auth.js'

export const handle: Handle = async ({ event, resolve }) => {
  if (!env.SESSION_SECRET) throw new Error('SESSION_SECRET is not set')

  const bucket = event.platform?.env.CONTENT
  const db = createDb(bucket ? new R2Adapter({ bucket, prefix: 'data' }) : new FsAdapter('./data'))
  const { authDb, auth } = createAppAuth(db)
  const session = createSession({ driver: 'cookie', secret: env.SESSION_SECRET })

  event.locals.db = db
  event.locals.authDb = authDb
  event.locals.auth = auth

  return createHandle({ auth, session })({ event, resolve })
}
```

```ts
// src/app.d.ts
import type { AuthDbAdapter, AuthInstance, AuthSession } from '@loewen-digital/fullstack/auth'
import type { SessionHandle } from '@loewen-digital/fullstack/session'
import type { SessionUser } from '#lib/server/auth.js'
import type { AppDb } from '#lib/server/db.js'

declare global {
  namespace App {
    interface Locals {
      db: AppDb
      authDb: AuthDbAdapter
      auth: AuthInstance
      session: SessionHandle
      authSession: AuthSession | null
      user: SessionUser | null
    }
    interface Platform {
      env: { CONTENT: R2Bucket }
    }
  }
}

export {}
```

`R2Bucket` comes from `@cloudflare/workers-types` (add it to `compilerOptions.types`). `locals.user` is what `loadUser` answered, `null` when nobody is signed in; load the rest of the document from `locals.db.users` where you need more.

### Register and log in

```ts
// src/routes/login/+page.server.ts
import { fail, redirect } from '@sveltejs/kit'
import { setAuthCookie } from '@loewen-digital/fullstack/adapters/sveltekit'
import { SESSION_TTL } from '#lib/server/auth.js'
import type { Actions } from './$types'

export const actions: Actions = {
  register: async (event) => {
    const { auth, db } = event.locals
    const form = await event.request.formData()
    const email = String(form.get('email') ?? '')
    const password = String(form.get('password') ?? '')

    if (await db.users.findOne({ email })) return fail(422, { error: 'Email already registered' })
    await db.users.insert({ email, passwordHash: await auth.hashPassword(password), emailVerifiedAt: null })
    redirect(303, '/login')
  },

  login: async (event) => {
    const { auth, authDb, session } = event.locals
    const form = await event.request.formData()
    const email = String(form.get('email') ?? '')
    const password = String(form.get('password') ?? '')

    const user = await authDb.findUserByEmail(email)
    if (!user?.passwordHash || !(await auth.verifyPassword(password, user.passwordHash))) {
      session.flashInput({ email })
      return fail(401, { error: 'Invalid credentials' })
    }

    const authSession = await auth.createSession(user)
    setAuthCookie(event, authSession.token, { maxAge: SESSION_TTL })
    session.flash('notice', 'Welcome back')
    redirect(303, '/dashboard')
  },
}
```

```ts
// src/routes/dashboard/+page.server.ts
import { redirect } from '@sveltejs/kit'
import type { PageServerLoad } from './$types'

export const load: PageServerLoad = async ({ locals }) => {
  if (!locals.user) redirect(303, '/login')
  return { user: locals.user, notice: locals.session.getFlash<string>('notice') }
}
```

Logout destroys the server-side session and clears its cookie; the flash session stays as it is:

```ts
// src/routes/logout/+page.server.ts
import { redirect } from '@sveltejs/kit'
import { clearAuthCookie } from '@loewen-digital/fullstack/adapters/sveltekit'
import type { Actions } from './$types'

export const actions: Actions = {
  default: async (event) => {
    const { auth, authSession } = event.locals
    if (authSession) await auth.destroySession(authSession.token)
    clearAuthCookie(event)
    redirect(303, '/login')
  },
}
```

Email verification and password reset work unchanged: `auth.sendVerificationEmail(user, send)`, `auth.verifyEmail(token)`, `auth.sendPasswordResetEmail(user, send)`, `auth.resetPassword(token, password)`. The tokens' hashes land in `tokens`; the token itself is only in the mail. A reset returns the user and deletes every document of theirs in `sessions`, so a reset after a takeover logs the attacker out; give the browser that reset the password a fresh session with `auth.createSession(user)` and `setAuthCookie`, or send it to `/login`. `auth.destroyUserSessions(userId)` does the same deletion on its own, for a "log out everywhere" button. Sending a new link deletes the user's earlier tokens of that type, and a token that is presented is deleted, so `tokens` holds at most one live token per user and type.

[Login by e-mail code](/modules/auth#login-by-e-mail-code) runs on the same collection: `auth.sendLoginCode(user, send)` and `auth.verifyLoginCode(user, code)` with `loginCodeSecret` in the auth config. The code's document carries `attempts`, which is why the token schema declares it; the adapter refuses to store a login code through a schema that strips the field.

## Cloudflare Workers

```jsonc
// wrangler.jsonc
{
  "compatibility_flags": ["nodejs_compat"],
  "r2_buckets": [{ "binding": "CONTENT", "bucket_name": "my-app-content" }]
}
```

- **`nodejs_compat` is required** twice over: flatdb's entry exports `FsAdapter`, whose `node:fs` import has to resolve, and fullstack's `auth` uses `node:crypto` for scrypt.
- **`R2Adapter` takes the binding from `platform.env`**, as in the hook above. `prefix` namespaces all keys, so one bucket can hold the database next to other files.
- **One database per request.** Adapter, collections, `createFlatdbAuthAdapter`, `createAuth` and the session manager are built inside `handle`, never at module level. Concurrent writes to a collection's index are safe: flatdb writes `_index.json` with a compare-and-swap on the etag and retries. Two requests updating the same document at once end last-writer-wins.
- **A signed-in request reads two objects at once.** The session is stored under the hash of its token and the token names the user, so the hook reads `sessions/<hash>.json` and `users/<id>.json` side by side: one round trip to the bucket before your code runs. `sessions` needs no `unique` for that. Sessions from fullstack 0.10 and older are stored under another id and end with the update; their users sign in once more.
- `SESSION_SECRET` is a Workers secret; `$env/dynamic/private` reads it through `adapter-cloudflare`.

## Local development and tests

Locally the hook falls back to `FsAdapter('./data')`: readable JSON, one file per document, `data/users/<id>.json`. Commit the folder or ignore it, as suits the app. `SESSION_SECRET` comes from `.env`.

Tests use `MemoryAdapter` and never touch the filesystem. `createDb` and `createAppAuth` take the adapter, so a test builds the whole stack in two lines:

```ts
import { describe, it, expect } from 'vitest'
import { MemoryAdapter } from '@loewen-digital/flatdb'
import { createDb } from '#lib/server/db.js'
import { createAppAuth } from '#lib/server/auth.js'

describe('login', () => {
  it('verifies the password and creates a session', async () => {
    const db = createDb(new MemoryAdapter())
    const { auth, authDb } = createAppAuth(db)
    await db.users.insert({ email: 'a@example.com', passwordHash: await auth.hashPassword('secret') })

    const user = await authDb.findUserByEmail('a@example.com')
    expect(await auth.verifyPassword('secret', user!.passwordHash!)).toBe(true)
    const session = await auth.createSession(user!)
    expect(await auth.validateSession(session.token)).not.toBeNull()
  })
})
```

## Expired auth sessions

`auth.createSession` deletes the user's own expired sessions before it inserts the new one ([decision 0002](https://github.com/loewen-digital/fullstack/blob/main/docs/decisions/0002-expired-sessions-on-login.md)): one query per login, scoped to that user, no scheduled job needed for active users. `validateSession` deletes an expired session it comes across. Sessions of users who never return stay in the collection, as do the expired one-time tokens of users who never click the link.

`auth.sweep()` removes those: every expired document in `sessions` and `tokens`, whoever it belongs to, and it answers how many. The adapter reads the index of the two collections and deletes one file per document that has expired; `users` is not touched. Nothing calls it for you. Without a scheduler, the login action is a good place, right after `auth.createSession(user)`: the app is awake anyway, and one that nobody signs in to gathers nothing new.

```ts
// src/lib/server/sweep.ts
import type { AuthInstance } from '@loewen-digital/fullstack/auth'

/** Removes what has expired, of every account. A sweep that fails does not fail the sign-in. */
export async function sweepExpired(auth: AuthInstance): Promise<void> {
  try {
    await auth.sweep() // { sessions: 2, tokens: 1 }
  } catch (error) {
    console.error('auth: sweep failed', error)
  }
}
```

With a schedule it is the same call. On Workers that is a Cron Trigger; `adapter-cloudflare` builds a fetch-only Worker, so this is a second, tiny Worker on the same bucket:

```ts
// cron/src/index.ts
import { flatdb, collection, R2Adapter } from '@loewen-digital/flatdb'
import { createAuth } from '@loewen-digital/fullstack/auth'
import { createFlatdbAuthAdapter } from '@loewen-digital/fullstack/auth/flatdb'

export default {
  async scheduled(_event: ScheduledEvent, env: { CONTENT: R2Bucket }) {
    const db = flatdb(new R2Adapter({ bucket: env.CONTENT, prefix: 'data' }), {
      users: collection(),
      sessions: collection(),
      tokens: collection(),
    })
    const auth = createAuth({}, { db: createFlatdbAuthAdapter(db) })
    const { sessions, tokens } = await auth.sweep()
    console.log(`auth: swept ${sessions} sessions and ${tokens} tokens`)
  },
}
```

```jsonc
// cron/wrangler.jsonc
{
  "compatibility_flags": ["nodejs_compat"],
  "r2_buckets": [{ "binding": "CONTENT", "bucket_name": "my-app-content" }],
  "triggers": { "crons": ["0 3 * * *"] }
}
```

Locally `auth.sweep()` runs from any script against `FsAdapter('./data')`.
