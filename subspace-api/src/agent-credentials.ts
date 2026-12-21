import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { CertificatePem, CredentialScope, CredentialScopes, KeyAlgorithm } from "./agent-keys";
import { type Database } from "./db";
import { onBackend } from "./db/selected";
import { CurrentMember, type Member } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import {
  credentialEditsPostgres,
  credentialReadsPostgres,
  credentialStorePostgres,
} from "./stores/credential-management/postgres";
import {
  addCredentialWith,
  type CertificateRegistration,
  listCredentialsWith,
  registerCertificate,
  revokeCredentialWith,
} from "./stores/credential-management/policy";
import type { CredentialStore } from "./stores/credential-management/contract";
import { credentialStoreSqlite } from "./stores/credential-management/sqlite";
import { Line, NullableString, Timestamp, Uuid } from "./validation";

export { readCertificate } from "./stores/credential-management/policy";

type Db = (typeof Database)["Service"];

export const AgentCredential = Schema.Struct({
  id: Uuid,
  agentId: Uuid,
  fingerprint: Schema.String,
  algorithm: KeyAlgorithm,
  scopes: Schema.Array(CredentialScope),
  label: NullableString,
  certificate: Schema.String,
  createdAt: Timestamp,
  createdByUserId: Schema.NullOr(Uuid),
  enrolmentTokenId: Schema.NullOr(Uuid),
  lastUsedAt: Schema.NullOr(Timestamp),
  revokedAt: Schema.NullOr(Timestamp),
  revokedByUserId: Schema.NullOr(Uuid),
}).annotate({ identifier: "AgentCredential" });

const NewCredential = Schema.Struct({
  certificate: CertificatePem,
  scopes: CredentialScopes,
  label: Schema.optional(Schema.NullOr(Line(120))),
}).annotate({ identifier: "NewAgentCredential" });

/** The active credential with a fingerprint, in any organisation, if there is one. */
export const activeCredential = (db: Db, fingerprint: string) =>
  credentialReadsPostgres(db).activeCredential(fingerprint);

/**
 * Registers a certificate as a credential of an agent, or of a person's device, in the caller's
 * PostgreSQL transaction. See `registerCertificate` for the refusals.
 */
export const insertCredential = (db: Db, values: CertificateRegistration) =>
  registerCertificate(credentialEditsPostgres(db), values);

const params = { agentId: Uuid };

const withStore = <A, E, R>(run: (store: CredentialStore) => Effect.Effect<A, E, R>) =>
  onBackend({
    postgres: (db) => run(credentialStorePostgres(db)),
    sqlite: ({ db }) => run(credentialStoreSqlite(db)),
  });

const listCredentials = (member: Member, agentId: string) =>
  withStore((store) => listCredentialsWith(store, member, agentId));

const addCredential = (member: Member, agentId: string, payload: typeof NewCredential.Type) =>
  withStore((store) => addCredentialWith(store, member, agentId, payload));

const revokeCredential = (member: Member, agentId: string, credentialId: string) =>
  withStore((store) => revokeCredentialWith(store, member, agentId, credentialId));

/**
 * The administrator's management of agents' key credentials, on the main listener only: the
 * agent listener does not serve this group.
 */
export const agentCredentialGroup = HttpApiGroup.make("agentCredentials")
  .add(
    HttpApiEndpoint.get("listAgentCredentials", "/agents/:agentId/credentials", {
      params,
      success: Schema.Struct({ items: Schema.Array(AgentCredential) }),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "An organisation administrator lists an agent's key credentials, revoked ones included, newest first.",
    ),
    HttpApiEndpoint.post("addAgentCredential", "/agents/:agentId/credentials", {
      params,
      payload: NewCredential,
      success: AgentCredential.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "An organisation administrator registers a certificate with an Ed25519 or ECDSA P-256 key as one of the agent's key credentials, with scopes api, irc or both; a service identity's keys have the scope decisions alone, and no other key may. 409 when the certificate is already registered, was revoked in this organisation, or its scopes do not fit the agent.",
    ),
    HttpApiEndpoint.delete("revokeAgentCredential", "/agents/:agentId/credentials/:credentialId", {
      params: { ...params, credentialId: Uuid },
      success: AgentCredential,
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "An organisation administrator revokes one of the agent's key credentials. Its tokens and IRC sign-ins are refused from then on; the record is kept.",
    ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const agentCredentialHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<
    typeof agentCredentialGroup
  >,
) =>
  handlers
    .handle("listAgentCredentials", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => listCredentials(member, params.agentId))),
    )
    .handle("addAgentCredential", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => addCredential(member, params.agentId, payload)),
      ),
    )
    .handle("revokeAgentCredential", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          revokeCredential(member, params.agentId, params.credentialId),
        ),
      ),
    );
