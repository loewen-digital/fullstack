# 0044 · The session token names its user, so session and user are read together

## Context

#67: on flatdb with R2 a signed-in request read a lookup, the session and the user, one after the other. To read the
user next to the session the request has to name them. The alternative, copies of the user's fields on the session
document, is one read, but apps write their users directly and the copies would go stale.

## Decision

A token is `<64 hex>.<user id>`, the id as base64url of its JSON, and the hash covers all of it: another id is another
hash and finds no session. The flatdb adapter stores a session with that hash as its `_id`. The app reads the user:
`loadUser` next to `db` in `createAuth`, the opt-in 0010 left open, with fields and a type of the app's own. It starts
before the session is known, and its answer counts only for a valid session. No user ends the session.

## Consequences

Sessions from before end on flatdb: the old lookup as a fallback costs four reads in a row, and with sliding sessions
(0028) daily users would never leave it. The peer range starts at flatdb 0.4, the first to take an `_id`. Whoever
holds the cookie can read the user id. A made-up token can cost one read of a user more.
