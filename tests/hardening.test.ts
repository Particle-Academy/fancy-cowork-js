import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as cowork from "../src/index";
import {
  createCowork,
  createPusherPublisher,
  createSessionState,
  evaluateActivate,
  evaluateConsent,
  evaluateEnd,
  evaluateFollow,
  evaluateIntent,
  evaluateJoin,
  evaluateLeave,
  expireSession,
  globMatch,
  holderOf,
  memoryStore,
  participantChannel,
  rankedSummary,
  resolveConfig,
  resolveStack,
  signPusherAuth,
  touchParticipant,
  type CoworkOptions,
  type CoworkStore,
  type EngineHost,
  type Intent,
  type SessionConfigInput,
  type SessionState,
} from "../src/index";

type Req = { who?: string; actingFor?: string };

const everyone = ["a", "b", "c", "valueOf", "toString", "user:1"];
const A: Req = { who: "a" };
const B: Req = { who: "b" };
/** Someone else on b's ref: the same ref, another account. */
const OTHER_B: Req = { who: "b", actingFor: "account:9" };

function host(overrides: Partial<CoworkOptions<Req>> = {}) {
  let clock = 1_000_000;
  const broadcast = vi.fn();
  const store = overrides.store ?? memoryStore();
  const app = createCowork<Req>({
    identify: (req) => (req.who ? { ref: req.who, ...(req.actingFor ? { actingFor: req.actingFor } : {}) } : null),
    members: (_session, p) => everyone.includes(p.ref),
    authorize: () => true,
    config: () => ({ consent: "none", control: { mode: "free" } }),
    broadcast,
    now: () => clock,
    ...overrides,
    store,
  });
  return { app, store, broadcast, tick: (ms: number) => (clock += ms) };
}

async function live(h: ReturnType<typeof host>): Promise<string> {
  const started = await h.app.start(A, { route: "/" });
  expect(started.status).toBe(201);
  const id = (started.body as { session: { id: string } }).session.id;
  expect((await h.app.join(B, id, { route: "/" })).status).toBe(200);
  return id;
}

const engineHost = (config: SessionConfigInput = {}, authorize: EngineHost["authorize"] = () => true): EngineHost => ({
  identity: true,
  config: resolveConfig({ consent: "none", control: { mode: "free" }, ...config }),
  members: () => true,
  authorize,
});

const state = (status: "live" | "requested" = "live"): SessionState =>
  createSessionState({ id: "s1", state: status, starter: "a", now: 0, participants: [{ ref: "a" }, { ref: "b" }] });

/** What a store that keeps JSON hands back: ordinary objects, with Object.prototype behind them. */
const stored = (s: SessionState): SessionState => JSON.parse(JSON.stringify(s)) as SessionState;

const IN_USE = { status: 409, body: { reason: "cowork.denied.ref-in-use" } };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a second identity on a ref cannot act as the person", () => {
  it("cannot leave, end, follow or get the channel in their name", async () => {
    const h = host();
    const id = await live(h);
    h.broadcast.mockClear();
    const before = await h.store.read(id);

    expect(await h.app.leave(OTHER_B, id)).toEqual(IN_USE);
    expect(await h.app.end(OTHER_B, id)).toEqual(IN_USE);
    expect(await h.app.follow(OTHER_B, id, { target: "a" })).toEqual(IN_USE);
    expect(await h.app.follow(OTHER_B, id, { target: null })).toEqual(IN_USE);
    expect(await h.app.authorizeChannel(OTHER_B, `presence-cowork.session.${id}`)).toEqual(IN_USE);
    expect(await h.store.read(id)).toEqual(before);
    expect(h.broadcast).not.toHaveBeenCalled();

    // The person themself still can.
    expect((await h.app.authorizeChannel(B, `presence-cowork.session.${id}`)).status).toBe(200);
    expect((await h.app.follow(B, id, { target: "a" })).status).toBe(200);
    expect((await h.app.leave(B, id)).status).toBe(200);
  });

  it("cannot pass control on, or do anything else through an intent", async () => {
    const h = host({ config: () => ({ consent: "none", control: { mode: "baton" } }) });
    const id = await live(h);
    const grant = { intent: { kind: "control", op: "grant", target: "a" } as Intent, view: "b" };
    expect(await h.app.intent(OTHER_B, id, grant)).toEqual(IN_USE);
    expect((await h.app.intent(B, id, grant)).status).toBe(202);
  });

  it("cannot activate a request or give consent as the participant", async () => {
    const requested = state("requested");
    const activated = await evaluateActivate(engineHost(), requested, { from: "a", actingFor: "account:9", now: 1 });
    expect(activated.decision).toEqual({ allow: false, reason: "cowork.denied.ref-in-use", status: 409 });
    expect(activated.state).toBe(requested);
    expect((await evaluateActivate(engineHost(), requested, { from: "a", now: 1 })).decision.allow).toBe(true);

    const session = state();
    const consented = await evaluateConsent(engineHost({ consent: "accept" }), session, { from: "a", actingFor: "account:9", now: 1 });
    expect(consented.decision).toEqual({ allow: false, reason: "cowork.denied.ref-in-use", status: 409 });
    expect(consented.state).toBe(session);
    expect((await evaluateConsent(engineHost({ consent: "accept" }), session, { from: "a", now: 1 })).decision.allow).toBe(true);
  });

  it("is refused before the host's policy is asked to end or follow for it", async () => {
    const authorize = vi.fn(() => true);
    await evaluateEnd(engineHost({}, authorize), state(), { from: "b", actingFor: "account:9", now: 1 });
    await evaluateFollow(engineHost({}, authorize), state(), { from: "b", actingFor: "account:9", now: 1, target: "a" });
    expect(authorize).not.toHaveBeenCalled();
  });
});

describe("globs are matched in linear time", () => {
  it("answers at once for a pattern with several stars and a long value", () => {
    // 90 characters is enough to see it: the old matcher tried every way to split the value.
    const started = performance.now();
    expect(globMatch("/*a*a*a*a*a*b", `/${"a".repeat(90)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(250);
    expect(globMatch("/*a*a*a*a*a*b", `/${"a".repeat(2000)}`)).toBe(false);
  });

  it("still means what it meant: `*` is any run, everything else is literal, anchored", () => {
    const table: Array<[string, string, boolean]> = [
      ["card.*", "card.number", true],
      ["card.*", "card.", true],
      ["card.*", "cardXnumber", false],
      ["*", "", true],
      ["", "", true],
      ["", "a", false],
      ["a", "a\n", false],
      ["a*", "a\nb", true],
      ["*b*", "abc", true],
      ["*b*c", "abcbc", true],
      ["ab*bc", "abc", false],
      ["*b*b*", "abc", false],
      ["a*a", "a", false],
      ["a**c", "abc", true],
      ["*.x.*.y", "1.x.2.y", true],
      ["*.x.*.y", "1.x.y", false],
      ["a$|b", "a$|b", true],
    ];
    for (const [pattern, value, expected] of table) expect([pattern, value, globMatch(pattern, value)]).toEqual([pattern, value, expected]);
  });
});

describe("size limits cover everything that is relayed or stored", () => {
  const big = "x".repeat(9000);

  it("measures what sits beside an app payload against the intent limit", async () => {
    const h = host();
    const id = await live(h);
    const intent = { kind: "app", topic: "t", payload: 1, extra: big } as unknown as Intent;
    expect(await h.app.intent(B, id, { intent })).toEqual({ status: 413, body: { reason: "cowork.denied.size" } });
    // The payload itself keeps its own, larger limit.
    expect((await h.app.intent(B, id, { intent: { kind: "app", topic: "t", payload: big } })).status).toBe(202);
  });

  it("takes only a whole number as revision, on every kind", async () => {
    const h = host();
    const id = await live(h);
    h.broadcast.mockClear();
    const intents: Intent[] = [
      { kind: "app", topic: "t", payload: 1 },
      { kind: "cursor", route: "/", x: 1, y: 1 },
      { kind: "activity", handle: "h", active: true },
      { kind: "control", op: "request" },
    ];
    for (const intent of intents) {
      for (const revision of [big, -1, 1.5, { a: 1 }, [1], true]) {
        const answer = await h.app.intent(B, id, { intent, view: "a", revision: revision as number });
        expect([intent.kind, answer]).toEqual([intent.kind, { status: 422, body: { reason: "cowork.invalid.intent" } }]);
      }
    }
    expect(h.broadcast).not.toHaveBeenCalled();
    expect((await h.app.intent(B, id, { intent: intents[0]!, revision: 3 })).status).toBe(202);
    expect((await h.app.intent(B, id, { intent: intents[0]!, revision: null as unknown as number })).status).toBe(202);
  });

  it("stores a route of at most 2048 characters, else `/`", async () => {
    const h = host();
    const route = async (r: string) =>
      ((await h.app.start(A, { route: r })).body as { session: { participants: Array<{ route: string }> } }).session.participants[0]!.route;
    const longest = `/${"r".repeat(2047)}`;
    expect(await route(longest)).toBe(longest);
    expect(await route(`${longest}r`)).toBe("/");
    expect(await route(`/a?${"q".repeat(5000)}`)).toBe("/");
  });
});

describe("a route that is not text", () => {
  it("is ignored on start and request, not an error", async () => {
    for (const route of [7, null, {}, ["/a"], true]) {
      const h = host();
      for (const answer of [await h.app.start(A, { route: route as string }), await h.app.request(A, { route: route as string })]) {
        expect(answer.status).toBe(201);
        expect((answer.body as { session: { participants: unknown[] } }).session.participants).toMatchObject([{ ref: "a", route: "/" }]);
      }
    }
  });
});

describe("names every object inherits are not participants", () => {
  const names = ["valueOf", "toString", "hasOwnProperty"];
  const denied = { allow: false, reason: "cowork.denied.membership", status: 403 };

  it("in no operation, on a state read back from any store", async () => {
    for (const from of names) {
      const s = stored(state());
      expect((await evaluateEnd(engineHost(), s, { from, now: 1 })).decision).toEqual(denied);
      expect((await evaluateLeave(engineHost(), s, { from, now: 1 })).decision).toEqual(denied);
      expect((await evaluateFollow(engineHost(), s, { from, now: 1, target: null })).decision).toEqual(denied);
      expect((await evaluateFollow(engineHost(), s, { from: "b", now: 1, target: from })).decision).toEqual(denied);
      const intent = { kind: "app", topic: "t", payload: 1 } as Intent;
      expect((await evaluateIntent(engineHost(), s, { from, now: 1, envelope: {}, intent })).decision).toEqual(denied);
      expect((await evaluateIntent(engineHost(), s, { from: "b", now: 1, envelope: { to: [from] }, intent })).decision).toEqual(denied);
      expect(touchParticipant(s, from, 5)).toBe(s);
      expect(holderOf(s, from)).toEqual({ holder: from, requests: [] });
    }
  });

  it("and someone really called that can join, act and be seen like anyone else", async () => {
    for (const from of names) {
      const joined = await evaluateJoin(engineHost(), stored(state()), { from, now: 1 });
      expect(joined.decision.allow).toBe(true);
      expect(Object.keys(joined.state.participants)).toEqual(["a", "b", from]);
      const requested = await evaluateActivate(engineHost(), stored(state("requested")), { from, now: 1 });
      expect(Object.keys(requested.state.participants)).toContain(from);
      for (const mode of ["free", "ranked", "baton"] as const) {
        const acted = await evaluateIntent(engineHost({ control: { mode } }), stored(joined.state), {
          from,
          now: 2,
          envelope: { view: from, revision: 0 },
          intent: { kind: "scroll", y: 1 },
        });
        expect([from, mode, acted.decision]).toEqual([from, mode, { allow: true }]);
      }
    }
  });

  it("nor is the starter still there because of its name", () => {
    const gone = stored(createSessionState({ id: "s", state: "live", starter: "valueOf", now: 0, participants: [{ ref: "b" }] }));
    expect(expireSession(gone, 1).ended).toBe(true);
  });

  it("on the server, with a store that hands back ordinary objects", async () => {
    const h = host();
    const id = await live(h);
    const ghost: Req = { who: "valueOf" };
    const refusal = { status: 403, body: { reason: "cowork.denied.membership" } };
    expect(await h.app.heartbeat(ghost, id)).toEqual(refusal);
    expect(await h.app.authorizeChannel(ghost, `presence-cowork.session.${id}`)).toEqual(refusal);
    expect(await h.app.end(ghost, id)).toEqual(refusal);
    expect((await h.app.join(ghost, id)).status).toBe(200);
  });

  it("nor ranked, predicates or middleware by an inherited name", async () => {
    const ranked = resolveConfig({ control: { mode: "ranked", rank: { valueOf: undefined, b: 9 } as never } });
    const session = createSessionState({ id: "s", state: "live", starter: "b", participants: [{ ref: "b" }, { ref: "valueOf" }, { ref: "toString" }], now: 0 });
    expect({ ...rankedSummary(session, ranked)!.ranks }).toEqual({ b: 9, valueOf: 0, toString: 0 });
    expect(() => resolveStack(["toString" as "audit"])).toThrow(TypeError);

    // A deny rule naming a predicate nobody defined must deny, whatever its name.
    const h = host({
      config: () => ({ consent: "none", control: { mode: "free" }, limits: { deny: [{ when: "toString" }] } }),
      predicates: {},
    });
    const id = await live(h);
    const answer = await h.app.intent(B, id, { intent: { kind: "scroll", y: 1 }, view: "b", revision: 0 });
    expect(answer).toEqual({ status: 403, body: { reason: "cowork.denied.limit" } });
  });

  it("while predicates kept on a class instance still work", async () => {
    class Rules {
      closed() {
        return true;
      }
    }
    const h = host({
      config: () => ({ consent: "none", control: { mode: "free" }, limits: { allow: [{ when: "closed" }] } }),
      predicates: new Rules() as unknown as CoworkOptions["predicates"],
    });
    const id = await live(h);
    expect((await h.app.intent(B, id, { intent: { kind: "scroll", y: 1 }, view: "b", revision: 0 })).status).toBe(202);
  });
});

describe("the start limit holds for starts that arrive together", () => {
  /** A store on the far side of a network: every call yields. */
  function slowStore(): CoworkStore {
    const inner = memoryStore();
    const wait = () => new Promise<void>((done) => setTimeout(done, 1));
    return {
      ...inner,
      countStarts: async (ref, since) => {
        const n = await inner.countStarts(ref, since);
        await wait();
        return n;
      },
      recordStart: async (ref, at) => {
        await wait();
        await inner.recordStart(ref, at);
      },
    };
  }

  it("lets exactly the limit through", async () => {
    const h = host({ store: slowStore() });
    const answers = await Promise.all(Array.from({ length: 20 }, () => h.app.start(A)));
    expect(answers.filter((r) => r.status === 201)).toHaveLength(5);
    expect(answers.filter((r) => r.status === 429)).toHaveLength(15);
    expect(await h.store.count()).toBe(5);
    // Another person's starts are their own.
    expect((await h.app.start(B)).status).toBe(201);
  });

  it("takes the store's start lock, and never `withLock`, so a store's own locks keep working", async () => {
    const starters: string[] = [];
    const inner = memoryStore();
    const h = host({
      store: {
        ...inner,
        withLock: () => Promise.reject(new Error("a start has no session row to lock")),
        withStartLock: (ref, fn) => {
          starters.push(ref);
          return inner.withStartLock!(ref, fn);
        },
      },
    });
    expect((await h.app.start({ who: "user:1" })).status).toBe(201);
    expect((await h.app.start(A)).status).toBe(201);
    expect(starters).toEqual(["user:1", "a"]);
  });

  it("works with a store that has no start lock and guards everything with one mutex", async () => {
    const inner = memoryStore();
    let tail: Promise<unknown> = Promise.resolve();
    const alone = <T>(fn: () => Promise<T>): Promise<T> => {
      const run = tail.then(fn, fn);
      tail = run.catch(() => undefined);
      return run;
    };
    const { withStartLock: _none, ...store } = { ...inner, withLock: <T>(_id: string, fn: () => Promise<T>) => alone(fn), recordStart: (ref: string, at: number) => alone(async () => inner.recordStart(ref, at)) };
    const h = host({ store });
    for (let i = 0; i < 5; i++) expect((await h.app.start(A)).status).toBe(201);
    expect((await h.app.start(A)).status).toBe(429);
  }, 2000);
});

describe("a broadcast that fails after the change is kept", () => {
  const boom = () => {
    throw new Error("https://key:secret@sockets.example/apps/1");
  };

  it("does not turn a saved change into an error, and is reported", async () => {
    let broken = false;
    const failures: unknown[] = [];
    const h = host({
      broadcast: () => {
        if (broken) boom();
      },
      onBroadcastFailed: (failure) => failures.push(failure),
    });
    const id = await live(h);
    broken = true;

    const moved = await h.app.intent(B, id, { intent: { kind: "visit", url: "/next" }, view: "b", revision: 0 });
    expect(moved.status).toBe(202);
    expect((await h.store.read(id))!.participants.b!.route).toBe("/next");
    expect((await h.app.follow(B, id, { target: "a" })).status).toBe(200);
    expect(failures).toEqual([
      { channel: `presence-cowork.session.${id}`, event: "cowork.intent", session: id, reason: "Error" },
      { channel: `presence-cowork.session.${id}`, event: "cowork.session", session: id, reason: "Error" },
    ]);

    const requested = await h.app.request(A);
    const waiting = (requested.body as { session: { id: string } }).session.id;
    expect((await h.app.activate(B, waiting)).status).toBe(200);
    expect(failures[2]).toEqual({ channel: "private-cowork.participant.a", event: "cowork.activated", session: waiting, reason: "Error" });
  });

  it("is reported for a rejected promise too, with the publisher's own words", async () => {
    const failures: Array<{ reason: string }> = [];
    const publisher = createPusherPublisher({
      appId: "1",
      key: "k",
      secret: "s",
      host: "sockets.example",
      fetch: async () => new Response("no", { status: 403 }),
    });
    const h = host({ broadcast: publisher.broadcast, onBroadcastFailed: (f) => failures.push(f) });
    await live(h);
    expect(failures.map((f) => f.reason)).toEqual(["fancy-cowork publisher: publishing `cowork.session` was refused with HTTP 403."]);
  });

  it("is a console warning when nobody listens, never carrying the error's own text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const h = host({ broadcast: boom });
    const id = await live(h);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toEqual([`fancy-cowork: \`cowork.session\` on presence-cowork.session.${id} was not delivered: Error`]);
  });

  it("survives a listener that throws or rejects", async () => {
    for (const onBroadcastFailed of [boom, async () => boom()]) {
      const h = host({ broadcast: boom, onBroadcastFailed });
      await live(h);
    }
  });
});

describe("a participant's own channel", () => {
  const sign = (channel: string, channelData?: string) =>
    signPusherAuth({ key: "k", secret: "s", socketId: "1.2", channel, ...(channelData !== undefined ? { channelData } : {}) });
  const refs = ["user:1", "guest:ab cd", "zo\u00eb", "a/b", "r".repeat(256), `a${String.fromCharCode(0x2028)}b`];

  it("is signed for every ref, by a name without a colon", () => {
    for (const ref of refs) {
      const channel = participantChannel(ref);
      expect(channel).not.toContain(":");
      expect(sign(channel)).toEqual({ auth: `k:${createHmac("sha256", "s").update(`1.2:${channel}`).digest("hex")}` });
    }
  });

  it("never signs a name with a colon, where a client could move what the signature covers", () => {
    for (const channel of ["private-cowork.participant.user:1", "private-orders:1", "presence-cowork.session.a:b", "presence-x:{}"]) {
      expect(() => sign(channel)).toThrow(TypeError);
      expect(() => sign(channel, "{}")).toThrow(TypeError);
    }
    for (const ref of ["", "a\nb", "__proto__", "r".repeat(257), String.fromCharCode(0xd800)]) expect(() => participantChannel(ref)).toThrow(TypeError);
  });

  it("does not exist for half a character, which is nobody's ref", async () => {
    const h = host();
    expect((await h.app.start({ who: `a${String.fromCharCode(0xd800)}` })).status).toBe(401);
    expect(await h.store.count()).toBe(0);
  });

  it("admits the participant itself and nobody else", async () => {
    const h = host();
    for (const ref of refs) {
      expect((await h.app.authorizeChannel({ who: ref }, participantChannel(ref))).status).toBe(200);
      expect((await h.app.authorizeChannel({ who: ref }, `${participantChannel(ref)}x`)).status).toBe(403);
    }
    expect((await h.app.authorizeChannel({ who: "user:1:2" }, participantChannel("user:1"))).status).toBe(403);
    expect((await h.app.authorizeChannel(A, "private-cowork.participant.")).status).toBe(403);
  });

  it("tells a client that asks for its old name the new one, and nobody else's", async () => {
    const h = host();
    const old = "private-cowork.participant.user:1";
    expect(await h.app.authorizeChannel({ who: "user:1" }, old)).toEqual({ status: 403, body: { reason: "cowork.denied.channel", channel: "private-cowork.participant.user=3A1" } });
    expect(await h.app.authorizeChannel(A, old)).toEqual({ status: 403, body: { reason: "cowork.denied.channel" } });
  });

  it("is named in the answer to a start or request, and used for the activation", async () => {
    const h = host();
    const requested = await h.app.request({ who: "user:1" });
    const channel = "private-cowork.participant.user=3A1";
    expect(requested.body.channel).toBe(channel);
    expect((await h.app.start(A)).body.channel).toBe("private-cowork.participant.a");
    const id = (requested.body as { session: { id: string } }).session.id;
    expect((await h.app.activate(B, id)).status).toBe(200);
    expect(h.broadcast.mock.calls.map((call) => call[0])).toContain(channel);
  });
});

describe("a control mode nobody knows", () => {
  const typo = (control: unknown): SessionConfigInput => ({ control }) as SessionConfigInput;

  it("is an error, not free control", () => {
    for (const control of [{ mode: "Baton" }, { mode: "" }, { mode: "toString" }, { mode: 1 }, "ranked", []]) {
      expect(() => resolveConfig(typo(control))).toThrow(TypeError);
    }
    for (const mode of ["free", "ranked", "baton"] as const) expect(resolveConfig({ control: { mode } }).control).toEqual({ mode });
  });

  it("is baton when none is given", () => {
    for (const control of [undefined, null, {}, { mode: undefined }, { mode: null }]) expect(resolveConfig(typo(control)).control.mode).toBe("baton");
  });

  it("starts nothing on the server", async () => {
    const h = host({ config: () => typo({ mode: "Baton" }) });
    expect(await h.app.start(A)).toEqual({ status: 500, body: { reason: "cowork.host.error" } });
    expect(await h.store.count()).toBe(0);
  });

  it("refuses in the engine too, for a config that never went through resolveConfig", async () => {
    const bad = { ...engineHost(), config: { ...resolveConfig(), control: { mode: "Baton" } } } as unknown as EngineHost;
    const input = { from: "b", now: 1, envelope: { view: "a", revision: 0 }, intent: { kind: "scroll", y: 1 } as Intent };
    await expect(evaluateIntent(bad, state(), input)).rejects.toThrow(TypeError);
  });
});

describe("a consent, routing or scope nobody knows", () => {
  const input = (config: unknown) => config as SessionConfigInput;
  const typos: Array<[string, unknown]> = [
    ["consent", { consent: "Accept" }],
    ["consent", { consent: "" }],
    ["consent", { consent: true }],
    ["consent", { consent: ["accept"] }],
    ["routing", { routing: "Server" }],
    ["routing", { routing: 1 }],
    ["control.scope", { control: { mode: "ranked", scope: "Session" } }],
    ["control.scope", { control: { mode: "ranked", scope: "" } }],
    ["control.scope", { control: { mode: "baton", scope: "all" } }],
  ];

  it("is an error that names the setting", () => {
    for (const [name, config] of typos) expect(() => resolveConfig(input(config))).toThrow(`\`${name}\``);
  });

  it("admits nobody on the server", async () => {
    for (const [, config] of typos) {
      const h = host({ config: () => input(config) });
      expect(await h.app.start(A)).toEqual({ status: 500, body: { reason: "cowork.host.error" } });
      expect(await h.store.count()).toBe(0);
    }
  });

  it("keeps its default when absent, undefined or null", () => {
    for (const none of [{}, { consent: undefined, routing: undefined }, { consent: null, routing: null }]) {
      expect(resolveConfig(input(none))).toMatchObject({ consent: "notify", routing: "server" });
    }
    for (const control of [{ mode: "ranked" }, { mode: "ranked", scope: undefined }, { mode: "ranked", scope: null }]) {
      expect(rankedSummary(state(), resolveConfig(input({ control })))!.scope).toBe("view");
    }
    for (const consent of ["none", "notify", "accept"] as const) expect(resolveConfig({ consent }).consent).toBe(consent);
    for (const routing of ["server", "direct"] as const) expect(resolveConfig({ routing }).routing).toBe(routing);
    for (const scope of ["view", "session"] as const) expect(resolveConfig({ control: { mode: "ranked", scope } }).control).toEqual({ mode: "ranked", scope });
  });

  it("refuses in the engine too, for a config that never went through resolveConfig", async () => {
    const using = (config: object) => ({ ...engineHost(), config: { ...resolveConfig(), ...config } }) as unknown as EngineHost;
    await expect(evaluateJoin(using({ consent: "Accept" }), state(), { from: "c", now: 1 })).rejects.toThrow(TypeError);
    await expect(evaluateActivate(using({ consent: "Accept" }), state("requested"), { from: "c", now: 1 })).rejects.toThrow(TypeError);
    const scroll = { from: "b", now: 1, envelope: { view: "a", revision: 0 }, intent: { kind: "scroll", y: 1 } as Intent };
    await expect(evaluateIntent(using({ control: { mode: "ranked", scope: "Session" } }), state(), scroll)).rejects.toThrow(TypeError);
  });
});

it("exports what the documentation names", () => {
  expect(cowork).toHaveProperty("PublishError");
});

describe("a rank from the host", () => {
  const blocked = async (rank: unknown) => {
    const h = engineHost({ control: { mode: "ranked", rank } as never });
    const first = await evaluateIntent(h, state(), { from: "a", envelope: { view: "b", revision: 0 }, intent: { kind: "scroll", y: 1 }, now: 1 });
    return (await evaluateIntent(h, first.state, { from: "b", envelope: { view: "b", revision: 0 }, intent: { kind: "scroll", y: 1 }, now: 2 })).decision.allow === false;
  };

  it("may come from a class or a proxy", async () => {
    expect(await blocked({ a: 2, b: 1 })).toBe(true);
    expect(await blocked(Object.create({ a: 2, b: 1 }))).toBe(true);
    expect(await blocked(new Proxy({}, { get: (_target, key) => (key === "a" ? 2 : 1) }))).toBe(true);
    expect(await blocked({})).toBe(false);
  });
});

describe("a host that fails", () => {
  const typo = (): SessionConfigInput => ({ control: { mode: "Free" } }) as never;

  it("is told what went wrong, through `onError`", async () => {
    const errors: unknown[] = [];
    const h = host({ config: typo, onError: (error) => errors.push(error) });
    expect(await h.app.start(A)).toEqual({ status: 500, body: { reason: "cowork.host.error" } });
    expect(errors.map(String)).toEqual([expect.stringContaining("`control.mode`")]);
  });

  it("is told on the console without the hook, and a hook that fails changes nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect((await host({ config: typo }).app.start(A)).status).toBe(500);
    expect(error).toHaveBeenCalledTimes(1);
    const boom = () => { throw new Error("no"); };
    for (const onError of [boom, async () => boom()]) expect((await host({ config: typo, onError }).app.start(A)).status).toBe(500);
  });

  it("can still be left, and still hears heartbeats, without a valid config", async () => {
    let config: SessionConfigInput = { consent: "none", control: { mode: "free" } };
    const errors: unknown[] = [];
    const h = host({ config: () => config, onError: (error) => errors.push(error) });
    const id = await live(h);
    config = typo();
    expect((await h.app.heartbeat(B, id)).status).toBe(204);
    expect((await h.app.leave(B, id)).status).toBe(200);
    expect(Object.keys((await h.store.read(id))!.participants)).toEqual(["a"]);
    expect(errors).toHaveLength(1);
    expect((await h.app.join(B, id)).status).toBe(500);
  });

  it("reports a number that is no limit, in the answer, to the host and in `doctor()`", async () => {
    for (const config of [{ rate: { startsPerMinute: NaN } }, { maxParticipants: "abc" }, { consent: "accept", subject: 42 }] as never[]) {
      const errors: unknown[] = [];
      const { app } = host({ config: () => config, onError: (error) => errors.push(error) });
      expect(await app.start(A)).toEqual({ status: 500, body: { reason: "cowork.host.error" } });
      expect(String(errors[0])).toMatch(/`(rate.startsPerMinute|maxParticipants|subject)` must be/);
      expect(app.doctor()).toMatchObject({ ok: false, config: (errors[0] as Error).message });
    }
  });

  it("refuses presence and publisher numbers that are none, when they are given", () => {
    for (const value of [NaN, Infinity, -1, "abc"] as number[]) {
      expect(() => createCowork({ presence: { idleMs: value } })).toThrow("`presence.idleMs` must be a number, 0 or more.");
      expect(() => createCowork({ presence: { emptyMs: value } })).toThrow("`presence.emptyMs` must be a number, 0 or more.");
      const publisher = { appId: "1", key: "k", secret: "s", host: "localhost" };
      expect(() => createPusherPublisher({ ...publisher, timeoutMs: value })).toThrow("`timeoutMs` must be a number, 0 or more.");
      expect(() => createPusherPublisher({ ...publisher, port: value })).toThrow("`port` must be a number, 0 or more.");
    }
  });

  it("takes an undefined presence setting as the default", async () => {
    const h = host({ presence: { idleMs: undefined, emptyMs: undefined } as never });
    const id = await live(h);
    h.tick(120_000);
    expect((await h.app.heartbeat(B, id)).status).not.toBe(204);
  });

  it("warns in `doctor()` about a store without `withStartLock`, and stays ok", () => {
    const { withStartLock: _, ...store } = memoryStore();
    const report = host({ store }).app.doctor();
    expect(report.ok).toBe(true);
    expect(report.warnings).toEqual([expect.stringContaining("withStartLock")]);
    expect(host().app.doctor().warnings).toEqual([]);
  });

  it("does not count a refused request as being seen", async () => {
    let admitted = true;
    const h = host({ members: (_session, p) => p.ref !== "b" || admitted });
    const id = await live(h);
    admitted = false;
    for (let minute = 0; minute < 3; minute++) {
      h.tick(60_000);
      expect((await h.app.heartbeat(A, id)).status).toBe(204);
      expect((await h.app.heartbeat(B, id)).status).toBe(403);
    }
    expect(Object.keys((await h.store.read(id))!.participants)).toEqual(["a"]);
  });

  it("shows in `doctor()`", () => {
    const report = (config: unknown) => host({ config: config as never }).app.doctor();
    expect(report(() => ({}))).toMatchObject({ ok: true, config: "ok" });
    expect(report(typo)).toMatchObject({ ok: false, config: expect.stringContaining("`control.mode`") });
    // What a sample session cannot answer is said, not passed off as fine and not a failure.
    expect(report(async () => typo())).toMatchObject({ ok: true, config: "not checked" });
    expect(report(() => { throw new Error("no such booking"); })).toMatchObject({ ok: true, config: "not checked" });
    expect(createCowork().doctor()).toMatchObject({ ok: false, config: "not checked" });
  });
});

describe("host callbacks get ordinary objects", () => {
  it("so `hasOwnProperty` works on a session's maps, on every call", async () => {
    const seen: boolean[] = [];
    const look = (s: SessionState) => {
      seen.push(s.participants.hasOwnProperty("a"), s.control.hasOwnProperty("a"), s.last.hasOwnProperty("a"), s.rate.hasOwnProperty("a"));
      return true;
    };
    // A store that hands back the very object it was given, not a copy.
    const kept = new Map<string, SessionState>();
    const h = host({
      store: { ...memoryStore(), read: (id) => kept.get(id) ?? null, write: (s) => void kept.set(s.id, s) },
      members: look,
      authorize: (_who, _ability, s) => look(s),
      config: (s) => (look(s), { consent: "none", control: { mode: "free" } }),
      middleware: (defaults) => [(ctx, _intent, next) => (look(ctx.session), next()), ...defaults],
    });
    const id = await live(h);
    expect((await h.app.intent(B, id, { intent: { kind: "scroll", y: 1 }, view: "b", revision: 0 })).status).toBe(202);
    expect((await h.app.sync(A, id)).status).toBe(200);
    expect((await h.app.heartbeat(A, id)).status).toBe(204);
    expect((await h.app.authorizeChannel(A, `presence-cowork.session.${id}`)).status).toBe(200);
    h.tick(130_000); // both idle: the sweep hands over a changed copy
    expect((await h.app.sync(A, id)).status).toBe(200);
    expect(seen).toContain(true);
  });
});

describe("what a client may send", () => {
  it("follow takes a ref or null, nothing else", async () => {
    const h = host();
    const id = await live(h);
    for (const target of [["b"], [["b"]], 5, {}, true, "", "__proto__"]) {
      expect(await h.app.follow(A, id, { target } as never)).toEqual({ status: 422, body: { reason: "cowork.invalid.intent" } });
    }
    expect((await h.app.follow(A, id, { target: "b" })).status).toBe(200);
    expect((await h.app.follow(A, id, { target: null })).status).toBe(200);
  });

  it("an intent may nest 62 levels, as in PHP", async () => {
    const nested = (depth: number) => JSON.parse(`${"[".repeat(depth)}${"]".repeat(depth)}`) as unknown;
    const h = host();
    const id = await live(h);
    const send = (depth: number) => h.app.intent(B, id, { intent: { kind: "app", topic: "t", payload: nested(depth) } });
    expect((await send(61)).status).toBe(202);
    for (const depth of [62, 5000]) expect(await send(depth)).toEqual({ status: 422, body: { reason: "cowork.invalid.intent" } });
  });
});
