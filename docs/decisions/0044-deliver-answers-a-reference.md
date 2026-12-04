# 0044 — `deliver` answers a reference to what it filed

## Context

An app that shows a user the messages they sent needs the number of the issue each one became.
`deliver` resolved with nothing, so apps read GitHub's answer through the `fetch` they hand to
`githubIssueSink` — a workaround every app built from the template inherits.

## Decision

`FeedbackSink.deliver` resolves with `FeedbackReference | void`: `{ number, url }` for the issue
`githubIssueSink` filed, nothing for a sink with nothing to refer to. `void` in the union, not
`undefined`, so a sink written as `Promise<void>` still satisfies the interface.

GitHub's answer is read as a courtesy, not as a condition: an answer without an integer `number`
and an `http(s)` `html_url` — apps put that address in a link — gives no reference and no error. The issue
exists; failing a filed message over an unreadable body would send the handler to its fallback
and file the message twice.

The reference stays inside the handler. The endpoint is public, so it goes on answering
`{ ok: true }`; an app that wants the number wraps its sink and keeps it there.

## Consequences

- Apps drop the `fetch` wrapper and read the result of `deliver`.
- A sink of your own keeps compiling, and callers that ignore the result keep compiling.
- Where the number matters and the answer was unreadable, the app sees nothing filed under a
  number — the message is in the repository, only not linked.
