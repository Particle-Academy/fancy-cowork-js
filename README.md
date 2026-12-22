# @particle-academy/fancy-cowork

Generic **human co-work sessions** for Node. Several people (and agents) share live
UI: one person drives another's view, several share one space, a support rep takes over
an anonymous visitor's request, or editors work on different pages of one document.

This is the Node twin of [`particle-academy/fancy-cowork`](https://github.com/Particle-Academy/fancy-cowork-php)
(PHP). Both legs run the same fixture file, `conformance/cowork-v1.json`, so a decision
made in one is the decision made in the other. The browser side (the room hook, the
client pipeline for direct routing, multi-cursor presence and the session indicator)
lives in `@particle-academy/agent-integrations`.

Zero runtime dependencies. `node:crypto` only. Node 22+.

```bash
npm install @particle-academy/fancy-cowork
```

<!-- fancy-agents-note:start -->
> **For agents.** This package is listed on the Fancy MCP catalog server at
> `https://ui.particle.academy/mcp` (streamable HTTP, no API key; MCP id `fancy-ui`),
> with install commands and docs, alongside the rest of the kit. How an agent
> installs and uses this package is in [AGENTS.md](https://github.com/Particle-Academy/fancy-cowork-js/blob/main/AGENTS.md).
<!-- fancy-agents-note:end -->

## What it is not

- **Not chat.** There are no conversations, messages, DM lists or contact policies. The
  one message-shaped thing is an opaque `app` intent (`topic` + `payload`) passed
  through the same middleware and handed to the host. The package never stores,
  renders or interprets it.
- **No assumptions about your models.** No user, org or role model. A participant is an
  opaque ref (`{ ref, label?, attributes?, actingFor? }`), and identity, membership and
  permission come only from resolvers you bind.
- **Nothing works until you configure it.** Every unbound contract refuses with a named
  reason (`cowork.unconfigured.identity`, `.config`, `.members`, `.authorize`), and
  `doctor()` lists what is unbound.

## Quick start

```ts
import { createCowork, createPusherPublisher, signPusherAuth } from "@particle-academy/fancy-cowork";

const cowork = createCowork<MyRequest>({
  identify: (req) => (req.session?.ref ? { ref: req.session.ref, label: req.session.name } : null),
  members: (session, p) => myPolicy.mayBeIn(session.id, p.ref),
  authorize: (p, ability, session, intent) => myPolicy.can(p.ref, ability, session.id),
  config: () => ({ consent: "notify", control: { mode: "baton" }, routing: "server" }),
  // Publish to any Pusher-protocol server's HTTP API (Genie's WebSockets service, Sockudo,
  // Reverb, Pusher) with the built-in, zero-dependency publisher, or pass your own.
  broadcast: createPusherPublisher({
    appId: process.env.REVERB_APP_ID!, key: process.env.REVERB_APP_KEY!, secret: process.env.REVERB_APP_SECRET!,
    host: process.env.REVERB_HOST!, port: Number(process.env.REVERB_PORT ?? 443), scheme: "https",
  }).broadcast,
  onEvent: (event) => myAudit.write(event),
});

// Wire these to your framework's routes; each returns { status, body }.
app.post("/cowork/sessions", async (req, res) => send(res, await cowork.start(req, req.body)));
app.post("/cowork/sessions/:id/intents", async (req, res) => send(res, await cowork.intent(req, req.params.id, req.body)));
app.get("/cowork/sessions/:id", async (req, res) => send(res, await cowork.sync(req, req.params.id)));

// Channel auth for Echo or fancy-query's SocketEcho, against any Pusher-protocol server.
app.post("/broadcasting/auth", async (req, res) => {
  const answer = await cowork.authorizeChannel(req, req.body.channel_name);
  if (answer.status !== 200) return send(res, answer);
  const member = answer.body.member;
  res.json(signPusherAuth({
    key: APP_KEY, secret: APP_SECRET, socketId: req.body.socket_id, channel: req.body.channel_name,
    ...(member ? { channelData: JSON.stringify(member) } : {}),
  }));
});
```

Handlers: `start`, `request`, `activate`, `join`, `consent`, `leave`, `end`, `follow`,
`intent`, `sync`, `authorizeChannel`, plus `doctor()`. A refusal is
`{ status, body: { reason } }` (and `blockedUntil` for a ranked control refusal).

## The host contracts

| Contract | Signature | Unbound |
|---|---|---|
| `identify` | `(req) => Participant \| null` | `cowork.unconfigured.identity` |
| `members` | `(session, participant) => boolean` | `cowork.unconfigured.members` |
| `authorize` | `(participant, ability, session, intent?) => boolean \| { allow, reason? }` | `cowork.unconfigured.authorize` |
| `config` | `(session) => Partial<SessionConfig>` | `cowork.unconfigured.config` |
| `middleware` | list, or `(defaults) => list` | the default stack |
| `store` | `CoworkStore` | `memoryStore()` (one process) |
| `onBroadcastFailed` | `({ channel, event, session, reason }) => void` | one `console.warn` per failure |
| `onError` | `(error) => void`: why a request answered `500 cowork.host.error` | one `console.error` per error |

Abilities asked: `start`, `request`, `activate`, `join`, `end`, `follow`, `drive`,
`intent:<kind>`, `view:<ref>`. Only `true` or `{ allow: true }` allows.

`identify` may return `{ ref, actingFor }` when your own auth runs one person inside
another's account. Both refs go on every audit event; the package never interprets
either, and has no mechanism of its own for acting as someone else. An anonymous
visitor is whatever ref your `identify` returns for an unauthenticated request (for
example a signed guest token you issued); there is no guest concept here.

## Config

| Field | Values | Default |
|---|---|---|
| `consent` | `none`, `notify` (indicator only), `accept` (subject must accept first) | `notify` |
| `subject` | the ref whose consent `accept` waits for, as text | the starter |
| `control` | `{ mode: "free" }`, `{ mode: "ranked", rank, idleMs }`, `{ mode: "baton" }` | `baton` |
| `routing` | `server`, `direct` | `server` |
| `limits` | `allow` / `deny` rules, `mask`, `viewOnly` handle globs | empty |
| `rate` | `intentsPerSecond` 10, `visitsPerSecond` 1, `appPerMinute` 30, `startsPerMinute` 5 | |
| `size` | `intentBytes` 8192, `appBytes` 16384 | |
| `maxParticipants` | | 16 |

Every limit is configurable. `rank` may be a map or a function of the ref. A `control`
without a `mode` is `baton`. A setting that is not what it must be throws, so the server
answers `500 cowork.host.error` rather than run with a weaker rule than you meant, and
`onError` gets the message: an unknown `consent`, `routing`, `control.mode` or
`control.scope`, a `subject` that is not text, a limit that is not a finite number of 0 or
more, a `limits`, `rate` or `size` name nobody knows, a rule that is not lists of text.
`undefined` and `null` are the default, and no value means "no limit": write a large
number. `doctor()` checks the config on a sample session, and warns about a store without
`withStartLock`. `leave` and `heartbeat` work whatever the config says.

`size.appBytes` measures an `app` payload and `size.intentBytes` everything else in the
intent. A participant's `route` is kept up to 2048 characters; a longer one, or one that
is not a same-origin path, becomes `/`. In globs `*` is any run of characters and
everything else is literal. An intent nests at most 62 levels (422), as in PHP.

**What a rule covers.** A rule without `kinds` covers the kinds that act on a view: `visit`,
`scroll`, `field`, `focus`, `click` and `submit`. It never covers `app`, `cursor`,
`activity` or `control`: name one of those in `kinds` and the rule applies to it, `allow`
rules too. `handles` reads an activity's handle and a cursor's anchor. `routes` reads where
a visit goes, where a cursor is, and otherwise the page of the view, or of the sender when
there is no view.

**How `routes` compares.** A path and its escaped spelling are one path, so `/admin*` also
covers `/%61dmin`; `%2F` counts as `/` and `//` as `/`. The case of letters counts: `/Admin`
is another path. If your server ignores case, list both. A visit to a path with a `.` or
`..` part, escaped or not, is refused (`cowork.denied.origin`, 422), because a browser opens
another page than the one written. Rules are for the shared view: your own server still
decides who may load a page.

## The pipeline

One middleware contract in both legs: `(ctx, intent, next) => Decision`. The default
stack, in order, each removable by name:

`membership`, `authorize`, `payloadSize`, `sameOrigin`, `masking`, `limits`,
`revision`, `control`, `rateLimit`, `audit`.

Validation, the session state check and the unbound-contract checks always run first.
Committed state (control, rate counters, a view's route and revision) changes only
when the whole stack allows. The `authorize` default has no allow-by-default setting;
it can only be removed, explicitly.

```ts
createCowork({
  ...,
  middleware: (defaults) => [tenantFence, ...defaults, myAppPayloadValidator],
});
```

## Routing

- **server**: intents are POSTed to the host, the pipeline runs here with a
  server-verified sender, and `broadcast` sends them to the session's presence channel
  `presence-cowork.session.{id}` (excluding the sender's socket). The change is saved
  first, so a `broadcast` that throws does not fail the request: it is handed to
  `onBroadcastFailed` (never the payload), and a client that missed it catches up on its
  next `sync`.
- **direct**: intents travel peer to peer over presence whispers. The pipeline runs at
  the sender and again at every receiver, in the browser (agent-integrations). This
  package still authorises the channel.

### Ranked scope: per view or the whole session

`control: { mode: "ranked", rank, idleMs, scope }`. With `scope: "view"` (the default) a
higher rank blocks a lower one only for intents into the view it acted on. With
`scope: "session"`, a higher rank's intent on ANY view blocks every lower rank's view
intents on every view until `idleMs` after its latest one: the mode for mirrored co-work
(mutual follow plus shared fields), where each person writes only their own view.
Presence intents (cursor, activity) are never blocked by control.

### Presence intents: cursors and field activity through the server

Cursors and "field active" signals are lossy, but they still need a trustworthy
sender. Over direct whispers that sender is the `user_id` the socket server stamps on
a presence-channel client event, and **Sockudo, including Genie's WebSockets service,
never stamps it** (`user_id: None` in every version). So they are also intents:

```ts
{ kind: "cursor", route: "/doc/1", anchor: "title", fx: 0.4, fy: 0.6 } // or { route, x, y }
{ kind: "activity", handle: "card.number", active: true }           // a handle, never a value
```

POST them to the intent endpoint like any other: the server stamps the authenticated
sender and broadcasts them. They need no `view` or `revision`, change no session state,
and `authorize` is asked `intent:cursor` / `intent:activity`. A cursor spends only its own
bucket, `rate.cursorsPerSecond` (default 10, set it in your `config`); an activity spends
the ordinary intent budget. The browser picks the path with agent-integrations'
`presenceRouting`: **use `server` on Sockudo**; `direct` (whispers) works on Reverb and
Pusher, which stamp senders.

Channels: `presence-cowork.session.{id}` (membership and cursors; the member payload
comes from the server), and `participantChannel(ref)`, the participant's own, where the
starter of a requested session hears that it is live. `start` and `request` answer with its
name as `channel`: use that rather than building it. It is `private-cowork.participant.`
and the ref, with every character other than letters, digits and `_@,.;-` written as `=` and
hex (`user:1` is `user=3A1`). A hosted Pusher service takes channel names up to 164
characters, so keep refs shorter than that there.

### One ref, one identity

`ref` is the PERSON at the keyboard (`admin:7`); `actingFor` is the ACCOUNT they act in
(`user:1`). When your own auth runs an admin inside a customer's account, `identify` must
return the admin's ref with the customer as `actingFor`, never the customer's ref for both.
A second identity on a live ref (the same `ref` with a different `actingFor`, absent
counting as a value) is refused `cowork.denied.ref-in-use` 409 on everything done in that
participant's name: `join`, `activate`, `consent`, `follow`, `leave`, `end`, `heartbeat`,
every intent and the session's channel. Before this check, two browsers sharing one ref silently became one
participant: one person shown, each one's writes skipped as its own, nobody ranked above
anybody. The same person in a second tab (same `ref`, same `actingFor`) is allowed.

Two things are not refused, and are safe: reading the session (`sync`) changes nothing and
asks `members` about the caller as they are now, `actingFor` included; and the participant's
own private channel belongs to the `ref`, which is the same person, and only carries the id
of a session they asked for, which `members` still guards.

**Leave before switching account.** Someone whose `actingFor` changes during a session is a
second identity from then on: call `leave` before the switch, or they get this 409 until the
old participant expires.

### Live presence and expiry

```ts
const cowork = createCowork({
  // ...the contracts...
  presence: { idleMs: 120_000, emptyMs: 600_000, endWhenStarterLeaves: true }, // the defaults
});
// POST /cowork/sessions/:id/heartbeat -> cowork.heartbeat(req, id)   (204; clients send one every 30 s)
// A scheduler, e.g. every minute:      await cowork.prune()           ({ checked, expired, ended })
```

A participant not seen for `idleMs` (no heartbeat, accepted join or accepted intent) is
removed, with a `PeerLeft` event of reason `expired`. A refused request does not count as
being seen, so someone your `members` no longer admits expires even if their browser keeps
asking (the PHP and Python packages count it). When the starter leaves or expires
the session ends (`SessionEnded`, reason `starter-left`) unless you set
`endWhenStarterLeaves: false`; a session empty for `emptyMs` ends too (reason `empty`). The
policy is applied lazily on every read and write of a session, so nothing needs a
scheduler to be correct; `prune()` only makes an untouched session end on time, and needs a
store with `ids()` (`memoryStore()` has it). The re-sync response gives each participant
`lastSeen` and `online`.

## Security model

Default deny is the main control. Masking happens at the sender (a masked value never
leaves the browser); receivers also refuse `field` into masked or view-only handles.

**A malicious participant can:** see every unmasked thing on a view it may see; act
within what your policy grants (in `free` control, fight for fields); send `app`
messages within the limits.

**It cannot:** read a masked value; act in a view-only or off-limits region; make another
participant perform a side effect; send anyone off-origin; claim another ref (server
routing stamps the sender from `identify`); join without passing `members`; stay after
the session ends; reach your `app` handler with an oversized or rate-exceeding payload.

**Residual risk:** in `direct` routing, enforcement is only as good as each receiver's
pipeline, and a peer can forge frames under its own socket. `app` payloads are untrusted
data for you to validate. In `free` control there is only last-writer-wins. The shipped
`memoryStore()` serialises per process only; a multi-process host needs a store whose
`withLock` holds across processes. Give it `withStartLock(ref, fn)` too: without it, starts
by one person that arrive together may pass `rate.startsPerMinute`.

## License

MIT
