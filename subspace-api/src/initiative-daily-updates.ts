import { alias } from "drizzle-orm/pg-core";
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  notInArray,
  notExists,
  gt,
  max,
  sql,
  or,
} from "drizzle-orm";
import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiSchema } from "effect/http-api";
import { Database } from "./db";
import { lockInitiativeFleet } from "./fleet-ownership";
import { type Member } from "./identity";
import { initiativeLineage } from "./initiative-access";
import { loadInitiativePolicy } from "./initiative-policy";
import { lockInitiativeWrites } from "./organisation-lock";
import { endpointErrors, problem } from "./problems";
import {
  decisions,
  decisionRevisions,
  initiativeDailyUpdates,
  initiatives,
  issues,
  issueActivity,
  projectRepositories,
  pullRequestLinks,
  pullRequestActivity,
  projects,
  pullRequests,
  states,
  users,
} from "./schema";
import { DateOnly, Timestamp, Uuid } from "./validation";

const DailyUpdate = Schema.Struct({
  initiativeId: Uuid,
  reportDate: DateOnly,
  authorId: Uuid,
  body: Schema.String,
  publishedAt: Timestamp,
});

const Evidence = Schema.Struct({
  kind: Schema.Literals(["issue", "decision", "pullRequest"]),
  reference: Schema.String,
  title: Schema.String,
  state: Schema.String,
  occurredAt: Timestamp,
});

const listQuery = Schema.Struct({
  from: Schema.optional(DateOnly),
  through: Schema.optional(DateOnly),
  before: Schema.optional(DateOnly),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
});

const offsetInstant = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})$/u),
);
const reportWindow = { from: offsetInstant, through: offsetInstant };
const activityQuery = Schema.Struct({
  from: offsetInstant,
  through: offsetInstant,
  after: Schema.optional(Uuid),
});

const path = "/initiatives/:id/daily-updates";
export const listInitiativeDailyUpdatesEndpoint = HttpApiEndpoint.get(
  "listInitiativeDailyUpdates",
  path,
  {
    params: { id: Uuid },
    query: listQuery,
    success: Schema.Struct({
      items: Schema.Array(DailyUpdate),
      nextBefore: Schema.NullOr(DateOnly),
    }),
    error: endpointErrors,
  },
);
export const publishInitiativeDailyUpdateEndpoint = HttpApiEndpoint.put(
  "publishInitiativeDailyUpdate",
  `${path}/:reportDate`,
  {
    params: { id: Uuid, reportDate: DateOnly },
    payload: Schema.Struct({ ...reportWindow, timeZone: Schema.String }),
    success: [DailyUpdate, HttpApiSchema.NoContent],
    error: endpointErrors,
  },
);
export const initiativeDailyUpdateActivityEndpoint = HttpApiEndpoint.get(
  "initiativeDailyUpdateActivity",
  "/fleets/:fleetId/initiative-daily-update-activity",
  {
    params: { fleetId: Uuid },
    query: activityQuery,
    success: Schema.Struct({
      items: Schema.Array(
        Schema.Struct({
          initiativeId: Uuid,
          name: Schema.String,
          evidence: Schema.Array(Evidence),
        }),
      ),
      nextAfter: Schema.NullOr(Uuid),
    }),
    error: endpointErrors,
  },
);

type Db = (typeof Database)["Service"];
type Evidence = typeof Evidence.Type;
const evidenceLimit = 12;
const pageSize = 25;
const officerRequired = "A verified Rear Admiral of this initiative's fleet is required.";
const windowStillOpen = "The reporting window is still open. Retry after the cutoff.";

const result = ({
  initiativeId,
  reportDate,
  authorId,
  body,
  publishedAt,
}: typeof initiativeDailyUpdates.$inferSelect) => ({
  initiativeId,
  reportDate,
  authorId,
  body,
  publishedAt: publishedAt.toISOString(),
});

const updateScope = (member: Member, id: string) =>
  and(
    eq(initiativeDailyUpdates.organisationId, member.organisationId),
    eq(initiativeDailyUpdates.initiativeId, id),
  );

const isVerifiedOfficer = (member: Member) =>
  member.active && member.agentRank === "rearAdmiral" && Boolean(member.keyCredential);

export function listInitiativeDailyUpdates(
  member: Member,
  id: string,
  query: typeof listQuery.Type,
) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const { from, through, before, limit = 20 } = query;
    if (from && through && from > through)
      return yield* Effect.fail(problem(400, "Through must be on or after from."));
    const policy = yield* loadInitiativePolicy(db, member);
    if (!policy.grants.has(id)) return yield* Effect.fail(problem(404, "Initiative not found."));
    const rows = yield* db
      .select()
      .from(initiativeDailyUpdates)
      .where(
        and(
          updateScope(member, id),
          from ? gte(initiativeDailyUpdates.reportDate, from) : undefined,
          through ? lte(initiativeDailyUpdates.reportDate, through) : undefined,
          before ? lt(initiativeDailyUpdates.reportDate, before) : undefined,
        ),
      )
      .orderBy(desc(initiativeDailyUpdates.reportDate))
      .limit(limit + 1);
    const items = rows.slice(0, limit).map(result);
    return { items, nextBefore: rows.length > limit ? (items.at(-1)?.reportDate ?? null) : null };
  });
}

export function publishInitiativeDailyUpdate(
  member: Member,
  id: string,
  reportDate: string,
  window: { from: string; through: string; timeZone: string },
) {
  return Effect.gen(function* () {
    if (!isVerifiedOfficer(member) || !member.agentFleetId)
      return yield* Effect.fail(problem(403, officerRequired));
    const fleet = member.agentFleetId;
    const from = new Date(window.from);
    const through = new Date(window.through);
    const duration = through.getTime() - from.getTime();
    if (!(duration > 0) || duration > 26 * 60 * 60_000)
      return yield* Effect.fail(problem(400, "Choose a positive window up to 26 hours."));
    let localDate: string;
    try {
      localDate = new Intl.DateTimeFormat("sv-SE", {
        timeZone: window.timeZone,
        dateStyle: "short",
      }).format(through);
    } catch {
      return yield* Effect.fail(problem(400, "Choose a valid reporting time zone."));
    }
    if (reportDate !== localDate)
      return yield* Effect.fail(
        problem(400, "Report date must match the end of the reporting window in its time zone."),
      );
    const db = yield* Database;
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* lockInitiativeWrites(tx, member.organisationId);
        const policy = yield* loadInitiativePolicy(tx, member);
        const scope = policy.grants.get(id);
        if (!scope) return yield* Effect.fail(problem(404, "Initiative not found."));
        const [registered] = yield* tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(
              eq(users.organisationId, member.organisationId),
              eq(users.id, member.id),
              eq(users.active, true),
              eq(users.agentRank, "rearAdmiral"),
              eq(users.agentFleetId, fleet),
            ),
          );
        if (
          !registered ||
          (yield* lockInitiativeFleet(tx, member.organisationId, id)) !== fleet ||
          scope.role === "viewer"
        )
          return yield* Effect.fail(problem(403, officerRequired));
        if (scope.archived) return yield* Effect.fail(problem(409, "The initiative is archived."));
        const [previous] = yield* tx
          .select()
          .from(initiativeDailyUpdates)
          .where(and(updateScope(member, id), eq(initiativeDailyUpdates.reportDate, reportDate)));
        if (previous) {
          if (previous.authorId === member.id) return result(previous);
          return yield* Effect.fail(
            problem(409, "An update already exists for this initiative and date."),
          );
        }
        if (through.getTime() > Date.now())
          return yield* Effect.fail(problem(503, windowStillOpen));

        const [target] = yield* tx
          .select({ name: initiatives.name })
          .from(initiatives)
          .where(
            and(eq(initiatives.organisationId, member.organisationId), eq(initiatives.id, id)),
          );
        if (!target) return yield* Effect.fail(problem(404, "Initiative not found."));
        const evidence = yield* activityEvidence(tx, member, id, from, through);
        if (!evidence.length) return;
        const body = render(target.name, evidence);
        const [saved] = yield* tx
          .insert(initiativeDailyUpdates)
          .values({
            organisationId: member.organisationId,
            initiativeId: id,
            reportDate,
            authorId: member.id,
            body,
          })
          .returning();
        if (!saved) return yield* Effect.fail(problem(500, "The update could not be saved."));
        return result(saved);
      }),
    );
  });
}

function activityEvidence(db: Db, member: Member, id: string, from: Date, through: Date) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    const projectIds = db
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(
          eq(projects.organisationId, org),
          eq(projects.initiativeId, id),
          isNull(projects.archivedAt),
        ),
      );
    const recent = db
      .select({ issueId: issueActivity.issueId, at: max(issueActivity.createdAt).as("last_at") })
      .from(issueActivity)
      .where(
        and(
          eq(issueActivity.organisationId, org),
          gte(issueActivity.createdAt, from),
          lt(issueActivity.createdAt, through),
        ),
      )
      .groupBy(issueActivity.issueId)
      .as("recent_issue_activity");
    const changedIssues = yield* db
      .select({
        reference: issues.identifier,
        title: issues.title,
        state: states.name,
        occurredAt: recent.at,
      })
      .from(issues)
      .innerJoin(states, and(eq(states.id, issues.stateId), eq(states.organisationId, org)))
      .innerJoin(recent, eq(recent.issueId, issues.id))
      .where(
        and(
          eq(issues.organisationId, org),
          inArray(issues.projectId, projectIds),
          isNull(issues.archivedAt),
        ),
      )
      .orderBy(desc(recent.at), issues.id)
      .limit(evidenceLimit);
    const laterRevision = alias(decisionRevisions, "later_decision_revision");
    const changedDecisions = yield* db
      .select({
        reference: decisions.identifier,
        title: sql<string>`${decisionRevisions.snapshot}->>'title'`,
        state: sql<string>`${decisionRevisions.snapshot}->>'status'`,
        occurredAt: decisionRevisions.savedAt,
      })
      .from(decisions)
      .innerJoin(
        decisionRevisions,
        and(
          eq(decisionRevisions.organisationId, org),
          eq(decisionRevisions.decisionId, decisions.id),
        ),
      )
      .where(
        and(
          eq(decisions.organisationId, org),
          inArray(decisions.projectId, projectIds),
          sql`${decisions.choices}->>'documentApproval' is null and ${decisions.choices}->>'designApproval' is null`,
          gte(decisionRevisions.savedAt, from),
          lt(decisionRevisions.savedAt, through),
          notExists(
            db
              .select({ id: laterRevision.id })
              .from(laterRevision)
              .where(
                and(
                  eq(laterRevision.organisationId, org),
                  eq(laterRevision.decisionId, decisions.id),
                  gt(laterRevision.number, decisionRevisions.number),
                  lt(laterRevision.savedAt, through),
                ),
              ),
          ),
        ),
      )
      .orderBy(desc(decisionRevisions.savedAt), decisions.id)
      .limit(evidenceLimit);

    // Repositories shared with another initiative require issue attribution to count there.
    const foreignRepositories = db
      .select({ repository: projectRepositories.repository })
      .from(projectRepositories)
      .innerJoin(
        projects,
        and(eq(projects.organisationId, org), eq(projects.id, projectRepositories.projectId)),
      )
      .where(
        and(
          eq(projectRepositories.organisationId, org),
          isNull(projects.archivedAt),
          ne(projects.initiativeId, id),
        ),
      );
    const repos = db
      .select({ repository: projectRepositories.repository })
      .from(projectRepositories)
      .where(
        and(
          eq(projectRepositories.organisationId, org),
          inArray(projectRepositories.projectId, projectIds),
        ),
      );
    const attributed = db
      .select({ id: pullRequestLinks.pullRequestId })
      .from(pullRequestLinks)
      .innerJoin(
        issues,
        and(eq(issues.organisationId, org), eq(issues.id, pullRequestLinks.issueId)),
      )
      .innerJoin(
        pullRequests,
        and(
          eq(pullRequests.organisationId, org),
          eq(pullRequests.id, pullRequestLinks.pullRequestId),
        ),
      )
      .innerJoin(
        projectRepositories,
        and(
          eq(projectRepositories.organisationId, org),
          eq(projectRepositories.projectId, issues.projectId),
          eq(projectRepositories.repository, pullRequests.repository),
        ),
      )
      .where(
        and(
          eq(pullRequestLinks.organisationId, org),
          eq(pullRequestLinks.active, true),
          isNull(issues.archivedAt),
          inArray(issues.projectId, projectIds),
        ),
      );
    const later = alias(pullRequestActivity, "later_observation");
    const observations = db
      .select({
        id: pullRequestActivity.pullRequestId,
        observedAt: pullRequestActivity.observedAt,
        title: pullRequestActivity.title,
        state: pullRequestActivity.state,
      })
      .from(pullRequestActivity)
      .where(
        and(
          eq(pullRequestActivity.organisationId, org),
          gte(pullRequestActivity.observedAt, from),
          lt(pullRequestActivity.observedAt, through),
          notExists(
            db
              .select({ id: later.pullRequestId })
              .from(later)
              .where(
                and(
                  eq(later.organisationId, org),
                  eq(later.pullRequestId, pullRequestActivity.pullRequestId),
                  lt(later.observedAt, through),
                  or(
                    gt(later.observedAt, pullRequestActivity.observedAt),
                    and(
                      eq(later.observedAt, pullRequestActivity.observedAt),
                      gt(later.changedAt, pullRequestActivity.changedAt),
                    ),
                  ),
                ),
              ),
          ),
        ),
      )
      .as("recent_pull_requests");
    const changedPullRequests = yield* db
      .select({
        repository: pullRequests.repository,
        number: pullRequests.number,
        title: observations.title,
        state: observations.state,
        occurredAt: observations.observedAt,
      })
      .from(pullRequests)
      .innerJoin(observations, eq(observations.id, pullRequests.id))
      .where(
        and(
          eq(pullRequests.organisationId, org),
          or(
            and(
              inArray(pullRequests.repository, repos),
              notInArray(pullRequests.repository, foreignRepositories),
            ),
            inArray(pullRequests.id, attributed),
          ),
        ),
      )
      .orderBy(desc(observations.observedAt), pullRequests.id)
      .limit(evidenceLimit);

    const evidence: Evidence[] = [
      ...changedIssues.flatMap(({ occurredAt, ...row }) =>
        occurredAt
          ? [{ ...row, kind: "issue" as const, occurredAt: new Date(occurredAt).toISOString() }]
          : [],
      ),
      ...changedDecisions.map((row) => ({
        ...row,
        kind: "decision" as const,
        occurredAt: row.occurredAt.toISOString(),
      })),
      ...changedPullRequests.flatMap(({ repository, number, title, state, occurredAt }) =>
        occurredAt
          ? [
              {
                kind: "pullRequest" as const,
                reference: `https://github.com/${repository}/pull/${number}`,
                title: title ?? "Pull request activity",
                state: state ?? "observed",
                occurredAt: new Date(occurredAt).toISOString(),
              },
            ]
          : [],
      ),
    ];
    return evidence
      .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
      .slice(0, evidenceLimit);
  });
}

export function initiativeDailyUpdateActivity(
  member: Member,
  fleet: string,
  query: typeof activityQuery.Type,
) {
  return Effect.gen(function* () {
    if (!isVerifiedOfficer(member) || member.agentFleetId !== fleet)
      return yield* Effect.fail(problem(403, officerRequired));
    const { after } = query;
    const from = new Date(query.from);
    const through = new Date(query.through);
    const window = through.getTime() - from.getTime();
    if (!(window > 0) || window > 26 * 60 * 60_000)
      return yield* Effect.fail(problem(400, "Choose a positive window up to 26 hours."));
    if (through.getTime() > Date.now()) return yield* Effect.fail(problem(503, windowStillOpen));
    const db = yield* Database;
    return yield* db.transaction(
      (tx) =>
        Effect.gen(function* () {
          const org = member.organisationId;
          const policy = yield* loadInitiativePolicy(tx, member);
          const eligible = [...policy.grants]
            .filter(
              ([id, scope]) =>
                (!after || id > after) &&
                !scope.archived &&
                scope.role !== "viewer" &&
                initiativeLineage(id, policy.rows).find((row) => row.fleetId)?.fleetId === fleet,
            )
            .map(([id]) => id)
            .sort()
            .slice(0, pageSize + 1);
          const page = eligible.slice(0, pageSize);
          if (!page.length) return { items: [], nextAfter: null };
          const names = yield* tx
            .select({ id: initiatives.id, name: initiatives.name })
            .from(initiatives)
            .where(and(eq(initiatives.organisationId, org), inArray(initiatives.id, page)));
          const items = [];
          for (const id of page) {
            const name = names.find((row) => row.id === id)?.name;
            if (!name) continue;
            const evidence = yield* activityEvidence(tx, member, id, from, through);
            if (evidence.length) items.push({ initiativeId: id, name, evidence });
          }
          return { items, nextAfter: eligible.length > pageSize ? (page.at(-1) ?? null) : null };
        }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  });
}

function literal(value: string) {
  return value
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .slice(0, 200)
    .replace(/\p{Cs}$/u, "")
    .replace(/[^ \p{L}\p{N}:./·–-]/gu, (character) => "&#" + character.codePointAt(0) + ";");
}

const evidenceLabels = {
  decision: "Decision",
  issue: "Issue",
  pullRequest: "Pull request",
} as const;

function render(name: string, evidence: readonly Evidence[]) {
  return [
    `## ${literal(name)}`,
    ...evidence.map(
      ({ kind, reference, title, state }) =>
        `- ${evidenceLabels[kind]} ${literal(reference)} · ${literal(title)} (${kind === "issue" ? "current state: " : ""}${literal(state)})`,
    ),
  ].join("\n\n");
}
