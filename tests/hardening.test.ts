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
    const ranked = resolveConfig({ control: { mode: "ranked", rank: Object.create({ b: 9 }) as Record<string, number> } });
    expect(rankedSummary(state(), ranked)!.ranks.b).toBe(0);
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

  it("locks per starter, under a key shaped like a session id", async () => {
    const keys: string[] = [];
    const inner = memoryStore();
    const h = host({
      store: {
        ...inner,
        withLock: (key, fn) => {
          keys.push(key);
          return inner.withLock(key, fn);
        },
      },
    });
    await h.app.start({ who: "user:1" });
    await h.app.start({ who: "user:1" });
    await h.app.start(A);
    expect(keys).toHaveLength(3);
    for (const key of keys) expect(key).toMatch(/^starts-[a-f0-9]{32}$/);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
  });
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

describe("channel auth for refs of any allowed shape", () => {
  const sign = (channel: string, channelData?: string) =>
    signPusherAuth({ key: "k", secret: "s", socketId: "1.2", channel, ...(channelData !== undefined ? { channelData } : {}) });

  it("signs a participant's own channel when the ref has a colon, a space or an accent", () => {
    for (const ref of ["user:1", "guest:ab cd", "zoë", "a/b", "r".repeat(256)]) {
      const channel = `private-cowork.participant.${ref}`;
      expect(sign(channel)).toEqual({ auth: `k:${createHmac("sha256", "s").update(`1.2:${channel}`).digest("hex")}` });
    }
  });

  it("still refuses a name that is not a ref, and any other channel with a colon", () => {
    for (const ref of ["", "a\nb", "__proto__", "r".repeat(257)]) expect(() => sign(`private-cowork.participant.${ref}`)).toThrow(TypeError);
    for (const channel of ["private-orders:1", "presence-cowork.session.a:b", "presence-x:{}"]) expect(() => sign(channel)).toThrow(TypeError);
    // Member data belongs to presence channels: a colon in the name must not move what is signed.
    expect(() => sign("private-cowork.participant.user:1", "{}")).toThrow(TypeError);
  });

  it("admits the participant itself, whatever characters its ref has, and nobody else", async () => {
    const odd = `a${String.fromCharCode(0x2028)}b`; // a line separator is not a control character
    const h = host();
    expect((await h.app.authorizeChannel({ who: odd }, `private-cowork.participant.${odd}`)).status).toBe(200);
    expect((await h.app.authorizeChannel({ who: odd }, `private-cowork.participant.${odd}x`)).status).toBe(403);
    expect((await h.app.authorizeChannel(A, "private-cowork.participant.")).status).toBe(403);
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
