import { Effect } from "effect";
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api";
import { CurrentMember, isAdministrator } from "./identity";
import { BearerAuth, versionedApi } from "./middleware";
import { Conflict, Forbidden, problem } from "./problems";
import { serviceIdentitiesDisabled } from "./stores/service-switch/refusal";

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
 *   its placement, and reactivation (the `service_agents` triggers);
 * - this release never enrols, reactivates or adds a key for a service identity. No service key
 *   signs in while the switch is off or missing. Nothing in this release turns it on: that
 *   needs proof that no older or unverified API listener can serve this database or its copies
 *   (the API README's "Enabling service identities, and rolling back").
 */

/** Refusal-only in this release, on the main listener only. */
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
  )
  .prefix(versionedApi)
  .middleware(BearerAuth);

export const serviceIdentityHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<
    typeof serviceIdentityGroup
  >,
) =>
  handlers.handle("enrolServiceIdentity", () =>
    Effect.flatMap(CurrentMember, (member) =>
      Effect.fail(
        isAdministrator(member)
          ? serviceIdentitiesDisabled()
          : problem(403, "Service identities are enrolled by an organisation administrator."),
      ),
    ),
  );
