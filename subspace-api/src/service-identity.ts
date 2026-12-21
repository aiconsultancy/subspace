import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { onBackend } from "./db/selected";
import { CurrentMember, isAdministrator } from "./identity";
import { Version } from "./initiative-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import type { Caller } from "./people";
import { Conflict, endpointErrors, Forbidden, problem } from "./problems";
import { reassignServiceAgentWith, type ServiceReassignment } from "./stores/service-agents/policy";
import { serviceAgentStorePostgres } from "./stores/service-agents/postgres";
import { serviceAgentStoreSqlite } from "./stores/service-agents/sqlite";
import { serviceIdentitiesDisabled } from "./stores/service-switch/refusal";
import { Uuid } from "./validation";

/**
 * Service identities. A service identity represents an installation service, such
 * as the Chief Engineer, that asks people to decide questions: an agent of the rank `crew` in the
 * installation's fleet, with no ship and no IRC nick, whose key has the scope `decisions` alone
 * (`signsApiRequests`) and signs short-lived agent tokens as enrolled officers' keys do. Its
 * `service_agents` row (`Member.service`) confines it:
 * - the bearer middleware refuses it every endpoint not annotated with `ServiceAccess`;
 * - the decision reads see its project's decisions only, never an approval decision, and no linked
 *   issues (`decisionQueries`);
 * - it may only propose decisions of its own (`creationRules`);
 * - a compatible agent listener never resolves it, and agent edits cannot change its rank, fleet,
 *   ship or IRC nick (its key's sign-in also refuses any other placement);
 * - the database refuses, whatever code writes, any key for it but a `decisions` one, any change of
 *   its placement, and reactivation (the `service_agents` triggers);
 * - this release never enrols, reactivates or adds a key for a service identity. No service key
 *   signs in while the switch is off or missing. Nothing in this release turns it on: that
 *   needs proof that no older or unverified API listener can serve this database or its copies
 *   (the API README's "Enabling service identities, and rolling back").
 */

const ServiceReassignmentPayload = Schema.Struct({
  assigneeId: Uuid,
  // Omitted for an unversioned change; never null, which the route would refuse.
  version: Schema.optionalKey(Version),
}).annotate({ identifier: "ServiceIdentityAssignee" });

const ServiceAssigned = Schema.Struct({
  agentId: Uuid,
  projectId: Uuid,
  assigneeId: Uuid,
  version: Version,
}).annotate({ identifier: "ServiceIdentityAssigned" });

const reassignServiceAgent = (member: Caller, agentId: string, payload: ServiceReassignment) =>
  onBackend({
    postgres: (db) =>
      reassignServiceAgentWith(serviceAgentStorePostgres(db), member, agentId, payload),
    sqlite: (activity) =>
      reassignServiceAgentWith(serviceAgentStoreSqlite(activity), member, agentId, payload),
  });

/** Refusal-only enrolment and an administrator's assignee change, on the main listener only. */
export const serviceIdentityGroup = HttpApiGroup.make("serviceIdentities")
  .add(
    HttpApiEndpoint.post("enrolServiceIdentity", "/service-identities", {
      error: [Conflict, Forbidden],
    })
      .annotate(
        OpenApi.Description,
        "Service identity enrolment is unavailable in this release. Returns 409 for an organisation administrator and 403 for anyone else.",
      )
      .annotate(OpenApi.Transform, (operation) => {
        // Effect defaults omitted success to 204, but this operation cannot succeed.
        const responses = { ...operation.responses };
        delete responses[204];
        return { ...operation, responses };
      }),
    HttpApiEndpoint.put("reassignServiceIdentity", "/service-identities/:agentId/assignee", {
      params: { agentId: Uuid },
      payload: ServiceReassignmentPayload,
      success: ServiceAssigned,
      error: endpointErrors,
    })
      .annotate(
        OpenApi.Description,
        "An organisation administrator replaces the person a service identity's proposals are assigned to. Its project never changes. 403 for anyone but a person who administers the organisation; 400 for an assignee who cannot answer in its project; 404 for an agent that is not a service identity; 409 when version is not the agent's current version.",
      )
      .middleware(ValidationErrors),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(BearerAuth);

export const serviceIdentityHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<
    typeof serviceIdentityGroup
  >,
) =>
  handlers
    .handle("enrolServiceIdentity", () =>
      Effect.flatMap(CurrentMember, (member) =>
        Effect.fail(
          isAdministrator(member)
            ? serviceIdentitiesDisabled()
            : problem(403, "Service identities are enrolled by an organisation administrator."),
        ),
      ),
    )
    .handle("reassignServiceIdentity", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          reassignServiceAgent(member, params.agentId, payload),
        ),
      ),
    );
