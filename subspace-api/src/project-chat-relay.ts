import { createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import { Effect, Schema } from "effect";
import type { RoleSource } from "./identity";
import { problem } from "./problems";
import { Line, Slug, Uuid } from "./validation";

export const Topic = Slug.check(Schema.isMaxLength(64));
const strict = { parseOptions: { onExcessProperty: "error" } } as const;
const binding = {
  generation: Uuid,
  appId: Line(256),
  tenantId: Line(256),
  conversationId: Line(500),
  conversationKind: Schema.Literals(["personal", "im", "groupChat"]),
};
const Route = Schema.Struct({
  ...binding,
  id: Uuid,
  projectId: Uuid,
  adviceTopic: Schema.optionalKey(Topic),
  people: Schema.Record(Line(256), Uuid),
}).annotate(strict);
const Config = Schema.Struct({
  secret: Line(512).check(Schema.isMinLength(32)),
  publicKey: Schema.String,
  organisationId: Uuid,
  routes: Schema.Array(Route).check(Schema.isMinLength(1)),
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
    const bindings = new Map(routes.map((route) => [route.id, route]));
    const conversations = new Set(
      routes.map((r) => JSON.stringify([r.appId, r.tenantId, r.conversationId])),
    );
    if (bindings.size !== routes.length || conversations.size !== routes.length) throw new Error();
    return {
      source,
      organisationId: organisationId.toLowerCase(),
      bindings,
      key,
      credential: digest("Bearer " + secret),
    };
  } catch {
    throw new Error("PROJECT_CHAT_RELAY requires a secret, a P-256 public key and unique routes.");
  }
}
export type ChatRelay = ReturnType<typeof projectChatRelayConfig>;

export const Envelope = Schema.Struct({ payload: Line(16384), signature: Line(88) }).annotate(
  strict,
);
const Claim = Schema.Struct({
  ...binding,
  audience: Schema.Literal("subspace:project-chat:v1"),
  purpose: Schema.Literal("authorise"),
  routeId: Uuid,
  actorId: Line(256),
  requestId: Line(1024),
  observedAt: Schema.Int,
  sourceAt: Schema.Int,
  action: Schema.Literals(["enquiry", "advice", "order"]),
  input: Schema.NullOr(Schema.Struct({ topic: Topic }).annotate(strict)),
}).annotate(strict);
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Claim), strict.parseOptions);

/** Verify the exact signed bytes. Only the operator's bindings can select a project or person. */
export function verifiedChat(
  relay: ChatRelay,
  authorization: string | undefined,
  id: string,
  envelope: typeof Envelope.Type,
) {
  if (!relay) return Effect.fail(problem(404, "Project chat is unavailable."));
  if (!authorization || !timingSafeEqual(relay.credential, digest(authorization)))
    return Effect.fail(problem(401, "Invalid relay credential."));
  return Effect.try({
    try: () => {
      const bytes = Buffer.from(envelope.payload, "base64"),
        signature = Buffer.from(envelope.signature, "base64");
      if (
        signature.length !== 64 ||
        !verify("sha256", bytes, { key: relay.key, dsaEncoding: "ieee-p1363" }, signature)
      )
        throw new Error();
      const claim = decode(bytes.toString("utf8"));
      const route = relay.bindings.get(id);
      const now = Date.now();
      if (
        !route ||
        claim.routeId !== id ||
        claim.generation !== route.generation ||
        claim.appId !== route.appId ||
        claim.tenantId !== route.tenantId ||
        claim.conversationId !== route.conversationId ||
        claim.conversationKind !== route.conversationKind ||
        !Object.hasOwn(route.people, claim.actorId) ||
        Math.abs(now - claim.observedAt * 1000) > 60_000 ||
        claim.sourceAt > now + 30_000 ||
        claim.sourceAt < now - 300_000 ||
        (claim.action === "advice"
          ? !route.adviceTopic || claim.input?.topic !== route.adviceTopic
          : claim.input !== null)
      )
        throw new Error();
      return {
        source: relay.source,
        action: claim.action,
        topic: claim.input?.topic,
        target: {
          organisationId: relay.organisationId,
          projectId: route.projectId.toLowerCase(),
          userId: route.people[claim.actorId]!.toLowerCase(),
        },
      };
    },
    catch: () => problem(403, "Project chat access denied."),
  });
}
