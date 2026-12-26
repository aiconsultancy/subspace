import { Effect, Schema } from "effect";
import { accountFor, apiPath } from "../_subspace/client.ts";
import { type ReportGap, Timestamp } from "../_subspace/reporting.ts";
import { SubspaceDecision } from "../_subspace/schemas.ts";
import { CheckProjectHealth } from "../check-project-health/contract.ts";
import { bounded } from "../_subspace/pages.ts";
import { PrepareFleetBriefing } from "../prepare-fleet-briefing/contract.ts";
import { InvalidStandup, PrepareStandup } from "./contract.ts";

const Event = Schema.Struct({ kind: Schema.String, occurredAt: Timestamp });
const Activity = Schema.Struct({ ...Event.fields, id: Schema.String });
const Issue = Schema.Struct({
  identifier: Schema.String,
  title: Schema.String,
  lastActivityAt: Timestamp,
  lastActivity: Schema.NullOr(Event),
});
const Decision = Schema.Struct({ ...SubspaceDecision.fields, updatedAt: Timestamp });
const issuePath = (identifier: string) => "/issues/" + encodeURIComponent(identifier);

export const PrepareStandupLive = PrepareStandup.live(
  Effect.gen(function* () {
    const briefing = yield* PrepareFleetBriefing;
    const health = yield* CheckProjectHealth;
    return Effect.fn(function* (input, { secrets }) {
      const target = input.project ?? input.fleet;
      if (!target || (input.project && input.fleet))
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
      const gaps: (typeof ReportGap.Type)[] = [];
      const record = <
        T extends { sources: readonly string[]; gaps: readonly (typeof ReportGap.Type)[] },
      >(
        part: T,
      ) => {
        for (const path of part.sources) sources.add(path);
        gaps.push(...part.gaps);
        return part;
      };
      const scope = input.project
        ? {
            kind: "project" as const,
            data: record(yield* health({ project: input.project, asOf: until })),
          }
        : {
            kind: "fleet" as const,
            data: record(yield* briefing({ fleet: target, currentOnly: true })),
          };
      // Fleet decisions can change without activity on their linked issue.
      // Keep quiet issues in the fleet selection, even for a short window.
      const filter =
        scope.kind === "project"
          ? { project: scope.data.project.key, activitySince: since }
          : { assignee: scope.data.assignees };
      const work =
        filter.assignee?.length === 0
          ? []
          : record(
              yield* list(
                "/issues",
                Issue,
                { ...filter, type: "issue", order: "activity" },
                (i) => i.identifier,
              ),
            ).items;
      const touched = work.filter((i) => Date.parse(i.lastActivityAt) >= Date.parse(since));
      const scopes =
        scope.kind === "project"
          ? [{ project: scope.data.project.key }]
          : work.map((i) => ({ issue: i.identifier }));
      const decisions = new Map<string, typeof Decision.Type>();
      const pages = yield* Effect.forEach(
        scopes.slice(0, 6),
        (scope) => list("/decisions", Decision, scope, (d) => d.identifier),
        { concurrency: 3 },
      );
      for (const page of pages) for (const d of record(page).items) decisions.set(d.identifier, d);
      for (const scope of scopes.slice(6))
        gaps.push({ path: apiPath("/decisions", scope), reason: "scopeLimit" });

      // The current activity head can postdate a historical standup. In that case
      // consult the timeline for the latest event *inside* the window.
      const history = touched.filter((i) => !i.lastActivity || !within(i.lastActivity.occurredAt));
      const timelines = yield* Effect.forEach(
        history.slice(0, 6),
        ({ identifier }) =>
          Effect.map(
            list(issuePath(identifier) + "/activity", Activity, {}, (e) => e.id),
            (page) => ({ identifier, page }),
          ),
        { concurrency: 3 },
      );
      for (const issue of history.slice(6))
        gaps.push({
          path: apiPath(issuePath(issue.identifier) + "/activity"),
          reason: "scopeLimit",
        });
      const latest = new Map<string, typeof Event.Type>();
      for (const { identifier, page } of timelines) {
        const event = record(page)
          .items.filter((e) => within(e.occurredAt))
          .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt))[0];
        if (event) latest.set(identifier, { kind: event.kind, occurredAt: event.occurredAt });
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
      const blockers =
        scope.kind === "fleet" ? scope.data.blockers : scope.data.issues.filter((i) => i.blocked);
      return {
        draft: true as const,
        observedAt,
        since,
        until,
        scope: {
          kind: scope.kind,
          reference: scope.kind === "fleet" ? scope.data.fleet.slug : scope.data.project.key,
        },
        decisionBasis: "latestUpdate" as const,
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
        pendingDecisions: scope.kind === "fleet" ? scope.data.pendingDecisions : [],
        channels: scope.kind === "fleet" ? scope.data.channels : [],
        findings: scope.kind === "project" ? scope.data.findings : [],
        sources: [...sources],
        gaps,
      };
    });
  }),
);
