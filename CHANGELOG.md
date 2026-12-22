# Changelog

All notable changes to `@particle-academy/fancy-cowork` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

**Pre-1.0, breaking changes land in MINOR releases.** Read those entries before
upgrading.

## [Unreleased]

## [0.4.0] - 2026-12-22

### Security

- **BREAKING: a second identity on a live participant's `ref` can no longer act as that
  person.** `leave`, `end`, `follow`, `activate`, `consent` and the session's channel now
  answer `409 cowork.denied.ref-in-use`, as `join`, intents and `heartbeat` already did.
  What to do: nothing, if `identify` gives each person the same `ref` and `actingFor` on
  every request. If yours sends `actingFor` on some routes only, send it on all of them.
- **Handle and route globs are matched in linear time.** A pattern with several `*` and
  a long value could keep the process busy for many seconds. The same patterns match the
  same values. Nothing to do.
- **BREAKING: the size limits cover everything that is relayed or stored.**
  - What sits beside an `app` payload counts against `size.intentBytes` (413). What to do:
    put your data in `payload`, which has its own limit, `size.appBytes`.
  - `revision` is a whole number, 0 or more, or absent, on every kind of intent (else
    422). What to do: leave it out where you have none.
  - A `route` over 2048 characters is stored as `/`. What to do: nothing, unless your
    paths are that long.
- **BREAKING: a route rule covers every spelling of a path.** A visit whose path has a `.`
  or `..` part, escaped or not, is refused (`cowork.denied.origin`, 422), and a `route` like
  that is stored as `/`. `routes` globs treat an escaped character and the character itself,
  and `//` and `/`, as the same. What to do: send the path the browser shows
  (`location.pathname`); check any `routes` glob that relied on an escaped spelling being
  different.
- **BREAKING: a rule that names `app`, `cursor`, `activity` or `control` in `kinds` now
  applies.** It was ignored. A rule without `kinds` covers what it did: the kinds that act on
  a view. What to do: read your `limits` rules that name one of the four. An `allow` rule
  naming one now limits that kind to what your allow rules match.
- **BREAKING: a participant's own channel has a new name when its ref has other characters
  than letters, digits and `_@,.;-`.** `user:1` is now
  `private-cowork.participant.user=3A1`, so the signature for one person's channel can never
  serve for another's. What to do: subscribe to the `channel` that a start or request now answers with. An old client asking for the old
  name gets 403 with the new name in `channel`, and until it uses that it misses
  `cowork.activated`; everything on the session's own channel keeps working. Refs without
  other characters keep their name.
- **BREAKING: `signPusherAuth` signs no channel name with a colon**, or over 164 characters
  (a participant's own channel may be longer). What to do: nothing, if you sign what
  `authorizeChannel` allowed.
- **BREAKING: `follow` takes a ref or `null`**; anything else is 422
  `cowork.invalid.intent`, as in PHP. An intent nested deeper than 62 levels is 422 too,
  where it answered 500. What to do: nothing, unless you send either.
- **Names every JavaScript object inherits, such as `valueOf`, are no longer taken for
  participants**, predicates or middleware. Nothing to do.
- **BREAKING: an unknown `control.mode` throws** instead of meaning free control; the
  handlers answer `500 cowork.host.error` and nothing is saved. A `control` without a
  `mode` is now `baton`, the default. What to do: check the spelling in your `config`:
  `free`, `ranked` or `baton`, in lower case. If you relied on `control: {}` being free,
  write `{ mode: "free" }`.
- **BREAKING: an unknown `consent`, `routing` or `control.scope` throws too.** A misspelt
  `consent: "accept"` admitted people without the subject's consent, and a misspelt
  `scope: "session"` meant `view`. An absent, `undefined` or `null` value takes the
  default: `notify`, `server`, `view`. What to do: check the spelling in your `config`:
  `consent` is `none`, `notify` or `accept`; `routing` is `server` or `direct`; `scope` is
  `view` or `session`.
- **BREAKING: a `subject` that is not text throws** instead of being compared with refs it can
  never equal. What to do: return a ref, `String(user.id)` for a numeric id. Absent,
  `undefined` or `null` still means the starter.
- **BREAKING: a limit that is not a number throws** instead of being no limit at all. This
  covers every number in `rate` and `size`, `maxParticipants` and `control.idleMs`: each must
  be finite and 0 or more. `limits`, `rate` and `size` must hold the names they know, `mask`
  and `viewOnly` lists of text, and `allow` and `deny` lists of rules with known `kinds`. An
  absent, `undefined` or `null` value is the default. `presence` and the built-in publisher's
  `timeoutMs` and `port` are checked when you create them. What to do: parse what you read
  from `process.env`, and check `doctor()`. For a limit you want out of the way, write a
  large number, not `Infinity`.

### Added

- `onBroadcastFailed` on `createCowork`, the `BroadcastFailure` type, and `PublishError`,
  which the built-in publisher now throws (still an `Error`, same messages).
- `onError` on `createCowork`: the error behind each `500 cowork.host.error`. Without it,
  each is one `console.error`; before, nothing said why.
- `doctor()` checks your `config` on a sample session: `config` is `ok`, what is wrong with
  it (then `ok` is false), or `not checked` when it is async or needs a real session.
- `doctor()` has `warnings`, which do not change `ok`: a store without `withStartLock`.
- `participantChannel(ref)`, and `channel` in the answer to `start` and `request`.

### Fixed

- **The start limit holds when starts arrive together**, for a store with the new optional
  method `withStartLock(ref, fn)`. `memoryStore()` has it. What to do: if you wrote a
  store, add it; a store without it works as before, without this protection.
- **`leave` works without a valid config**, as `heartbeat` does: a typo no longer keeps
  people in a session.
- **BREAKING: a failed broadcast no longer answers 500 for a change that was saved.** The
  request succeeds, and the failure goes to `onBroadcastFailed`, or to `console.warn`
  without one. What to do: if you watched for that 500, pass `onBroadcastFailed`.
- A `route` that is not text on `start` or `request` is stored as `/` instead of
  answering 500.
- Every valid ref has a channel of its own that can be signed; a ref with a colon, a space
  or a letter outside ASCII had none.
- A ref with half of a surrogate pair is nobody (401): it has no UTF-8 form.
- Preserve the third-party checker exit code through checkout cleanup on Windows CI; a failed check can no longer report success.

### Changed

- **Docs:** the README and `AGENTS.md` say this package is on the Fancy MCP catalog server, which it is. No code changed; nothing to do.
- **CI: the lab-certificate gate verifies against the lab's rotated key list.**
  The lab's first signing key is retired: certificates it already issued still
  verify, and nothing new it signs ever can. Consumers do nothing.

- **Docs:** `AGENTS.md` is now the guide to using this package (install, how to find it on the Fancy MCP catalog server once it is listed, API essentials, traps), and it ships in the package. The contributor notes it held moved to `CONTRIBUTING.md`, and `CLAUDE.md` is now a symlink to it. The README points to the MCP server and to `AGENTS.md`. No code changed; nothing to do.
- CI: re-pin org third-party allowlist to 2614224

## [0.3.0] - 2026-11-15

**The first published version** (council change CC-fancy-0037). Its contract matches
`particle-academy/fancy-cowork` 0.4.1, the PHP leg; the version numbers differ only
because 0.1.0 and 0.2.0 of this package were built and never published.

### Added

- **The re-sync publishes ranked control.** Under `control.mode: "ranked"`, `publicSession`
  (`GET /cowork/sessions/{id}`) carries each participant's effective `rank` (0 for a ref the
  config does not rank) and `control.scope` / `control.idleMs`, so a browser holds its person
  without knowing other people's roles (agent-integrations 0.65.0). `rankedSummary(state,
  config)` is exported. Shared fixtures `d036861f`.
- **`createPusherPublisher({ appId, key, secret, host, port, scheme, fetch? })`**: an
  OPTIONAL `broadcast` for `createCowork` that publishes to any Pusher-protocol server's
  HTTP API (Genie's WebSockets service, Sockudo, Reverb, Pusher), zero dependencies
  (node:crypto, global fetch). Signed per the protocol (pinned to its documented example;
  `pusherEventQuery` is exported), ASCII-only JSON bodies (some servers read the body as
  Latin-1), the 10 KB payload limit, 100-channel chunks, the sender's socket excluded, a
  429 retried after `Retry-After` (at most twice, 3 s in total), and sends one at a time
  in order. A host with its own publisher keeps passing `broadcast`.
- **`session.endReason` on the re-sync**: `ended` (an explicit end), `starter-left` or
  `empty`, and `null` while live; also on `SessionState.endReason`.
- **Generic co-work sessions**, the Node twin of `particle-academy/fancy-cowork`: one
  person driving another's view, several sharing one space, a support rep activating
  an anonymous visitor's request, editors on different pages of one document. **No
  chat**: the only message-shaped thing is an opaque `app` intent handed to the host.
- **Host contracts, all denied until bound:** `identify`, `members`, `authorize`,
  `config`, plus `middleware` and `store`. Each unbound one refuses with
  `cowork.unconfigured.<name>`; `doctor()` lists them. No user, org or role model:
  participants are opaque refs, and `identify` may return `actingFor`, which is
  recorded on every audit event and never interpreted.
- **The intent pipeline**: validation, the session-state check and ten default
  middleware in a pinned order (`membership`, `authorize`, `payloadSize`,
  `sameOrigin`, `masking`, `limits`, `revision`, `control`, `rateLimit`, `audit`), each
  removable by name, host middleware insertable anywhere.
- **Consent** `none` / `notify` / `accept`, **control** `free` / `ranked` / `baton`,
  **routing** `server` / `direct`, all chosen by the host per session. Every limit
  (rates, sizes, participants) is configurable.
- **`createCowork`**: framework-agnostic handlers (`start`, `request`, `activate`,
  `join`, `consent`, `leave`, `end`, `follow`, `intent`, `sync`) returning
  `{ status, body }`; starts limited to 5 per minute per starter; `authorizeChannel`
  for `presence-cowork.session.{id}` and `private-cowork.participant.{ref}`.
- **Audit events** via `onEvent`: `SessionRequested`, `SessionActivated`,
  `PeerJoined`, `PeerLeft`, `ConsentGiven`, `ControlChanged`, `IntentRelayed`,
  `SessionEnded`. They never carry an intent's value or payload.
- **`signPusherAuth`**: channel-auth signatures for Reverb / Pusher / Echo, with
  `node:crypto`.
- **`CoworkStore`** storage-adapter interface and an in-process `memoryStore()`. No ORM.
- **`conformance/cowork-v1.json`**: the shared parity fixtures (37 cases), byte-identical
  in the PHP leg and in agent-integrations, pinned by SHA-256.

No third-party code: zero runtime dependencies. The dev dependencies are the kit's
standard TypeScript toolchain (vitest, typescript, tsup, `@types/node`).

- **Presence intents for socket servers that do not stamp senders.** Two intent kinds,
  `cursor` (`route` plus `anchor`/`fx`/`fy` or `x`/`y`) and `activity` (`handle`,
  `active`), so cursors and field activity can go through the server, which stamps the
  authenticated sender, instead of presence whispers. Sockudo (Genie's WebSockets
  service) never stamps a client event's sender, so it needs this. They are validated,
  authorised (`intent:cursor`, `intent:activity`), size-limited and membership-checked
  like every intent, change no session state, and skip limits, masking, revision and
  control. A cursor spends only `rate.cursorsPerSecond` (new, default 10); an activity
  spends the ordinary intent budget. Shared fixtures re-pinned at `e2bcca74...d6b5`.
- **Ranked control `scope: "session"`** (default `"view"`, so nothing changes unless you
  set it): a higher rank's intent on any view blocks lower ranks on every view until
  `idleMs`, with `blockedUntil` the latest across all views. For mirrored co-work, where
  each person writes only their own view. Presence intents stay exempt. Shared fixtures
  re-pinned at `bcf40fb6...7106` in all three legs.

- **One ref, one identity** (MOIC report): `ref` is the person, `actingFor` the account.
  A second identity on a live ref is refused `cowork.denied.ref-in-use` (409) on `join`,
  intents and `heartbeat`, instead of silently merging two browsers into one participant.
  **Nothing to do** unless your `identify` returns the same `ref` for two different people
  (an admin acting in a customer's account): return the admin's own ref, with the customer
  as `actingFor`. Fixtures re-pinned at `ba7176ad...f973` (44 cases).
- **Live presence and expiry**: `heartbeat(req, id)` (204), `prune()` for a scheduler, and
  `presence: { idleMs = 120000, emptyMs = 600000, endWhenStarterLeaves = true }`. An
  unseen participant is removed (`PeerLeft`, reason `expired`); a session ends when its
  starter leaves (`SessionEnded`, reason `starter-left`) or after being empty for
  `emptyMs` (reason `empty`). Applied lazily on every read and write. The re-sync gives
  each participant `lastSeen` and `online`. `CoworkStore` gains an optional `ids()` for
  `prune()`. **Behaviour change**: a session whose starter is gone now ends, by default; set
  `endWhenStarterLeaves: false` to keep it for the others.

### Security

- **A peer-supplied ref can no longer reach `Object.prototype`** (code scanning alert 1,
  `js/prototype-polluting-assignment`). The session's state maps are keyed by refs, and an
  envelope `view` of `__proto__` resolved to `Object.prototype`, passed as a live
  participant and was written onto. `__proto__`, `constructor` and `prototype` are now
  never a ref: in `view`, `to` or a control `target` they are `cowork.invalid.intent`
  (422), and a sender (or an `identify` answer) with one is `cowork.unidentified` (401).
  Every ref-keyed state map is also null-prototype, rebuilt after every clone, so a state
  read back from a store as ordinary objects is hardened too. The shared fixtures gain
  the case, re-pinned at `67dbcbd8...9a45` in all three legs. Unreleased, so nobody has
  shipped the hole.

