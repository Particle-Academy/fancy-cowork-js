import { randomUUID } from "node:crypto";

import {
  DEFAULT_MIDDLEWARE,
  REASONS,
  createSessionState,
  evaluateActivate,
  evaluateConsent,
  evaluateEnd,
  evaluateFollow,
  evaluateIntent,
  evaluateJoin,
  evaluateLeave,
  holderOf,
  rankedSummary,
  resolveConfig,
  resolveStack,
  type EngineHost,
  type MiddlewareEntry,
  type PipelineContext,
  type Result,
  type PresencePolicy,
  DEFAULT_PRESENCE,
  expireSession,
  lastSeenOf,
  numberSetting,
  own,
  sameIdentity,
  touchParticipant,
  isValidRef,
} from "./engine";
import { PublishError } from "./publisher";
import { participantChannel } from "./pusher";
import { memoryStore, type CoworkStore } from "./store";
import type {
  CoworkEvent,
  Envelope,
  HostAnswer,
  Intent,
  MaybePromise,
  Participant,
  Ref,
  SessionConfig,
  SessionConfigInput,
  SessionState,
} from "./types";

export type CoworkResponse = { status: number; body: Record<string, unknown> };

/**
 * The host contracts. Every one is optional to PASS and mandatory to WORK:
 * an unbound contract refuses with `cowork.unconfigured.<name>`, so a fresh
 * install does nothing at all until the host decides who may do what.
 *
 * `Req` is the host's own request object. The package never looks inside it;
 * it only hands it back to `identify`.
 */
export type CoworkOptions<Req = unknown> = {
  /** Who is this request? `null` refuses (401). Return `actingFor` when your own auth runs one person inside another's account. */
  identify?: (req: Req) => MaybePromise<Participant | null>;
  /** May this participant be in this session? Asked on every join, intent and channel auth. */
  members?: (session: SessionState, participant: Participant) => MaybePromise<boolean>;
  /**
   * Abilities: start, request, activate, join, end, follow, drive,
   * intent:<kind>, view:<ref>. Only `true` (or `{ allow: true }`) allows.
   */
  authorize?: (participant: Participant, ability: string, session: SessionState, intent?: Intent) => MaybePromise<HostAnswer>;
  /** Consent, control, routing, limits for this session. Anything omitted takes the secure default. */
  config?: (session: SessionState) => MaybePromise<SessionConfigInput>;
  /** The middleware stack: a list (default names and your own functions), or a function of the defaults. */
  middleware?: MiddlewareEntry[] | ((defaults: MiddlewareEntry[]) => MiddlewareEntry[]);
  /** Named predicates for a limits rule's `when`. An unnamed one fails closed. */
  predicates?: Record<string, (ctx: PipelineContext, intent: Intent) => MaybePromise<boolean>>;
  store?: CoworkStore;
  /** Audit events. The host decides whether and where to keep them. */
  onEvent?: (event: CoworkEvent) => void;
  /** Server routing: send a relayed intent to everyone else on the session channel. */
  broadcast?: (channel: string, event: string, payload: Record<string, unknown>, exceptSocketId: string | undefined) => MaybePromise<void>;
  /**
   * A broadcast that threw or rejected. The change it announced is already saved, so the
   * request still succeeds; a client that missed it catches up on its next `sync`. Without
   * this hook each failure is one `console.warn`.
   */
  onBroadcastFailed?: (failure: BroadcastFailure) => unknown;
  /**
   * An error the package answered with `500 cowork.host.error`: one of your callbacks or your
   * store threw, or the config is not valid. Also one that `leave` went on without. Without
   * this hook each is one `console.error`.
   */
  onError?: (error: unknown) => unknown;
  now?: () => number;
  newId?: () => string;
  /**
   * Live presence and expiry. A participant unseen (no heartbeat, accepted join or
   * intent) for `idleMs` is removed; the session ends when its starter leaves
   * (`endWhenStarterLeaves`) or once it has been empty for `emptyMs`. Applied
   * lazily on every read and write, and by {@link Cowork.prune} for a scheduler.
   */
  presence?: Partial<PresencePolicy>;
};

export type IntentBody = { intent: Intent; view?: Ref; revision?: number; to?: Ref[]; id?: string; socketId?: string };
/** What was not delivered, and why. Never the payload; `reason` is the built-in publisher's message, else the error's type. */
export type BroadcastFailure = { channel: string; event: string; session: string; reason: string };
/**
 * `config`: `ok`, what is wrong with it, or `not checked` when it cannot answer for a sample
 * session. `warnings`: what works, but with less protection than it could; `ok` ignores them.
 */
export type DoctorReport = { ok: boolean; unbound: string[]; config: string; warnings: string[]; middleware: string[] };
/** What `prune()` visited and did. `unsupported` when the store cannot list its sessions. */
export type PruneReport = { checked: number; expired: number; ended: number; unsupported?: true };

export interface Cowork<Req = unknown> {
  start(req: Req, body?: { route?: string }): Promise<CoworkResponse>;
  request(req: Req, body?: { route?: string }): Promise<CoworkResponse>;
  activate(req: Req, id: string, body?: { route?: string }): Promise<CoworkResponse>;
  join(req: Req, id: string, body?: { route?: string }): Promise<CoworkResponse>;
  consent(req: Req, id: string): Promise<CoworkResponse>;
  leave(req: Req, id: string): Promise<CoworkResponse>;
  end(req: Req, id: string): Promise<CoworkResponse>;
  follow(req: Req, id: string, body: { target: Ref | null }): Promise<CoworkResponse>;
  intent(req: Req, id: string, body: IntentBody): Promise<CoworkResponse>;
  sync(req: Req, id: string): Promise<CoworkResponse>;
  /** A live participant says it is still here (204). Clients send one every `heartbeatMs`. */
  heartbeat(req: Req, id: string): Promise<CoworkResponse>;
  /** Apply the presence policy to every stored session; for a scheduler. Needs a store with `ids()`. */
  prune(): Promise<PruneReport>;
  /** Channel auth for `presence-cowork.session.{id}` and the caller's own {@link participantChannel}. Sign the answer with {@link signPusherAuth}. */
  authorizeChannel(req: Req, channelName: string): Promise<CoworkResponse>;
  doctor(): DoctorReport;
}

const no = (status: number, reason: string, extra: Record<string, unknown> = {}): CoworkResponse => ({ status, body: { reason, ...extra } });
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_CHANNEL = /^presence-cowork\.session\.([A-Za-z0-9_-]{1,64})$/;
/** A session as an ordinary object with ordinary maps, for the host's callbacks. The engine never relies on their prototype. */
const plain = (state: SessionState): SessionState => ({
  ...state,
  participants: { ...state.participants },
  control: { ...state.control },
  last: { ...state.last },
  rate: { ...state.rate },
});

/**
 * What a participant may see of a session: never rate counters or ranked timings.
 * With `now`, each participant carries `lastSeen` and `online` (seen within `idleMs`).
 */
export function publicSession(state: SessionState, config: SessionConfig, now?: number, idleMs: number = DEFAULT_PRESENCE.idleMs): Record<string, unknown> {
  // Ranked control: what a browser needs to hold its person without knowing anyone's role.
  const ranked = rankedSummary(state, config);
  const participants = Object.values(state.participants).map((p) => ({
    ref: p.ref,
    ...(p.label !== undefined ? { label: p.label } : {}),
    ...(p.actingFor !== undefined ? { actingFor: p.actingFor } : {}),
    route: p.route,
    revision: p.revision,
    follows: p.follows,
    ...(now !== undefined ? { lastSeen: lastSeenOf(p), online: now - lastSeenOf(p) < idleMs } : {}),
    ...(ranked ? { rank: ranked.ranks[p.ref] ?? 0 } : {}),
  }));
  const control: Record<Ref, unknown> = {};
  if (config.control.mode === "baton") for (const ref of Object.keys(state.participants)) control[ref] = holderOf(state, ref);
  return {
    id: state.id,
    state: state.state,
    // Why it ended ('ended', 'starter-left', 'empty'); null while live.
    endReason: state.state === "ended" ? (state.endReason ?? "ended") : null,
    starter: state.starter,
    revision: state.revision,
    consent: config.consent,
    consented: state.consented,
    routing: config.routing,
    control: { mode: config.control.mode, ...(ranked ? { scope: ranked.scope, idleMs: ranked.idleMs } : {}), views: control },
    participants,
  };
}

export function createCowork<Req = unknown>(options: CoworkOptions<Req> = {}): Cowork<Req> {
  const store = options.store ?? memoryStore();
  const now = options.now ?? (() => Date.now());
  const newId = options.newId ?? (() => randomUUID().replace(/-/g, ""));
  const stack: MiddlewareEntry[] =
    typeof options.middleware === "function"
      ? options.middleware([...DEFAULT_MIDDLEWARE])
      : (options.middleware ?? [...DEFAULT_MIDDLEWARE]);
  resolveStack(stack); // an unknown middleware name fails at construction, not at the first intent
  const presence: PresencePolicy = {
    idleMs: numberSetting("presence.idleMs", options.presence?.idleMs, DEFAULT_PRESENCE.idleMs),
    emptyMs: numberSetting("presence.emptyMs", options.presence?.emptyMs, DEFAULT_PRESENCE.emptyMs),
    endWhenStarterLeaves: options.presence?.endWhenStarterLeaves ?? DEFAULT_PRESENCE.endWhenStarterLeaves,
  };

  const emit = (events: CoworkEvent[]) => {
    for (const event of events) {
      try {
        options.onEvent?.(event);
      } catch {
        /* A host listener cannot undo a committed change. */
      }
    }
  };

  /** Announce a change that is already saved. A failure is reported, never thrown. */
  const announce = async (channel: string, event: string, session: string, payload: Record<string, unknown>, exceptSocketId?: string): Promise<void> => {
    if (!options.broadcast) return;
    try {
      await options.broadcast(channel, event, payload, exceptSocketId);
    } catch (error) {
      // The publisher's errors are written to be read. Anyone else's may hold a URL, a key or the payload.
      const reason = error instanceof PublishError ? error.message : error instanceof Error ? error.constructor.name : "error";
      if (!options.onBroadcastFailed) {
        console.warn(`fancy-cowork: \`${event}\` on ${channel} was not delivered: ${reason}`);
        return;
      }
      try {
        await options.onBroadcastFailed({ channel, event, session, reason });
      } catch {
        /* A host listener cannot undo a committed change. */
      }
    }
  };

  /** Tell the host what went wrong. Never throws. */
  const report = async (error: unknown): Promise<void> => {
    if (!options.onError) {
      console.error("fancy-cowork:", error);
      return;
    }
    try {
      await options.onError(error);
    } catch {
      /* The answer is already decided. */
    }
  };

  const load = async (id: string): Promise<SessionState | null> => {
    const stored = await store.read(id);
    return stored ? plain(stored) : null;
  };

  /** Apply the presence policy to a stored state, persisting and emitting what it changed. Call inside the session's lock. */
  const expireStored = async (state: SessionState): Promise<SessionState> => {
    const expired = expireSession(state, now(), presence);
    if (expired.state !== state) {
      await store.write(expired.state);
      emit(expired.events);
    }
    return expired.state === state ? state : plain(expired.state);
  };

  const guarded = async (fn: () => Promise<CoworkResponse>): Promise<CoworkResponse> => {
    try {
      return await fn();
    } catch (error) {
      await report(error);
      return no(500, "cowork.host.error");
    }
  };

  async function identifyOrRefuse(req: Req): Promise<Participant | CoworkResponse> {
    if (!options.identify) return no(403, REASONS.unconfiguredIdentity);
    const who = await options.identify(req);
    // A reserved name (__proto__, constructor, prototype) is never a ref: refs key state maps.
    // Nor is half a character: it has no UTF-8, so no channel name and no JSON other languages read.
    if (!who || !isValidRef(who.ref) || /\p{Cs}/u.test(who.ref)) return no(401, "cowork.unidentified");
    return who;
  }

  const isResponse = (v: unknown): v is CoworkResponse => typeof v === "object" && v !== null && "status" in v && "body" in v;

  async function configFor(session: SessionState, needed: boolean): Promise<SessionConfig | null> {
    if (!options.config) return null;
    try {
      return resolveConfig(await options.config(session));
    } catch (error) {
      if (needed) throw error;
      await report(error); // leaving must work whatever the config says
      return null;
    }
  }

  async function hostFor(session: SessionState, caller: Participant, needsConfig: boolean): Promise<EngineHost> {
    const config = await configFor(session, needsConfig);
    const participantFor = (ref: Ref): Participant => {
      if (ref === caller.ref) return caller;
      const stored = own(session.participants, ref);
      return stored
        ? {
            ref,
            ...(stored.label !== undefined ? { label: stored.label } : {}),
            ...(stored.actingFor !== undefined ? { actingFor: stored.actingFor } : {}),
            ...(stored.attributes !== undefined ? { attributes: stored.attributes } : {}),
          }
        : { ref };
    };
    const members = options.members;
    const authorize = options.authorize;
    const predicates = options.predicates;
    return {
      identity: true,
      config,
      members: members ? (ref) => members(session, participantFor(ref)) : null,
      authorize: authorize ? (ref, ability, intent) => authorize(participantFor(ref), ability, session, intent) : null,
      predicate: async (name, ctx, intent) => {
        // A class instance may hold the predicates; what every object inherits is not one of them.
        const fn = predicates && (!(name in Object.prototype) || Object.prototype.hasOwnProperty.call(predicates, name)) ? predicates[name] : undefined;
        return fn ? (await fn(ctx, intent)) === true : undefined;
      },
      middleware: stack,
    };
  }

  const opInput = (who: Participant, route?: string) => ({
    from: who.ref,
    ...(who.actingFor !== undefined ? { actingFor: who.actingFor } : {}),
    ...(who.label !== undefined ? { label: who.label } : {}),
    ...(who.attributes !== undefined ? { attributes: who.attributes } : {}),
    ...(typeof route === "string" ? { route } : {}),
    now: now(),
  });

  /** identify → config bound → load → run → write on allow → emit. */
  async function onSession(
    req: Req,
    id: string,
    run: (host: EngineHost, state: SessionState, who: Participant) => Promise<Result>,
    after?: (result: Result, who: Participant, config: SessionConfig) => Promise<CoworkResponse | void>,
    { needsConfig = true }: { needsConfig?: boolean } = {},
  ): Promise<CoworkResponse> {
    return guarded(async () => {
      const who = await identifyOrRefuse(req);
      if (isResponse(who)) return who;
      if (needsConfig && !options.config) return no(403, REASONS.unconfiguredConfig);
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return no(404, "cowork.session.unknown");
      return store.withLock(id, async () => {
        const stored = await load(id);
        if (!stored) return no(404, "cowork.session.unknown");
        // Presence first: an expired participant or an abandoned session is decided before anything else.
        const state = await expireStored(stored);
        const host = await hostFor(state, who, needsConfig);
        const result = await run(host, state, who);
        if (!result.decision.allow) {
          const { reason, status, blockedUntil } = result.decision;
          return no(status, reason, blockedUntil !== undefined ? { blockedUntil } : {});
        }
        // An accepted operation is a sign of life; then the policy again (a starter who just left ends it).
        const at = now();
        const after1 = expireSession(touchParticipant(result.state, who.ref, at), at, presence);
        const committed = after1.state;
        if (committed !== state) await store.write(committed);
        emit([...result.events, ...after1.events]);
        const config = host.config ?? resolveConfig();
        const custom = after ? await after({ ...result, state: committed }, who, config) : undefined;
        if (custom) return custom;
        await announce(`presence-cowork.session.${id}`, "cowork.session", id, publicSession(committed, config, at, presence.idleMs));
        return { status: 200, body: { session: publicSession(committed, config, at, presence.idleMs) } };
      });
    });
  }

  async function create(req: Req, mode: "start" | "request", route?: string): Promise<CoworkResponse> {
    return guarded(async () => {
      const who = await identifyOrRefuse(req);
      if (isResponse(who)) return who;
      if (!options.config) return no(403, REASONS.unconfiguredConfig);
      const at = now();
      const draft = plain(createSessionState({ id: newId(), state: mode === "start" ? "live" : "requested", starter: who.ref, now: at }));
      const config = resolveConfig(await options.config(draft));
      if (!options.members) return no(403, REASONS.unconfiguredMembers);
      if ((await options.members(draft, who)) !== true) return no(403, REASONS.membership);
      if (!options.authorize) return no(403, REASONS.unconfiguredAuthorize);
      const answer = await options.authorize(who, mode, draft);
      if (!(answer === true || (typeof answer === "object" && answer !== null && answer.allow === true))) {
        const reason = typeof answer === "object" && answer !== null && typeof answer.reason === "string" && answer.reason ? answer.reason : REASONS.authorize;
        return no(403, reason);
      }
      const admit = async () => {
        if ((await store.countStarts(who.ref, at - 60_000)) >= config.rate.startsPerMinute) return false;
        await store.recordStart(who.ref, at);
        return true;
      };
      // Under the store's start lock, starts that arrive together cannot all see room.
      if (!(await (store.withStartLock ? store.withStartLock(who.ref, admit) : admit()))) return no(429, REASONS.rate);
      const state = createSessionState({
        id: draft.id,
        state: draft.state,
        starter: who.ref,
        now: at,
        participants: [
          {
            ref: who.ref,
            ...(route !== undefined ? { route } : {}),
            ...(who.label !== undefined ? { label: who.label } : {}),
            ...(who.actingFor !== undefined ? { actingFor: who.actingFor } : {}),
          },
        ],
      });
      await store.write(state);
      const actor = who.actingFor !== undefined ? { actingFor: who.actingFor } : {};
      const events: CoworkEvent[] = [];
      if (mode === "request") events.push({ type: "SessionRequested", session: state.id, ref: who.ref, ...actor, at });
      events.push({ type: "PeerJoined", session: state.id, ref: who.ref, ...actor, at });
      emit(events);
      return { status: 201, body: { session: publicSession(state, config), channel: participantChannel(who.ref) } };
    });
  }

  /** The config as it answers for a session nobody is in. One that needs a real session, or is async, is not judged. */
  const sampleConfig = (): string => {
    let input: MaybePromise<SessionConfigInput>;
    try {
      if (!options.config) return "not checked";
      input = options.config(plain(createSessionState({ id: "doctor", state: "live", starter: "doctor", now: now() })));
    } catch {
      return "not checked";
    }
    if (typeof (input as Promise<unknown> | undefined)?.then === "function") {
      (input as Promise<unknown>).then(undefined, () => undefined);
      return "not checked";
    }
    try {
      resolveConfig(input as SessionConfigInput);
      return "ok";
    } catch (error) {
      return error instanceof Error ? error.message : "not valid";
    }
  };

  return {
    start: (req, body) => create(req, "start", body?.route),
    request: (req, body) => create(req, "request", body?.route),
    activate: (req, id, body) =>
      onSession(
        req,
        id,
        (host, state, who) => evaluateActivate(host, state, opInput(who, body?.route)),
        async (result, _who, config) => {
          await announce(participantChannel(result.state.starter), "cowork.activated", result.state.id, { session: result.state.id });
          return { status: 200, body: { session: publicSession(result.state, config) } };
        },
      ),
    join: (req, id, body) => onSession(req, id, (host, state, who) => evaluateJoin(host, state, opInput(who, body?.route))),
    consent: (req, id) => onSession(req, id, (host, state, who) => evaluateConsent(host, state, opInput(who))),
    leave: (req, id) => onSession(req, id, (host, state, who) => evaluateLeave(host, state, opInput(who)), undefined, { needsConfig: false }),
    end: (req, id) => onSession(req, id, (host, state, who) => evaluateEnd(host, state, opInput(who))),
    follow: (req, id, body) =>
      onSession(req, id, (host, state, who) => evaluateFollow(host, state, { ...opInput(who), target: body?.target ?? null })),
    intent: (req, id, body) => {
      let envelope: Envelope = {};
      return onSession(
        req,
        id,
        (host, state, who) => {
          const b = (typeof body === "object" && body !== null ? body : {}) as Partial<IntentBody>;
          envelope = {
            id: typeof b.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(b.id) ? b.id : newId(),
            session: state.id,
            from: who.ref,
            ...(b.to !== undefined ? { to: b.to } : {}),
            ...(b.view !== undefined ? { view: b.view } : {}),
            ...(b.revision !== undefined ? { revision: b.revision } : {}),
            at: now(),
          };
          return evaluateIntent(host, state, {
            from: who.ref,
            ...(who.actingFor !== undefined ? { actingFor: who.actingFor } : {}),
            envelope,
            intent: b.intent as Intent,
            now: envelope.at!,
          });
        },
        async (result) => {
          const socketId = typeof body?.socketId === "string" && /^\d+\.\d+$/.test(body.socketId) ? body.socketId : undefined;
          await announce(`presence-cowork.session.${id}`, "cowork.intent", id, { ...envelope, intent: body.intent }, socketId);
          return { status: 202, body: { id: envelope.id, revision: result.state.revision } };
        },
      );
    },
    sync: (req, id) =>
      guarded(async () => {
        const who = await identifyOrRefuse(req);
        if (isResponse(who)) return who;
        if (!options.config) return no(403, REASONS.unconfiguredConfig);
        if (typeof id !== "string" || !SESSION_ID.test(id)) return no(404, "cowork.session.unknown");
        return store.withLock(id, async () => {
          const stored = await load(id);
          if (!stored) return no(404, "cowork.session.unknown");
          const state = await expireStored(stored);
          if (!options.members) return no(403, REASONS.unconfiguredMembers);
          if ((await options.members!(state, who)) !== true) return no(403, REASONS.membership);
          const config = resolveConfig(await options.config!(state));
          return { status: 200, body: { session: publicSession(state, config, now(), presence.idleMs) } };
        });
      }),
    heartbeat: (req, id) =>
      guarded(async () => {
        const who = await identifyOrRefuse(req);
        if (isResponse(who)) return who;
        if (typeof id !== "string" || !SESSION_ID.test(id)) return no(404, "cowork.session.unknown");
        return store.withLock(id, async () => {
          const stored = await load(id);
          if (!stored) return no(404, "cowork.session.unknown");
          const state = await expireStored(stored);
          if (state.state === "ended") return no(410, REASONS.ended);
          if (!options.members) return no(403, REASONS.unconfiguredMembers);
          const joined = own(state.participants, who.ref);
          if (!joined || (await options.members(state, who)) !== true) return no(403, REASONS.membership);
          if (!sameIdentity(joined.actingFor, who.actingFor)) return no(409, REASONS.refInUse);
          const touched = touchParticipant(state, who.ref, now());
          if (touched !== state) await store.write(touched);
          return { status: 204, body: {} };
        });
      }),
    prune: async () => {
      if (!store.ids) return { checked: 0, expired: 0, ended: 0, unsupported: true };
      const report: PruneReport = { checked: 0, expired: 0, ended: 0 };
      for (const id of await store.ids()) {
        await store.withLock(id, async () => {
          const stored = await load(id);
          if (!stored) return;
          report.checked += 1;
          const result = expireSession(stored, now(), presence);
          if (result.state === stored) return;
          await store.write(result.state);
          emit(result.events);
          report.expired += result.expired;
          if (result.ended) report.ended += 1;
        });
      }
      return report;
    },
    authorizeChannel: (req, channelName) =>
      guarded(async () => {
        const who = await identifyOrRefuse(req);
        if (isResponse(who)) return who;
        const mine = participantChannel(who.ref);
        if (channelName === mine) return { status: 200, body: {} };
        // The name before refs were escaped. Not signed; the caller is told its own new one.
        if (channelName === `private-cowork.participant.${who.ref}`) return no(403, "cowork.denied.channel", { channel: mine });
        const session = typeof channelName === "string" ? SESSION_CHANNEL.exec(channelName) : null;
        if (!session) return no(403, "cowork.denied.channel");
        if (!options.config) return no(403, REASONS.unconfiguredConfig);
        const sessionId = session[1]!;
        const state = await store.withLock(sessionId, async () => {
          const stored = await load(sessionId);
          return stored ? expireStored(stored) : null;
        });
        if (!state) return no(404, "cowork.session.unknown");
        if (state.state === "ended") return no(410, REASONS.ended);
        if (!options.members) return no(403, REASONS.unconfiguredMembers);
        const joined = own(state.participants, who.ref);
        if ((await options.members(state, who)) !== true || !joined) return no(403, REASONS.membership);
        if (!sameIdentity(joined.actingFor, who.actingFor)) return no(409, REASONS.refInUse);
        return {
          status: 200,
          body: {
            member: {
              user_id: joined.ref,
              user_info: { ref: joined.ref, ...(joined.label !== undefined ? { label: joined.label } : {}), view: joined.ref, route: joined.route },
            },
          },
        };
      }),
    doctor: () => {
      const unbound = (["identify", "members", "authorize", "config"] as const).filter((name) => !options[name]);
      const config = sampleConfig();
      return {
        ok: unbound.length === 0 && (config === "ok" || config === "not checked"),
        unbound: [...unbound],
        config,
        warnings: store.withStartLock
          ? []
          : ["Your store has no `withStartLock`: starts by one person that arrive together may pass `rate.startsPerMinute`."],
        middleware: stack.map((entry) => (typeof entry === "string" ? entry : "host")),
      };
    },
  };
}
