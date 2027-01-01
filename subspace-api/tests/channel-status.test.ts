import { afterAll, beforeAll, describe, expect, test, setSystemTime } from "bun:test";
import { eq, sql, type SQL } from "drizzle-orm";
import { Effect, Exit, Fiber, Layer, Option, Scope, Tracer } from "effect";
import { decodePull, recordPullRequestEvent } from "../src/github";
import { githubConfig } from "../src/github-app";
import { githubPollState, pollGitHubPass } from "../src/github-poll";
import { recordReview } from "../src/stores/pull-reviews";
import {
  requestId,
  storeRequests,
  type Maintenance,
  type Publication,
  type RequestLedger,
  type SavedAsk,
} from "../src/stores/channel-maintenance";
import { approvalTarget } from "../src/decision-choices";
import { decisionApprovalReadsPostgres } from "../src/stores/decision-access/postgres";
import { decisionApprovalReadsSqlite } from "../src/stores/decision-access/sqlite";
import { postgresInitiativeAuthorisation } from "../src/stores/initiative-access/postgres";
import { sqliteInitiativeAuthorisation } from "../src/stores/initiative-access/sqlite";
import { getDecisionPostgres } from "../src/stores/decision-reads/postgres";
import { getDecisionSqlite } from "../src/stores/decision-reads/sqlite";
import {
  channelRequestCounts,
  channelStatus,
  channelStatuses,
  reconcileChannelStatus,
} from "../src/channel-status";
import { digest, requestOwner } from "../src/channel-status-sources";
import { Database, databaseLayer } from "../src/db";
import { postgresRows, sqliteRows } from "../src/stores/fleet-reads/queries";
import { SelectedDatabase, onBackend } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { decisionTextValues } from "../src/db/sqlite-decision-text";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { shipNameValues } from "../src/db/sqlite-ship-name";
import type { Member } from "../src/identity";
import { moveIssue as moveBetweenProjects, previewMove } from "../src/moves";
import * as postgres from "../src/schema";
import {
  deadline,
  fitBriefing,
  freshness,
  purgeChannelHistory,
  reconcile,
} from "../src/stores/channel-status";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";
import { verifyTerminalTransitions } from "./channel-terminal-transitions";

const minute = 60_000;
test("schedule preserves the anchor and skips missed intervals in one check", () => {
  const due = deadline(0, null, 240);
  expect(due).toBe(240 * minute);
  expect(deadline(210 * minute, due, 30)).toBe(due);
  expect(deadline(due, due, 30)).toBe(270 * minute);
  expect(deadline(725 * minute, due, 240)).toBe(960 * minute);
});

test("only the lease, changed sources and a missed deadline affect freshness", () => {
  const stored = { fingerprint: "a", checkedAt: 0, nextDueAt: -4 * minute };
  expect(freshness(stored, "a", 179999)).toBe("current");
  expect(freshness(stored, "a", 180000)).toBe("unverified");
  expect(freshness(stored, "b", 0)).toBe("pending");
  expect(freshness(stored, "b", minute)).toBe("stale");
});

test("rendered text is bounded by both words and code points", () => {
  const exact = { headline: "🛰".repeat(480), body: "", nextStep: "" };
  expect(fitBriefing(exact)).toEqual(exact);
  expect(fitBriefing({ ...exact, headline: exact.headline + "a" }).headline).toBe("Work updated.");
  expect(fitBriefing({ ...exact, headline: "word ".repeat(61) }).headline).toBe("Work updated.");
});

function fixture() {
  const organisationId = crypto.randomUUID();
  const owner = {
    id: crypto.randomUUID(),
    organisationId,
    subject: "owner",
    displayName: "Reader",
    role: "admin" as const,
  };
  const fleet = { id: crypto.randomUUID(), organisationId, name: "Example", slug: "example" };
  const ship = { id: crypto.randomUUID(), organisationId, fleetId: fleet.id, name: "Bridge" };
  const agent = (rank: "rearAdmiral" | "captain", name: string) => ({
    id: crypto.randomUUID(),
    organisationId,
    subject: name,
    ...agentNameValues({ name }),
    agentRank: rank,
    agentFleet: fleet.slug,
    agentFleetId: fleet.id,
    agentModel: "example-model",
    agentShip: rank === "captain" ? ship.name : null,
    agentShipId: rank === "captain" ? ship.id : null,
    agentIrcNick: name,
    username: name,
    registeredById: owner.id,
  });
  const captain = agent("captain", "raven");
  const initiativeId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const started = crypto.randomUUID();
  const completed = crypto.randomUUID();
  const canceled = crypto.randomUUID();
  const duplicate = crypto.randomUUID();
  const issueId = crypto.randomUUID();
  return {
    project: {
      id: projectId,
      organisationId,
      initiativeId,
      key: "WEB",
      name: "Web",
      leadId: owner.id,
      createdByUserId: owner.id,
      defaultStateId: started,
    },
    states: [
      {
        id: started,
        organisationId,
        projectId,
        name: "Started",
        type: "started" as const,
        position: 0,
      },
      {
        id: completed,
        organisationId,
        projectId,
        name: "Done",
        type: "completed" as const,
        position: 1,
      },
      {
        id: canceled,
        organisationId,
        projectId,
        name: "Cancelled",
        type: "canceled" as const,
        position: 2,
      },
      {
        id: duplicate,
        organisationId,
        projectId,
        name: "Duplicate",
        type: "duplicate" as const,
        position: 3,
      },
    ],
    canceled,
    duplicate,
    completed,
    issue: {
      id: issueId,
      organisationId,
      projectId,
      identifier: "WEB-1",
      number: 1,
      title: "Ship task",
      summary: "Example",
      createdById: owner.id,
      assigneeId: captain.id,
      stateId: started,
      priority: 1,
    },
    decision: {
      id: crypto.randomUUID(),
      organisationId,
      projectId,
      identifier: "D-00001-WEB",
      title: "Approve change?",
      decision: "Choose",
      context: "",
      why: "",
      alternatives: "",
      implications: "",
      recordedById: owner.id,
      assigneeId: owner.id,
      primaryIssueId: issueId,
      madeByType: "human" as const,
      madeByUserId: owner.id,
      decidedOn: "2026-01-02",
    },
    organisation: {
      id: organisationId,
      provider: "dev" as const,
      externalId: organisationId,
      initiativeAccessMode: "scoped" as const,
    },
    owner,
    fleet,
    ship,
    agents: [agent("rearAdmiral", "osprey"), captain],
    initiative: {
      id: initiativeId,
      organisationId,
      name: "Example",
      ownerId: owner.id,
      fleetId: fleet.id,
    },
  };
}

const signed = (officer: Member): Member => ({
  ...officer,
  keyCredential: { id: officer.id, scopes: ["api"] },
});
function credential(member: Member) {
  return {
    id: member.id,
    userId: member.id,
    organisationId: member.organisationId,
    certificate: "fixture",
    publicKey: "fixture",
    algorithm: "EdDSA" as const,
    scopes: ["api" as const],
    fingerprint: member.id.replaceAll("-", "").repeat(2),
  };
}
function fence(view: {
  baseRevision: number | null;
  audienceVersion?: string;
  workVersion?: string;
}) {
  const { baseRevision, audienceVersion, workVersion } = view;
  if (!audienceVersion || !workVersion) throw new Error("Missing officer write tokens");
  return { baseRevision, audienceVersion, workVersion };
}
function alter<Row extends Record<string, unknown> = Record<string, unknown>>(statement: SQL) {
  return onBackend({
    postgres: (db) => postgresRows(db)<Row>(statement),
    sqlite: ({ db }) => sqliteRows(db)<Row>(statement),
  });
}
function measured<A, E>(read: Effect.Effect<A, E, SelectedDatabase>) {
  return Effect.gen(function* () {
    const spans: Tracer.Span[] = [];
    const result = yield* Effect.withTracer(
      read,
      Tracer.make({
        span(options) {
          const span = Tracer.nativeTracer.span(options);
          spans.push(span);
          return span;
        },
      }),
    );
    return {
      result,
      statements: spans.flatMap((span) => {
        const statement = span.attributes.get("db.query.text");
        return typeof statement === "string" ? [statement] : [];
      }),
    };
  });
}

function addProject(
  f: ReturnType<typeof fixture>,
  key: string,
  initiativeId: string | null = f.initiative.id,
) {
  return Effect.gen(function* () {
    const project = {
      ...f.project,
      id: crypto.randomUUID(),
      initiativeId,
      key,
      name: key,
      defaultStateId: crypto.randomUUID(),
      nextIssueNumber: 2,
    };
    const state = { ...f.states[0]!, id: project.defaultStateId, projectId: project.id };
    const issue = {
      ...f.issue,
      id: crypto.randomUUID(),
      projectId: project.id,
      stateId: state.id,
      identifier: `${key}-1`,
    };
    yield* onBackend({
      postgres: (db) =>
        db
          .insert(postgres.projects)
          .values(project)
          .pipe(
            Effect.andThen(db.insert(postgres.states).values(state)),
            Effect.andThen(db.insert(postgres.issues).values(issue)),
          ),
      sqlite: ({ db }) =>
        db
          .insert(sqlite.projects)
          .values(project)
          .pipe(
            Effect.andThen(
              db.insert(sqlite.states).values({ ...state, ...workflowStateNameValues(state) }),
            ),
            Effect.andThen(
              db.insert(sqlite.issues).values({ ...issue, ...issueTextValues(issue) }),
            ),
          ),
    });
    return issue;
  });
}

function removeProject(issue: ReturnType<typeof fixture>["issue"]) {
  return Effect.gen(function* () {
    yield* alter(sql`delete from issues where id=${issue.id} returning id`);
    yield* alter(sql`delete from workflow_states where project_id=${issue.projectId} returning id`);
    yield* alter(sql`delete from projects where id=${issue.projectId} returning id`);
  });
}

function insertDecisions(rows: (typeof postgres.decisions.$inferInsert)[]) {
  return onBackend({
    postgres: (db) => db.insert(postgres.decisions).values(rows),
    sqlite: ({ db }) =>
      db
        .insert(sqlite.decisions)
        .values(rows.map((row) => ({ ...row, ...decisionTextValues(row) }))),
  });
}

function insertApprovals(
  f: ReturnType<typeof fixture>,
  reader: Member,
  approvals: readonly {
    issue: typeof f.issue;
    originalProjectId?: string;
    projectId?: string;
    number: number;
    design?: boolean;
  }[],
) {
  return Effect.gen(function* () {
    const org = f.organisation.id;
    const entries = approvals.map(({ issue, number, projectId, originalProjectId, design }) => {
      const document = crypto.randomUUID();
      const identifier = `D-${number}-WEB`;
      const field = design ? "designApproval" : "documentApproval";
      return {
        document: {
          id: document,
          organisationId: org,
          homeIssueId: issue.id,
          authorId: f.owner.id,
        },
        metadata: {
          id: document,
          organisationId: org,
          originalProjectId: originalProjectId ?? issue.projectId,
          reference: `${issue.identifier}-S${number}`,
          type: design ? ("design" as const) : ("spec" as const),
        },
        decision: {
          ...f.decision,
          id: crypto.randomUUID(),
          identifier,
          projectId: projectId ?? issue.projectId,
          primaryIssueId: projectId ? null : issue.id,
          assigneeId: reader.id,
          choices: {
            options: [
              { id: "approve", label: "Approve" },
              { id: "request-changes", label: "Request changes" },
            ],
            recommendedOptionId: "approve",
            [field]: { issueId: issue.id, documentId: document, documentRevision: 1 },
          },
        },
      };
    });
    const documents = entries.map((entry) => entry.document);
    const metadata = entries.map((entry) => entry.metadata);
    yield* onBackend({
      postgres: (db) =>
        db
          .insert(postgres.documents)
          .values(documents)
          .pipe(Effect.andThen(db.insert(postgres.issueDocuments).values(metadata))),
      sqlite: ({ db }) =>
        db
          .insert(sqlite.documents)
          .values(documents)
          .pipe(Effect.andThen(db.insert(sqlite.issueDocuments).values(metadata))),
    });
    yield* insertDecisions(entries.map((entry) => entry.decision));
    return entries;
  });
}

function channelReader(f: ReturnType<typeof fixture>, subject: string) {
  const person = {
    ...f.owner,
    id: crypto.randomUUID(),
    subject,
    displayName: subject,
    role: "member" as const,
  };
  return onBackend({
    postgres: (db) => db.insert(postgres.users).values(person).returning(),
    sqlite: ({ db }) => db.insert(sqlite.users).values(person).returning(),
  }).pipe(Effect.map(([reader]) => reader!));
}

const decisionDetail = (reader: Member, id: string) =>
  onBackend({
    postgres: (db) => getDecisionPostgres(db, reader, id),
    sqlite: ({ db }) => getDecisionSqlite(db, reader, id),
  });

function moveToProject(
  owner: Member,
  issue: ReturnType<typeof fixture>["issue"],
  projectId: string,
) {
  const input = { destinationProjectId: projectId, version: 1 };
  return previewMove(owner, issue.id, input).pipe(
    Effect.flatMap(({ token }) => moveBetweenProjects(owner, issue.id, { ...input, token })),
  );
}

function verifyApprovalPreload(
  reader: Member,
  decision: Effect.Success<ReturnType<typeof insertApprovals>>[number]["decision"],
  otherIssue: ReturnType<typeof fixture>["issue"],
  reference: string,
) {
  return Effect.gen(function* () {
    const selected = yield* SelectedDatabase;
    const { reads, policy } =
      selected.backend === "postgres"
        ? {
            reads: decisionApprovalReadsPostgres(selected.db, reader),
            policy: yield* postgresInitiativeAuthorisation(selected.db).load(reader),
          }
        : {
            reads: decisionApprovalReadsSqlite(selected.db, reader),
            policy: yield* sqliteInitiativeAuthorisation(selected.db).load(reader),
          };
    const approval = approvalTarget(decision.choices)!;
    const { projectId } = decision;
    const target = approval.target;
    const changedIssue = { ...target, issueId: otherIssue.id };
    const missingDocument = { ...target, documentId: crypto.randomUUID() };
    const valid = { projectId, approval };
    const requests = [
      valid,
      { ...valid, projectId: otherIssue.projectId },
      { ...valid, approval: { ...approval, field: "documentApproval" as const } },
      { ...valid, approval: { ...approval, target: { ...target, documentRevision: 2 } } },
      { ...valid, approval: { ...approval, target: changedIssue } },
      { ...valid, approval: { ...approval, target: missingDocument } },
    ];
    yield* reads.preloadTargets(policy, requests);
    const hidden = { ...policy, grants: new Map(), projectGrants: new Map() };
    yield* reads.preloadTargets(hidden, [valid]);

    const { result, statements } = yield* measured(
      Effect.gen(function* () {
        const documents = yield* Effect.forEach(requests, ({ projectId, approval }) =>
          reads.currentDocument(projectId, approval),
        );
        const visibility = yield* Effect.all([
          reads.canReadTarget(policy, target),
          reads.canReadTarget(policy, changedIssue),
          reads.canReadTarget(policy, missingDocument),
          reads.canReadTarget(hidden, target),
        ]);
        return { documents: documents.map((document) => document?.reference), visibility };
      }),
    );
    expect(result).toEqual({
      documents: [reference, undefined, undefined, undefined, undefined, undefined],
      visibility: [true, false, false, false],
    });
    expect(statements).toHaveLength(0);
  });
}

function verifyApprovalBatch(f: ReturnType<typeof fixture>) {
  return Effect.gen(function* () {
    const org = f.organisation.id;
    const fleet = f.fleet.id;
    const reader = yield* channelReader(f, "Reviewer");
    const extra = yield* Effect.forEach(["DOC", "LOG", "OPS"], (key) => addProject(f, key));
    const issues = [f.issue, ...extra];
    yield* alter(sql`insert into initiative_memberships (organisation_id, initiative_id, user_id, role)
      values (${org}, ${f.initiative.id}, ${reader.id}, 'contributor') returning user_id`);
    yield* alter(sql`insert into fleet_access_grants (organisation_id, fleet_id, user_id, role)
      values (${org}, ${fleet}, ${reader.id}, 'admiral') returning user_id`);
    let previous = 0;
    let one = 0;
    const approvals: Effect.Success<ReturnType<typeof insertApprovals>> = [];
    for (const count of [0, 1, 20, 50]) {
      if (count > previous) {
        const batch = yield* insertApprovals(
          f,
          reader,
          Array.from({ length: count - previous }, (_, offset) => {
            const index = previous + offset;
            return {
              issue: issues[index % issues.length]!,
              number: index + 100,
              design: index === 0,
            };
          }),
        );
        approvals.push(...batch);
      }
      const { result, statements } = yield* measured(channelStatuses(reader, fleet));
      if (count === 1) {
        const approvalId = approvals[0]!.decision.id;
        const detail = yield* decisionDetail(reader, approvalId);
        const badge = yield* channelRequestCounts(reader, fleet);
        expect(detail.canAnswer).toBe(true);
        expect({ page: result.items[0]?.actions.map(({ id }) => id), badge: badge.items }).toEqual({
          page: [approvalId],
          badge: [{ fleetId: fleet, count: 1 }],
        });
      }
      expect(result.items[0]?.actions).toHaveLength(count);
      if (count === 1) one = statements.length;
      if (count > 1) expect(statements).toHaveLength(one);
      previous = count;
    }

    const first = approvals[0]!;
    yield* verifyApprovalPreload(reader, first.decision, extra[0]!, first.metadata.reference);

    // One named reviewer across four projects exercises the candidate policy as well.
    yield* alter(sql`update projects set human_approval_approvers=${JSON.stringify({ spec: reader.id })}
      where organisation_id=${org} returning id`);
    const named = yield* measured(channelStatuses(reader, fleet));
    expect(named.result.items[0]?.actions).toHaveLength(50);
    yield* alter(
      sql`update project_documents set revision_number=2 where id=${approvals[0]!.document.id} returning id`,
    );
    yield* alter(
      sql`update issue_documents set type='design' where id=${approvals[1]!.document.id} returning id`,
    );
    yield* alter(
      sql`update project_documents set archived_at=created_at where id=${approvals[2]!.document.id} returning id`,
    );
    const { items } = yield* channelStatuses(reader, fleet);
    expect(items[0]?.actions.map((action) => action.reference).sort()).toEqual(
      Array.from({ length: 47 }, (_, i) => `D-${i + 103}-WEB`),
    );

    const archivedIssue = issues[3]!;
    const archived = approvals[3]!.decision;
    const custom = approvals[5]!;
    const typeId = crypto.randomUUID();
    const catalogued = { id: typeId, organisationId: org, name: "Runbook" };
    yield* onBackend({
      postgres: (db) => db.insert(postgres.projectDocumentTypes).values(catalogued),
      sqlite: ({ db }) =>
        db.insert(sqlite.projectDocumentTypes).values({
          ...catalogued,
          ...workflowStateNameValues(catalogued),
        }),
    });
    yield* alter(sql`update projects
      set human_approval_approvers=${JSON.stringify({ spec: reader.id, [typeId]: f.owner.id })}
      where id=${custom.decision.projectId} returning id`);
    yield* alter(sql`update project_documents set type_id=${typeId}
      where id=${custom.document.id} returning id`);
    yield* alter(
      sql`update issues set archived_at=created_at where id=${archivedIssue.id} returning id`,
    );
    expect((yield* decisionDetail(reader, archived.id)).canAnswer).toBe(false);
    expect((yield* decisionDetail(reader, custom.decision.id)).canAnswer).toBe(false);
    const remaining = approvals
      .slice(3)
      .map(({ decision }) => decision)
      .filter((d) => d.primaryIssueId !== archivedIssue.id && d.id !== custom.decision.id);
    const page = yield* channelStatuses(reader, fleet);
    const badge = yield* channelRequestCounts(reader, fleet);
    expect(page.items[0]?.actions.map(({ id }) => id).sort()).toEqual(
      remaining.map(({ id }) => id).sort(),
    );
    expect(badge.items).toEqual([{ fleetId: fleet, count: remaining.length }]);
    yield* alter(sql`delete from project_decisions where assignee_id=${reader.id} returning id`);
    yield* alter(sql`delete from project_documents where organisation_id=${org} returning id`);
    yield* alter(sql`delete from project_document_types where id=${typeId} returning id`);
    yield* alter(
      sql`update projects set human_approval_approvers='{}' where id=${f.project.id} returning id`,
    );
    yield* Effect.forEach(extra, removeProject);
    yield* alter(sql`delete from users where id=${reader.id} returning id`);
  });
}

const question = (assigneeId: string, issue?: { id: string; identifier: string }): SavedAsk => ({
  id: crypto.randomUUID(),
  assigneeId,
  kind: "question",
  reference: issue?.identifier ?? "channel",
  title: "Which date?",
  origin: "fixture",
  issueId: issue?.id ?? null,
  issue: issue?.identifier ?? null,
  createdAt: "2026-01-02T00:00:00.000Z",
});

const saveAsks = (org: string, fleet: string, actions: RequestLedger["actions"]) =>
  onBackend({
    postgres: (db) => storeRequests({ backend: "postgres", db }, org, fleet, null, { actions }),
    sqlite: ({ db }) =>
      db.transaction((tx) =>
        storeRequests({ backend: "sqlite", db: tx }, org, fleet, null, { actions }),
      ),
  });

function verifyFleetCounts(f: ReturnType<typeof fixture>, owner: Member, admiral: Member) {
  return Effect.gen(function* () {
    const org = owner.organisationId;
    const fleet = f.fleet.id;
    const fleets = [fleet, ...Array.from({ length: 4 }, () => crypto.randomUUID())];
    const second = fleets[1]!;
    const third = fleets[2]!;
    for (const [i, id] of fleets.slice(1).entries()) {
      yield* alter(sql`insert into fleets (id, organisation_id, slug, name)
        values (${id}, ${org}, ${`fleet-${i}`}, ${`Fleet ${i}`}) returning id`);
      yield* alter(sql`insert into initiative_fleets (organisation_id, initiative_id, fleet_id)
        values (${org}, ${f.initiative.id}, ${id}) returning fleet_id`);
    }
    const extraIssues = fleets.slice(1).map((_, index) => ({
      ...f.issue,
      id: crypto.randomUUID(),
      number: index + 2,
      identifier: `WEB-${index + 2}`,
    }));
    yield* onBackend({
      postgres: (db) => db.insert(postgres.issues).values(extraIssues),
      sqlite: ({ db }) =>
        db
          .insert(sqlite.issues)
          .values(extraIssues.map((issue) => ({ ...issue, ...issueTextValues(issue) }))),
    });
    const issues = [f.issue, ...extraIssues];
    const pulls = issues.map((_, index) => ({
      id: crypto.randomUUID(),
      organisationId: org,
      repository: "example/app",
      number: index + 8,
      title: "Change",
      state: "open" as const,
      isDraft: false,
      headBranch: "task",
      baseBranch: "main",
      githubUpdatedAt: new Date("2026-01-02T00:00:00Z"),
    }));
    yield* onBackend({
      postgres: (db) => db.insert(postgres.pullRequests).values(pulls),
      sqlite: ({ db }) => db.insert(sqlite.pullRequests).values(pulls),
    });
    const asks: SavedAsk[] = [];
    for (const [index, pull] of pulls.entries()) {
      const issue = issues[index]!;
      yield* alter(sql`insert into issue_pull_request_links
        (organisation_id, issue_id, pull_request_id, kind, sources)
        values (${org}, ${issue.id}, ${pull.id}, 'mentions', '[]') returning issue_id`);
      asks.push({
        ...question(owner.id, issue),
        kind: "merge",
        reference: `${pull.repository}#${pull.number}`,
        pullId: pull.id,
      });
    }
    let previous = 0;
    let withLinks = 0;
    for (const count of [0, 1, 2, 5]) {
      for (let i = previous; i < count; i++) yield* saveAsks(org, fleets[i]!, [asks[i]!]);
      const { result, statements } = yield* measured(channelRequestCounts(owner));
      expect(result.items).toHaveLength(fleets.length);
      expect(new Map(result.items.map(({ fleetId, count }) => [fleetId, count]))).toEqual(
        new Map(fleets.map((id, index) => [id, index < count ? 2 : 1])),
      );
      if (count === 1) withLinks = statements.length;
      if (count > 1) expect(statements).toHaveLength(withLinks);
      previous = count;
    }
    expect((yield* channelStatus(owner, fleet, {})).actions.map(({ id }) => id).sort()).toEqual(
      [f.decision.id, requestId(null, asks[0]!.id)].sort(),
    );
    for (const issue of extraIssues)
      yield* alter(sql`delete from issues where id=${issue.id} returning id`);
    yield* alter(sql`delete from channel_requests where organisation_id=${org} returning fleet_id`);
    yield* alter(
      sql`delete from initiative_fleets where initiative_id=${f.initiative.id} returning fleet_id`,
    );

    const reader = yield* channelReader(f, "Admiral");
    const observer = yield* channelReader(f, "Observer");
    const projectReader = yield* channelReader(f, "Project reader");
    const moved = crypto.randomUUID();
    const hidden = crypto.randomUUID();
    yield* alter(sql`insert into initiatives (id, organisation_id, owner_id, fleet_id, name) values
      (${moved}, ${org}, ${owner.id}, ${fleet}, 'Moved'),
      (${hidden}, ${org}, ${owner.id}, null, 'Hidden') returning id`);
    const movedIssue = yield* addProject(f, "MOVED", moved);
    const hiddenIssue = yield* addProject(f, "HIDDEN", hidden);
    const localIssue = yield* addProject(f, "LOCAL");
    yield* alter(sql`insert into initiative_memberships (organisation_id, initiative_id, user_id, role) values
      (${org}, ${f.initiative.id}, ${reader.id}, 'contributor'),
      (${org}, ${moved}, ${reader.id}, 'contributor'),
      (${org}, ${f.initiative.id}, ${observer.id}, 'viewer') returning user_id`);
    yield* alter(sql`insert into project_memberships (organisation_id, project_id, user_id, role)
      values (${org}, ${localIssue.projectId}, ${projectReader.id}, 'viewer') returning user_id`);
    yield* alter(sql`insert into fleet_access_grants (organisation_id, fleet_id, user_id, role) values
      (${org}, ${fleet}, ${reader.id}, 'admiral'),
      (${org}, ${second}, ${reader.id}, 'admiral'),
      (${org}, ${third}, ${reader.id}, 'admiral'),
      (${org}, ${fleet}, ${observer.id}, 'observer'),
      (${org}, ${fleet}, ${projectReader.id}, 'admiral') returning user_id`);
    const addressed = {
      ...question(reader.id),
      origin: requestOwner(fleet, admiral.id, "rearAdmiral", null),
    };
    const other = question(observer.id);
    const stale = question(reader.id, movedIssue);
    const local = question(reader.id, localIssue);
    const unrouted = question(reader.id);
    const direct = question(projectReader.id, localIssue);
    const neighbour = question(projectReader.id, f.issue);
    yield* saveAsks(org, fleet, [addressed, other, stale, local, direct, neighbour]);
    yield* saveAsks(org, third, [unrouted]);
    const directPage = yield* channelStatus(projectReader, fleet, {});
    expect(directPage.actions.map(({ id }) => id)).toEqual([requestId(null, direct.id)]);
    expect((yield* channelRequestCounts(projectReader, fleet)).items).toEqual([
      { fleetId: fleet, count: 1 },
    ]);
    const beforeMove = yield* measured(channelStatus(reader, fleet, {}));
    const beforeCount = yield* measured(channelRequestCounts(reader, fleet));
    expect(beforeMove.result.actions.map(({ id }) => id)).toContain(requestId(null, local.id));
    expect(beforeCount.result.items).toEqual([{ fleetId: fleet, count: 3 }]);
    const readsPulls = ({ statements }: { statements: string[] }) =>
      statements.some((statement) => statement.includes("join issue_pull_request_links"));
    expect([beforeMove, beforeCount].map(readsPulls)).toEqual([false, false]);

    const linkAsk = (ask: SavedAsk, issue: typeof localIssue) =>
      Effect.gen(function* () {
        const pull = pulls[0]!;
        yield* alter(sql`insert into project_repositories (organisation_id, project_id, repository)
          values (${org}, ${issue.projectId}, ${pull.repository}) returning project_id`);
        yield* alter(sql`insert into issue_pull_request_links
          (organisation_id, issue_id, pull_request_id, kind, sources)
          values (${org}, ${issue.id}, ${pull.id}, 'mentions', '[]') returning issue_id`);
        return {
          ...ask,
          kind: "merge" as const,
          reference: `${pull.repository}#${pull.number}`,
          pullId: pull.id,
        };
      });
    const localPull = yield* linkAsk(local, localIssue);
    yield* saveAsks(org, fleet, [addressed, other, stale, localPull]);
    const linkedCount = yield* measured(channelRequestCounts(reader, fleet));
    expect(linkedCount.result.items).toEqual([{ fleetId: fleet, count: 3 }]);
    expect(readsPulls(linkedCount)).toBe(true);
    yield* moveToProject(owner, localIssue, movedIssue.projectId);
    const afterMove = yield* measured(channelStatus(reader, fleet, {}));
    const afterCount = yield* measured(channelRequestCounts(reader, fleet));
    expect({
      page: afterMove.result.actions.map(({ id }) => id).sort(),
      badge: afterCount.result.items,
      pullReads: [afterMove, afterCount].map(readsPulls),
    }).toEqual({
      page: [requestId(null, addressed.id), requestId(null, stale.id)].sort(),
      badge: [{ fleetId: fleet, count: 2 }],
      pullReads: [false, false],
    });
    const routedPull = yield* linkAsk(stale, movedIssue);
    yield* saveAsks(org, fleet, [
      addressed,
      other,
      stale,
      { ...routedPull, id: crypto.randomUUID() },
    ]);
    expect((yield* channelRequestCounts(reader, fleet)).items).toEqual([
      { fleetId: fleet, count: 3 },
    ]);
    yield* alter(sql`update initiatives set fleet_id=${second} where id=${moved} returning id`);

    const decision = {
      ...f.decision,
      id: crypto.randomUUID(),
      identifier: "D-00002-MOVED",
      projectId: movedIssue.projectId,
      primaryIssueId: movedIssue.id,
      assigneeId: reader.id,
    };
    yield* insertDecisions([decision]);
    const approvals = yield* insertApprovals(f, reader, [
      { issue: movedIssue, projectId: f.project.id, number: 200 },
      { issue: f.issue, originalProjectId: hiddenIssue.projectId, number: 201 },
    ]);
    const first = yield* channelStatus(reader, fleet, {});
    expect(first.actions.map(({ id }) => id)).toEqual([requestId(null, addressed.id)]);
    const next = yield* channelStatus(reader, second, {});
    expect(next.actions.map(({ id }) => id)).toEqual([decision.id]);
    const rerouted = yield* measured(channelRequestCounts(reader));
    expect(rerouted.result.items).toEqual([
      { fleetId: fleet, count: first.actions.length },
      { fleetId: second, count: next.actions.length },
      { fleetId: third, count: 0 },
    ]);
    expect(readsPulls(rerouted)).toBe(false);
    for (const { decision: approval } of approvals) {
      const single = yield* decisionDetail(reader, approval.id);
      expect(single.canAnswer).toBe(false);
      expect(first.actions.some(({ id }) => id === approval.id)).toBe(single.canAnswer);
    }
    const observed = yield* measured(channelStatus(observer, fleet, {}));
    expect(observed.result.actions.map(({ id }) => id)).toEqual([requestId(null, other.id)]);
    expect(observed.statements.some((s) => s.includes("identifier as reference from issues"))).toBe(
      false,
    );
    expect(observed.statements.some((s) => s.includes("join issue_pull_request_links"))).toBe(
      false,
    );
    expect(yield* channelRequestCounts(observer)).toEqual({ items: [] });
    expect((yield* channelStatus(signed(admiral), fleet, {})).actions.map(({ id }) => id)).toEqual([
      addressed.id,
    ]);
    expect(yield* channelRequestCounts(signed(admiral))).toEqual({ items: [] });

    yield* alter(sql`delete from initiative_memberships
      where initiative_id=${moved} and user_id=${reader.id} returning user_id`);
    expect(yield* Effect.flip(channelStatus(reader, second, {}))).toMatchObject({ status: 404 });
    expect(
      (yield* channelRequestCounts(reader)).items.find(({ fleetId }) => fleetId === second)?.count,
    ).toBe(0);

    expect(yield* Effect.flip(channelStatus(reader, third, {}))).toMatchObject({ status: 404 });
    yield* alter(sql`update organisations set initiative_access_mode='organisation'
      where id=${org} returning id`);
    const unroutedPage = yield* channelStatus(reader, third, {});
    const unroutedBadge = yield* channelRequestCounts(reader, third);
    expect({
      page: unroutedPage.actions.map(({ id }) => id),
      badge: unroutedBadge.items,
    }).toEqual({ page: [requestId(null, unrouted.id)], badge: [{ fleetId: third, count: 1 }] });
    const unplaced = yield* addProject(f, "UNPLACED", null);
    const [transferred] = yield* insertApprovals(f, reader, [
      { issue: unplaced, projectId: movedIssue.projectId, number: 202 },
    ]);
    yield* moveToProject(owner, unplaced, movedIssue.projectId);
    const approvalId = transferred!.decision.id;
    expect((yield* decisionDetail(reader, approvalId)).canAnswer).toBe(true);
    const transferredPage = yield* channelStatus(reader, second, {});
    const transferredBadge = yield* channelRequestCounts(reader, second);
    expect({
      page: transferredPage.actions.map(({ id }) => id).sort(),
      badge: transferredBadge.items,
    }).toEqual({
      page: [decision.id, approvalId].sort(),
      badge: [{ fleetId: second, count: 2 }],
    });
    yield* alter(sql`update organisations set initiative_access_mode='scoped'
      where id=${org} returning id`);
    yield* alter(sql`delete from project_decisions where assignee_id=${reader.id} returning id`);
    yield* alter(sql`delete from project_documents where organisation_id=${org} returning id`);
    yield* alter(sql`delete from channel_requests where organisation_id=${org} returning fleet_id`);
    yield* alter(sql`delete from github_pull_requests where organisation_id=${org} returning id`);
    yield* alter(
      sql`delete from users where id in (${reader.id}, ${observer.id}, ${projectReader.id}) returning id`,
    );
    yield* removeProject(unplaced);
    yield* removeProject(localIssue);
    yield* removeProject(movedIssue);
    yield* removeProject(hiddenIssue);
    yield* alter(sql`delete from initiatives where id in (${moved}, ${hidden}) returning id`);
    for (const id of fleets.slice(1))
      yield* alter(sql`delete from fleets where id=${id} returning id`);
  });
}

const moveIssue = (id: string, stateId: string, updatedAt: Date) =>
  onBackend({
    postgres: (db) =>
      db.update(postgres.issues).set({ stateId, updatedAt }).where(eq(postgres.issues.id, id)),
    sqlite: ({ db }) =>
      db.update(sqlite.issues).set({ stateId, updatedAt }).where(eq(sqlite.issues.id, id)),
  });
function verifyCutoff(f: ReturnType<typeof fixture>, owner: Member, admiral: Member) {
  return Effect.gen(function* () {
    const fleet = f.fleet.id;
    const officer = signed(admiral);
    const check = (refresh = false) =>
      reconcileChannelStatus(officer, fleet, {
        intervalMinutes: 240,
        refresh,
        expectedFleetId: fleet,
        expectedOfficerId: officer.id,
        expectedShipId: null,
      });
    const read = () => channelStatus(owner, fleet, {});
    const project = {
      ...f.project,
      id: crypto.randomUUID(),
      key: "LIB",
      defaultStateId: crypto.randomUUID(),
    };
    const started = { ...f.states[0]!, projectId: project.id, id: project.defaultStateId };
    const done = { ...f.states[1]!, projectId: project.id, id: crypto.randomUUID() };
    const prerequisite = {
      ...f.issue,
      id: crypto.randomUUID(),
      projectId: project.id,
      stateId: started.id,
      identifier: "LIB-1",
      assigneeId: null,
    };
    try {
      yield* onBackend({
        postgres: (db) => db.insert(postgres.projects).values(project),
        sqlite: ({ db }) => db.insert(sqlite.projects).values(project),
      });
      yield* onBackend({
        postgres: (db) => db.insert(postgres.states).values([started, done]),
        sqlite: ({ db }) =>
          db
            .insert(sqlite.states)
            .values(
              [started, done].map((state) => ({ ...state, ...workflowStateNameValues(state) })),
            ),
      });
      yield* onBackend({
        postgres: (db) => db.insert(postgres.issues).values(prerequisite),
        sqlite: ({ db }) =>
          db.insert(sqlite.issues).values({ ...prerequisite, ...issueTextValues(prerequisite) }),
      });
      yield* alter(sql`insert into issue_relations (organisation_id, source_id, target_id, kind)
        values (${owner.organisationId}, ${prerequisite.id}, ${f.issue.id}, 'blocks') returning source_id`);
      const initial = yield* check();
      const tick = Date.parse(initial.nextDueAt!);
      expect((yield* read()).current?.phase).toBe("blocked");
      // The unassigned prerequisite belongs to a different shared project.
      // Its late completion must not release WEB-1 at the earlier boundary.
      setSystemTime(tick + minute);
      yield* moveIssue(prerequisite.id, done.id, new Date());
      const malformed = {
        organisationId: owner.organisationId,
        issueId: prerequisite.id,
        kind: "issue.changed",
        data: { removedIssueIds: "unexpected text" },
        createdAt: new Date(),
      };
      yield* onBackend({
        postgres: (db) => db.insert(postgres.issueActivity).values(malformed),
        sqlite: ({ db }) => db.insert(sqlite.issueActivity).values(malformed),
      });
      const delayed = yield* check();
      expect(delayed.changed).toBe(false);
      expect((yield* read()).current?.phase).toBe("blocked");
      expect(delayed.workVersion).toBe(fence(yield* channelStatus(officer, fleet, {})).workVersion);
      setSystemTime(tick + 240 * minute);
      const next = yield* check();
      expect(next.changed).toBe(true);
      expect((yield* read()).current?.phase).toBe("started");

      // A late issue change stays out of the scheduled summary but is
      // eligible for the admiral's immediate refresh.
      setSystemTime(Date.parse(next.nextDueAt!) + minute);
      yield* moveIssue(f.issue.id, f.completed, new Date());
      expect((yield* check()).changed).toBe(false);
      expect((yield* read()).current?.phase).toBe("started");
      expect((yield* check(true)).changed).toBe(true);
      expect((yield* read()).current?.body).toContain("Completed WEB-1.");

      // Older publications have no per-issue observations. Withhold an
      // uncertain start until the next boundary instead of declaring it ready.
      const [stored] = yield* alter<{ maintenance: string }>(
        sql`select maintenance from channel_statuses where channel_key='starbase' order by revision desc limit 1`,
      );
      const legacy: Maintenance = JSON.parse(stored!.maintenance);
      delete legacy.observations;
      yield* alter(sql`update channel_statuses set maintenance=${JSON.stringify(legacy)}
        where channel_key='starbase' returning revision`);
      setSystemTime(tick + 721 * minute);
      yield* moveIssue(f.issue.id, f.issue.stateId, new Date());
      const unknown = yield* check();
      expect((yield* read()).current?.phase).toBe("unavailable");
      setSystemTime(Date.parse(unknown.nextDueAt!));
      yield* check();
      expect((yield* read()).current?.phase).toBe("started");

      // Moving the prerequisite project outside the shared audience retires
      // the old blocker observation even if the target is edited late.
      yield* moveIssue(prerequisite.id, started.id, new Date());
      const blocked = yield* check(true);
      expect((yield* read()).current?.phase).toBe("blocked");
      setSystemTime(Date.parse(blocked.nextDueAt!) + minute);
      yield* alter(sql`update projects set initiative_id=null where id=${project.id} returning id`);
      yield* moveIssue(f.issue.id, f.issue.stateId, new Date());
      yield* check();
      expect((yield* read()).current?.phase).toBe("unavailable");
      yield* check(true);
      expect((yield* read()).current?.phase).toBe("started");
      yield* verifyPersonalVisibility(f, officer, project.id, prerequisite.id);
    } finally {
      setSystemTime();
      yield* moveIssue(f.issue.id, f.issue.stateId, new Date());
      yield* alter(sql`delete from issues where id=${prerequisite.id} returning id`);
      yield* alter(sql`delete from workflow_states where project_id=${project.id} returning id`);
      yield* alter(sql`delete from projects where id=${project.id} returning id`);
      yield* alter(sql`delete from channel_statuses returning revision`);
      yield* alter(sql`delete from channel_requests returning channel_key`);
    }
  });
}

// The prerequisite project starts outside this fleet. Its issue is assigned
// to the recipient throughout each attempt, so only project visibility changes.
function verifyPersonalVisibility(
  f: ReturnType<typeof fixture>,
  officer: Member,
  projectId: string,
  issueId: string,
) {
  return Effect.gen(function* () {
    const fleet = f.fleet.id;
    const org = f.organisation.id;
    const reader = {
      ...f.owner,
      id: crypto.randomUUID(),
      subject: "scoped-reader",
      role: "member" as const,
    };
    const ask = (assigneeId: string) =>
      Effect.gen(function* () {
        const view = yield* channelStatus(officer, fleet, {});
        return yield* reconcileChannelStatus(officer, fleet, {
          intervalMinutes: 240,
          briefing: {
            ...fence(view),
            headline: "",
            body: "",
            nextStep: "",
            confirmed: false,
            issueReferences: ["LIB-1"],
            actions: [
              {
                kind: "question",
                id: crypto.randomUUID(),
                title: "Can we release?",
                reference: "LIB-1",
                assigneeId,
              },
            ],
          },
        });
      });
    const grant = (id: string) =>
      alter(sql`insert into project_memberships (organisation_id, project_id, user_id, role)
        values (${org}, ${id}, ${reader.id}, 'viewer') returning user_id`);

    yield* alter(sql`update issues set assignee_id=${f.owner.id} where id=${issueId} returning id`);
    expect(yield* Effect.flip(ask(f.owner.id))).toMatchObject({ status: 400 });
    yield* alter(
      sql`update projects set initiative_id=${f.initiative.id} where id=${projectId} returning id`,
    );
    yield* onBackend({
      postgres: (db) => db.insert(postgres.users).values(reader),
      sqlite: ({ db }) => db.insert(sqlite.users).values(reader),
    });
    yield* alter(sql`insert into fleet_access_grants (organisation_id, fleet_id, user_id, role)
      values (${org}, ${fleet}, ${reader.id}, 'admiral') returning user_id`);
    yield* grant(f.project.id);
    yield* alter(sql`update issues set assignee_id=${reader.id} where id=${issueId} returning id`);
    expect(yield* Effect.flip(ask(reader.id))).toMatchObject({ status: 400 });
    yield* grant(projectId);
    expect(yield* ask(reader.id)).toMatchObject({ changed: false });
    yield* alter(sql`update issues set assignee_id=null where id=${issueId} returning id`);
    yield* alter(sql`delete from users where id=${reader.id} returning id`);
  });
}

function verifyBatch(owner: Member, admiral: Member) {
  return Effect.gen(function* () {
    const fleet = admiral.agentFleetId!;
    const current = () => channelStatus(signed(admiral), fleet, {}).pipe(Effect.map(fence));
    const post = (briefing?: Publication) =>
      reconcileChannelStatus(signed(admiral), fleet, { intervalMinutes: 240, briefing });
    const due = Date.now() - 1;
    yield* alter(
      sql`update channel_statuses set next_due_at=${due} where channel_key='starbase' returning revision`,
    );
    const beforeTurn = yield* channelStatus(owner, fleet, {});
    const turn = {
      intervalMinutes: 240,
      beginTurn: true,
      operationId: crypto.randomUUID(),
      ...(yield* current()),
    };
    const started = yield* reconcileChannelStatus(signed(admiral), fleet, turn);
    expect(started).toMatchObject({
      changed: false,
      revision: beforeTurn.current?.revision,
      nextDueAt: new Date(due).toISOString(),
    });
    expect(yield* reconcileChannelStatus(signed(admiral), fleet, turn)).toEqual(started);
    expect((yield* channelStatus(owner, fleet, {})).current).toEqual(beforeTurn.current);
    const request = {
      id: crypto.randomUUID(),
      assigneeId: owner.id,
      kind: "approval" as const,
      reference: "channel",
      title: "Confirm timing",
      threadRootId: "starbase-root",
    };
    const result = yield* post({
      ...(yield* current()),
      headline: "",
      body: "",
      nextStep: "",
      confirmed: false,
      issueReferences: [],
      actions: [request],
    });
    expect(result).toMatchObject({ changed: false, nextDueAt: new Date(due).toISOString() });
    expect((yield* channelStatus(owner, fleet, {})).actions).toContainEqual(
      expect.objectContaining({
        id: `request:starbase:${request.id}`,
        shipId: null,
        threadRootId: request.threadRootId,
      }),
    );
    yield* alter(
      sql`update channel_statuses set headline='Release checks passed.' where channel_key<>'starbase' returning revision`,
    );
    expect((yield* post()).changed).toBe(true);
    const note = {
      headline: "Waiting for the release window.",
      body: "Build complete.",
      nextStep: "Hold the release.",
    };
    yield* post({
      ...(yield* current()),
      ...note,
      confirmed: true,
      issueReferences: [],
      resolve: [request.id],
    });
    expect(
      (yield* channelStatus(owner, fleet, {})).actions.some(
        (a) => a.id === `request:starbase:${request.id}`,
      ),
    ).toBe(false);
    yield* alter(
      sql`update channel_statuses set next_due_at=${due} where channel_key='starbase' returning revision`,
    );
    yield* alter(
      sql`update channel_statuses set headline='A new update.', next_step='Release now.' where channel_key<>'starbase' returning revision`,
    );
    expect((yield* post()).changed).toBe(true);
    const generated = (yield* channelStatus(owner, fleet, {})).current!;
    expect(generated).toMatchObject({
      headline: "A new update.",
      body: "Earlier fleet note (historical only): Waiting for the release window. Build complete. Hold the release.",
      nextStep: "Release now.",
      generated: true,
    });
    expect((yield* channelStatus(signed(admiral), fleet, {})).current).toMatchObject({
      ...note,
      generated: false,
    });
    expect((yield* post()).changed).toBe(false);
    // A replacement must retire only the reader's instruction.
    yield* alter(
      sql`update channel_statuses set next_step='Pause.' where channel_key<>'starbase' returning revision`,
    );
    expect((yield* channelStatus(owner, fleet, {})).current).toEqual({
      ...generated,
      nextStep: "",
    });
    expect((yield* channelStatus(signed(admiral), fleet, {})).current).toMatchObject(note);
    yield* post({
      ...(yield* current()),
      headline: "Release",
      body: "work ".repeat(59).trim(),
      nextStep: "",
      confirmed: true,
      issueReferences: [],
    });
    const bounded = (yield* channelStatus(owner, fleet, {})).current!;
    expect(bounded.body).toContain("A new update.");
    expect(fitBriefing(bounded).headline).toBe("Release");
    expect((yield* channelStatus(owner, fleet, {})).history[0]).toEqual(generated);
    expect((yield* channelStatus(signed(admiral), fleet, {})).history[0]).toMatchObject({
      ...note,
      generated: false,
    });
    yield* alter(
      sql`update channel_statuses set next_step='Publish.' where channel_key<>'starbase' returning revision`,
    );
    yield* reconcileChannelStatus(signed(admiral), fleet, { intervalMinutes: 240, refresh: true });
    expect((yield* channelStatus(owner, fleet, {})).current).toMatchObject({
      headline: "A new update.",
      nextStep: "Publish.",
      body: "",
      generated: true,
    });
    expect((yield* channelStatus(signed(admiral), fleet, {})).current?.body).toBe(
      "work ".repeat(59).trim(),
    );
  });
}
function verifyOfficer(
  owner: Member,
  admiral: Member,
  captain: Member,
  f: ReturnType<typeof fixture>,
) {
  return Effect.gen(function* () {
    const fleet = admiral.agentFleetId!;
    const shipId = captain.agentShipId!;
    const officer = () => channelStatus(signed(captain), fleet, { shipId }).pipe(Effect.map(fence));
    type Draft = Omit<Publication, "audienceVersion" | "workVersion">;
    const publish = (briefing: Publication) =>
      reconcileChannelStatus(signed(captain), fleet, { briefing });
    const post = (draft: Draft) =>
      officer().pipe(Effect.flatMap((current) => publish({ ...current, ...draft })));
    const read = () => channelStatus(owner, fleet, { shipId });
    const starbase = () => channelStatus(owner, fleet, {});
    const schedule = () => reconcileChannelStatus(signed(admiral), fleet, { intervalMinutes: 240 });
    const rejected = {
      ...signed(captain),
      keyCredential: { id: crypto.randomUUID(), scopes: ["api" as const] },
    };
    expect(yield* Effect.flip(reconcileChannelStatus(rejected, fleet, {}))).toMatchObject({
      status: 403,
    });
    const reference = "example/app#9";
    const assigneeId = owner.id;
    const merge = {
      id: crypto.randomUUID(),
      assigneeId,
      reference,
      kind: "merge" as const,
      title: "Merge the change",
    };
    const review = {
      ...merge,
      id: crypto.randomUUID(),
      kind: "review" as const,
      title: "Review the change",
      reviewerLogin: "reviewer",
    };
    const manual = {
      ...merge,
      id: crypto.randomUUID(),
      kind: "question" as const,
      title: "When can we ship?",
      reference: "channel",
    };
    const base = {
      headline: "The change is ready.",
      body: "All checks passed.",
      nextStep: "Publish after merge.",
      confirmed: true,
      issueReferences: ["WEB-1"],
    };
    const first = { ...base, baseRevision: null, actions: [merge, review, manual] };
    const bad = (input: Draft) =>
      Effect.gen(function* () {
        expect(yield* Effect.flip(post(input))).toMatchObject({ status: 400 });
      });
    const sha = "a".repeat(40);
    const closedAt = new Date().toISOString();
    const rawPull = (
      state: "open" | "closed",
      head = sha,
      merged = true,
      updatedAt = state === "open" ? "2026-01-03T10:00:00Z" : closedAt,
    ) => ({
      number: 9,
      title: "WEB-1 review",
      body: null,
      user: null,
      head: { ref: "task", sha: head },
      base: { ref: "main" },
      state,
      draft: false,
      updated_at: updatedAt,
      merged_at: state === "open" || !merged ? null : closedAt,
      closed_at: null,
    });
    const observe = (state: "open" | "closed", head = sha, merged = true, updatedAt?: string) =>
      recordPullRequestEvent(
        {
          repository: { full_name: "example/app" },
          pull_request: Option.getOrThrow(decodePull(rawPull(state, head, merged, updatedAt))),
        },
        owner.organisationId,
      );
    const verdict = (commit_id: string, state: string, login = "reviewer") =>
      recordReview(owner.organisationId, "example/app", 9, {
        id: 20,
        commit_id,
        state,
        user: { login },
        submitted_at: { epochMilliseconds: Date.now() - 1_000 },
      });
    // Before publication a private request and turn start must leave the
    // public page empty, even when the response is lost and retried.
    const expectBadge = () =>
      Effect.gen(function* () {
        const page = yield* starbase();
        const badge = yield* channelRequestCounts(owner, fleet);
        expect(badge.items).toEqual([{ fleetId: fleet, count: page.actions.length }]);
      });
    const emptyPage = yield* measured(read());
    const empty = emptyPage.result;
    const readsWork = (statement: string) => statement.includes('as "lastClosure"');
    expect(emptyPage.statements.some(readsWork)).toBe(false);
    // No officer ledger yet. The batched decision path must count this ask.
    expect(
      (yield* channelRequestCounts(owner)).items.find((item) => item.fleetId === fleet),
    ).toMatchObject({ count: 1 });
    expect((yield* starbase()).freshness).toBe("empty");
    yield* alter(sql`update users set active=false where id=${admiral.id} returning id`);
    expect(yield* starbase()).toMatchObject({ freshness: "unverified", enabled: false });
    yield* alter(sql`update users set active=true where id=${admiral.id} returning id`);
    const ask = {
      ...(yield* officer()),
      headline: "",
      body: "",
      nextStep: "",
      confirmed: false,
      issueReferences: [],
      actions: [manual],
    };
    const privateReceipt = yield* publish(ask);
    expect(privateReceipt).toMatchObject({ changed: false, revision: null });
    expect(yield* publish(ask)).toEqual(privateReceipt);
    expect(yield* officer()).toMatchObject({
      baseRevision: privateReceipt.baseRevision,
      workVersion: privateReceipt.workVersion,
    });
    expect(yield* read()).toMatchObject({
      enabled: false,
      current: null,
      history: [],
      freshness: "empty",
    });
    expect((yield* read()).actions.some((a) => a.title === manual.title)).toBe(true);
    const start = { ...(yield* officer()), beginTurn: true, operationId: crypto.randomUUID() };
    const turnReceipt = yield* reconcileChannelStatus(signed(captain), fleet, start);
    expect(turnReceipt).toMatchObject({ changed: false, revision: null });
    expect(yield* reconcileChannelStatus(signed(captain), fleet, start)).toEqual(turnReceipt);
    expect(yield* Effect.flip(publish(ask))).toMatchObject({ status: 409 });
    yield* publish({ ...ask, ...(yield* officer()), actions: [], resolve: [manual.id] });
    expect(yield* read()).toEqual(empty);
    yield* alter(sql`delete from channel_requests returning channel_key`);
    yield* bad(first);
    const stale = yield* officer();
    yield* verdict(sha, "approved", "early");
    yield* observe("open");
    yield* bad({ ...first, headline: "word ".repeat(61).trim() });
    yield* bad({ ...first, body: "See https://github.com/example/private/pull/42" });
    yield* bad({ ...first, body: "See example/private#42" });
    yield* bad({ ...first, issueReferences: ["OTHER-1"] });
    yield* bad({ ...first, actions: [{ ...manual, assigneeId: captain.id }] });
    expect(yield* Effect.flip(publish({ ...stale, ...first }))).toMatchObject({ status: 409 });
    yield* bad({ ...first, actions: [{ ...review, reviewerLogin: "early" }] });
    const original = { ...(yield* officer()), ...first };
    const receipt = yield* publish(original);
    expect(receipt.changed).toBe(true);
    expect(yield* publish(original)).toEqual(receipt);
    expect(yield* read()).toMatchObject({
      current: { generated: false, headline: base.headline },
      baseRevision: null,
      confirmed: true,
    });
    expect((yield* starbase()).actions).toHaveLength(4);
    yield* alter(sql`update users set version=version+1 where id=${captain.id} returning id`);
    expect((yield* channelStatus(signed(captain), fleet, { shipId })).actions).toHaveLength(3);
    const pending = yield* officer();
    yield* alter(sql`update project_decisions set status='accepted' returning id`);
    expect((yield* read()).confirmed).toBe(false);
    expect(yield* Effect.flip(publish({ ...base, ...pending }))).toMatchObject({ status: 409 });
    yield* alter(sql`update project_decisions set status='proposed' returning id`);
    yield* alter(sql`update issues set assignee_id=${admiral.id} returning id`);
    expect((yield* starbase()).actions).toHaveLength(4);
    expect((yield* read()).actions.some((a) => a.title === merge.title)).toBe(true);
    yield* alter(sql`update issues set assignee_id=null returning id`);
    expect((yield* starbase()).actions.some((a) => a.title === merge.title)).toBe(true);
    yield* alter(sql`update issues set assignee_id=${owner.id} returning id`);
    expect((yield* read()).actions.some((a) => a.title === merge.title)).toBe(true);
    yield* alter(sql`update issues set assignee_id=${captain.id} returning id`);
    expect((yield* channelStatus(signed(admiral), fleet, { shipId })).actions).toHaveLength(0);
    expect((yield* channelStatus(signed(captain), fleet, { shipId })).actions).toHaveLength(3);
    yield* schedule();
    expect(yield* starbase()).toMatchObject({
      confirmed: false,
      current: { headline: base.headline, generated: true },
    });
    const assignment = {
      expectedOfficerId: captain.id,
      expectedFleetId: fleet,
      expectedShipId: shipId,
    };
    const renew = (override: Partial<typeof assignment> = {}) =>
      reconcileChannelStatus(signed(captain), fleet, { ...assignment, ...override });
    expect(yield* Effect.flip(renew({ expectedOfficerId: admiral.id }))).toMatchObject({
      status: 409,
    });
    expect(yield* Effect.flip(renew({ expectedFleetId: crypto.randomUUID() }))).toMatchObject({
      status: 409,
    });
    expect(yield* Effect.flip(renew({ expectedShipId: crypto.randomUUID() }))).toMatchObject({
      status: 409,
    });
    expect(yield* renew()).toMatchObject(yield* officer());
    const previous = yield* channelStatus(signed(captain), fleet, { shipId });
    yield* reconcileChannelStatus(signed(captain), fleet, {
      beginTurn: true,
      ...fence(previous),
    });
    yield* reconcileChannelStatus(signed(captain), fleet, {});
    expect(yield* read()).toMatchObject({
      confirmed: false,
      baseRevision: null,
      current: { revision: 1, headline: base.headline },
      history: [],
    });
    expect(yield* Effect.flip(post({ ...base, baseRevision: 1 }))).toMatchObject({ status: 409 });
    yield* bad({ ...base, baseRevision: 2, resolve: [merge.id] });
    yield* post({ ...base, baseRevision: 2, body: "The audit check passed." });
    expect((yield* read()).actions).toHaveLength(4);
    yield* verdict("b".repeat(40), "approved");
    yield* verdict(sha, "approved", "someone-else");
    expect((yield* read()).actions).toHaveLength(4);
    yield* verdict(sha, "approved");
    expect((yield* read()).actions).toHaveLength(3);
    yield* post({ ...base, baseRevision: 3, body: "The audit check passed." });
    expect((yield* read()).actions).toHaveLength(3);
    const pollState = githubPollState(
      githubConfig({ GITHUB_ORGANISATION_ID: owner.organisationId }),
    );
    yield* pollGitHubPass(pollState, owner.organisationId, {
      async pulls() {
        throw new Error("unavailable");
      },
    });
    expect(yield* read()).toMatchObject({ confirmed: false, freshness: "unverified" });
    expect((yield* starbase()).actions).toHaveLength(4);
    yield* pollGitHubPass(pollState, owner.organisationId, {
      async pulls() {
        throw new Error("githubHttp404");
      },
    });
    expect(yield* read()).toMatchObject({
      current: null,
      confirmed: false,
      freshness: "unverified",
    });
    expect((yield* read()).actions.map((a) => a.kind).sort()).toEqual(["decision", "question"]);
    yield* pollGitHubPass(pollState, owner.organisationId, {
      async pulls() {
        return { rows: [], next: false };
      },
    });
    expect((yield* read()).actions).toHaveLength(3);
    const active = yield* SelectedDatabase;
    const submittedAt = Date.now() - 1_000;
    const refresh = (race = false) =>
      pollGitHubPass(pollState, owner.organisationId, {
        async pulls() {
          return { rows: [], next: false };
        },
        async requestEvidence() {
          if (race)
            await Effect.runPromise(
              observe("open", "c".repeat(40)).pipe(Effect.provideService(SelectedDatabase, active)),
            );
          return {
            pull: rawPull("open"),
            reviews: [
              {
                id: 20,
                commit_id: sha,
                state: "APPROVED",
                user: { login: "reviewer" },
                submitted_at: new Date(submittedAt).toISOString(),
              },
            ],
          };
        },
      });
    try {
      setSystemTime(submittedAt + 2 * minute);
      expect((yield* read()).actions).toHaveLength(3);
      setSystemTime(submittedAt + 4 * minute);
      yield* reconcileChannelStatus(signed(captain), fleet, {});
      expect((yield* read()).actions).toHaveLength(4);
      expect((yield* read()).freshness).toBe("unverified");
      yield* expectBadge();
      yield* refresh();
      expect((yield* read()).actions).toHaveLength(3);
      setSystemTime(submittedAt + 5 * minute);
      yield* refresh(true);
      expect((yield* read()).actions).toHaveLength(4);
      setSystemTime(submittedAt + 6 * minute);
      yield* refresh();
      expect((yield* read()).actions).toHaveLength(3);
    } finally {
      setSystemTime();
    }

    yield* verdict(sha, "dismissed");
    expect((yield* read()).actions).toHaveLength(4);
    yield* alter(sql`update issue_pull_request_links set active=false returning issue_id`);
    expect(yield* read()).toMatchObject({
      current: null,
      history: [],
      confirmed: false,
      freshness: "unverified",
    });
    expect((yield* starbase()).current).toBeNull();
    yield* expectBadge();
    expect((yield* read()).actions.map((a) => a.kind).sort()).toEqual(["decision", "question"]);
    yield* alter(sql`update issue_pull_request_links set active=true returning issue_id`);
    yield* alter(
      sql`update project_repositories set repository='example/other' returning repository`,
    );
    expect((yield* read()).actions.map((a) => a.kind).sort()).toEqual(["decision", "question"]);
    yield* alter(
      sql`update project_repositories set repository='example/app' returning repository`,
    );
    const draft = yield* officer();
    yield* alter(sql`update issues set version=version+1 returning id`);
    expect(yield* Effect.flip(publish({ ...base, ...draft }))).toMatchObject({ status: 409 });
    yield* alter(sql`update project_decisions set status='accepted' returning id`);
    expect((yield* starbase()).actions.map((a) => a.kind).sort()).toEqual([
      "merge",
      "question",
      "review",
    ]);
    const now = Date.now();
    try {
      setSystemTime(now);
      yield* observe("closed", sha, false);
      setSystemTime(now + 2 * minute);
      expect((yield* read()).actions.map((a) => a.kind)).toEqual(["question"]);
      setSystemTime(now + 4 * minute);
      yield* reconcileChannelStatus(signed(captain), fleet, {});
      const closed = yield* read();
      expect(closed.actions.map((a) => a.kind)).toEqual(["question"]);
      // Old or equally dated open deliveries cannot restore a closed request.
      yield* observe("open");
      yield* observe("open", sha, false, closedAt);
      expect((yield* read()).actions).toEqual(closed.actions);
      yield* pollGitHubPass(pollState, owner.organisationId, {
        async pulls() {
          throw new Error("offline");
        },
      });
      expect((yield* read()).freshness).toBe("unverified");
      expect((yield* read()).actions).toEqual(closed.actions);
      expect((yield* starbase()).actions).toEqual(closed.actions);
      yield* pollGitHubPass(pollState, owner.organisationId, {
        async pulls() {
          return { rows: [], next: false };
        },
      });
      setSystemTime(now + 7 * minute);
      yield* observe("open", sha, false, new Date(now + minute).toISOString());
      expect((yield* read()).actions.map((a) => a.kind).sort()).toEqual([
        "merge",
        "question",
        "review",
      ]);
      yield* observe("closed", sha, false);
      expect((yield* starbase()).actions.map((a) => a.kind).sort()).toEqual([
        "merge",
        "question",
        "review",
      ]);
    } finally {
      setSystemTime();
    }
    yield* observe("closed", sha, true, new Date(now + 2 * minute).toISOString());
    expect((yield* read()).confirmed).toBe(false);
    expect((yield* read()).actions.map((a) => a.kind)).toEqual(["question"]);
    yield* expectBadge();
    yield* pollGitHubPass(pollState, owner.organisationId, {
      async pulls() {
        throw new Error("offline");
      },
    });
    expect((yield* read()).actions.map((a) => a.kind)).toEqual(["question"]);
    expect((yield* starbase()).actions.map((a) => a.kind)).toEqual(["question"]);
    yield* pollGitHubPass(pollState, owner.organisationId, {
      async pulls() {
        return { rows: [], next: false };
      },
    });
    yield* alter(sql`update project_decisions set status='proposed' returning id`);
    expect((yield* starbase()).actions.map((a) => a.kind).sort()).toEqual(["decision", "question"]);
    expect(
      (yield* channelRequestCounts(owner)).items.find((item) => item.fleetId === fleet),
    ).toMatchObject({ count: 2 });
    const before = (yield* read()).current;
    yield* post({
      ...base,
      body: "The audit check passed.",
      baseRevision: 4,
      resolve: [manual.id],
    });
    expect((yield* read()).current).toEqual(before);
    expect((yield* starbase()).actions.map((a) => a.kind)).toEqual(["decision"]);
    expect(
      (yield* channelRequestCounts(owner)).items.find((item) => item.fleetId === fleet),
    ).toMatchObject({ count: 1 });
    expect((yield* read()).actions.map((a) => a.kind)).toEqual(["decision"]);
    yield* reconcileChannelStatus(signed(admiral), fleet, { intervalMinutes: 240, refresh: true });
    yield* verifyBatch(owner, admiral);
    yield* publish({
      ...base,
      ...(yield* officer()),
      nextStep: "Await D-00001-WEB.",
      actions: [manual],
    });
    const old = yield* officer();
    yield* alter(sql`update project_decisions set version=version+1 returning id`);
    expect((yield* read()).current).toBeNull();
    yield* publish({ ...base, ...(yield* officer()) });
    expect((yield* read()).history.some((row) => row.nextStep.includes("D-00001-WEB"))).toBe(false);
    const queued = yield* officer();
    yield* alter(sql`update users set active=false where id=${captain.id} returning id`);
    expect((yield* read()).actions.some((a) => a.title === manual.title)).toBe(true);
    expect((yield* starbase()).current).toBeNull();
    yield* alter(sql`update users set active=true where id=${captain.id} returning id`);
    expect(yield* Effect.flip(publish({ ...base, ...queued }))).toMatchObject({ status: 409 });
    expect(yield* Effect.flip(publish({ ...base, ...old }))).toMatchObject({ status: 409 });
    const restored = yield* channelStatus(signed(captain), fleet, { shipId });
    expect(restored.actions.some((a) => a.title === manual.title)).toBe(true);
    expect((yield* channelStatus(signed(admiral), fleet, { shipId })).actions).toHaveLength(0);
    yield* verifyIssueCorrection(f, owner, captain, manual, base);
    yield* alter(sql`delete from channel_requests returning channel_key`);
  });
}

function verifyIssueCorrection(
  f: ReturnType<typeof fixture>,
  owner: Member,
  captain: Member,
  manual: NonNullable<Publication["actions"]>[number],
  base: Pick<Publication, "headline" | "body" | "nextStep" | "confirmed" | "issueReferences">,
) {
  return Effect.gen(function* () {
    const fleet = f.fleet.id;
    const shipId = f.ship.id;
    const read = () => channelStatus(owner, fleet, { shipId });
    const officer = () => channelStatus(signed(captain), fleet, { shipId }).pipe(Effect.map(fence));
    const publish = (briefing: Publication) =>
      reconcileChannelStatus(signed(captain), fleet, { briefing });
    const other = { ...f.owner, id: crypto.randomUUID(), subject: "another-reader" };
    const issue = {
      ...f.issue,
      id: crypto.randomUUID(),
      number: 2,
      identifier: "WEB-2",
      assigneeId: owner.id,
    };
    yield* onBackend({
      postgres: (db) => db.insert(postgres.users).values(other),
      sqlite: ({ db }) => db.insert(sqlite.users).values(other),
    });
    yield* onBackend({
      postgres: (db) => db.insert(postgres.issues).values(issue),
      sqlite: ({ db }) => db.insert(sqlite.issues).values({ ...issue, ...issueTextValues(issue) }),
    });
    const others = Array.from({ length: 4 }, (_, i) => ({
      ...manual,
      id: crypto.randomUUID(),
      title: `Confirm step ${i + 1}`,
    }));
    const approval = {
      ...manual,
      kind: "approval" as const,
      id: crypto.randomUUID(),
      reference: issue.identifier,
      title: "Approve the rollout",
    };
    yield* publish({
      ...base,
      ...(yield* officer()),
      issueReferences: ["WEB-1", issue.identifier],
      actions: [...others, approval],
    });
    expect((yield* read()).issueReferences).toEqual(["WEB-1"]);
    expect((yield* read()).actions.some((a) => a.title === approval.title)).toBe(true);
    yield* publish({ ...base, ...(yield* officer()), resolve: [approval.id] });
    const before = yield* read();
    expect(before.current?.headline).toBe(base.headline);
    expect(before.actions.filter((a) => a.kind === "question")).toHaveLength(5);
    const corrected = { ...manual, id: crypto.randomUUID(), reference: issue.identifier };
    const correction = {
      ...(yield* officer()),
      headline: "",
      body: "",
      nextStep: "",
      confirmed: false,
      issueReferences: [issue.identifier],
      resolve: [manual.id],
      actions: [corrected],
    };
    const reject = (changes: Partial<Publication>, status = 400) =>
      Effect.gen(function* () {
        expect(yield* Effect.flip(publish({ ...correction, ...changes }))).toMatchObject({
          status,
        });
      });
    yield* reject({ resolve: [], actions: [{ ...corrected, id: manual.id }] }, 409);
    yield* reject({ issueReferences: [] });
    yield* reject({ actions: [] });
    yield* reject({ actions: [{ ...corrected, threadRootId: "thread-1" }] });
    yield* reject({
      issueReferences: ["channel"],
      actions: [{ ...corrected, reference: "channel" }],
    });
    yield* reject({ actions: [{ ...corrected, assigneeId: other.id }] });
    yield* reject({ headline: "WEB-2 needs review." });
    yield* reject({
      issueReferences: ["WEB-99"],
      actions: [{ ...corrected, reference: "WEB-99" }],
    });
    yield* alter(sql`update issues set archived_at=created_at where id=${issue.id} returning id`);
    yield* reject({});
    yield* alter(sql`update issues set archived_at=null where id=${issue.id} returning id`);
    expect((yield* read()).actions).toEqual(before.actions);

    const receipt = yield* publish(correction);
    expect(receipt).toMatchObject({ changed: false, revision: before.current?.revision });
    expect(yield* publish(correction)).toEqual(receipt);
    const page = yield* read();
    expect(page.current).toEqual(before.current);
    expect(page.confirmed).toBe(false);
    expect(page.issueReferences).toEqual(["WEB-1"]);
    const retained = (a: (typeof page.actions)[number]) => a.title !== manual.title;
    expect(page.actions.filter(retained)).toEqual(before.actions.filter(retained));
    expect(page.actions.filter((a) => !retained(a)).map((a) => a.reference)).toEqual([
      issue.identifier,
    ]);
    yield* publish({
      ...base,
      ...(yield* officer()),
      resolve: [corrected.id, ...others.map((a) => a.id)],
    });
    expect((yield* read()).actions.some((a) => a.title === manual.title)).toBe(false);
    yield* alter(sql`delete from issues where id=${issue.id} returning id`);
    yield* alter(sql`delete from users where id=${other.id} returning id`);
  });
}

function verifyPullBindings(owner: Member, admiral: Member, captain: Member) {
  return Effect.gen(function* () {
    const fleet = admiral.agentFleetId!;
    const shipId = captain.agentShipId!;
    const start = Date.now() - minute;
    const observe = (number: number, state: "open" | "closed", offset = 0, head = "a") =>
      recordPullRequestEvent(
        {
          repository: { full_name: "example/app" },
          pull_request: Option.getOrThrow(
            decodePull({
              number,
              title: "WEB-1 release",
              body: null,
              user: null,
              head: { ref: "task", sha: head.repeat(40) },
              base: { ref: "main" },
              state,
              draft: false,
              updated_at: new Date(start + offset).toISOString(),
              merged_at: null,
              closed_at: null,
            }),
          ),
        },
        owner.organisationId,
      );
    const base = {
      headline: "Ready after example/app#20.",
      body: "",
      nextStep: "",
      confirmed: true,
      issueReferences: ["WEB-1"],
    };
    const read = () => channelStatus(owner, fleet, { shipId });
    const starbase = () => channelStatus(owner, fleet, {});
    const publish = (officer: Member, draft: Partial<Publication>) =>
      Effect.gen(function* () {
        const view = yield* channelStatus(signed(officer), fleet, {
          shipId: officer.agentShipId ?? undefined,
        });
        return yield* reconcileChannelStatus(signed(officer), fleet, {
          ...(officer.agentShipId ? {} : { intervalMinutes: 240 }),
          briefing: { ...base, ...draft, ...fence(view) },
        });
      });
    yield* observe(20, "open");
    yield* observe(21, "open");
    const [pull] = yield* alter<{ id: string }>(
      sql`select id from github_pull_requests where number=20`,
    );
    const legacy = {
      authored: true,
      request: "",
      confirmedAt: null,
      issueReferences: ["WEB-1"],
      observed: "",
      dependencies: [digest([pull!.id, "WEB-1", "example/app#20"])],
    } satisfies Maintenance;
    const legacyHeadline = "Review the update.";
    yield* publish(captain, { headline: legacyHeadline });
    yield* alter(sql`update channel_statuses set maintenance=${JSON.stringify(legacy)}
      where channel_key=${shipId} returning revision`);
    expect((yield* read()).current?.headline).toBe(legacyHeadline);
    const unlink = (pullId: string) =>
      alter(sql`update issue_pull_request_links set active=false
        where pull_request_id=${pullId} returning issue_id`);
    yield* unlink(pull!.id);
    expect(yield* read()).toMatchObject({ current: null, history: [] });
    yield* observe(20, "open", 1);
    expect((yield* read()).current?.headline).toBe(legacyHeadline);

    expect(yield* Effect.flip(publish(captain, { issueReferences: [] }))).toMatchObject({
      status: 400,
    });
    yield* publish(captain, {});
    yield* publish(admiral, { headline: "Release coordination continues." });
    const ship = (yield* read()).current;
    const before = yield* starbase();
    expect(before).toMatchObject({ confirmed: true, current: { body: base.headline } });

    // Both narratives remain available after an uncited PR changes.
    yield* observe(21, "closed", 10);
    yield* reconcileChannelStatus(signed(captain), fleet, {});
    yield* reconcileChannelStatus(signed(admiral), fleet, { intervalMinutes: 240, refresh: true });
    expect(yield* read()).toMatchObject({ current: ship, confirmed: false });
    expect(yield* starbase()).toMatchObject({ current: before.current, confirmed: false });

    // Only the cited ship narrative and its Starbase excerpt are withdrawn.
    yield* observe(20, "open", 10, "b");
    expect(yield* read()).toMatchObject({ current: null, history: [], confirmed: false });
    expect(yield* starbase()).toMatchObject({
      current: { headline: before.current?.headline, body: "" },
    });
    yield* publish(captain, { headline: "The new head awaits review." });
    yield* reconcileChannelStatus(signed(admiral), fleet, { intervalMinutes: 240, refresh: true });
    expect((yield* read()).history.some((b) => b.headline === base.headline)).toBe(false);
    expect((yield* starbase()).history.some((b) => b.body.includes(base.headline))).toBe(false);

    yield* publish(admiral, { headline: "Watching example/app#20." });
    yield* unlink(pull!.id);
    expect(yield* starbase()).toMatchObject({ current: null, history: [] });
    yield* observe(20, "open", 20, "b");
    yield* observe(21, "open", 20);

    const merge = {
      id: crypto.randomUUID(),
      kind: "merge" as const,
      assigneeId: owner.id,
      reference: "example/app#21",
      title: "Merge the update",
    };
    const question = () => ({
      ...merge,
      id: crypto.randomUUID(),
      kind: "question" as const,
      reference: "channel",
      title: "Confirm timing",
    });
    const questions = Array.from({ length: 31 }, question);
    const changeRequests = (actions: Publication["actions"], resolve?: Publication["resolve"]) =>
      publish(captain, {
        headline: "",
        confirmed: false,
        issueReferences: actions?.some((a) => a.kind === "merge") ? ["WEB-1"] : [],
        actions,
        resolve,
      });
    // The question can cite the recipient's own issue. That same key
    // cannot authorise a merge, even when the open PR is linked to it.
    yield* alter(sql`update issues set assignee_id=${owner.id} returning id`);
    expect(
      yield* Effect.flip(changeRequests([{ ...question(), reference: "WEB-1" }, merge])),
    ).toMatchObject({ status: 400 });
    yield* alter(sql`update issues set assignee_id=${captain.id} returning id`);
    expect(
      yield* Effect.flip(changeRequests([{ ...merge, threadRootId: "thread-2" }])),
    ).toMatchObject({ status: 400 });
    yield* changeRequests([merge, ...questions]);
    const [stored] = yield* alter<{ requests: string }>(
      sql`select requests from channel_requests where channel_key=${shipId}`,
    );
    const ledger = JSON.parse(stored!.requests) as RequestLedger;
    const legacyActions = ledger.actions.map(({ pullId: _pullId, ...action }) => action);
    yield* alter(sql`update channel_requests set requests=${JSON.stringify(legacyActions)}
      where channel_key=${shipId} returning channel_key`);
    const readerId = `request:${shipId}:${merge.id}`;
    expect((yield* read()).actions).toContainEqual(expect.objectContaining({ id: readerId }));
    expect(yield* Effect.flip(changeRequests([question()]))).toMatchObject({ status: 400 });
    yield* observe(21, "closed", 30);
    expect((yield* read()).actions.some((a) => a.id === readerId)).toBe(false);
    // A close frees capacity even after the linked issue leaves this ship.
    yield* alter(sql`update issues set assignee_id=${admiral.id} returning id`);
    const extra = question();
    yield* changeRequests([extra]);
    yield* observe(21, "open", 40);
    const reopened = (yield* read()).actions.filter((a) => a.kind !== "decision");
    expect(reopened).toHaveLength(33);
    expect(reopened).toContainEqual(expect.objectContaining({ id: readerId }));
    expect((yield* starbase()).actions.filter((a) => a.kind !== "decision")).toEqual(reopened);
    expect((yield* channelStatus(signed(admiral), fleet, {})).actions).toHaveLength(0);
    expect(yield* Effect.flip(changeRequests([question()]))).toMatchObject({ status: 400 });
    yield* changeRequests([{ ...extra, title: "Confirm revised timing" }]);
    expect((yield* read()).actions.some((a) => a.title === "Confirm revised timing")).toBe(true);
    yield* changeRequests(
      [question()],
      questions.slice(0, 2).map((a) => a.id),
    );
    expect((yield* read()).actions.filter((a) => a.kind !== "decision")).toHaveLength(32);
    yield* alter(sql`update issues set assignee_id=${captain.id} returning id`);
    yield* alter(sql`delete from channel_requests returning channel_key`);
  });
}

function secondShip(f: ReturnType<typeof fixture>) {
  const ship = { ...f.ship, id: crypto.randomUUID(), name: "Beacon" };
  const officer = {
    ...f.agents[1]!,
    ...agentNameValues({ name: "kite" }),
    id: crypto.randomUUID(),
    subject: "kite",
    agentIrcNick: "kite",
    username: "kite",
    agentShip: ship.name,
    agentShipId: ship.id,
  };
  return {
    ship,
    officer,
    membership: {
      organisationId: f.organisation.id,
      initiativeId: f.initiative.id,
      userId: officer.id,
      role: "contributor" as const,
    },
  };
}

function expectShipWork(statements: string[]) {
  const sources = [
    ['as "lastClosure"', /u\.agent_ship_id in \((?:\$\d+|\?)\)/u],
    ["join issue_pull_request_links", /u\.agent_ship_id in \((?:\$\d+|\?)\)/u],
    [
      "d.superseded_by_id as superseded",
      /coalesce\(u\.agent_ship_id,w\.agent_ship_id\) in \((?:\$\d+|\?)\)/u,
    ],
  ] as const;
  for (const [source, condition] of sources) {
    const queries = statements.filter((statement) => statement.includes(source));
    expect(queries, source).toHaveLength(1);
    expect(queries[0], source).toMatch(condition);
  }
}

function verifyWorkScope(f: ReturnType<typeof fixture>, captain: Member, other: Member) {
  return Effect.gen(function* () {
    const shipId = captain.agentShipId!;
    const officer = signed(captain);
    const fleet = f.fleet.id;
    const excluded = {
      ...f.issue,
      id: crypto.randomUUID(),
      number: 2,
      identifier: "WEB-2",
      assigneeId: other.id,
    };
    yield* onBackend({
      postgres: (db) => db.insert(postgres.issues).values(excluded),
      sqlite: ({ db }) =>
        db.insert(sqlite.issues).values({ ...excluded, ...issueTextValues(excluded) }),
    });
    const read = () => channelStatus(officer, fleet, { shipId });
    const renew = () => reconcileChannelStatus(officer, fleet, {});
    expectShipWork((yield* measured(read())).statements);

    expectShipWork((yield* measured(renew())).statements);
    const before = fence(yield* read());
    const observations = () =>
      alter<{ maintenance: string }>(sql`
      select maintenance from channel_statuses where ship_id=${shipId} order by revision`);
    const stored = yield* observations();
    expect(stored).toHaveLength(1);
    const ownIssue = digest([f.issue.id, shipId, f.issue.identifier]);
    const maintenance: Maintenance = JSON.parse(stored[0]!.maintenance);
    expect(Object.keys(maintenance.observations ?? {})).toEqual([ownIssue]);
    yield* moveIssue(excluded.id, f.completed, new Date("2026-01-03T00:00:00Z"));
    expect(fence(yield* read())).toEqual(before);
    expect((yield* renew()).changed).toBe(false);
    expect(yield* observations()).toEqual(stored);
    yield* alter(sql`delete from channel_statuses where ship_id=${shipId} returning revision`);
    yield* alter(sql`delete from issues where id=${excluded.id} returning id`);
  });
}

function verifyCondensed(
  owner: Member,
  admiral: Member,
  captain: Member,
  other: Member,
  f: ReturnType<typeof fixture>,
) {
  return Effect.gen(function* () {
    const fleet = admiral.agentFleetId!;
    const ships = `/api/v1/fleets/${fleet}/channel-statuses`;
    const read = () => channelStatus(owner, fleet, {});
    const refresh = () =>
      reconcileChannelStatus(signed(admiral), fleet, { intervalMinutes: 240, refresh: true });
    const publish = (officer: Member, headline: string, nextStep = "") =>
      Effect.gen(function* () {
        const view = yield* channelStatus(signed(officer), fleet, { shipId: officer.agentShipId! });
        yield* reconcileChannelStatus(signed(officer), fleet, {
          briefing: {
            ...fence(view),
            headline,
            body: "",
            nextStep,
            confirmed: true,
            issueReferences: [],
          },
        });
      });
    // A missed lease keeps this boundary due. Only the ship being repaired
    // may supply a replacement after that boundary.
    yield* publish(captain, "Before repair.");
    const firstPublication = yield* measured(channelStatuses(owner, fleet));
    expect(
      firstPublication.result.items.find(({ shipId }) => shipId === captain.agentShipId)?.current,
    ).toMatchObject({ headline: "Before repair." });
    expect(
      firstPublication.result.items.find(({ shipId }) => shipId === other.agentShipId)?.current,
    ).toBeNull();
    expectShipWork(firstPublication.statements);
    yield* publish(other, "Original update.");
    const initial = yield* refresh();
    const tick = Date.now();
    const scheduled = () =>
      reconcileChannelStatus(signed(admiral), fleet, { intervalMinutes: 240 });
    yield* alter(sql`update channel_statuses set next_due_at=${tick}
      where channel_key='starbase' returning revision`);
    yield* alter(sql`update channel_statuses set checked_at=${tick - 4 * minute}
      where ship_id=${captain.agentShipId} returning revision`);
    const partialTick = yield* scheduled();
    expect(partialTick.nextDueAt).toBe(new Date(tick).toISOString());
    expect(partialTick.revision).toBe(initial.revision);
    expect(yield* scheduled()).toEqual(partialTick);
    yield* publish(other, "Later update.");
    yield* publish(captain, "Repaired update.");
    const repaired = yield* scheduled();
    expect(repaired.nextDueAt).toBe(new Date(tick + 240 * minute).toISOString());
    expect(repaired.changed).toBe(true);
    const summary = (yield* read()).current!;
    expect([summary.headline, summary.body].sort()).toEqual([
      "Original update.",
      "Repaired update.",
    ]);
    expect(yield* scheduled()).toEqual({ ...repaired, changed: false });
    // The failed captain cannot hold back another ship across intervals.
    const latestTick = Date.now();
    yield* alter(sql`update channel_statuses set next_due_at=${latestTick - 480 * minute}
      where channel_key='starbase' returning revision`);
    yield* alter(sql`update channel_statuses set checked_at=${latestTick - 4 * minute}
      where ship_id=${captain.agentShipId} returning revision`);
    expect((yield* scheduled()).nextDueAt).toBe(new Date(latestTick).toISOString());
    const advanced = (yield* read()).current!;
    expect([advanced.headline, advanced.body]).toContain("Later update.");
    const edited = yield* reconcileChannelStatus(signed(admiral), fleet, {
      intervalMinutes: 240,
      briefing: {
        ...fence(yield* channelStatus(signed(admiral), fleet, {})),
        headline: "Fleet update.",
        body: "",
        nextStep: "",
        confirmed: true,
        issueReferences: [],
      },
    });
    expect(edited.nextDueAt).toBe(new Date(latestTick).toISOString());
    expect((yield* scheduled()).nextDueAt).toBe(edited.nextDueAt);
    yield* reconcileChannelStatus(signed(captain), fleet, {});
    expect((yield* scheduled()).nextDueAt).toBe(new Date(latestTick + 240 * minute).toISOString());
    yield* alter(sql`delete from channel_requests returning channel_key`);
    yield* alter(sql`delete from channel_statuses returning revision`);

    yield* publish(captain, "Working.");
    yield* refresh();
    yield* alter(
      sql`update issues set state_id=${f.completed} where id=${f.issue.id} returning id`,
    );
    yield* publish(captain, "Busy ".repeat(60).trim());
    const deferred = yield* refresh();
    expect((yield* read()).current).toMatchObject({
      phase: "condensed",
      body: "More updates in Issues.",
      detailsHref: "/api/v1/issues",
      shipDetailsHref: ships,
    });
    expect(yield* refresh()).toEqual({ ...deferred, changed: false });
    yield* publish(captain, "Ready.");
    const displayed = yield* refresh();
    expect((yield* read()).current?.body).toBe("Completed WEB-1.");
    expect(yield* refresh()).toEqual({ ...displayed, changed: false });
    yield* alter(
      sql`update issues set state_id=${f.issue.stateId} where id=${f.issue.id} returning id`,
    );
    yield* alter(sql`delete from channel_requests returning channel_key`);
    yield* alter(sql`delete from channel_statuses returning revision`);

    const first = "First ".repeat(60).trim();
    // Leave room for the second ship’s instruction within its 60-word limit.
    const second = "Second ".repeat(55).trim();
    yield* publish(captain, first);
    yield* publish(other, second, "Check the build.");
    const original = yield* refresh();
    const full = yield* read();
    expect(full).toMatchObject({
      confirmed: false,
      freshness: "current",
      enabled: true,
      current: {
        generated: true,
        phase: "condensed",
        detailsHref: "/api/v1/issues",
        shipDetailsHref: ships,
        headline: "WEB-1 is in progress.",
      },
    });
    expect(full.actions).toHaveLength(1);
    expect(yield* refresh()).toEqual({ ...original, changed: false });
    const baseTime = Date.now() - minute;
    const shipTime = baseTime - 2 * minute;
    yield* alter(sql`update channel_statuses set checked_at=${baseTime}
      where fleet_id=${fleet} and ship_id is null returning revision`);
    const refreshed = yield* read();
    expect(refreshed.checkedAt).toBe(new Date(baseTime).toISOString());

    // A ship can stop checking in while Starbase and its other ship are healthy.
    yield* alter(sql`update channel_statuses set checked_at=${shipTime}
      where channel_key=${other.agentShipId!} returning revision`);
    const gap = {
      freshness: "unverified",
      confirmed: false,
      current: full.current,
      actions: full.actions,
    };
    expect(yield* read()).toMatchObject(gap);
    const channels = (yield* channelStatuses(owner, fleet)).items;
    expect(channels.find((item) => item.shipId === null)).toMatchObject(gap);
    expect(channels.find((item) => item.shipId === captain.agentShipId)?.freshness).toBe("current");
    expect((yield* reconcileChannelStatus(signed(other), fleet, {})).changed).toBe(false);
    const renewed = (yield* channelStatuses(owner, fleet)).items;
    const ship = renewed.find((item) => item.shipId === other.agentShipId);
    expect(Date.parse(ship!.checkedAt!)).toBeGreaterThan(baseTime);
    expect(yield* read()).toEqual(refreshed);

    // Withdrawing the issue invalidates the tracker facts and the first ship.
    // The remaining published revision is still available without a write.
    yield* alter(sql`update issues set assignee_id=${admiral.id} returning id`);
    const partial = yield* read();
    expect(partial).toMatchObject({
      freshness: "pending",
      confirmed: false,
      enabled: true,
      current: {
        revision: original.revision,
        phase: "condensed",
        detailsHref: ships,
        headline: second,
        nextStep: "",
      },
      actions: [{ ...full.actions[0]!, shipId: null }],
    });
    expect(partial.current).not.toHaveProperty("shipDetailsHref");
    expect(yield* read()).toEqual(partial);
    expect(
      (yield* channelStatuses(owner, fleet)).items.find((item) => item.shipId === null)?.current,
    ).toEqual(partial.current);
    yield* publish(other, "Newer update.", "Check the build.");
    expect((yield* read()).current).toBeNull();
    const updated = yield* refresh();
    expect(updated.revision).toBe(original.revision! + 1);
    expect(yield* refresh()).toEqual({ ...updated, changed: false });
    expect(yield* read()).toMatchObject({
      current: { headline: "Newer update.", nextStep: "Check the build." },
      history: [],
      actions: [{ ...full.actions[0]!, shipId: null }],
    });
    // A replacement may leave the original headline visible until refresh.
    // Neither the superseded step nor its replacement is actionable yet.
    yield* publish(other, "Build ready.", "Check the release.");
    const pending = yield* read();
    expect(pending).toMatchObject({
      freshness: "pending",
      confirmed: false,
      current: { revision: updated.revision, headline: "Newer update.", nextStep: "" },
    });
    expect(yield* read()).toEqual(pending);
    const latest = yield* refresh();
    expect(latest.revision).toBe(updated.revision! + 1);
    expect(yield* read()).toMatchObject({
      freshness: "current",
      current: { headline: "Build ready.", nextStep: "Check the release." },
    });
    expect(yield* refresh()).toEqual({ ...latest, changed: false });

    // Replacing a different ship does not retire the published lead's plan.
    yield* publish(captain, "Build staged.", "Check the staging slot.");
    yield* refresh();
    const both = yield* read();
    expect(both.current?.headline).toBe("Build staged.");
    expect(both.current?.nextStep).toBe("Check the staging slot.");
    yield* publish(other, "Second update.", "Check the second build.");
    expect(yield* read()).toMatchObject({ freshness: "pending", current: both.current });
    yield* refresh();
    expect((yield* read()).current).toMatchObject({
      headline: "Second update.",
      nextStep: "Check the second build.",
      generated: true,
    });
    yield* alter(
      sql`delete from channel_statuses where channel_key=${other.agentShipId!} returning revision`,
    );
    expect((yield* read()).freshness).toBe("unverified");
    yield* alter(sql`update issues set assignee_id=${captain.id} returning id`);
    yield* alter(sql`delete from channel_requests returning channel_key`);
    yield* alter(sql`delete from channel_statuses returning revision`);
  });
}

// Every officer renews once a minute, so a quiet renewal must neither wake
// readers nor write its stored texts again.
function verifyQuietRenewal(
  owner: Member,
  admiral: Member,
  captain: Member,
  f: ReturnType<typeof fixture>,
) {
  return Effect.gen(function* () {
    const org = owner.organisationId;
    const fleet = admiral.agentFleetId!;
    let notices = 0;
    const announce = Effect.sync(() => notices++);
    const renew = (officer: Member) => {
      const input = officer.agentRank === "captain" ? {} : { intervalMinutes: 240 };
      return onBackend({
        postgres: (db) =>
          db.transaction((tx) =>
            reconcile({ backend: "postgres", db: tx }, signed(officer), fleet, input, announce),
          ),
        sqlite: ({ db }) =>
          db.transaction((tx) =>
            reconcile({ backend: "sqlite", db: tx }, signed(officer), fleet, input, announce),
          ),
      });
    };
    // Renews once for the change under test, then again when nothing has happened since.
    const expectAnnouncedOnce = (officer: Member) =>
      Effect.gen(function* () {
        const before = notices;
        yield* renew(officer);
        expect(notices).toBe(before + 1);
        yield* forbidWrites;
        expect((yield* renew(officer)).changed).toBe(false);
        expect(notices).toBe(before + 1);
        yield* allowWrites;
      });

    const started = Date.now();
    const reviewed = "d".repeat(40);
    const push = (sha: string, minutes: number) =>
      recordPullRequestEvent(
        {
          repository: { full_name: "example/app" },
          pull_request: Option.getOrThrow(
            decodePull({
              number: 78,
              title: "WEB-1 review",
              body: null,
              user: null,
              head: { ref: "task", sha },
              base: { ref: "main" },
              state: "open",
              draft: false,
              updated_at: new Date(started + minutes * minute).toISOString(),
              merged_at: null,
              closed_at: null,
            }),
          ),
        },
        org,
      );
    const review = (state: string, submitted: number) =>
      recordReview(org, "example/app", 78, {
        id: submitted,
        commit_id: reviewed,
        state,
        user: { login: "reviewer" },
        submitted_at: { epochMilliseconds: submitted },
      });
    const request = {
      id: crypto.randomUUID(),
      assigneeId: owner.id,
      kind: "review" as const,
      reference: "example/app#78",
      title: "Review the change",
      reviewerLogin: "reviewer",
    };
    const publish = (changes: Partial<Publication>) =>
      Effect.gen(function* () {
        const shipId = captain.agentShipId!;
        const view = yield* channelStatus(signed(captain), fleet, { shipId });
        yield* reconcileChannelStatus(signed(captain), fleet, {
          briefing: {
            ...fence(view),
            headline: "Working on the release.",
            body: "",
            nextStep: "Check the build.",
            confirmed: true,
            issueReferences: ["WEB-1"],
            ...changes,
          },
        });
      });
    try {
      setSystemTime(started);
      yield* push(reviewed, 0);
      yield* publish({});
      for (const officer of [captain, admiral]) yield* renew(officer);

      notices = 0;
      yield* guardWrites;
      yield* forbidWrites;
      setSystemTime(started + minute);
      for (const officer of [captain, admiral]) expect((yield* renew(officer)).changed).toBe(false);
      expect(notices).toBe(0);
      const { items } = yield* channelStatuses(owner, fleet);
      expect(items.map((item) => Date.parse(item.checkedAt!))).toEqual([
        started + minute,
        started + minute,
      ]);

      // A captain's own write has already told readers what the next renewals find.
      yield* allowWrites;
      const requestOnly = { headline: "", nextStep: "", confirmed: false };
      const question = {
        id: crypto.randomUUID(),
        assigneeId: owner.id,
        kind: "question" as const,
        reference: "WEB-1",
        title: "Which date?",
      };
      for (const write of [
        { ...requestOnly, actions: [question] },
        { ...requestOnly, actions: [request] },
        { headline: "Checking the release." },
      ]) {
        yield* publish(write);
        yield* forbidWrites;
        for (const officer of [captain, admiral]) yield* renew(officer);
        yield* allowWrites;
      }
      expect(notices).toBe(0);

      // News that arrives during a turn leaves the captain's place in it.
      yield* publish({ ...requestOnly, actions: [{ ...question, title: "Which week?" }] });
      const place = channelStatus(signed(captain), fleet, { shipId: captain.agentShipId! }).pipe(
        Effect.map((view) => view.baseRevision),
      );
      const before = yield* place;
      yield* alter(sql`update issues set version=version+1 where id=${f.issue.id} returning id`);
      yield* expectAnnouncedOnce(captain);
      expect(yield* place).toBe(before);

      // Readers may have seen a late officer's lease expire.
      setSystemTime(started + 5 * minute);
      for (const officer of [captain, admiral]) yield* expectAnnouncedOnce(officer);

      // A passed deadline moves even when there is no news.
      yield* alter(sql`update channel_statuses set next_due_at=${started}
        where channel_key='starbase' returning revision`);
      yield* expectAnnouncedOnce(admiral);

      // The next summary leaves out later news, which readers already have.
      yield* alter(sql`update channel_statuses set next_due_at=${Date.now() - minute}
        where channel_key='starbase' returning revision`);
      yield* publish({ headline: "Testing the release." });
      yield* moveIssue(f.issue.id, f.completed, new Date());
      yield* expectAnnouncedOnce(admiral);
      yield* moveIssue(f.issue.id, f.issue.stateId, new Date(started));

      // A ship that misses the deadline keeps the fleet's next summary waiting.
      yield* alter(sql`update channel_statuses set checked_at=${started}
        where channel_key<>'starbase' returning revision`);
      yield* alter(sql`update channel_statuses set next_due_at=${Date.now()}
        where channel_key='starbase' returning revision`);
      yield* expectAnnouncedOnce(admiral);
      const held = yield* alter<{ maintenance: string }>(
        sql`select maintenance from channel_statuses where channel_key='starbase' order by revision desc`,
      );
      expect(JSON.parse(held[0]!.maintenance).retry.ships).toEqual([captain.agentShipId]);

      // These change what readers see and have no live event of their own.
      yield* renew(captain);
      for (const change of [review("approved", Date.now()), review("dismissed", Date.now() + 1)]) {
        yield* change;
        yield* expectAnnouncedOnce(captain);
      }

      // A saved request outlives the captain's hold on its issue.
      yield* alter(sql`update issues set assignee_id=null where id=${f.issue.id} returning id`);
      for (let settled = 0; settled < 3; settled++) yield* renew(captain);
      for (const change of [
        review("approved", Date.now() + 2),
        push("e".repeat(40), 1),
        alter(sql`insert into github_poll_failures (organisation_id, repository, failure)
          values (${org}, 'example/app', 'unavailable') returning repository`),
        alter(sql`delete from github_poll_failures returning repository`),
        alter(sql`update issue_pull_request_links set active=false returning issue_id`),
        alter(sql`update issues set archived_at=created_at where id=${f.issue.id} returning id`),
      ]) {
        yield* change;
        yield* expectAnnouncedOnce(captain);
      }
    } finally {
      setSystemTime();
      yield* releaseWrites;
      yield* alter(sql`update issues set assignee_id=${captain.id}, archived_at=null
        where id=${f.issue.id} returning id`);
      yield* alter(sql`delete from channel_requests returning channel_key`);
      yield* alter(sql`delete from github_pull_reviews where number=78 returning number`);
      yield* alter(sql`delete from github_pull_requests where number=78 returning number`);
    }
  });
}

// While the guard holds a row, both long texts refuse a write.
const guardWrites = onBackend({
  postgres: (db) =>
    Effect.forEach(
      [
        sql`create table quiet_guard (id integer)`,
        sql`create function refuse_write() returns trigger language plpgsql as $$ begin
          if exists (select 1 from quiet_guard) then raise exception 'unchanged text written'; end if;
          return new; end $$`,
        sql`create trigger quiet_status before update of maintenance on channel_statuses
          for each row execute function refuse_write()`,
        sql`create trigger quiet_ledger before insert on channel_requests
          for each row execute function refuse_write()`,
      ],
      (statement) => db.execute(statement),
    ),
  sqlite: ({ db }) =>
    Effect.forEach(
      [
        sql`create table quiet_guard (id integer)`,
        sql`create trigger quiet_status before update of maintenance on channel_statuses
          begin select raise(abort, 'unchanged text written') from quiet_guard; end`,
        sql`create trigger quiet_ledger before insert on channel_requests
          begin select raise(abort, 'unchanged text written') from quiet_guard; end`,
      ],
      (statement) => db.run(statement),
    ),
});
const releaseWrites = onBackend({
  postgres: (db) =>
    Effect.andThen(
      db.execute(sql`drop function if exists refuse_write cascade`),
      db.execute(sql`drop table if exists quiet_guard`),
    ),
  sqlite: ({ db }) =>
    Effect.forEach(
      [
        sql`drop trigger if exists quiet_status`,
        sql`drop trigger if exists quiet_ledger`,
        sql`drop table if exists quiet_guard`,
      ],
      (statement) => db.run(statement),
    ),
});
const forbidWrites = alter(sql`insert into quiet_guard values (1) returning id`);
const allowWrites = alter(sql`delete from quiet_guard returning id`);

function verifyIdleShip(
  owner: Member,
  admiral: Member,
  captain: Member,
  f: ReturnType<typeof fixture>,
) {
  return Effect.gen(function* () {
    const fleet = admiral.agentFleetId!;
    const shipId = captain.agentShipId!;
    const view = () => channelStatus(owner, fleet, { shipId });
    const officer = () => channelStatus(signed(captain), fleet, { shipId }).pipe(Effect.map(fence));
    const renew = () => reconcileChannelStatus(signed(captain), fleet, {});
    const batch = () => reconcileChannelStatus(signed(admiral), fleet, { intervalMinutes: 240 });
    const move = (state: string) =>
      alter(sql`update issues set state_id=${state}
        where id=${f.issue.id} returning id`);
    const draft = {
      headline: "Working on the release.",
      body: "",
      nextStep: "Check the build.",
      confirmed: true,
      issueReferences: ["WEB-1"],
    };
    const manual = {
      id: crypto.randomUUID(),
      assigneeId: owner.id,
      kind: "question" as const,
      reference: "channel",
      title: "Which date?",
    };
    yield* reconcileChannelStatus(signed(captain), fleet, {
      briefing: { ...draft, ...(yield* officer()), actions: [manual] },
    });
    const before = yield* view();
    expect(before.confirmed).toBe(true);
    yield* batch();
    yield* move(f.completed);
    expect((yield* renew()).changed).toBe(false);
    expect(yield* view()).toMatchObject({ freshness: "pending", current: before.current });
    // A fresh fleet summary cannot confirm a captain's outstanding tracker change.
    yield* reconcileChannelStatus(signed(admiral), fleet, { intervalMinutes: 240, refresh: true });
    expect((yield* channelStatus(owner, fleet, {})).freshness).toBe("pending");
    // The change reversed before the next observation. Keep the original text.
    yield* move(f.issue.stateId);
    expect((yield* renew()).changed).toBe(false);
    yield* move(f.completed);
    const missed = Date.now();
    yield* alter(sql`update channel_statuses set next_due_at=${missed}
        where channel_key='starbase' returning revision`);
    const partial = yield* batch();
    expect(partial.nextDueAt).toBe(new Date(missed).toISOString());
    expect((yield* renew()).changed).toBe(false);
    expect(yield* batch()).toEqual({ ...partial, changed: false });
    expect((yield* renew()).changed).toBe(true);
    const caughtUp = yield* batch();
    expect(caughtUp.changed).toBe(true);
    expect(caughtUp.nextDueAt).toBe(new Date(missed + 240 * minute).toISOString());
    expect(yield* batch()).toEqual({ ...caughtUp, changed: false });
    const automatic = yield* view();
    expect(automatic).toMatchObject({
      freshness: "current",
      confirmed: false,
      current: before.current,
    });
    const listed = (yield* channelStatuses(owner, fleet)).items.find(
      (item) => item.shipId === shipId,
    );
    expect(listed).toMatchObject({
      current: before.current,
      freshness: "current",
      confirmed: false,
      enabled: true,
    });
    expect(automatic.issueReferences).toEqual(draft.issueReferences);
    expect(automatic.actions).toEqual(before.actions);
    expect(automatic.history).not.toContainEqual(before.current!);
    expect((yield* renew()).changed).toBe(false);

    // PR metadata alone does not change the tracked outcome.
    const previous = yield* officer();
    const githubUpdatedAt = new Date();
    yield* onBackend({
      postgres: (db) =>
        db
          .update(postgres.pullRequests)
          .set({ githubUpdatedAt })
          .where(eq(postgres.pullRequests.number, 21)),
      sqlite: ({ db }) =>
        db
          .update(sqlite.pullRequests)
          .set({ githubUpdatedAt })
          .where(eq(sqlite.pullRequests.number, 21)),
    });
    expect((yield* officer()).workVersion).not.toBe(previous.workVersion);
    expect(yield* view()).toMatchObject({ freshness: "current", confirmed: false });
    yield* move(f.issue.stateId);
    expect((yield* view()).freshness).toBe("pending");
    yield* move(f.completed);
    yield* alter(sql`update channel_statuses set checked_at=${Date.now() - 4 * minute}
      where channel_key=${shipId} returning revision`);
    expect(yield* view()).toMatchObject({ freshness: "unverified", actions: before.actions });
    yield* renew();
    expect(yield* view()).toMatchObject({ freshness: "current", confirmed: false });

    // Skip a four-hour interval. One scheduled check catches up on the original cadence.
    const due = Date.now() - 241 * minute;
    yield* alter(sql`update channel_statuses set next_due_at=${due}
        where channel_key='starbase' returning revision`);
    const rolled = yield* batch();
    expect(rolled.nextDueAt).toBe(new Date(due + 480 * minute).toISOString());
    // The automatic replacement postdates that cut-off. The subsequent
    // scheduled check can include it without the captain taking a turn.
    expect((yield* channelStatus(owner, fleet, {})).freshness).toBe("pending");
    expect(yield* batch()).toEqual({ ...rolled, changed: false });
    const tick = Date.now();
    yield* alter(sql`update channel_statuses set next_due_at=${tick}
        where channel_key='starbase' returning revision`);
    const included = yield* batch();
    expect(included.nextDueAt).toBe(new Date(tick + 240 * minute).toISOString());
    expect(yield* channelStatus(owner, fleet, {})).toMatchObject({
      confirmed: false,
      freshness: "current",
      actions: automatic.actions,
      current: { generated: true, phase: "completed" },
    });
    expect(yield* batch()).toEqual({ ...included, changed: false });

    const [tracker] = yield* alter<{ maintenance: string; revision: number }>(
      sql`select maintenance, revision from channel_statuses where channel_key=${shipId} order by revision desc limit 1`,
    );
    const changed = { ...JSON.parse(tracker!.maintenance), dependencies: ["departed"] };
    yield* alter(sql`update channel_statuses set maintenance=${JSON.stringify(changed)}
      where channel_key=${shipId} and revision=${tracker!.revision} returning revision`);
    expect(yield* view()).toMatchObject({ current: before.current, freshness: "pending" });
    yield* renew();
    expect((yield* view()).current).toEqual(before.current);

    // A withdrawn audience must invalidate the retained note independently of the tracker.
    yield* alter(sql`update channel_statuses set audience_version='revoked'
      where channel_key=${shipId} and revision=${before.current!.revision} returning revision`);
    expect((yield* view()).current?.generated).toBe(true);

    yield* reconcileChannelStatus(signed(captain), fleet, {
      briefing: { ...draft, ...(yield* officer()), headline: "Release complete." },
    });
    const confirmed = yield* view();
    expect(confirmed.confirmed).toBe(true);
    yield* move(f.issue.stateId);
    expect((yield* renew()).changed).toBe(false);
    const turn = yield* reconcileChannelStatus(signed(captain), fleet, {
      beginTurn: true,
      operationId: crypto.randomUUID(),
      ...(yield* officer()),
    });
    expect((yield* renew()).changed).toBe(false);
    expect((yield* renew()).changed).toBe(false);
    expect((yield* officer()).baseRevision).toBe(turn.baseRevision!);
    expect(yield* view()).toMatchObject({ current: confirmed.current, confirmed: false });
    yield* alter(sql`delete from channel_requests returning channel_key`);
    yield* alter(sql`delete from channel_statuses returning revision`);
  });
}

function verify(
  owner: Member,
  admiral: Member,
  captain: Member,
  f: ReturnType<typeof fixture>,
  complete: Effect.Effect<unknown, unknown>,
  resolve: Effect.Effect<unknown, unknown>,
  revoke: Effect.Effect<unknown, unknown>,
) {
  return Effect.gen(function* () {
    const fleet = admiral.agentFleetId!;
    const shipId = captain.agentShipId!;
    const options = { intervalMinutes: 240 };
    const publish = () => reconcileChannelStatus(signed(admiral), fleet, options);
    const refresh = () =>
      reconcileChannelStatus(signed(admiral), fleet, { ...options, refresh: true });
    const read = () => channelStatus(owner, fleet, {});
    expect((yield* read()).enabled).toBe(false);
    expect(yield* Effect.flip(reconcileChannelStatus(admiral, fleet, options))).toMatchObject({
      status: 403,
    });
    expect(
      yield* Effect.flip(reconcileChannelStatus(signed(captain), fleet, options)),
    ).toMatchObject({ status: 403 });
    expect(
      yield* Effect.flip(reconcileChannelStatus(signed(captain), crypto.randomUUID(), {})),
    ).toMatchObject({ status: 403 });
    expect(
      yield* Effect.flip(channelStatus(owner, fleet, { shipId: crypto.randomUUID() })),
    ).toMatchObject({ status: 404 });
    const checks = yield* Effect.all([publish(), publish()], { concurrency: 2 });
    expect(checks.filter((c) => c.changed)).toHaveLength(1);
    const initial = checks.find((c) => c.changed)!;
    expect(initial).toMatchObject({ changed: true, revision: 1 });
    expect(yield* publish()).toEqual({ ...initial, changed: false });
    expect(yield* reconcileChannelStatus(signed(captain), fleet, {})).toEqual({
      changed: true,
      revision: 1,
      nextDueAt: null,
    });
    const channels = (yield* channelStatuses(owner, fleet)).items;
    expect(channels.filter((i) => i.freshness === "current").map((i) => i.shipId)).toEqual([
      null,
      shipId,
    ]);
    const active = yield* read();
    expect(active.current?.phase).toBe("started");
    expect(active.actions).toMatchObject([{ reference: "D-00001-WEB", urgent: true }]);
    expect((yield* channelStatus(owner, fleet, { shipId })).actions).toEqual(active.actions);
    yield* resolve;
    expect((yield* channelStatuses(owner, fleet)).items.flatMap((row) => row.actions)).toEqual([]);
    expect(yield* refresh()).toEqual({ ...initial, changed: false });
    yield* complete;
    expect((yield* read()).freshness).toBe("pending");
    expect(yield* publish()).toEqual({ ...initial, changed: false });
    expect(yield* refresh()).toEqual({ ...initial, revision: 2 });
    expect(yield* refresh()).toEqual({ ...initial, revision: 2, changed: false });
    const current = yield* read();
    expect(current.current?.phase).toBe("completed");
    expect(current.current?.body).toContain("Completed WEB-1.");
    expect(current.current).toMatchObject({ revision: 2, author: "osprey", generated: true });
    expect(current.history.map((row) => row.revision)).toEqual([1]);
    expect((yield* channelStatus(owner, fleet, { before: 1 })).history).toHaveLength(0);
    yield* onBackend({
      postgres: (db) => verifyTerminalTransitions({ backend: "postgres", db }, owner, f),
      sqlite: ({ db }) =>
        db.transaction((tx) => verifyTerminalTransitions({ backend: "sqlite", db: tx }, owner, f)),
    });
    yield* revoke;
    expect(yield* Effect.flip(reconcileChannelStatus(signed(captain), fleet, {}))).toMatchObject({
      status: 403,
    });
    expect(yield* channelStatus(owner, fleet, { shipId })).toMatchObject({
      enabled: false,
      current: null,
      history: [],
      freshness: "unverified",
    });
  });
}

type StatusFixture = {
  f: ReturnType<typeof fixture>;
  owner: Member;
  ra: Member;
  captain: Member;
};

function channelReadChecks(
  seed: () => StatusFixture,
  run: <A, E>(effect: Effect.Effect<A, E, SelectedDatabase>) => Promise<A>,
) {
  test("batches approval targets and preserves answer eligibility", () =>
    run(verifyApprovalBatch(seed().f)));
  test("batches fleet badges and agrees with routed channel actions", () => {
    const { f, owner, ra } = seed();
    return run(verifyFleetCounts(f, owner, ra));
  });
  test("limits work sources to the observed ship", () => {
    const { f, captain, ra } = seed();
    return run(verifyWorkScope(f, captain, ra));
  });
}

describe("SQLite channel statuses", () => {
  let scope: Scope.Closeable;
  let database: Awaited<ReturnType<typeof isolatedSqliteDatabase>>;
  let db: SqliteDatabase;
  let seeded: StatusFixture;
  const run = <A, E>(effect: Effect.Effect<A, E, SelectedDatabase>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provideService(SelectedDatabase, {
          backend: "sqlite",
          ...sqliteIssueActivity(db, () => Effect.void),
        }),
      ),
    );

  beforeAll(async () => {
    scope = await Effect.runPromise(Scope.make());
    database = await isolatedSqliteDatabase();
    db = await Effect.runPromise(openSqlite(database.path).pipe(Scope.provide(scope)));
    seeded = await run(
      Effect.gen(function* () {
        const f = fixture();
        yield* db.insert(sqlite.organisations).values(f.organisation);
        const [owner] = yield* db.insert(sqlite.users).values(f.owner).returning();
        yield* db.insert(sqlite.fleets).values(f.fleet);
        yield* db
          .insert(sqlite.fleetAccess)
          .values({ fleetId: f.fleet.id, allMembersObserver: true });
        yield* db.insert(sqlite.ships).values({ ...f.ship, ...shipNameValues(f.ship) });
        const [ra, captain] = yield* db.insert(sqlite.users).values(f.agents).returning();
        yield* db.insert(sqlite.agentCredentials).values([credential(ra!), credential(captain!)]);
        yield* db.insert(sqlite.initiatives).values(f.initiative);
        yield* db.insert(sqlite.initiativeMemberships).values(
          f.agents.map((a) => ({
            organisationId: f.owner.organisationId,
            initiativeId: f.initiative.id,
            userId: a.id,
            role: "contributor" as const,
          })),
        );
        yield* db.insert(sqlite.projects).values(f.project);
        yield* db
          .insert(sqlite.states)
          .values(f.states.map((s) => ({ ...s, ...workflowStateNameValues(s) })));
        yield* db.insert(sqlite.issues).values({ ...f.issue, ...issueTextValues(f.issue) });
        yield* db
          .insert(sqlite.decisions)
          .values({ ...f.decision, ...decisionTextValues(f.decision) });
        yield* db.insert(sqlite.projectRepositories).values({
          organisationId: f.organisation.id,
          projectId: f.project.id,
          repository: "example/app",
        });
        return { f, owner: owner!, ra: ra!, captain: captain! };
      }),
    );
  }, 60_000);

  afterAll(async () => {
    if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
    await database?.drop();
  });

  channelReadChecks(() => seeded, run);

  test(
    "scopes officers and reconciles each channel independently",
    () =>
      run(
        Effect.gen(function* () {
          const { f, owner, ra, captain } = seeded;
          yield* verifyCutoff(f, owner, ra);
          yield* verifyOfficer(owner, ra, captain, f);
          yield* db.delete(sqlite.channelStatuses);
          yield* verifyQuietRenewal(owner, ra, captain, f);
          yield* db.delete(sqlite.channelStatuses);
          yield* verifyPullBindings(owner, ra, captain);
          yield* db.delete(sqlite.channelStatuses);
          yield* verifyIdleShip(owner, ra, captain, f);
          const second = secondShip(f);
          yield* db.insert(sqlite.ships).values({ ...second.ship, ...shipNameValues(second.ship) });
          const [secondCaptain] = yield* db.insert(sqlite.users).values(second.officer).returning();
          yield* db.insert(sqlite.agentCredentials).values(credential(secondCaptain!));
          yield* db.insert(sqlite.initiativeMemberships).values(second.membership);
          yield* verifyCondensed(owner, ra, captain, secondCaptain!, f);
          yield* db
            .delete(sqlite.initiativeMemberships)
            .where(eq(sqlite.initiativeMemberships.userId, secondCaptain!.id));
          yield* db
            .delete(sqlite.agentCredentials)
            .where(eq(sqlite.agentCredentials.userId, secondCaptain!.id));
          yield* db.delete(sqlite.users).where(eq(sqlite.users.id, secondCaptain!.id));
          yield* db.delete(sqlite.ships).where(eq(sqlite.ships.id, second.ship.id));
          yield* verify(
            owner,
            ra,
            captain,
            f,
            db
              .update(sqlite.issues)
              .set({ stateId: f.completed })
              .where(eq(sqlite.issues.id, f.issue.id)),
            db
              .update(sqlite.decisions)
              .set({ status: "accepted" })
              .where(eq(sqlite.decisions.id, f.decision.id)),
            db.update(sqlite.users).set({ active: false }).where(eq(sqlite.users.id, captain.id)),
          );
          const [reader] = yield* db
            .insert(sqlite.users)
            .values({
              organisationId: f.owner.organisationId,
              subject: "reader",
              displayName: "Viewer",
            })
            .returning();
          const read = () => channelStatus(reader!, f.fleet.id, {});
          expect(yield* Effect.flip(read())).toMatchObject({ status: 404 });
          yield* db.insert(sqlite.initiativeMemberships).values({
            organisationId: f.owner.organisationId,
            initiativeId: f.initiative.id,
            userId: reader!.id,
            role: "viewer",
          });
          expect(yield* read()).toMatchObject({ current: null, history: [] });
          yield* reconcileChannelStatus(signed(ra), f.fleet.id, { intervalMinutes: 240 });
          expect((yield* read()).current?.author).toBe("osprey");
          yield* db.update(sqlite.fleetAccess).set({ allMembersObserver: false });
          expect(yield* Effect.flip(read())).toMatchObject({ status: 404 });
          expect(
            yield* Effect.flip(
              channelStatuses({ ...owner, roleSource: "token", tokenGrant: "member" }, f.fleet.id),
            ),
          ).toMatchObject({ status: 404 });
          const inherited = yield* channelStatuses(owner, f.fleet.id);
          expect(inherited.items.length).toBeGreaterThan(0);
          const observer = (userId: string) =>
            db.insert(sqlite.fleetAccessGrants).values({
              organisationId: f.organisation.id,
              fleetId: f.fleet.id,
              userId,
              role: "observer",
            });
          yield* observer(reader!.id);
          expect((yield* read()).history).toHaveLength(0);
          yield* db.delete(sqlite.fleetAccessGrants);
          expect(yield* Effect.flip(read())).toMatchObject({ status: 404 });
          yield* db.update(sqlite.fleetAccess).set({ allMembersObserver: true });
          yield* db
            .update(sqlite.channelStatuses)
            .set({ checkedAt: Date.now() - 3 * minute })
            .where(eq(sqlite.channelStatuses.channelKey, "starbase"));
          expect(yield* read()).toMatchObject({ enabled: true, freshness: "unverified" });
          yield* db
            .update(sqlite.channelStatuses)
            .set({ checkedAt: Date.now() - 10 * minute })
            .where(eq(sqlite.channelStatuses.channelKey, "starbase"));
          expect(yield* read()).toMatchObject({ enabled: false, freshness: "unverified" });
          yield* db
            .delete(sqlite.initiativeMemberships)
            .where(eq(sqlite.initiativeMemberships.userId, reader!.id));
          expect(yield* Effect.flip(read())).toMatchObject({ status: 404 });
          const other = {
            ...f.project,
            id: crypto.randomUUID(),
            name: "Other",
            key: "APP",
            defaultStateId: crypto.randomUUID(),
          };
          yield* db.insert(sqlite.projects).values(other);
          yield* db.insert(sqlite.projectMemberships).values({
            organisationId: f.organisation.id,
            projectId: other.id,
            userId: reader!.id,
            role: "viewer",
          });
          const refresh = () =>
            reconcileChannelStatus(signed(ra), f.fleet.id, { intervalMinutes: 240 });
          yield* refresh();
          expect((yield* read()).current?.phase).toBe("idle");
          const partial = yield* read();
          const writeBase = fence(yield* channelStatus(signed(ra), f.fleet.id, {}));
          expect(
            yield* Effect.flip(
              reconcileChannelStatus(signed(ra), f.fleet.id, {
                intervalMinutes: 240,
                briefing: {
                  ...writeBase,
                  headline: "Mixed audience.",
                  body: "",
                  nextStep: "",
                  confirmed: true,
                  issueReferences: [],
                },
              }),
            ),
          ).toMatchObject({ status: 403 });
          const manual = {
            id: crypto.randomUUID(),
            assigneeId: reader!.id,
            kind: "question" as const,
            reference: "channel",
            title: "When should we resume?",
          };
          const deliver = (target: typeof manual) =>
            reconcileChannelStatus(signed(ra), f.fleet.id, {
              intervalMinutes: 240,
              briefing: {
                ...writeBase,
                headline: "",
                body: "",
                nextStep: "",
                confirmed: false,
                issueReferences: [],
                actions: [target],
              },
            });
          expect((yield* deliver(manual)).changed).toBe(false);
          const personal = yield* read();
          expect(personal.current).toEqual(partial.current);
          expect(personal.confirmed).toBe(false);
          expect(personal.actions.map((a) => a.title)).toEqual([manual.title]);
          // The project-only reader must stop narrowing the briefing as soon as
          // fleet access is removed, even though the project grant is unchanged.
          const ownerView = () => channelStatus(owner, f.fleet.id, {});
          yield* db.update(sqlite.fleetAccess).set({ allMembersObserver: false });
          expect(yield* Effect.flip(read())).toMatchObject({ status: 404 });
          expect((yield* ownerView()).current).toBeNull();
          yield* refresh();
          expect((yield* ownerView()).current?.phase).toBe("completed");
          yield* observer(reader!.id);
          yield* refresh();
          expect((yield* ownerView()).current?.phase).toBe("idle");
          yield* db
            .update(sqlite.users)
            .set({ active: false })
            .where(eq(sqlite.users.id, reader!.id));
          expect((yield* refresh()).changed).toBe(true);
          const full = yield* ownerView();
          expect(full.current?.phase).toBe("completed");
          yield* db
            .update(sqlite.users)
            .set({ agentShipId: null })
            .where(eq(sqlite.users.id, captain.id));
          yield* db.delete(sqlite.ships).where(eq(sqlite.ships.id, f.ship.id));
          expect((yield* ownerView()).current).toBeNull();
          const refreshed = yield* refresh();
          const remaining = yield* db.select().from(sqlite.channelStatuses);
          expect(remaining.map((r) => r.channelKey)).toEqual(Array(8).fill("starbase"));

          // Keep just the latest audience and follow an exclusive cursor across the page boundary.
          const latest = remaining.find((row) => row.revision === refreshed.revision)!;
          yield* db
            .update(sqlite.channelStatuses)
            .set({ publishedAt: Date.now() - 31 * 24 * 60 * minute });
          yield* db.insert(sqlite.channelStatuses).values(
            Array.from({ length: 22 }, (_, index) => ({
              ...latest,
              revision: latest.revision + index + 1,
            })),
          );
          const page = (before?: number) => channelStatus(owner, f.fleet.id, { before });
          const first = yield* page();
          expect(first.history).toHaveLength(20);
          expect(first.nextBefore).toBe(latest.revision + 2);
          const last = yield* page(first.nextBefore!);
          expect(last.history.map((entry) => entry.revision)).toEqual([latest.revision + 1]);
          expect(last.nextBefore).toBeNull();
          expect((yield* refresh()).changed).toBe(false);
          yield* purgeChannelHistory;
          const rows = yield* db.select().from(sqlite.channelStatuses);
          expect(rows.filter((r) => r.audienceVersion)).toHaveLength(22);
          expect(rows.find((r) => !r.audienceVersion)).toMatchObject({
            headline: "",
            body: "",
            author: "",
            maintenance: null,
          });
          // A move writes an alias even when the reader cannot see the destination.
          yield* db.insert(sqlite.issueAliases).values({
            organisationId: f.organisation.id,
            issueId: f.issue.id,
            identifier: f.issue.identifier,
          });
          expect(yield* page()).toMatchObject({ enabled: false, current: null, history: [] });
          expect((yield* refresh()).changed).toBe(true);
          expect((yield* page()).history).toEqual([]);
        }),
      ),
    60_000,
  );
});

// Block each transaction after it takes its repeatable-read snapshot. The
// private turn goes first, so a first renewal must advance past its cursor.
function verifyConcurrentRenewal(
  client: Awaited<ReturnType<typeof isolatedDatabase>>["client"],
  captain: Member,
) {
  return Effect.gen(function* () {
    const db = yield* Database;
    const officer = signed(captain);
    const fleet = captain.agentFleetId!;
    const shipId = captain.agentShipId!;
    const read = () => channelStatus(officer, fleet, { shipId }).pipe(Effect.map(fence));
    const turn = { ...(yield* read()), beginTurn: true, operationId: crypto.randomUUID() };
    const waitFor = (count: number) =>
      Effect.gen(function* () {
        for (let n = 0; n < 250; n++) {
          const [row] = yield* postgresRows(db)<{ waiting: number }>(sql`
            select count(*)::int as waiting from pg_stat_activity
            where datname=current_database() and wait_event_type='Lock'`);
          if (row?.waiting === count) return;
          yield* Effect.sleep("20 millis");
        }
        throw new Error("Status writers did not queue behind the officer lock");
      });
    yield* Effect.promise(() => client.query("begin"));
    yield* Effect.promise(() =>
      client.query("select id from users where id=$1 for update", [captain.id]),
    );
    const begin = yield* Effect.forkChild(reconcileChannelStatus(officer, fleet, turn));
    yield* waitFor(1);
    const renewal = yield* Effect.forkChild(
      reconcileChannelStatus(officer, fleet, {
        expectedOfficerId: captain.id,
        expectedFleetId: fleet,
        expectedShipId: shipId,
      }),
    );
    yield* waitFor(2);
    yield* Effect.promise(() => client.query("rollback"));
    expect((yield* Fiber.join(begin)).baseRevision).toBe(1);
    expect(yield* Fiber.join(renewal)).toMatchObject({ baseRevision: 2, revision: 1 });
    expect((yield* read()).baseRevision).toBe(2);
    yield* db.delete(postgres.channelStatuses);
    yield* alter(sql`delete from channel_requests returning channel_key`);
  });
}

describe.skipIf(!testDatabase)("PostgreSQL channel statuses", () => {
  let scope: Scope.Closeable;
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let run: ReturnType<typeof Effect.runPromiseWith<Database | SelectedDatabase>>;
  let seeded: StatusFixture;

  beforeAll(async () => {
    scope = await Effect.runPromise(Scope.make());
    database = await isolatedDatabase("channel_status");
    const context = await Effect.runPromise(
      Layer.buildWithScope(databaseLayer(database.url), scope),
    );
    run = Effect.runPromiseWith(context);
    seeded = await run(
      Effect.gen(function* () {
        const db = yield* Database;
        const f = fixture();
        yield* db.insert(postgres.organisations).values(f.organisation);
        const [owner] = yield* db.insert(postgres.users).values(f.owner).returning();
        yield* db.insert(postgres.fleets).values(f.fleet);
        // Exercise officer actions with inherited admin access alone.
        yield* db.insert(postgres.ships).values(f.ship);
        const [ra, captain] = yield* db.insert(postgres.users).values(f.agents).returning();
        yield* db.insert(postgres.agentCredentials).values([credential(ra!), credential(captain!)]);
        yield* db.insert(postgres.initiatives).values(f.initiative);
        yield* db.insert(postgres.initiativeMemberships).values(
          f.agents.map((a) => ({
            organisationId: f.owner.organisationId,
            initiativeId: f.initiative.id,
            userId: a.id,
            role: "contributor" as const,
          })),
        );
        yield* db.insert(postgres.projects).values(f.project);
        yield* db.insert(postgres.states).values(f.states);
        yield* db.insert(postgres.issues).values(f.issue);
        yield* db.insert(postgres.decisions).values(f.decision);
        yield* db.insert(postgres.projectRepositories).values({
          organisationId: f.organisation.id,
          projectId: f.project.id,
          repository: "example/app",
        });
        return { f, owner: owner!, ra: ra!, captain: captain! };
      }),
    );
  }, 60_000);

  afterAll(async () => {
    if (scope) await Effect.runPromise(Scope.close(scope, Exit.void));
    await database?.drop();
  });

  channelReadChecks(
    () => seeded,
    (effect) => run(effect),
  );

  test(
    "scopes officers and reconciles each channel independently",
    () =>
      run(
        Effect.gen(function* () {
          const db = yield* Database;
          const { f, owner, ra, captain } = seeded;
          yield* verifyCutoff(f, owner, ra);
          yield* verifyConcurrentRenewal(database.client, captain);
          yield* verifyOfficer(owner, ra, captain, f);
          yield* db.delete(postgres.channelStatuses);
          yield* verifyQuietRenewal(owner, ra, captain, f);
          yield* db.delete(postgres.channelStatuses);
          yield* verifyPullBindings(owner, ra, captain);
          yield* db.delete(postgres.channelStatuses);
          yield* verifyIdleShip(owner, ra, captain, f);
          const second = secondShip(f);
          yield* db.insert(postgres.ships).values(second.ship);
          const [secondCaptain] = yield* db
            .insert(postgres.users)
            .values(second.officer)
            .returning();
          yield* db.insert(postgres.agentCredentials).values(credential(secondCaptain!));
          yield* db.insert(postgres.initiativeMemberships).values(second.membership);
          yield* verifyCondensed(owner, ra, captain, secondCaptain!, f);
          yield* db
            .delete(postgres.initiativeMemberships)
            .where(eq(postgres.initiativeMemberships.userId, secondCaptain!.id));
          yield* db
            .delete(postgres.agentCredentials)
            .where(eq(postgres.agentCredentials.userId, secondCaptain!.id));
          yield* db.delete(postgres.users).where(eq(postgres.users.id, secondCaptain!.id));
          yield* db.delete(postgres.ships).where(eq(postgres.ships.id, second.ship.id));
          yield* verify(
            owner,
            ra,
            captain,
            f,
            db
              .update(postgres.issues)
              .set({ stateId: f.completed })
              .where(eq(postgres.issues.id, f.issue.id)),
            db
              .update(postgres.decisions)
              .set({ status: "accepted" })
              .where(eq(postgres.decisions.id, f.decision.id)),
            db
              .update(postgres.users)
              .set({ active: false })
              .where(eq(postgres.users.id, captain.id)),
          );
        }),
      ),
    120_000,
  );
});
