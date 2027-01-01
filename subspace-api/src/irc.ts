import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ByteSize, Effect, Layer, Redacted, Schema } from "effect";
import { HttpIncomingMessage, HttpRouter, HttpServerResponse } from "effect/http";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { fingerprintPattern, touchKeyBestEffort } from "./agent-keys";
import { canonicalHost, type Config } from "./config";
import { onBackend } from "./db/selected";
import { CurrentMember } from "./identity";
import { BearerAuth, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem } from "./problems";
import type { IrcOrganisation, IrcSignInStore } from "./stores/irc-sign-in/contract";
import { ircSignInStorePostgres } from "./stores/irc-sign-in/postgres";
import { ircSignInStoreSqlite } from "./stores/irc-sign-in/sqlite";
import { canonicalName } from "./usernames";
import { Host, Port } from "./validation";

/**
 * IRC sign-in through the API. A signed-in user asks for a short-lived credential and gives it to
 * the IRC server with SASL PLAIN; the server's auth-script asks this API whether it is good.
 *
 * A credential is a prefix and the unpadded base64url encoding of a body and its MAC. The body is
 * the user's 16-byte UUID and the expiry as 8 bytes of seconds since the epoch (big-endian); in a
 * `sirc2.` credential it is followed by the 16-byte UUID of the key credential that signed the
 * request for it, a paired device or an agent's key. The MAC is an HMAC-SHA256 keyed by
 * IRC_CREDENTIAL_SECRET over the prefix, the body and the canonical host of the IRC server it was
 * issued for. `sirc1.` (24-byte body, 75 characters after the prefix) is issued to a member signed
 * in through an identity provider, `sirc2.` (40-byte body, 96 characters) to one signed in with a
 * key credential.
 *
 * The host is not in the credential: the hook checks the signature against each host in
 * IRC_AUTH_SERVERS, so a credential works only on a server this deployment lists. A credential is
 * valid until the expiry and reusable until then; the hook refuses a `sirc2.` credential as well
 * once its key credential is revoked, at the next sign-in. Clients treat it as opaque.
 */
export const ircCredentialPrefix = "sirc1.";
export const boundIrcCredentialPrefix = "sirc2.";
export const ircCredentialLifetimeSeconds = 600;
const macLength = 32;
/** A format's body length, and its shape: the prefix and the unpadded base64url of body and MAC. */
const format = (prefix: string, bodyLength: number) => ({
  bodyLength,
  shape: new RegExp(
    `^${prefix.replaceAll(".", "\\.")}[A-Za-z0-9_-]{${Math.ceil(((bodyLength + macLength) * 4) / 3)}}$`,
    "u",
  ),
});
const formats = {
  [ircCredentialPrefix]: format(ircCredentialPrefix, 24),
  [boundIrcCredentialPrefix]: format(boundIrcCredentialPrefix, 40),
} as const;
type Prefix = keyof typeof formats;

/** The credential format a passphrase claims by its prefix, if it claims one. */
const prefixOf = (passphrase: string): Prefix | undefined => {
  const prefix = passphrase.slice(0, ircCredentialPrefix.length);
  return prefix === ircCredentialPrefix || prefix === boundIrcCredentialPrefix ? prefix : undefined;
};

type Secret = Redacted.Redacted<string>;

function signature(secret: Secret, prefix: Prefix, body: Uint8Array, host: string) {
  return createHmac("sha256", Redacted.value(secret))
    .update(prefix)
    .update(body)
    .update(canonicalHost(host), "utf8")
    .digest();
}

const uuidBytes = (uuid: string, what: string) => {
  const bytes = Buffer.from(uuid.replaceAll("-", ""), "hex");
  if (bytes.length !== 16) throw new Error(`An IRC credential needs ${what} UUID.`);
  return bytes;
};

const uuidText = (bytes: Uint8Array) => {
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/**
 * A credential for `userId` on the IRC server at `host`, valid for ten minutes from `now`, and
 * bound to the key credential `credentialId` when there is one.
 */
export function mintIrcCredential(
  secret: Secret,
  userId: string,
  host: string,
  now = Date.now(),
  credentialId?: string,
) {
  const prefix: Prefix = credentialId ? boundIrcCredentialPrefix : ircCredentialPrefix;
  const expiresAt = Math.floor(now / 1000) + ircCredentialLifetimeSeconds;
  const body = Buffer.alloc(formats[prefix].bodyLength);
  uuidBytes(userId, "a user").copy(body, 0);
  body.writeBigUInt64BE(BigInt(expiresAt), 16);
  if (credentialId) uuidBytes(credentialId, "a key credential").copy(body, 24);
  return {
    password:
      prefix + Buffer.concat([body, signature(secret, prefix, body, host)]).toString("base64url"),
    expiresAt: new Date(expiresAt * 1000),
  };
}

export type CredentialCheck =
  | { readonly ok: true; readonly userId: string; readonly credentialId?: string }
  | { readonly ok: false; readonly reason: "malformed" | "signature" | "expired" };

/**
 * The user a credential names, and the key credential it is bound to if any, if it is well
 * formed, carries this deployment's signature for one of `hosts`, compared in constant time, and
 * has not expired at `now`. An expiry further ahead than a fresh credential's is refused as well.
 */
export function readIrcCredential(
  secret: Secret,
  passphrase: string,
  hosts: readonly string[],
  now = Date.now(),
): CredentialCheck {
  const prefix = prefixOf(passphrase);
  if (!prefix) return { ok: false, reason: "malformed" };
  const { bodyLength, shape } = formats[prefix];
  if (!shape.test(passphrase)) return { ok: false, reason: "malformed" };
  const encoded = passphrase.slice(prefix.length);
  const raw = Buffer.from(encoded, "base64url");
  if (raw.length !== bodyLength + macLength || raw.toString("base64url") !== encoded)
    return { ok: false, reason: "malformed" };
  const body = raw.subarray(0, bodyLength);
  const given = raw.subarray(bodyLength);
  let signed = false;
  for (const host of new Set(hosts.map(canonicalHost)))
    signed = timingSafeEqual(signature(secret, prefix, body, host), given) || signed;
  if (!signed) return { ok: false, reason: "signature" };
  const expiresAt = body.readBigUInt64BE(16);
  const seconds = BigInt(Math.floor(now / 1000));
  if (expiresAt <= seconds || expiresAt > seconds + BigInt(ircCredentialLifetimeSeconds + 60))
    return { ok: false, reason: "expired" };
  const userId = uuidText(body.subarray(0, 16));
  return prefix === boundIrcCredentialPrefix
    ? { ok: true, userId, credentialId: uuidText(body.subarray(24, 40)) }
    : { ok: true, userId };
}

/** Whether two secrets are equal, compared in constant time whatever their lengths. */
export function sameSecret(given: string, expected: Secret) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(Redacted.value(expected)));
}

const IrcCredential = Schema.Struct({
  account: Schema.String,
  password: Schema.String,
  expiresAt: Schema.String,
}).annotate({ identifier: "IrcCredential" });

/** The IRC server a credential is for, as the client will connect to it. */
const IrcServer = Schema.Struct({ host: Host, port: Port }).annotate({ identifier: "IrcServer" });

/**
 * `POST /api/v1/me/irc-credential`, on the main listener only: the agent listener does not serve
 * this group, because anyone who reaches that listener can act as any agent.
 */
export const ircCredentialGroup = HttpApiGroup.make("ircCredentials")
  .add(
    HttpApiEndpoint.get("ircHeadquarters", "/me/irc-headquarters", {
      success: Schema.Struct({ server: Schema.NullOr(IrcServer) }),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "The shared IRC headquarters server for an eligible member in a multi-fleet organisation. A null server means the organisation has no HQ or this member has no grant.",
    ),
    HttpApiEndpoint.post("ircCredential", "/me/irc-credential", {
      payload: IrcServer,
      success: IrcCredential,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Issues a short-lived password for the caller's IRC account on the IRC server at host and port, to give that server with SASL PLAIN as the account (optionally followed by @ and a device name). The password is opaque, at most 200 characters, valid for ten minutes, reusable until it expires and accepted only by that deployment's IRC servers. A caller signed in with a key credential, a paired device or an agent's key, needs its irc scope (403 without it), and the password it receives stops working at the next IRC sign-in once that credential is revoked; a connection already established is not closed. 404 when this server does not issue IRC credentials or does not sign people in to that IRC server; 409 for an agent without an IRC nick.",
    ),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

/** An ISO 8601 time in UTC to the second, such as 2026-11-23T21:10:00Z. */
const utcSeconds = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/u, "Z");

/** Whether `servers` list the host, ignoring ASCII case, and the port where an entry names one. */
export function listedServer(
  servers: readonly { host: string; port: number | null }[],
  host: string,
  port: number,
) {
  const canonical = canonicalHost(host);
  return servers.some((entry) => entry.host === canonical && (entry.port ?? port) === port);
}

export const ircCredentialHandlers =
  ({ credentialSecret: secret, servers, headquartersServer, hook }: Config["irc"]) =>
  (
    handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<
      typeof ircCredentialGroup
    >,
  ) =>
    handlers
      .handle("ircHeadquarters", () =>
        Effect.gen(function* () {
          const member = yield* CurrentMember;
          if (
            !hook ||
            !headquartersServer ||
            !member.username ||
            (member.keyCredential && !member.keyCredential.scopes.includes("irc"))
          ) {
            return { server: null };
          }
          const roster = yield* headquarters(hook).pipe(
            Effect.mapError(() => problem(503, "The IRC headquarters roster is unavailable.")),
          );
          const eligible =
            roster.organisationId === member.organisationId &&
            roster.multipleFleets &&
            roster.accounts.includes(member.username);
          return { server: eligible ? headquartersServer : null };
        }),
      )
      .handle("ircCredential", ({ payload }) =>
        Effect.gen(function* () {
          if (!secret)
            return yield* Effect.fail(problem(404, "This server does not issue IRC credentials."));
          if (!listedServer(servers, payload.host, payload.port))
            return yield* Effect.fail(problem(404, "No account sign-in for this server"));
          const member = yield* CurrentMember;
          // A member signed in with a key credential reaches IRC only if that credential may.
          if (member.keyCredential && !member.keyCredential.scopes.includes("irc"))
            return yield* Effect.fail(
              problem(403, "This key credential does not have the irc scope."),
            );
          if (!member.username)
            return yield* Effect.fail(
              problem(
                409,
                member.agentRank
                  ? `Agent '${member.displayName}' has no IRC nick. Ask an administrator to set one.`
                  : "This account has no username yet. Sign in again shortly.",
              ),
            );
          // A password issued to a key credential is bound to it, so revoking the device or key
          // stops its passwords at the next IRC sign-in.
          const { password, expiresAt } = mintIrcCredential(
            secret,
            member.id,
            payload.host,
            Date.now(),
            member.keyCredential?.id,
          );
          return { account: member.username, password, expiresAt: utcSeconds(expiresAt) };
        }),
      );

export const ircAuthenticatePath = "/api/v1/irc/authenticate";

type Hook = NonNullable<Config["irc"]["hook"]>;

/** Why the hook refused, for a debug log line. Never the passphrase or the token. */
type Refusal =
  | (CredentialCheck & { ok: false })
  | {
      readonly ok: false;
      readonly reason:
        | "body"
        | "no credential"
        | "certificate"
        | "unknown certificate"
        | "revoked credential"
        | "scope"
        | "not an agent"
        | "account"
        | "unknown user"
        | "inactive"
        | "organisation"
        | "no username"
        | "error";
    };

const refused = (reason: Refusal["reason"]) => ({ ok: false as const, reason });

/** Ergo's auth-script input, of which only these fields are read; the rest are ignored. */
function readInput(text: string) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const field = (key: string) => {
    const item = (value as Record<string, unknown>)[key];
    return typeof item === "string" ? item : undefined;
  };
  return {
    accountName: field("accountName"),
    passphrase: field("passphrase"),
    certfp: field("certfp"),
  };
}

/**
 * The account a client certificate signs in to: its fingerprint, compared as hex without regard to
 * case, must name an active key credential with scope `irc` of an active agent with an IRC nick,
 * in the hook's organisation. The answer is the agent's nick as registered.
 */
const certificateSignIn = (store: IrcSignInStore, org: IrcOrganisation, certfp: string) =>
  Effect.gen(function* () {
    const fingerprint = certfp.toLowerCase();
    if (!fingerprintPattern.test(fingerprint)) return refused("certificate");
    const rows = yield* store.certificates(org, fingerprint);
    if (rows.length !== 1) return refused("unknown certificate");
    const row = rows[0]!;
    const rejection = !row.scopes.includes("irc")
      ? "scope"
      : !row.agentRank
        ? "not an agent"
        : !row.active
          ? "inactive"
          : !row.username
            ? "no username"
            : null;
    if (rejection) return { ...refused(rejection), userId: row.userId };
    if (row.stampDue) yield* touchKeyBestEffort(store, row.credentialId);
    return { ok: true as const, accountName: row.username!, userId: row.userId };
  });

/** The account a credential signs in to, or why it may not. */
export const decideIrcSignInWith = (
  store: IrcSignInStore,
  org: IrcOrganisation,
  secret: Secret,
  hosts: readonly string[],
  text: string,
) =>
  Effect.gen(function* () {
    const input = readInput(text);
    if (!input) return refused("body");
    if (input.passphrase === undefined || input.passphrase === "")
      return input.certfp
        ? yield* certificateSignIn(store, org, input.certfp)
        : refused("no credential");
    if (!prefixOf(input.passphrase)) return refused("no credential");
    const credential = readIrcCredential(secret, input.passphrase, hosts);
    if (!credential.ok) return credential;
    const user = yield* store.account(credential.userId);
    if (!user) return { ...refused("unknown user"), userId: credential.userId };
    // A bound password works only while its key credential is an active one of the same user
    // with scope irc, checked at every sign-in; a connection already established may finish.
    let stampDue = false;
    if (credential.credentialId) {
      const key = yield* store.activeCredential(
        user.organisationId,
        credential.userId,
        credential.credentialId,
      );
      if (!key) return { ...refused("revoked credential"), userId: credential.userId };
      if (!key.scopes.includes("irc")) return { ...refused("scope"), userId: credential.userId };
      stampDue = key.stampDue;
    }
    const rejection = !user.active
      ? "inactive"
      : user.provider !== org.provider || user.externalId !== org.externalOrganisation
        ? "organisation"
        : !user.username
          ? "no username"
          : canonicalName((input.accountName ?? "").split("@", 1)[0]!) !==
              canonicalName(user.username)
            ? "account"
            : null;
    if (rejection) return { ...refused(rejection), userId: credential.userId };
    if (credential.credentialId && stampDue)
      yield* touchKeyBestEffort(store, credential.credentialId);
    return { ok: true as const, accountName: user.username!, userId: credential.userId };
  });

const noStore = { "Cache-Control": "no-store" };

function hookAuthorized(authorization: string | undefined, hook: Hook) {
  const bearer = /^Bearer ([^\s]+)$/iu.exec(authorization ?? "")?.[1];
  return Boolean(bearer && sameSecret(bearer, hook.token));
}

function hookUnauthorized() {
  return HttpServerResponse.jsonUnsafe(problem(401, "A valid IRC auth hook token is required."), {
    status: 401,
    contentType: "application/problem+json",
    headers: { ...noStore, "WWW-Authenticate": "Bearer" },
  });
}

function orgHqAdministratorsRoute(hook: Hook) {
  return HttpRouter.add("GET", "/api/v1/irc/org-hq/admins", (request) =>
    Effect.gen(function* () {
      if (!hookAuthorized(request.headers.authorization, hook)) return hookUnauthorized();
      const administrators = yield* onBackend({
        postgres: (db) => ircSignInStorePostgres(db).administrators(hook),
        sqlite: ({ db }) => ircSignInStoreSqlite(db).administrators(hook),
      }).pipe(
        Effect.map((rows) => rows.flatMap(({ username }) => (username ? [username] : [])).sort()),
        Effect.match({ onSuccess: (accounts) => ({ accounts }) as const, onFailure: () => null }),
      );
      return administrators === null
        ? HttpServerResponse.jsonUnsafe(problem(503, "The IRC admin roster is unavailable."), {
            status: 503,
            contentType: "application/problem+json",
            headers: noStore,
          })
        : HttpServerResponse.jsonUnsafe(administrators, { headers: noStore });
    }),
  );
}

function headquarters(hook: Hook) {
  return onBackend({
    postgres: (db) => ircSignInStorePostgres(db).headquarters(hook),
    sqlite: ({ db }) => ircSignInStoreSqlite(db).headquarters(hook),
  });
}

function orgHqRosterRoute(hook: Hook, server: Config["irc"]["headquartersServer"]) {
  return HttpRouter.add("GET", "/api/v1/irc/org-hq/roster", (request) =>
    Effect.gen(function* () {
      if (!hookAuthorized(request.headers.authorization, hook)) return hookUnauthorized();
      const roster = yield* headquarters(hook).pipe(Effect.option);
      return roster._tag === "None"
        ? HttpServerResponse.jsonUnsafe(
            problem(503, "The IRC headquarters roster is unavailable."),
            {
              status: 503,
              contentType: "application/problem+json",
              headers: noStore,
            },
          )
        : HttpServerResponse.jsonUnsafe(
            {
              server,
              multipleFleets: roster.value.multipleFleets,
              accounts: roster.value.accounts,
            },
            { headers: noStore },
          );
    }),
  );
}

/**
 * `POST /api/v1/irc/authenticate`, for Ergo's auth-script only: on the main listener, outside the
 * OpenAPI document, the MCP tools and the bearer middleware. Only the hook token authorises it.
 * Once the token is accepted the answer is always 200, `{"success":true,"accountName":...}` or
 * `{"success":false}`, so Ergo falls back to its own accounts for anything that is not a good
 * credential of this organisation: a `sirc1.` or `sirc2.` passphrase, or, with no passphrase, the
 * certfp of an agent's key credential with scope `irc`.
 */
export function ircAuthenticateRoute(hook: Hook, secret: Secret, hosts: readonly string[]) {
  return HttpRouter.add("POST", ircAuthenticatePath, (request) =>
    Effect.gen(function* () {
      if (!hookAuthorized(request.headers.authorization, hook)) return hookUnauthorized();
      const decision = yield* request.text.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.kibibytes(256)),
        Effect.flatMap((text) =>
          onBackend({
            postgres: (db) =>
              decideIrcSignInWith(ircSignInStorePostgres(db), hook, secret, hosts, text),
            sqlite: ({ db }) =>
              decideIrcSignInWith(ircSignInStoreSqlite(db), hook, secret, hosts, text),
          }),
        ),
        // A failed read or query, or a defect, is a refusal: the answer stays 200.
        Effect.catchCause(() => Effect.succeed(refused("error"))),
      );
      if (decision.ok) {
        yield* Effect.logDebug("IRC sign-in accepted", { userId: decision.userId });
        return HttpServerResponse.jsonUnsafe(
          { success: true, accountName: decision.accountName },
          { headers: noStore },
        );
      }
      yield* Effect.logDebug("IRC sign-in refused", {
        reason: decision.reason,
        ...("userId" in decision ? { userId: decision.userId } : {}),
      });
      return HttpServerResponse.jsonUnsafe({ success: false }, { headers: noStore });
    }),
  );
}

/** The hook's route when the hook token, organisation, credential secret and servers are set. */
export const ircAuthenticateLayer = (irc: Config["irc"]) =>
  irc.hook && irc.credentialSecret && irc.servers.length > 0
    ? Layer.mergeAll(
        ircAuthenticateRoute(
          irc.hook,
          irc.credentialSecret,
          irc.servers.map((server) => server.host),
        ),
        orgHqAdministratorsRoute(irc.hook),
        orgHqRosterRoute(irc.hook, irc.headquartersServer),
      )
    : Layer.empty;
