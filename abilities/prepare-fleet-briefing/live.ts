import { Effect, Schema } from "effect";
import { accountFor, apiPath } from "../_subspace/client.ts";
import { sections } from "../_subspace/sections.ts";
import { pageOf } from "../_subspace/schemas.ts";
import { Fleet, PrepareFleetBriefing, Work, Channel, Action } from "./contract.ts";

const Directory = Schema.Struct({
  ...Fleet.fields,
  agents: Schema.Array(Schema.Struct({ userId: Schema.NonEmptyString, available: Schema.Boolean })),
});
const Statuses = Schema.Struct({
  items: Schema.Array(Schema.Struct({ ...Channel.fields, actions: Schema.Array(Action) })),
});
const Page = pageOf(Work);

export const PrepareFleetBriefingLive = PrepareFleetBriefing.live(
  Effect.succeed(
    Effect.fn(function* ({ fleet: reference, currentOnly }, { secrets }) {
      const { get } = accountFor(secrets.SUBSPACE_TOKEN);
      const path = "/fleets/" + encodeURIComponent(reference);
      const { agents, ...fleet } = yield* get(path, Directory);
      // The directory alone does not establish fleet access.
      const statuses = "/fleets/" + encodeURIComponent(fleet.id) + "/channel-statuses";
      const { items } = yield* get(statuses, Statuses);
      const channels = items.map(({ actions: _actions, ...channel }) => channel);
      // The server checks whether the caller can answer each decision.
      const actions = items
        .flatMap((channel) => channel.actions)
        .filter((action) => action.kind === "decision");
      const decisions = new Map(actions.map((action) => [action.id, action]));
      const observedAt = new Date();
      const deliveriesSince = new Date(observedAt.getTime() - 86400000).toISOString();
      const assignee = [
        ...new Set(agents.filter((agent) => agent.available).map((agent) => agent.userId)),
      ];
      const { page } = sections(get);
      const query = { assignee, type: "issue", order: "activity" };
      // Omitting assignees would search every visible issue.
      const pages = assignee.length
        ? yield* Effect.all(
            [
              page("/issues", Page, {
                ...query,
                stateType: ["started", "unstarted", "triage", "backlog"],
              }),
              ...(currentOnly
                ? []
                : [
                    page("/issues", Page, {
                      ...query,
                      stateType: ["completed"],
                      completedSince: deliveriesSince,
                    }),
                  ]),
            ],
            { concurrency: 2 },
          )
        : [];
      const open = pages[0]?.value?.items ?? [];
      return {
        fleet,
        assignees: assignee,
        observedAt: observedAt.toISOString(),
        deliveriesSince,
        channels,
        activeWork: open.filter((issue) => issue.state.type === "started"),
        blockers: open.filter((issue) => issue.blocked),
        pendingDecisions: [...decisions.values()],
        deliveries: pages[1]?.value?.items ?? [],
        sources: [apiPath(path), apiPath(statuses), ...pages.flatMap((row) => row.sources)],
        gaps: pages.flatMap((row) => row.gaps),
      };
    }),
  ),
);
