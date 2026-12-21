import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { CertificatePem } from "./agent-keys";
import { AgentName } from "./agents";
import { CurrentMember, isAdministrator } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem } from "./problems";
import { serviceIdentitiesDisabled } from "./stores/service-switch/refusal";
import { Line, Uuid } from "./validation";

/**
 * Service identities. A service identity represents an installation service, such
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
 *   its placement, and unmarked reactivation (the `service_agents` triggers);
 * - this release never enrols, reactivates or adds a key for a service identity. No service key
 *   signs in while the switch is off or missing. Nothing in this release turns it on: that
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

/** An administrator's service identity enrolment, on the main listener only. */
export const serviceIdentityGroup = HttpApiGroup.make("serviceIdentities")
  .add(
    HttpApiEndpoint.post("enrolServiceIdentity", "/service-identities", {
      payload: ServiceEnrolmentPayload,
      success: ServiceEnrolled.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }).annotate(
      OpenApi.Description,
      "Service identity enrolment is unavailable in this release. Returns 409 for an organisation administrator and 403 for anyone else.",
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
  handlers.handle("enrolServiceIdentity", () =>
    handleDb(
      Effect.flatMap(CurrentMember, (member) =>
        Effect.fail(
          isAdministrator(member)
            ? serviceIdentitiesDisabled()
            : problem(403, "Service identities are enrolled by an organisation administrator."),
        ),
      ),
    ),
  );
