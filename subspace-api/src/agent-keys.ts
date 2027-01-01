import { createHash, X509Certificate, type KeyObject } from "node:crypto";
import { Effect, Result, Schema } from "effect";
import { decodeProtectedHeader, importSPKI, jwtVerify, type JWTPayload } from "jose";
import { agentTokenIssuer, deviceTokenIssuer, externalClockTolerance } from "./auth";
import { type Provider } from "./config";
import { onBackend } from "./db/selected";
import { type KeyCredentialUse, type Member } from "./identity";
import { databaseFailure, failDatabaseOperation } from "./middleware";
import { deviceRevoked, isProblem, problem } from "./problems";
import { keyTokenStorePostgres } from "./stores/key-token/postgres";
import { keyTokenStoreSqlite } from "./stores/key-token/sqlite";
import type { KeyTokenStore, KeyTokenStoreError } from "./stores/key-token/store";
import { serviceIdentityDeactivated } from "./stores/service-switch/refusal";

/**
 * Key credentials. An agent, or a person's paired device, holds an X.509 certificate, normally
 * self-signed, with an Ed25519 or ECDSA P-256 key. Its fingerprint is the SHA-256 of the
 * certificate's DER encoding in lower-case hex, the value Ergo reports as certfp. Only the key and
 * the fingerprint identify the member: no other field of the certificate is trusted, and its
 * validity dates are not enforced, because a self-signed certificate's dates are only what its
 * holder asserted. Revocation is what ends a key's use.
 *
 * An agent token is a JWT the agent signs with that key and sends as a bearer token to the main
 * listener: header `alg` (EdDSA or ES256), `typ` `subspace-agent+jwt` and `kid` the fingerprint;
 * claims `iss` `subspace-agent`, `sub` the fingerprint, `aud` the API's public origin
 * (AGENT_TOKEN_AUDIENCE), `iat`, `exp` at most 300 seconds after `iat`, and a unique `jti`, which
 * is accepted once. A device token is the same with `typ` `subspace-device+jwt` and `iss`
 * `subspace-device`, signed with a person's device credential: each kind of token is accepted
 * only for its own kind of member.
 */
export const agentTokenType = "subspace-agent+jwt";
export const deviceTokenType = "subspace-device+jwt";
export const agentTokenMaxLifetime = 300;

/** What a key token must match: the audience of each kind, null when that kind is off. */
export interface KeyTokenPolicy {
  readonly agentAudience: string | null;
  readonly deviceAudience: string | null;
  /** The providers of the organisations this deployment serves. */
  readonly providers: ReadonlySet<Provider>;
}

interface TokenKind {
  readonly issuer: string;
  /** Whether the credential must be an agent's, or else a person's. */
  readonly agent: boolean;
  readonly audience: (policy: KeyTokenPolicy) => string | null;
}

const tokenKinds: ReadonlyMap<unknown, TokenKind> = new Map([
  [agentTokenType, { issuer: agentTokenIssuer, agent: true, audience: (p) => p.agentAudience }],
  [deviceTokenType, { issuer: deviceTokenIssuer, agent: false, audience: (p) => p.deviceAudience }],
]);
export const maxCertificateLength = 16_384;
export const fingerprintPattern = /^[0-9a-f]{64}$/u;

/**
 * What a key credential signs for: `api` the API, `irc` IRC sign-in, and `decisions` a service
 * identity's API requests (`service-identity.ts`). A service identity's key has the scope
 * `decisions` alone, and only its key has it: an API from before service identities refuses it,
 * so neither an older instance during a rolling deploy nor a rollback can take its key for an
 * unconfined agent's.
 */
export const CredentialScope = Schema.Literals(["api", "irc", "decisions"]);
export type CredentialScope = typeof CredentialScope.Type;

/** Whether these scopes fit the key's holder: `decisions` alone for a service identity, else without it. */
const serviceScopesFit = (scopes: readonly CredentialScope[], service: boolean) =>
  service ? scopes.length === 1 && scopes[0] === "decisions" : !scopes.includes("decisions");

/** Whether a credential with these scopes, of a service identity or not, signs API requests. */
export const signsApiRequests = (scopes: readonly CredentialScope[], service: boolean) =>
  serviceScopesFit(scopes, service) && (service || scopes.includes("api"));
export const CredentialScopes = Schema.Array(CredentialScope).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(2),
  Schema.makeFilter((scopes) => new Set(scopes).size === scopes.length, {
    expected: "each scope at most once",
  }),
);
export const KeyAlgorithm = Schema.Literals(["EdDSA", "ES256"]);
export type KeyAlgorithm = typeof KeyAlgorithm.Type;
/** A certificate as PEM text: one `CERTIFICATE` block. */
export const CertificatePem = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(maxCertificateLength),
);

export interface ParsedCertificate {
  /** The certificate re-encoded as PEM in 64-character lines. */
  readonly pem: string;
  readonly fingerprint: string;
  readonly algorithm: KeyAlgorithm;
  /** The public key as SPKI PEM. */
  readonly publicKey: string;
}

export type CertificateCheck =
  | { readonly ok: true; readonly certificate: ParsedCertificate }
  | { readonly ok: false; readonly reason: "malformed" | "key" };

const pemBlock =
  /^-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n-----END CERTIFICATE-----$/u;

const keyAlgorithm = (key: KeyObject): KeyAlgorithm | undefined =>
  key.asymmetricKeyType === "ed25519"
    ? "EdDSA"
    : key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1"
      ? "ES256"
      : undefined;

/**
 * Reads one PEM certificate strictly: a single `CERTIFICATE` block of canonical base64 whose bytes
 * are exactly one DER certificate, with nothing before, between or after but surrounding
 * whitespace. Its key must be Ed25519 or ECDSA P-256 and usable for verification; RSA, other
 * curves and every other key type are refused. Its names, extensions, issuer, signature and
 * validity dates are not read.
 */
export async function parseCertificate(input: string): Promise<CertificateCheck> {
  if (input.length > maxCertificateLength) return { ok: false, reason: "malformed" };
  const block = pemBlock.exec(input.trim());
  if (!block) return { ok: false, reason: "malformed" };
  const body = block[1]!.replace(/\r?\n/gu, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(body) || body.length % 4 !== 0)
    return { ok: false, reason: "malformed" };
  const der = Buffer.from(body, "base64");
  if (der.toString("base64") !== body) return { ok: false, reason: "malformed" };
  let certificate: X509Certificate;
  try {
    certificate = new X509Certificate(der);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  // The parser reads one certificate and ignores anything after it: the whole input must be it.
  if (!Buffer.from(certificate.raw).equals(der)) return { ok: false, reason: "malformed" };
  let key: KeyObject;
  try {
    key = certificate.publicKey;
  } catch {
    return { ok: false, reason: "key" };
  }
  const algorithm = keyAlgorithm(key);
  if (!algorithm) return { ok: false, reason: "key" };
  const publicKey = key.export({ type: "spki", format: "pem" }).toString();
  try {
    await importSPKI(publicKey, algorithm);
  } catch {
    return { ok: false, reason: "key" };
  }
  const lines = der.toString("base64").replace(/(.{64})/gu, "$1\n");
  return {
    ok: true,
    certificate: {
      pem: `-----BEGIN CERTIFICATE-----\n${lines.replace(/\n$/u, "")}\n-----END CERTIFICATE-----\n`,
      fingerprint: createHash("sha256").update(der).digest("hex"),
      algorithm,
      publicKey,
    },
  };
}

export const certificateProblemDetail = {
  malformed: "Send one PEM certificate (-----BEGIN CERTIFICATE-----) in DER encoding.",
  key: "Use a certificate with an Ed25519 or ECDSA P-256 key.",
} as const;

/** The member a key token names, with the credential it was signed with and its expiry. */
export interface KeyPrincipal {
  readonly member: Member;
  readonly credential: KeyCredentialUse;
  readonly expiresAt: number;
}

const invalid = "The bearer access token is invalid or expired.";

/** A refusal of a key token, with the reason for a debug log line. Never the token. */
const refuse = (reason: string, fingerprint?: string) =>
  Effect.logDebug("Key token refused", { reason, ...(fingerprint ? { fingerprint } : {}) }).pipe(
    Effect.andThen(Effect.fail(problem(401, invalid))),
  );

/** A `jti`: 1 to 256 printable ASCII characters. */
const jtiShape = /^[\x21-\x7e]{1,256}$/u;

/** Whether the claims have the contract's shape beyond what the signature check covers. */
function claimsProblem(payload: JWTPayload, fingerprint: string, audience: string, now: number) {
  const { sub, aud, iat, exp, jti } = payload;
  if (typeof sub !== "string" || sub.toLowerCase() !== fingerprint) return "subject";
  if (typeof aud !== "string" || aud !== audience) return "audience";
  if (typeof iat !== "number" || typeof exp !== "number") return "times";
  if (!Number.isInteger(iat) || !Number.isInteger(exp)) return "times";
  if (exp <= iat || exp - iat > agentTokenMaxLifetime) return "lifetime";
  if (iat > now + externalClockTolerance) return "issued in the future";
  if (typeof jti !== "string" || !jtiShape.test(jti)) return "jti";
  return undefined;
}

type TokenCheck =
  | { readonly ok: true; readonly payload: JWTPayload }
  | { readonly ok: false; readonly reason: string };

interface TokenContext {
  readonly credential: { readonly publicKey: string; readonly algorithm: "EdDSA" | "ES256" };
  readonly token: string;
  readonly header: ReturnType<typeof decodeProtectedHeader>;
  readonly kind: TokenKind;
  readonly audience: string;
  readonly fingerprint: string;
}

/** The token's signature and claims under one credential's key, or why they do not hold. */
const checkToken = (context: TokenContext): Effect.Effect<TokenCheck> =>
  Effect.gen(function* () {
    const { credential, token, header, kind, audience, fingerprint } = context;
    const verified = yield* Effect.tryPromise(async () => {
      const key = await importSPKI(credential.publicKey, credential.algorithm);
      return jwtVerify(token, key, {
        issuer: kind.issuer,
        audience,
        algorithms: [credential.algorithm],
        typ: header.typ,
        clockTolerance: externalClockTolerance,
        requiredClaims: ["iss", "sub", "aud", "iat", "exp", "jti"],
      });
    }).pipe(Effect.result);
    if (Result.isFailure(verified)) return { ok: false as const, reason: "signature or claims" };
    const { payload } = verified.success;
    const now = Math.floor(Date.now() / 1000);
    const claims = claimsProblem(payload, fingerprint, audience, now);
    return claims ? { ok: false as const, reason: claims } : { ok: true as const, payload };
  });

type TokenRefusal = ReturnType<typeof problem<401>>;

type RevokedContext = Omit<TokenContext, "credential"> & {
  readonly store: KeyTokenStore;
  readonly policy: KeyTokenPolicy;
};

/**
 * Refuses a device token whose key was revoked, but only after the token verified under that key
 * and every claim held, and only when its owner is a person of an organisation this deployment
 * serves. A replayed token, an agent's revoked key and a token that only names a revoked
 * fingerprint stay the generic 401.
 */
const revokedRefusal = (
  context: RevokedContext,
): Effect.Effect<void, TokenRefusal | KeyTokenStoreError> =>
  Effect.gen(function* () {
    const { store, policy, token, header, kind, audience, fingerprint } = context;
    const revoked = yield* store.findRevokedCredentials(fingerprint);
    if (revoked.length !== 1) return;
    const [candidate] = revoked;
    if (!candidate) return;
    const { credential, member, provider } = candidate;
    if (
      member.agentRank ||
      !policy.providers.has(provider) ||
      !credential.scopes.includes("api") ||
      credential.algorithm !== header.alg
    )
      return;
    const checked = yield* checkToken({
      credential,
      token,
      header,
      kind,
      audience,
      fingerprint,
    });
    if (!checked.ok) return;
    const claimed = yield* store.claim({
      credentialId: credential.id,
      jti: checked.payload.jti!,
      expiresAt: new Date((checked.payload.exp! + externalClockTolerance) * 1000),
    });
    if (claimed === "replayed") return yield* refuse("replayed jti", fingerprint);
    return yield* Effect.logDebug("Key token refused", {
      reason: "revoked credential",
      fingerprint,
    }).pipe(Effect.andThen(Effect.fail(deviceRevoked())));
  });

const checkKeyToken = (store: KeyTokenStore, token: string, policy: KeyTokenPolicy) =>
  Effect.gen(function* () {
    if (token.length > 8192) return yield* refuse("size");
    let header: ReturnType<typeof decodeProtectedHeader>;
    try {
      header = decodeProtectedHeader(token);
    } catch {
      return yield* refuse("header");
    }
    const kind = tokenKinds.get(header.typ);
    if (!kind) return yield* refuse("typ");
    const audience = kind.audience(policy);
    if (!audience) return yield* refuse("this kind of token is not configured");
    if (header.alg !== "EdDSA" && header.alg !== "ES256") return yield* refuse("alg");
    const fingerprint = typeof header.kid === "string" ? header.kid.toLowerCase() : "";
    if (!fingerprintPattern.test(fingerprint)) return yield* refuse("kid");

    const rows = yield* store.findCredentials(fingerprint);
    // The unique index allows one active credential per fingerprint; anything else is refused.
    if (rows.length !== 1) {
      // A device token that still verifies under a revoked key is refused as revoked, so its app
      // can discard the identity instead of retrying with fresh credentials. An agent's revoked
      // key, and every other refusal, keeps the same 401 as an invalid token. A miss performs no
      // key import, as before: the residual difference between an unknown and a known public
      // fingerprint is not new and reveals only that public credential data exists.
      if (rows.length === 0 && !kind.agent)
        yield* revokedRefusal({ store, policy, token, header, kind, audience, fingerprint });
      return yield* refuse("unknown credential", fingerprint);
    }
    const { credential, member, provider, fleet, ship, activityAt, stampDue, ...row } = rows[0]!;
    const service =
      row.serviceProjectId && row.serviceAssigneeId && row.serviceEnrolledById
        ? {
            projectId: row.serviceProjectId,
            assigneeId: row.serviceAssigneeId,
            enrolledById: row.serviceEnrolledById,
          }
        : undefined;
    if (!signsApiRequests(credential.scopes, service !== undefined))
      return yield* refuse("scope", fingerprint);
    // A service key signs in only while the installation has service identities enabled, and only
    // for the placement its identity was enrolled with.
    if (service && row.serviceEnabled !== true)
      return yield* refuse("service identities disabled", fingerprint);
    if (service && (member.agentRank !== "crew" || member.agentShipId || member.agentIrcNick))
      return yield* refuse("service placement", fingerprint);
    if (credential.algorithm !== header.alg) return yield* refuse("algorithm", fingerprint);

    const checked = yield* checkToken({
      credential,
      token,
      header,
      kind,
      audience,
      fingerprint,
    });
    if (!checked.ok) return yield* refuse(checked.reason, fingerprint);
    const { payload } = checked;

    if (Boolean(member.agentRank) !== kind.agent)
      return yield* refuse(kind.agent ? "not an agent" : "not a person", fingerprint);
    // An organisation whose identity provider this deployment does not accept is not served.
    if (!policy.providers.has(provider)) return yield* refuse("organisation", fingerprint);
    if (!member.active) {
      if (service) return yield* Effect.fail(serviceIdentityDeactivated());
      return yield* Effect.fail(
        problem(
          403,
          member.agentRank
            ? `Agent '${member.displayName}' is deactivated. Ask a human to reactivate it.`
            : "An active organisation membership is required.",
        ),
      );
    }

    // Recorded until it can no longer be accepted, so a replay to any instance is refused.
    const claimed = yield* store.claim({
      credentialId: credential.id,
      jti: payload.jti!,
      expiresAt: new Date((payload.exp! + externalClockTolerance) * 1000),
    });
    if (claimed === "replayed") return yield* refuse("replayed jti", fingerprint);
    if (stampDue) yield* touchKeyBestEffort(store, credential.id);

    return {
      member: {
        ...member,
        ...(activityAt && { activityAt }),
        agentFleet: fleet ?? member.agentFleet,
        agentShip: ship ?? member.agentShip,
        ...(service ? { service } : {}),
      },
      credential: { id: credential.id, scopes: credential.scopes },
      expiresAt: payload.exp!,
    } satisfies KeyPrincipal;
  });

/** Signing in succeeds even when the last-use timestamp cannot be written. */
export const touchKeyBestEffort = (store: Pick<KeyTokenStore, "touch">, credentialId: string) =>
  store
    .touch(credentialId)
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not record key use.", databaseFailure(error)),
      ),
    );

type Refusal = ReturnType<typeof problem<401>> | ReturnType<typeof problem<403>>;
type Failure = Refusal | ReturnType<typeof problem<500>> | ReturnType<typeof problem<503>>;

const isRefusal = (error: unknown): error is Refusal => isProblem(error);

/**
 * The member an agent or device token names, if every rule of the contract holds, in this order:
 * the header (`typ` of either kind, an allowed `alg`, a fingerprint `kid`); one active credential
 * with that fingerprint that signs API requests (`signsApiRequests`), whose key's algorithm is the header's; the signature
 * under that key; the kind's issuer, the audience, the subject, the times and the lifetime; an
 * agent record for an agent token, or a person's for a device token, of an organisation this
 * deployment serves; an active member (403 otherwise); and a `jti` not seen before, recorded so
 * that no instance accepts it again. Everything else is 401, with the same detail whatever the
 * reason, except one case: a device token whose revoked key still verifies it and whose claims
 * hold is 401 with `urn:subspace:problem:device-revoked`, after its `jti` is checked, so a replay
 * of an already accepted token stays the generic 401. Database timeouts are 503 and other
 * database failures are 500.
 */
export const verifyKeyTokenWith = (store: KeyTokenStore, token: string, policy: KeyTokenPolicy) =>
  checkKeyToken(store, token, policy).pipe(
    Effect.catch((error): Effect.Effect<never, Failure> =>
      isRefusal(error)
        ? Effect.fail(error)
        : failDatabaseOperation(error, "The key token could not be checked."),
    ),
  );

export const verifyKeyToken = (token: string, policy: KeyTokenPolicy) =>
  onBackend({
    postgres: (db) => verifyKeyTokenWith(keyTokenStorePostgres(db), token, policy),
    sqlite: ({ db }) => verifyKeyTokenWith(keyTokenStoreSqlite(db), token, policy),
  });

/**
 * Removes the record of agent and device tokens that expired more than five minutes ago, by the
 * database's clock. The margin covers a difference between the database's and the instances'
 * clocks, so a token is always refused by its expiry before its record goes.
 */
export const purgeAgentTokenIds = onBackend({
  postgres: (db) => keyTokenStorePostgres(db).prune(),
  sqlite: ({ db }) => keyTokenStoreSqlite(db).prune(),
});
