import { Effect, Schema } from "effect";
import { accountFor, apiPath } from "../_subspace/client.ts";
import { pageOf } from "../_subspace/schemas.ts";
import { Fleet, PrepareFleetBriefing, Work, Channel, Action, type Gap } from "./contract.ts";

const Directory = Schema.Struct({
  ...Fleet.fields,
  agents: Schema.Array(Schema.Struct({ userId: Schema.NonEmptyString })),
});
const Statuses = Schema.Struct({
  items: Schema.Array(Schema.Struct({ ...Channel.fields, actions: Schema.Array(Action) })),
});
const Page = pageOf(Work);

export const PrepareFleetBriefingLive = PrepareFleetBriefing.live(
  Effect.succeed(
    Effect.fn(function* ({ fleet: reference }, { secrets }) {
      const { get } = accountFor(secrets.SUBSPACE_TOKEN);
      const path = "/fleets/" + encodeURIComponent(reference);
      const { agents, ...fleet } = yield* get(path, Directory);
      // The directory alone does not establish fleet access.
      const statuses = "/fleets/" + encodeURIComponent(fleet.id) + "/channel-statuses";
      const { items } = yield* get(statuses, Statuses);
      const sources = [apiPath(path), apiPath(statuses)];
      const gaps: (typeof Gap.Type)[] = [];
      const decisions = new Map<string, typeof Action.Type>();
      const channels = items.map(({ actions, ...channel }) => {
        for (const action of actions)
          if (action.kind === "decision") decisions.set(action.id, action);
        return channel;
      });
      const observedAt = new Date();
      const deliveriesSince = new Date(observedAt.getTime() - 86400000).toISOString();
      const assignee = [...new Set(agents.map((agent) => agent.userId))];
      const read = Effect.fn(function* (stateType: string[], completedSince?: string) {
        // An empty assignee list would remove the filter entirely.
        if (!assignee.length) return [];
        const query = { assignee, type: "issue", order: "activity", stateType, completedSince };
        const path = apiPath("/issues", query);
        const result = yield* Effect.result(get("/issues", Page, query));
        if (result._tag === "Failure") {
          const error = result.failure;
          gaps.push({
            path,
            reason: error._tag,
            ...("status" in error ? { status: error.status } : {}),
          });
          return [];
        }
        sources.push(path);
        const { items, nextCursor } = result.success;
        if (nextCursor)
          gaps.push({ path: apiPath("/issues", { ...query, cursor: nextCursor }), reason: "more" });
        return items;
      });
      const open = yield* read(["started", "unstarted", "triage", "backlog"]);
      const deliveries = yield* read(["completed"], deliveriesSince);
      return {
        fleet,
        observedAt: observedAt.toISOString(),
        deliveriesSince,
        channels,
        activeWork: open.filter((issue) => issue.state.type === "started"),
        blockers: open.filter((issue) => issue.blocked),
        pendingDecisions: [...decisions.values()],
        deliveries,
        sources,
        gaps,
      };
    }),
  ),
);
