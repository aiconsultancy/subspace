import { Effect, Schema } from "effect";
import { accountFor, apiPath } from "../_subspace/client.ts";
import { sections } from "../_subspace/sections.ts";
import { type Gap, SubspaceDecision } from "../_subspace/schemas.ts";
import { CheckProjectHealth, Instant } from "../check-project-health/contract.ts";
import { bounded } from "../check-project-health/pages.ts";
import { PrepareFleetBriefing } from "../prepare-fleet-briefing/contract.ts";
import { InvalidStandup, PrepareStandup } from "./contract.ts";

const Event = Schema.Struct({ kind: Schema.String, occurredAt: Instant });
const Issue = Schema.Struct({
  identifier: Schema.String,
  title: Schema.String,
  lastActivityAt: Instant,
  lastActivity: Schema.NullOr(Event),
});
const Decision = Schema.Struct({ ...SubspaceDecision.fields, updatedAt: Instant });
const Directory = Schema.Struct({
  agents: Schema.Array(Schema.Struct({ userId: Schema.NonEmptyString, available: Schema.Boolean })),
});
const issuePath = (identifier: string) => "/issues/" + encodeURIComponent(identifier);

export const PrepareStandupLive = PrepareStandup.live(
  Effect.gen(function* () {
    const briefing = yield* PrepareFleetBriefing;
    const health = yield* CheckProjectHealth;
    return Effect.fn(function* (input, { secrets }) {
      if (Boolean(input.project) === Boolean(input.fleet))
        return yield* InvalidStandup.make({ reason: "Choose exactly one project or fleet." });
      const observedAt = new Date().toISOString();
      const since = new Date(input.since).toISOString();
      const until = new Date(input.until ?? observedAt).toISOString();
      if (since >= until)
        return yield* InvalidStandup.make({ reason: "since must be earlier than until." });
      const within = (time: string) =>
        Date.parse(time) >= Date.parse(since) && Date.parse(time) < Date.parse(until);
      const { get } = accountFor(secrets.SUBSPACE_TOKEN);
      const list = bounded(get);
      const sources = new Set<string>();
      const gaps: (typeof Gap.Type)[] = [];
      const record = <T extends { sources: readonly string[]; gaps: readonly (typeof Gap.Type)[] }>(
        part: T,
      ) => {
        for (const path of part.sources) sources.add(path);
        gaps.push(...part.gaps);
        return part;
      };
      const project = input.project ? record(yield* health({ project: input.project })) : null;
      const fleet = input.fleet ? record(yield* briefing({ fleet: input.fleet })) : null;
      let assignee: string[] | undefined;
      if (fleet) {
        // The briefing's delivery list always covers 24 hours. Resolve the visible
        // roster again for this window, only after channel access was established.
        const directory = record(
          yield* sections(get).section("/fleets/" + encodeURIComponent(fleet.fleet.id), Directory),
        );
        const active = directory.value?.agents.filter((a) => a.available) ?? [];
        assignee = [...new Set(active.map((a) => a.userId))];
      }
      const projectKey = project?.project.key;
      // An empty roster must never turn into an unfiltered organisation query.
      const touched =
        assignee?.length === 0
          ? []
          : record(
              yield* list(
                "/issues",
                Issue,
                {
                  project: projectKey,
                  assignee,
                  type: "issue",
                  order: "activity",
                  activitySince: since,
                },
                (i) => i.identifier,
              ),
            ).items;
      // Fleet decisions must be linked to scoped work. Never use an absent
      // project filter to fetch decisions from every visible initiative.
      const scopes = project
        ? [{ project: project.project.key }]
        : touched.map((i) => ({ issue: i.identifier }));
      const decisions = new Map<string, typeof Decision.Type>();
      const pages = yield* Effect.forEach(
        scopes.slice(0, 6),
        (scope) => list("/decisions", Decision, scope, (d) => d.identifier),
        { concurrency: 3 },
      );
      for (const page of pages) for (const d of record(page).items) decisions.set(d.identifier, d);
      for (const scope of scopes.slice(6))
        gaps.push({ path: apiPath("/decisions", scope), reason: "more" });

      // The current activity head can postdate a historical standup. In that case
      // consult the timeline for the latest event *inside* the window.
      const history = touched.filter((i) => !i.lastActivity || !within(i.lastActivity.occurredAt));
      const timelines = yield* Effect.forEach(
        history.slice(0, 6),
        (i) => list(issuePath(i.identifier) + "/activity", Event, {}, (e) => e.occurredAt),
        { concurrency: 3 },
      );
      const latest = new Map<string, typeof Event.Type>();
      for (const [index, issue] of history.entries()) {
        const result = timelines[index];
        if (!result) {
          gaps.push({ path: apiPath(issuePath(issue.identifier) + "/activity"), reason: "more" });
          continue;
        }
        const event = record(result)
          .items.filter((e) => within(e.occurredAt))
          .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))[0];
        if (event) latest.set(issue.identifier, event);
      }
      const changes = touched.flatMap(({ identifier, title, lastActivity }) => {
        const event = latest.get(identifier) ?? lastActivity;
        const path = issuePath(identifier);
        return event && within(event.occurredAt)
          ? [
              {
                identifier,
                title,
                ...event,
                activity: apiPath(path + "/activity"),
                evidence: apiPath(path + "/evidence"),
              },
            ]
          : [];
      });
      const blockers = fleet?.blockers ?? project?.issues.filter((i) => i.blocked) ?? [];
      return {
        draft: true as const,
        observedAt,
        since,
        until,
        scope: fleet
          ? { kind: "fleet" as const, reference: fleet.fleet.slug }
          : { kind: "project" as const, reference: project!.project.key },
        changes,
        blockers: [
          ...new Map(
            blockers.map(({ identifier, title }) => [
              identifier,
              { identifier, title, source: apiPath(issuePath(identifier)) },
            ]),
          ).values(),
        ],
        decisions: [...decisions.values()]
          .filter((d) => within(d.updatedAt))
          .map((d) => ({
            ...d,
            source: apiPath("/decisions/" + encodeURIComponent(d.identifier)),
          })),
        pendingDecisions: fleet?.pendingDecisions ?? [],
        channels: fleet?.channels ?? [],
        findings: project?.findings ?? [],
        sources: [...sources],
        gaps,
      };
    });
  }),
);
