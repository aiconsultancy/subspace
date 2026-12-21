import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { CertificatePem } from "./agent-keys";
import { AgentName } from "./agents";
import { onBackend } from "./db/selected";
import { CurrentMember } from "./identity";
import type { Caller } from "./people";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { enrolServiceAgentWith, type ServiceEnrolment } from "./stores/service-agents/policy";
import { serviceAgentStorePostgres } from "./stores/service-agents/postgres";
import { serviceAgentStoreSqlite } from "./stores/service-agents/sqlite";
import { Line, Uuid } from "./validation";

/**
 * Service identities. An organisation administrator enrols one for an installation service, such
 * as the Chief Engineer, that asks people to decide questions: an agent of the rank `crew` in the
 * installation's fleet, with no ship and no IRC nick, whose key has the scope `decisions` alone
 * (`signsApiRequests`) and signs short-lived agent tokens as enrolled officers' keys do. Its
 * `service_agents` row (`Member.service`) confines it:
 * - the bearer middleware refuses it every endpoint not annotated with `ServiceAccess`;
 * - the decision reads see its project's decisions only, and no linked issues (`decisionQueries`);
 * - it may only propose decisions of its own (`creationRules`);
 * - a compatible agent listener never resolves it, and agent edits cannot change its rank, fleet,
 *   ship or IRC nick (its key's sign-in also refuses any other placement);
 * - the database refuses, whatever code writes, any key for it but a `decisions` one, any change of
 *   its placement, and its reactivation unless this code marks it (the `service_agents` triggers);
 * - none is enrolled, reactivated or given a key, and no service key signs in, while the
 *   installation's switch is off. It is migrated off, and nothing in this release turns it on: that
 *   needs proof that no older or unverified API listener can serve this database or its copies
 *   (the API README's "Enabling service identities, and rolling back").
 */

const ServiceEnrolmentPayload = Schema.Struct({
  name: AgentName,
  model: Line(100),
  fleet: Line(200),
  projectId: Uuid,
  assigneeId: Schema.optional(Schema.NullOr(Uuid)),
  certificate: CertificatePem,
  label: Schema.optional(Schema.NullOr(Line(100))),
}).annotate({ identifier: "ServiceIdentityEnrolment" });

const ServiceEnrolled = Schema.Struct({
  agentId: Uuid,
  credentialId: Uuid,
  fingerprint: Schema.String,
  projectId: Uuid,
  assigneeId: Uuid,
}).annotate({ identifier: "ServiceIdentityEnrolled" });

const enrolServiceAgent = (member: Caller, payload: ServiceEnrolment) =>
  onBackend({
    postgres: (db) => enrolServiceAgentWith(serviceAgentStorePostgres(db), member, payload),
    sqlite: (activity) => enrolServiceAgentWith(serviceAgentStoreSqlite(activity), member, payload),
  });

/** An administrator's service identity enrolment, on the main listener only. */
export const serviceIdentityGroup = HttpApiGroup.make("serviceIdentities")
  .add(
    HttpApiEndpoint.post("enrolServiceIdentity", "/service-identities", {
      payload: ServiceEnrolmentPayload,
      success: ServiceEnrolled.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "An organisation administrator enrols a service identity, such as the Chief Engineer, with its certificate: an agent of the rank crew in the fleet named by slug or ID, with no ship or IRC nick, whose key credential has the scope decisions alone. It may only propose, read and search the decisions of the project projectId and comment on them; every other route refuses it. Revoke its credential or deactivate it with the agent routes. 403 for anyone but a person who administers the organisation; 400 for an assignee who cannot answer in the project; 404 for an unknown fleet or project; 409 while service identities are disabled for the installation, for an archived project, a name another account holds, or a certificate registered elsewhere or revoked.",
    ),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const serviceIdentityHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<
    typeof serviceIdentityGroup
  >,
) =>
  handlers.handle("enrolServiceIdentity", ({ payload }) =>
    handleDb(Effect.flatMap(CurrentMember, (member) => enrolServiceAgent(member, payload))),
  );
