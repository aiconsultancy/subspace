import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";
import { CertificatePem } from "./agent-keys";
import { AgentName } from "./agents";
import { onBackend } from "./db/selected";
import { CurrentMember, type Member } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem } from "./problems";
import { enrolServiceAgentWith, type ServiceEnrolment } from "./stores/service-agents/policy";
import { serviceAgentStorePostgres } from "./stores/service-agents/postgres";
import { serviceAgentStoreSqlite } from "./stores/service-agents/sqlite";
import { Line, Uuid } from "./validation";

/**
 * Service identities. An organisation administrator enrols one for an installation service, such
 * as the Chief Engineer, that asks people to decide questions: an agent of the rank `crew` in the
 * installation's fleet, with no ship, no IRC nick and one key credential of scope `api`, which
 * signs short-lived agent tokens as enrolled officers do. A `service_agents` row confines it to the
 * decisions of one project: the bearer middleware refuses every route but `serviceRoutes`, and
 * those routes refuse any project but its own (`requireServiceProject`). The agent listener never
 * resolves one, and it can hold no IRC credential.
 */

const decisionId = "(?!counts$)[^/]+";
const serviceRoutes: readonly (readonly [string, RegExp])[] = [
  ["GET", /^\/decisions$/u],
  ["POST", /^\/decisions$/u],
  ["GET", new RegExp(`^/decisions/${decisionId}$`, "u")],
  ["GET", new RegExp(`^/decisions/${decisionId}/comments$`, "u")],
  ["POST", new RegExp(`^/decisions/${decisionId}/comments$`, "u")],
  ["GET", new RegExp(`^/decisions/${decisionId}/comments/[^/]+$`, "u")],
  ["GET", new RegExp(`^/decisions/${decisionId}/comments/[^/]+/replies$`, "u")],
];

export const serviceRouteRefusal =
  "A service identity may only create, read and search its project's decisions and comment on them.";

/**
 * Whether a service identity may call this route: searching, reading and creating decisions, and
 * reading and adding their comments, under `/api/v1`. Every other route is refused, whatever its
 * own rules would allow an agent.
 */
export function serviceRouteAllowed(method: string, url: string) {
  const path = new URL(url, "http://localhost").pathname;
  if (!path.startsWith(`${versionedApi}/`)) return false;
  const route = path.slice(versionedApi.length);
  return serviceRoutes.some(
    ([verb, pattern]) => verb === method.toUpperCase() && pattern.test(route),
  );
}

const outsideProject = () =>
  problem(403, "A service identity may only use the decisions of its own project.");

/** Refuses a service identity a project other than its own; any other member passes. */
export const requireServiceProject = (member: Member, projectId: string) =>
  member.serviceProjectId && member.serviceProjectId.toLowerCase() !== projectId.toLowerCase()
    ? Effect.fail(outsideProject())
    : Effect.void;

/**
 * A decision search as a service identity may make it: confined to its project. A search naming
 * another project is refused; one naming none searches its project.
 */
export const serviceDecisionQuery = <Q extends { readonly project?: string | undefined }>(
  member: Member,
  query: Q,
) => {
  const own = member.serviceProjectId;
  if (!own) return Effect.succeed(query);
  if (query.project !== undefined && query.project.toLowerCase() !== own.toLowerCase())
    return Effect.fail(outsideProject());
  return Effect.succeed({ ...query, project: own });
};

/** Hides a decision of another project from a service identity, as if it did not exist. */
export const serviceDecisionVisible = <D extends { readonly projectId: string }>(
  member: Member,
  decision: D,
) =>
  member.serviceProjectId &&
  member.serviceProjectId.toLowerCase() !== decision.projectId.toLowerCase()
    ? Effect.fail(problem(404, "Decision not found."))
    : Effect.succeed(decision);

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

const enrolServiceAgent = (member: Member, payload: ServiceEnrolment) =>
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
      "An organisation administrator enrols a service identity, such as the Chief Engineer, with its certificate: an agent of the rank crew in the fleet named by slug or ID, with no ship or IRC nick, whose one key credential has the scope api. It may only create, read and search the decisions of the project projectId and comment on them; every other route refuses it. Revoke its credential or deactivate it with the agent routes. 403 for anyone but a person who administers the organisation; 404 for an unknown fleet or project; 409 for an archived project, a name or IRC nick another account holds, or a certificate registered elsewhere or revoked.",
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
