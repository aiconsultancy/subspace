import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, type HttpApiBuilder } from "effect/http-api";
import { CurrentMember } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem } from "./problems";
import {
  type ChatRelay,
  liveRoutes,
  Route,
  routeBindings,
  RouteInput,
  saveRoutes,
} from "./project-chat-relay";
import { snapshot, transaction, type Store } from "./stores/chat-operations/store";
import { requireInitiativeAdministrator } from "./stores/initiative-members/policy";
import { currentAccess } from "./stores/project-members/chat";
import { Uuid } from "./validation";

const path = "/project-chat/routes";
const update = Schema.Struct({ previousGeneration: Uuid, route: Schema.NullOr(RouteInput) });
export const chatRoutesGroup = HttpApiGroup.make("chatRoutes")
  .add(
    HttpApiEndpoint.get("listProjectChatRoutes", path, {
      success: Schema.Array(Route),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("createProjectChatRoute", path, {
      payload: RouteInput,
      success: Route,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("updateProjectChatRoute", `${path}/:id`, {
      params: { id: Uuid },
      payload: update,
      success: Schema.NullOr(Route),
      error: endpointErrors,
    }),
  )
  .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

function validateTargets(store: Store, relay: NonNullable<ChatRelay>, route: typeof Route.Type) {
  return Effect.gen(function* () {
    const { organisationId, source } = relay;
    const actors = Object.entries(route.people);
    if (!actors.length || actors.length > 256)
      return yield* Effect.fail(problem(400, "A route requires 1 to 256 people."));
    for (const [actorId, id] of actors) {
      const target = {
        organisationId,
        projectId: route.projectId.toLowerCase(),
        userId: id.toLowerCase(),
      };
      yield* currentAccess(store.questions.roster, { target, source, action: "enquiry" });
      if (route.operations)
        yield* store.links.enrolment({
          ...target,
          ...route.operations,
          tenantId: route.tenantId,
          actorId,
        });
    }
  });
}

const administrator = Effect.fnUntraced(function* (relay: ChatRelay) {
  const member = yield* CurrentMember;
  const { organisationId } = member;
  if (!relay || relay.organisationId !== organisationId)
    return yield* Effect.fail(problem(404, "Project chat is unavailable."));
  if (member.service || member.relayedCrew)
    return yield* Effect.fail(problem(403, "A human administrator is required."));

  return { member, relay };
});

function list(config: ChatRelay) {
  return handleDb(
    Effect.gen(function* () {
      const { member, relay } = yield* administrator(config);
      return yield* snapshot(({ rows, roster }) =>
        Effect.gen(function* () {
          yield* requireInitiativeAdministrator(roster, member);
          return [...(yield* liveRoutes(rows, relay, true)).values()];
        }),
      );
    }),
  );
}

function write<A extends typeof Route.Type | null>(
  config: ChatRelay,
  id: string,
  previousGeneration: string | null,
  updated: A,
) {
  return handleDb(
    Effect.gen(function* () {
      const { member, relay } = yield* administrator(config);
      const { organisationId } = member;
      return yield* transaction(organisationId, (store) =>
        Effect.gen(function* () {
          const roster = store.questions.roster;
          yield* requireInitiativeAdministrator(roster, member);
          const routes = yield* liveRoutes(store.rows, relay, true);
          const prior = routes.get(id);
          if ((prior?.generation ?? null) !== previousGeneration)
            return yield* Effect.fail(problem(409, "Reload the current route generation."));
          const next = [...routes.values()].filter((r) => r.id !== id);
          if (updated) {
            next.push(updated);
            yield* Effect.try({
              try: () => routeBindings(next),
              catch: () => problem(400, "Invalid or duplicate project chat route."),
            });
            yield* validateTargets(store, relay, updated);
          }
          yield* saveRoutes(store.rows, organisationId, next);
          const action = !updated ? "Disabled" : prior ? "Rotated" : "Created";
          yield* roster.audit(member, {
            action: "projectChat.route" + action,
            entityType: "ProjectChatRoute",
            entityId: id,
            projectId: (updated?.projectId ?? prior?.projectId)?.toLowerCase() ?? null,
            summary: action + " a project chat route.",
            changes: { previousGeneration, generation: updated?.generation ?? null },
          });
          return updated;
        }),
      );
    }),
  );
}

export const chatRoutesHandlers =
  (relay: ChatRelay) => (handlers: HttpApiBuilder.Handlers.FromGroup<typeof chatRoutesGroup>) =>
    handlers
      .handle("listProjectChatRoutes", () => list(relay))
      .handle("createProjectChatRoute", ({ payload }) => {
        const id = randomUUID();
        return write(relay, id, null, { ...payload, id, generation: randomUUID() });
      })
      .handle(
        "updateProjectChatRoute",
        ({ params: { id }, payload: { previousGeneration, route } }) =>
          write(
            relay,
            id,
            previousGeneration,
            route ? { ...route, id, generation: randomUUID() } : null,
          ),
      );
