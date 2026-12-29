import { createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import { sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type { RoleSource } from "./identity";
import { problem } from "./problems";
import type { Store, ChatSnapshot } from "./stores/chat-operations/store";
import { Line, Slug, Uuid } from "./validation";

export const Topic = Slug.check(Schema.isMaxLength(64));
const strict = { parseOptions: { onExcessProperty: "error" } } as const;
const conversation = {
  appId: Line(256),
  tenantId: Line(256),
  conversationId: Line(500),
  conversationKind: Schema.Literals(["personal", "im", "groupChat"]),
};
export const RouteInput = Schema.Struct({
  ...conversation,
  projectId: Uuid,
  operations: Schema.optionalKey(
    Schema.Struct({
      platform: Schema.Literals(["slack", "teams"]),
      officerId: Uuid,
      fleetId: Uuid,
    }).annotate(strict),
  ),
  sharedReads: Schema.optionalKey(Schema.Boolean),
  adviceTopics: Schema.optionalKey(
    Schema.Array(Topic).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  ),
  adviceTopic: Schema.optionalKey(Topic),
  people: Schema.Record(Line(256), Uuid),
}).annotate(strict);
const binding = { ...conversation, generation: Uuid };
export const Route = Schema.Struct({ ...RouteInput.fields, id: Uuid, generation: Uuid }).annotate(
  strict,
);
const Config = Schema.Struct({
  secret: Line(512).check(Schema.isMinLength(32)),
  publicKey: Schema.String,
  organisationId: Uuid,
  routes: Schema.Array(Route),
}).annotate(strict);
const digest = (token: string) => createHash("sha256").update(token).digest();

export function projectChatRelayConfig(raw: string | undefined, source: RoleSource) {
  if (!raw) return null;
  try {
    const { secret, publicKey, organisationId, routes } = Schema.decodeUnknownSync(
      Schema.fromJsonString(Config),
      strict.parseOptions,
    )(raw);
    if (!publicKey.startsWith("-----BEGIN PUBLIC KEY-----")) throw new Error();
    const key = createPublicKey(publicKey);
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
      throw new Error();
    const bindings = routeBindings(routes);
    return {
      source,
      organisationId: organisationId.toLowerCase(),
      bindings,
      key,
      credential: digest("Bearer " + secret),
    };
  } catch {
    throw new Error(
      "PROJECT_CHAT_RELAY requires a secret, a P-256 public key and unique routes. Shared reads require a group chat.",
    );
  }
}

export function routeTopics(route: typeof Route.Type) {
  return route.adviceTopics ?? (route.adviceTopic ? [route.adviceTopic] : []);
}

export function routeBindings(routes: readonly (typeof Route.Type)[]) {
  if (routes.some((route) => route.sharedReads && route.conversationKind !== "groupChat"))
    throw new Error();
  for (const route of routes) {
    if (
      route.adviceTopics &&
      (route.adviceTopic || new Set(route.adviceTopics).size !== route.adviceTopics.length)
    )
      throw new Error();
    if (
      route.operations &&
      [route.id, route.generation, route.operations.fleetId, route.operations.officerId].some(
        (id) => id !== id.toLowerCase(),
      )
    )
      throw new Error();
    if (
      route.operations &&
      (route.operations.platform === "slack") !== (route.conversationKind === "im")
    )
      throw new Error();
  }
  const bindings = new Map(routes.map((route) => [route.id, route]));
  const conversations = new Set(
    routes.map((r) => JSON.stringify([r.appId, r.tenantId, r.conversationId])),
  );
  if (bindings.size !== routes.length || conversations.size !== routes.length) throw new Error();
  return bindings;
}

const decodeRoutes = Schema.decodeUnknownSync(Schema.Array(Route), strict.parseOptions);

// The first administration write adopts the complete bootstrap set. An empty set
// in the database means every route is disabled, including after a restart.
export function liveRoutes(
  rows: Store["rows"],
  relay: NonNullable<ChatRelay>,
  administration = false,
) {
  return Effect.gen(function* () {
    const [stored] = yield* rows<{ routes: unknown }>(
      sql`select routes from project_chat_routes where organisation_id = ${relay.organisationId}`,
    );
    if (!stored) return relay.bindings;
    return yield* Effect.try({
      try: () =>
        routeBindings(
          decodeRoutes(
            typeof stored.routes === "string" ? JSON.parse(stored.routes) : stored.routes,
          ),
        ),
      catch: () =>
        administration
          ? problem(500, "Stored project chat routes are invalid. Contact the database operator.")
          : chatDenied(),
    });
  });
}

export function saveRoutes(
  rows: Store["rows"],
  organisationId: string,
  routes: readonly (typeof Route.Type)[],
) {
  return rows(sql`insert into project_chat_routes (organisation_id,routes)
              values (${organisationId}, ${JSON.stringify(routes)})
              on conflict (organisation_id) do update set routes=excluded.routes returning organisation_id`);
}

export type ChatRelay = ReturnType<typeof projectChatRelayConfig>;

export const Envelope = Schema.Struct({ payload: Line(174764), signature: Line(88) }).annotate(
  strict,
);
const event = {
  ...binding,
  audience: Schema.Literal("subspace:project-chat:v1"),
  routeId: Uuid,
  actorId: Line(256),
  requestId: Line(1024),
  observedAt: Schema.Int,
  sourceAt: Schema.Int,
};
const Claim = Schema.Union([
  Schema.Struct({
    ...event,
    purpose: Schema.Literal("authorise"),
    action: Schema.Literals(["enquiry", "advice", "order"]),
    input: Schema.NullOr(Schema.Struct({ topic: Topic }).annotate(strict)),
  }),
  Schema.Struct({
    ...event,
    purpose: Schema.Literal("check"),
    action: Schema.Literal("check"),
    input: Schema.Null,
  }),
  Schema.Struct({
    ...event,
    purpose: Schema.Literal("conversation"),
    action: Schema.Literal("conversation"),
    input: Schema.Null,
  }),
]);
const decode = Schema.decodeUnknownSync(Claim, strict.parseOptions);
const signedFields = Schema.Struct({
  ...event,
  purpose: Line(64),
  action: Line(64),
  input: Schema.Unknown,
  admissionId: Schema.optionalKey(Uuid),
});
const decodeEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(signedFields),
  strict.parseOptions,
);
export const chatDenied = () => problem(403, "Project chat access denied.");

/** Verify the exact signed bytes. Only the operator's bindings can select a project or person. */
export const signedEvent = Effect.fnUntraced(function* (
  relay: ChatRelay,
  authorization: string | undefined,
  id: string,
  envelope: typeof Envelope.Type,
  purpose: string,
) {
  if (!relay) return yield* Effect.fail(problem(404, "Project chat is unavailable."));
  if (["check", "authorise", "conversation"].includes(purpose) && envelope.payload.length > 16384)
    return yield* Effect.fail(chatDenied());
  if (!authorization || !timingSafeEqual(relay.credential, digest(authorization)))
    return yield* Effect.fail(problem(401, "Invalid relay credential."));
  return {
    organisationId: relay.organisationId,
    resolve: yield* verifiedEvent(relay, id, envelope, purpose),
  };
});

// This proof accompanies an independently authenticated officer request, never a relay bearer.
export const teamsAttachmentEvent = (
  relay: NonNullable<ChatRelay>,
  id: string,
  envelope: typeof Envelope.Type,
) => verifiedEvent(relay, id, envelope, "importTeamsAttachment");

export type VerifiedEvent = {
  source: RoleSource;
  claim: typeof signedFields.Type;
  route: typeof Route.Type;
  target: { organisationId: string; projectId: string; userId: string };
};

const verifiedEvent = Effect.fnUntraced(function* (
  relay: NonNullable<ChatRelay>,
  id: string,
  envelope: typeof Envelope.Type,
  purpose: string,
) {
  const claim = yield* Effect.try({
    try: () => {
      const bytes = Buffer.from(envelope.payload, "base64"),
        signature = Buffer.from(envelope.signature, "base64");
      if (
        signature.length !== 64 ||
        !verify("sha256", bytes, { key: relay.key, dsaEncoding: "ieee-p1363" }, signature)
      )
        throw new Error();
      if (bytes.length > 131072) throw new Error();
      return decodeEvent(bytes.toString("utf8"));
    },
    catch: chatDenied,
  });
  return (store: Pick<Store, "rows">) =>
    Effect.gen(function* () {
      const route = (yield* liveRoutes(store.rows, relay)).get(id);
      const now = Date.now();
      if (
        !route ||
        claim.purpose !== purpose ||
        !Number.isSafeInteger(claim.sourceAt) ||
        claim.routeId !== id ||
        claim.generation !== route.generation ||
        claim.appId !== route.appId ||
        claim.tenantId !== route.tenantId ||
        claim.conversationId !== route.conversationId ||
        claim.conversationKind !== route.conversationKind ||
        !Object.hasOwn(route.people, claim.actorId) ||
        Math.abs(now - claim.observedAt * 1000) > 60_000 ||
        claim.sourceAt > now + 30_000 ||
        claim.sourceAt < now - 300_000
      )
        return yield* Effect.fail(chatDenied());
      return {
        source: relay.source,
        route,
        claim,
        target: {
          organisationId: relay.organisationId,
          projectId: route.projectId.toLowerCase(),
          userId: route.people[claim.actorId]!.toLowerCase(),
        },
      } satisfies VerifiedEvent;
    });
});

type Chat = Omit<VerifiedEvent, "claim"> & {
  actorId: string;
  action: "enquiry" | "advice" | "order";
  topic: string | undefined;
};

export function verifiedChat<A, E>(
  relay: ChatRelay,
  authorization: string | undefined,
  id: string,
  envelope: typeof Envelope.Type,
  purpose: (typeof Claim.Type)["purpose"],
  use: (store: ChatSnapshot, chat: Chat) => Effect.Effect<A, E>,
) {
  return Effect.map(
    signedEvent(relay, authorization, id, envelope, purpose),
    ({ resolve }) =>
      (store: ChatSnapshot) =>
        Effect.gen(function* () {
          const { source, route, claim: raw, target } = yield* resolve(store);
          const result = yield* Effect.try({
            try: () => {
              const claim = decode(raw);
              if (
                (purpose !== "authorise" && !route.sharedReads) ||
                (claim.action === "advice"
                  ? !claim.input?.topic || !routeTopics(route).includes(claim.input.topic)
                  : claim.input !== null)
              )
                throw new Error();
              return {
                source,
                target,
                route,
                actorId: claim.actorId,
                action: claim.purpose === "authorise" ? claim.action : ("enquiry" as const),
                topic: claim.input?.topic,
              };
            },
            catch: chatDenied,
          });

          if (route.operations)
            yield* store.links.verify({
              ...target,
              ...route.operations,
              tenantId: route.tenantId,
              actorId: result.actorId,
            });
          return yield* use(store, result);
        }),
  );
}
