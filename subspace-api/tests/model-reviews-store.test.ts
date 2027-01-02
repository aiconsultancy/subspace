import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type { Member } from "../src/identity";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import {
  getRequirements,
  issueReviewStatus,
  listReviews,
  CodeReviewsInput,
  getCodeReviews,
  recordReview,
  setCodeReviews,
  setRequirements,
  documentReviewStatus,
} from "../src/reviews";
import * as postgres from "../src/schema";
import {
  sqliteIssueActivity,
  type IssueActivityPublisher,
} from "../src/stores/issue-activity/sqlite";
import {
  issueReviewStorePostgres,
  projectReviewStorePostgres,
} from "../src/stores/model-reviews/postgres";
import type { ProjectReviewStore } from "../src/stores/model-reviews/contract";
import { recordReviewWith, setRequirementsWith } from "../src/stores/model-reviews/policy";
import {
  issueReviewStoreSqlite,
  projectReviewStoreSqlite,
} from "../src/stores/model-reviews/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";
import { scopeProjectForContributor } from "./scoped-project-fixture";

type PgDb = (typeof Database)["Service"];
type Actor = "owner" | "editor";
type Kind = "spec" | "requirements" | "design" | "general";
type Reasoning = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type Verdict = "approved" | "changesRequested" | "commented";
type Requirement = { readonly model: string; readonly reasoning?: Reasoning | null };
type RequirementsInput = {
  readonly version: number;
  readonly kinds: Partial<Record<Kind, readonly Requirement[]>>;
};
type RecordInput = {
  readonly kind?: Kind;
  readonly revision?: string;
  readonly document?: string;
  readonly documentRevision?: number;
  readonly model: string;
  readonly reasoning?: Reasoning | null;
  readonly verdict: Verdict;
  readonly subject?: string;
  readonly notes?: string | null;
};
type ListInput = {
  readonly limit?: number;
  readonly cursor?: string;
  readonly kind?: Kind;
  readonly revision?: string;
  readonly document?: string;
  readonly documentRevision?: number;
};
type ReviewSeed = {
  readonly id: string;
  readonly issueId: string;
  readonly kind: Kind;
  readonly model: string;
  readonly reasoning?: Reasoning | null;
  readonly verdict: Verdict;
  readonly subject?: string | null;
  readonly revision?: string | null;
  readonly documentId?: string | null;
  readonly documentRevision?: number | null;
  readonly second: number;
};
type Review = {
  readonly id: string;
  readonly kind: Kind;
  readonly model: string;
  readonly reasoning: Reasoning | null;
  readonly verdict: Verdict;
  readonly subject: string | null;
  readonly revision: string | null;
  readonly documentId: string | null;
  readonly documentRevision: number | null;
  readonly notes: string | null;
  readonly recordedBy: { readonly userId: string; readonly displayName: string };
  readonly createdAt: string;
};
type Status = {
  readonly kind: Kind;
  readonly revision: string;
  readonly subject: string | null;
  readonly documentId: string | null;
  readonly documentRevision: number | null;
  readonly requirements: readonly {
    readonly model: string;
    readonly reasoning: Reasoning | null;
    readonly status: "met" | "missing";
    readonly reviewId: string | null;
  }[];
  readonly allMet: boolean;
};
type Requirements = {
  readonly project: string;
  readonly version: number;
  readonly kinds: Record<
    Kind,
    readonly { readonly model: string; readonly reasoning: Reasoning | null }[]
  >;
};
type CodeReviews = typeof CodeReviewsInput.Type & { readonly project: string };
type Page = { readonly items: readonly Review[]; readonly nextCursor: string | null };
type State = {
  readonly reviews: number;
  readonly activity: readonly string[];
  readonly audit: readonly string[];
  readonly lastActivityAt: number;
  readonly projectVersion: number;
};
type Engine = {
  readonly advanceProjectVersion: (
    ...args: Parameters<ProjectReviewStore["advanceProjectVersion"]>
  ) => Effect.Effect<boolean, unknown>;
  readonly seed: () => Effect.Effect<void, unknown>;
  readonly member: (actor: Actor) => Effect.Effect<Member, unknown>;
  readonly scope: () => Effect.Effect<void, unknown>;
  readonly requirements: (reference: string) => Effect.Effect<Requirements, unknown>;
  readonly codeReviews: (reference: string) => Effect.Effect<CodeReviews, unknown>;
  readonly setCodeReviews: (
    actor: Actor,
    reference: string,
    input: typeof CodeReviewsInput.Type,
  ) => Effect.Effect<CodeReviews, unknown>;
  readonly setRequirements: (
    actor: Actor | Member,
    reference: string,
    input: RequirementsInput,
    abort?: boolean,
  ) => Effect.Effect<Requirements, unknown>;
  readonly record: (
    reference: string,
    input: RecordInput,
    abort?: boolean,
  ) => Effect.Effect<Review, unknown>;
  readonly list: (reference: string, query: ListInput) => Effect.Effect<Page, unknown>;
  readonly issueStatus: (
    reference: string,
    query: { readonly kind: Kind; readonly subject: string; readonly revision: string },
  ) => Effect.Effect<Status, unknown>;
  readonly documentStatus: (reference: string, revision?: number) => Effect.Effect<Status, unknown>;
  readonly revise: (documentId: string, number: number) => Effect.Effect<void, unknown>;
  readonly insertReview: (row: ReviewSeed) => Effect.Effect<void, unknown>;
  readonly setIssue: (
    issueId: string,
    values: { readonly archivedAt?: Date | null; readonly lastActivityAt?: Date },
  ) => Effect.Effect<void, unknown>;
  readonly setProject: (values: {
    readonly archivedAt?: Date | null;
  }) => Effect.Effect<void, unknown>;
  readonly state: (issueId: string) => Effect.Effect<State, unknown>;
  readonly foreignKeyViolations?: () => Effect.Effect<readonly unknown[], unknown>;
};
type Harness = (use: (engine: Engine) => Effect.Effect<void, unknown>) => Promise<void>;

const id = (n: number) =>
  `00000000-0000-4000-8000-${(0xe00000 + n).toString(16).padStart(12, "0")}`;
const at = (second: number) => new Date(Date.UTC(2026, 11, 2, 9, 0, second));
const reviewId = (n: number) => id(0x100 + n);

const ids = {
  home: id(1),
  foreign: id(2),
  owner: id(3),
  editor: id(4),
  foreignOwner: id(5),
  project: id(10),
  foreignProject: id(11),
  state: id(12),
  foreignState: id(13),
  issue: id(20),
  other: id(21),
  foreignIssue: id(22),
  spec: id(30),
  archivedDoc: id(31),
  otherDoc: id(32),
  foreignDoc: id(33),
};

const leadOnly = "Review requirements can be set by the project lead or an administrator.";
const stale = "The project is archived or its version is stale.";
const scopeMessage = "Use either a document revision or an external review subject and revision.";
const noEmpty = { spec: [], requirements: [], design: [], general: [] };
const erSpec = { spec: [{ model: "Example Reviewer" }] };
const rolledBack = new Error("rolled back");

const seedRows = (
  n: number,
  issueId: string,
  overrides: Partial<Omit<ReviewSeed, "id">> = {},
): ReviewSeed => ({
  id: reviewId(n),
  issueId,
  kind: "spec",
  model: "Example Reviewer",
  verdict: "approved",
  subject: "Login flow",
  revision: "r2",
  second: n,
  ...overrides,
});

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values([
      { id: ids.home, provider: "dev", externalId: "model-reviews-home" },
      { id: ids.foreign, provider: "dev", externalId: "model-reviews-foreign" },
    ]);
    yield* db.insert(sqlite.users).values([
      {
        id: ids.owner,
        organisationId: ids.home,
        subject: "owner",
        displayName: "Owner",
        role: "admin",
      },
      { id: ids.editor, organisationId: ids.home, subject: "editor", displayName: "Editor" },
      {
        id: ids.foreignOwner,
        organisationId: ids.foreign,
        subject: "foreign-owner",
        displayName: "Foreign owner",
        role: "admin",
      },
    ]);
    yield* db.insert(sqlite.projects).values([
      {
        id: ids.project,
        organisationId: ids.home,
        key: "NAV",
        name: "Navigation",
        leadId: ids.owner,
        createdByUserId: ids.owner,
        defaultStateId: ids.state,
      },
      {
        id: ids.foreignProject,
        organisationId: ids.foreign,
        key: "NAV",
        name: "Navigation",
        leadId: ids.foreignOwner,
        createdByUserId: ids.foreignOwner,
        defaultStateId: ids.foreignState,
      },
    ]);
    yield* db.insert(sqlite.states).values([
      {
        id: ids.state,
        organisationId: ids.home,
        projectId: ids.project,
        ...workflowStateNameValues({ name: "Todo" }),
        type: "unstarted",
        position: 1,
        isDefault: true,
      },
      {
        id: ids.foreignState,
        organisationId: ids.foreign,
        projectId: ids.foreignProject,
        ...workflowStateNameValues({ name: "Todo" }),
        type: "unstarted",
        position: 1,
        isDefault: true,
      },
    ]);
    yield* db.insert(sqlite.issues).values([
      {
        id: ids.issue,
        organisationId: ids.home,
        projectId: ids.project,
        number: 7,
        identifier: "NAV-7",
        ...issueTextValues({ title: "Login", summary: "Login flow" }),
        stateId: ids.state,
        createdById: ids.owner,
      },
      {
        id: ids.other,
        organisationId: ids.home,
        projectId: ids.project,
        number: 8,
        identifier: "NAV-8",
        ...issueTextValues({ title: "Backend", summary: "Other work" }),
        stateId: ids.state,
        createdById: ids.owner,
      },
      {
        id: ids.foreignIssue,
        organisationId: ids.foreign,
        projectId: ids.foreignProject,
        number: 7,
        identifier: "NAV-7",
        ...issueTextValues({ title: "Foreign", summary: "Foreign login" }),
        stateId: ids.foreignState,
        createdById: ids.foreignOwner,
      },
    ]);
    yield* insertIssueDocumentsSqlite(db, [
      {
        id: ids.spec,
        organisationId: ids.home,
        issueId: ids.issue,
        originalProjectId: ids.project,
        reference: "NAV-DOC-1",
        type: "spec",
        authorId: ids.owner,
        currentRevision: 2,
        createdAt: at(1),
        updatedAt: at(2),
      },
      {
        id: ids.archivedDoc,
        organisationId: ids.home,
        issueId: ids.issue,
        originalProjectId: ids.project,
        reference: "NAV-DOC-2",
        type: "general",
        authorId: ids.editor,
        currentRevision: 1,
        archivedAt: at(5),
        createdAt: at(2),
        updatedAt: at(5),
      },
      {
        id: ids.otherDoc,
        organisationId: ids.home,
        issueId: ids.other,
        originalProjectId: ids.project,
        reference: "NAV-DOC-3",
        type: "spec",
        authorId: ids.owner,
        currentRevision: 1,
        createdAt: at(3),
        updatedAt: at(3),
      },
      {
        id: ids.foreignDoc,
        organisationId: ids.foreign,
        issueId: ids.foreignIssue,
        originalProjectId: ids.foreignProject,
        reference: "NAV-DOC-1",
        type: "spec",
        authorId: ids.foreignOwner,
        currentRevision: 1,
        createdAt: at(1),
        updatedAt: at(1),
      },
    ]);
    yield* db.insert(sqlite.documentRevisions).values([
      {
        organisationId: ids.home,
        documentId: ids.spec,
        number: 1,
        title: "Spec v1",
        content: "Spec body one",
        authorId: ids.owner,
        createdAt: at(1),
      },
      {
        organisationId: ids.home,
        documentId: ids.spec,
        number: 2,
        title: "Spec v2",
        content: "Spec body two",
        authorId: ids.editor,
        createdAt: at(2),
      },
      {
        organisationId: ids.home,
        documentId: ids.archivedDoc,
        number: 1,
        title: "Runbook",
        content: "Runbook body",
        authorId: ids.editor,
        createdAt: at(2),
      },
      {
        organisationId: ids.home,
        documentId: ids.otherDoc,
        number: 1,
        title: "Other",
        content: "Other body",
        authorId: ids.owner,
        createdAt: at(3),
      },
      {
        organisationId: ids.foreign,
        documentId: ids.foreignDoc,
        number: 1,
        title: "Foreign spec",
        content: "Foreign body",
        authorId: ids.foreignOwner,
        createdAt: at(1),
      },
    ]);
  });
}

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values([
      { id: ids.home, provider: "dev", externalId: "model-reviews-home" },
      { id: ids.foreign, provider: "dev", externalId: "model-reviews-foreign" },
    ]);
    yield* db.insert(postgres.users).values([
      {
        id: ids.owner,
        organisationId: ids.home,
        subject: "owner",
        displayName: "Owner",
        role: "admin",
      },
      { id: ids.editor, organisationId: ids.home, subject: "editor", displayName: "Editor" },
      {
        id: ids.foreignOwner,
        organisationId: ids.foreign,
        subject: "foreign-owner",
        displayName: "Foreign owner",
        role: "admin",
      },
    ]);
    yield* db.insert(postgres.projects).values([
      {
        id: ids.project,
        organisationId: ids.home,
        key: "NAV",
        name: "Navigation",
        leadId: ids.owner,
        createdByUserId: ids.owner,
        defaultStateId: ids.state,
      },
      {
        id: ids.foreignProject,
        organisationId: ids.foreign,
        key: "NAV",
        name: "Navigation",
        leadId: ids.foreignOwner,
        createdByUserId: ids.foreignOwner,
        defaultStateId: ids.foreignState,
      },
    ]);
    yield* db.insert(postgres.states).values([
      {
        id: ids.state,
        organisationId: ids.home,
        projectId: ids.project,
        name: "Todo",
        type: "unstarted",
        position: 1,
        isDefault: true,
      },
      {
        id: ids.foreignState,
        organisationId: ids.foreign,
        projectId: ids.foreignProject,
        name: "Todo",
        type: "unstarted",
        position: 1,
        isDefault: true,
      },
    ]);
    yield* db.insert(postgres.issues).values([
      {
        id: ids.issue,
        organisationId: ids.home,
        projectId: ids.project,
        number: 7,
        identifier: "NAV-7",
        title: "Login",
        summary: "Login flow",
        stateId: ids.state,
        createdById: ids.owner,
      },
      {
        id: ids.other,
        organisationId: ids.home,
        projectId: ids.project,
        number: 8,
        identifier: "NAV-8",
        title: "Backend",
        summary: "Other work",
        stateId: ids.state,
        createdById: ids.owner,
      },
      {
        id: ids.foreignIssue,
        organisationId: ids.foreign,
        projectId: ids.foreignProject,
        number: 7,
        identifier: "NAV-7",
        title: "Foreign",
        summary: "Foreign login",
        stateId: ids.foreignState,
        createdById: ids.foreignOwner,
      },
    ]);
    yield* insertIssueDocumentsPostgres(db, [
      {
        id: ids.spec,
        organisationId: ids.home,
        issueId: ids.issue,
        originalProjectId: ids.project,
        reference: "NAV-DOC-1",
        type: "spec",
        authorId: ids.owner,
        currentRevision: 2,
        createdAt: at(1),
        updatedAt: at(2),
      },
      {
        id: ids.archivedDoc,
        organisationId: ids.home,
        issueId: ids.issue,
        originalProjectId: ids.project,
        reference: "NAV-DOC-2",
        type: "general",
        authorId: ids.editor,
        currentRevision: 1,
        archivedAt: at(5),
        createdAt: at(2),
        updatedAt: at(5),
      },
      {
        id: ids.otherDoc,
        organisationId: ids.home,
        issueId: ids.other,
        originalProjectId: ids.project,
        reference: "NAV-DOC-3",
        type: "spec",
        authorId: ids.owner,
        currentRevision: 1,
        createdAt: at(3),
        updatedAt: at(3),
      },
      {
        id: ids.foreignDoc,
        organisationId: ids.foreign,
        issueId: ids.foreignIssue,
        originalProjectId: ids.foreignProject,
        reference: "NAV-DOC-1",
        type: "spec",
        authorId: ids.foreignOwner,
        currentRevision: 1,
        createdAt: at(1),
        updatedAt: at(1),
      },
    ]);
    yield* db.insert(postgres.documentRevisions).values([
      {
        organisationId: ids.home,
        documentId: ids.spec,
        number: 1,
        title: "Spec v1",
        content: "Spec body one",
        authorId: ids.owner,
        createdAt: at(1),
      },
      {
        organisationId: ids.home,
        documentId: ids.spec,
        number: 2,
        title: "Spec v2",
        content: "Spec body two",
        authorId: ids.editor,
        createdAt: at(2),
      },
      {
        organisationId: ids.home,
        documentId: ids.archivedDoc,
        number: 1,
        title: "Runbook",
        content: "Runbook body",
        authorId: ids.editor,
        createdAt: at(2),
      },
      {
        organisationId: ids.home,
        documentId: ids.otherDoc,
        number: 1,
        title: "Other",
        content: "Other body",
        authorId: ids.owner,
        createdAt: at(3),
      },
      {
        organisationId: ids.foreign,
        documentId: ids.foreignDoc,
        number: 1,
        title: "Foreign spec",
        content: "Foreign body",
        authorId: ids.foreignOwner,
        createdAt: at(1),
      },
    ]);
  });
}

function sqliteEngine(
  db: SqliteDatabase,
  publish: IssueActivityPublisher = () => Effect.void,
): Engine {
  const member = (who: Actor | Member): Effect.Effect<Member, unknown> =>
    typeof who !== "string"
      ? Effect.succeed(who)
      : db
          .select()
          .from(sqlite.users)
          .where(eq(sqlite.users.id, who === "owner" ? ids.owner : ids.editor))
          .pipe(Effect.map(([row]) => row!));
  const activity = sqliteIssueActivity(db, publish);
  const selected = { backend: "sqlite" as const, ...activity };
  const onSelected = <A, E>(effect: Effect.Effect<A, E, SelectedDatabase>) =>
    effect.pipe(Effect.provideService(SelectedDatabase, selected));
  return {
    seed: () => seedSqlite(db),
    member,
    scope: () =>
      scopeProjectForContributor((statement) => db.run(statement), {
        organisationId: ids.home,
        projectId: ids.project,
        ownerId: ids.owner,
        contributorId: ids.editor,
      }),
    requirements: (reference) =>
      Effect.flatMap(member("owner"), (m) => onSelected(getRequirements(m, reference))),
    codeReviews: (reference) =>
      Effect.flatMap(member("editor"), (m) => onSelected(getCodeReviews(m, reference))),
    setCodeReviews: (actor, reference, input) =>
      Effect.flatMap(member(actor), (m) => onSelected(setCodeReviews(m, reference, input))),
    setRequirements: (actor, reference, input, abort = false) =>
      Effect.flatMap(member(actor), (m) =>
        abort
          ? db.transaction((tx) =>
              Effect.andThen(
                setRequirementsWith(projectReviewStoreSqlite(tx, m), m, reference, input),
                Effect.fail(rolledBack),
              ),
            )
          : onSelected(setRequirements(m, reference, input)),
      ),
    record: (reference, input, abort = false) =>
      Effect.flatMap(member("editor"), (m) =>
        abort
          ? activity.withIssueActivity((tx, append) =>
              Effect.andThen(
                recordReviewWith(issueReviewStoreSqlite(tx, m, append), m, reference, input),
                Effect.fail(rolledBack),
              ),
            )
          : onSelected(recordReview(m, reference, input)),
      ),
    list: (reference, query) =>
      Effect.flatMap(member("owner"), (m) => onSelected(listReviews(m, reference, query))),
    issueStatus: (reference, query) =>
      Effect.flatMap(member("owner"), (m) => onSelected(issueReviewStatus(m, reference, query))),
    documentStatus: (reference, revision) =>
      Effect.flatMap(member("owner"), (m) =>
        onSelected(documentReviewStatus(m, reference, revision)),
      ),
    revise: (documentId, number) =>
      Effect.gen(function* () {
        yield* db.insert(sqlite.documentRevisions).values({
          organisationId: ids.home,
          documentId,
          number,
          title: `Spec v${number}`,
          content: `Spec body ${number}`,
          authorId: ids.owner,
        });
        yield* db
          .update(sqlite.documents)
          .set({ revisionNumber: number, version: number })
          .where(eq(sqlite.documents.id, documentId));
      }),
    insertReview: (row) =>
      db.insert(sqlite.issueReviews).values({
        id: row.id,
        organisationId: ids.home,
        issueId: row.issueId,
        kind: row.kind,
        model: row.model,
        reasoning: row.reasoning ?? null,
        verdict: row.verdict,
        subject: row.subject ?? null,
        revision: row.revision ?? null,
        documentId: row.documentId ?? null,
        documentRevision: row.documentRevision ?? null,
        notes: null,
        recordedById: ids.editor,
        createdAt: at(row.second),
      }),
    advanceProjectVersion: (projectId, expected, next) =>
      Effect.flatMap(member("owner"), (m) =>
        db.transaction((tx) =>
          projectReviewStoreSqlite(tx, m).advanceProjectVersion(projectId, expected, next),
        ),
      ),
    setIssue: (issueId, values) =>
      db.update(sqlite.issues).set(values).where(eq(sqlite.issues.id, issueId)),
    setProject: (values) =>
      db.update(sqlite.projects).set(values).where(eq(sqlite.projects.id, ids.project)),
    state: (issueId) =>
      Effect.gen(function* () {
        const reviews = yield* db.select({ id: sqlite.issueReviews.id }).from(sqlite.issueReviews);
        const activity = yield* db
          .select({ kind: sqlite.issueActivity.kind })
          .from(sqlite.issueActivity)
          .where(eq(sqlite.issueActivity.issueId, issueId));
        const audit = yield* db.select({ action: sqlite.auditLogs.action }).from(sqlite.auditLogs);
        const [issue] = yield* db
          .select({ lastActivityAt: sqlite.issues.lastActivityAt })
          .from(sqlite.issues)
          .where(eq(sqlite.issues.id, issueId));
        const [project] = yield* db
          .select({ version: sqlite.projects.version })
          .from(sqlite.projects)
          .where(eq(sqlite.projects.id, ids.project));
        return {
          reviews: reviews.length,
          activity: activity.map(({ kind }) => kind).sort(),
          audit: audit.map(({ action }) => action).sort(),
          lastActivityAt: issue!.lastActivityAt.valueOf(),
          projectVersion: project!.version,
        };
      }),
    foreignKeyViolations: () => db.$client<{ readonly table: string }>`PRAGMA foreign_key_check`,
  };
}

function postgresEngine(db: PgDb): Engine {
  const member = (who: Actor | Member): Effect.Effect<Member, unknown> =>
    typeof who !== "string"
      ? Effect.succeed(who)
      : db
          .select()
          .from(postgres.users)
          .where(eq(postgres.users.id, who === "owner" ? ids.owner : ids.editor))
          .pipe(Effect.map(([row]) => row!));
  return {
    seed: () => seedPostgres(db),
    member,
    scope: () =>
      scopeProjectForContributor((statement) => db.execute(statement), {
        organisationId: ids.home,
        projectId: ids.project,
        ownerId: ids.owner,
        contributorId: ids.editor,
      }),
    requirements: (reference) =>
      Effect.flatMap(member("owner"), (m) =>
        getRequirements(m, reference).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      ),
    codeReviews: (reference) =>
      Effect.flatMap(member("editor"), (m) =>
        getCodeReviews(m, reference).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      ),
    setCodeReviews: (actor, reference, input) =>
      Effect.flatMap(member(actor), (m) =>
        setCodeReviews(m, reference, input).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      ),
    setRequirements: (actor, reference, input, abort = false) =>
      Effect.flatMap(member(actor), (m) =>
        abort
          ? db.transaction((tx) =>
              Effect.andThen(
                setRequirementsWith(projectReviewStorePostgres(tx, m), m, reference, input),
                Effect.fail(rolledBack),
              ),
            )
          : setRequirements(m, reference, input).pipe(
              Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
            ),
      ),
    record: (reference, input, abort = false) =>
      Effect.flatMap(member("editor"), (m) =>
        abort
          ? db.transaction((tx) =>
              Effect.andThen(
                recordReviewWith(issueReviewStorePostgres(tx, m), m, reference, input),
                Effect.fail(rolledBack),
              ),
            )
          : recordReview(m, reference, input).pipe(
              Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
            ),
      ),
    list: (reference, query) =>
      Effect.flatMap(member("owner"), (m) =>
        listReviews(m, reference, query).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      ),
    issueStatus: (reference, query) =>
      Effect.flatMap(member("owner"), (m) =>
        issueReviewStatus(m, reference, query).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      ),
    documentStatus: (reference, revision) =>
      Effect.flatMap(member("owner"), (m) =>
        documentReviewStatus(m, reference, revision).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      ),
    revise: (documentId, number) =>
      Effect.gen(function* () {
        yield* db.insert(postgres.documentRevisions).values({
          organisationId: ids.home,
          documentId,
          number,
          title: `Spec v${number}`,
          content: `Spec body ${number}`,
          authorId: ids.owner,
        });
        yield* db
          .update(postgres.documents)
          .set({ revisionNumber: number, version: number })
          .where(eq(postgres.documents.id, documentId));
      }),
    insertReview: (row) =>
      db.insert(postgres.issueReviews).values({
        id: row.id,
        organisationId: ids.home,
        issueId: row.issueId,
        kind: row.kind,
        model: row.model,
        reasoning: row.reasoning ?? null,
        verdict: row.verdict,
        subject: row.subject ?? null,
        revision: row.revision ?? null,
        documentId: row.documentId ?? null,
        documentRevision: row.documentRevision ?? null,
        notes: null,
        recordedById: ids.editor,
        createdAt: at(row.second),
      }),
    advanceProjectVersion: (projectId, expected, next) =>
      Effect.flatMap(member("owner"), (m) =>
        db.transaction((tx) =>
          projectReviewStorePostgres(tx, m).advanceProjectVersion(projectId, expected, next),
        ),
      ),
    setIssue: (issueId, values) =>
      db.update(postgres.issues).set(values).where(eq(postgres.issues.id, issueId)),
    setProject: (values) =>
      db.update(postgres.projects).set(values).where(eq(postgres.projects.id, ids.project)),
    state: (issueId) =>
      Effect.gen(function* () {
        const reviews = yield* db
          .select({ id: postgres.issueReviews.id })
          .from(postgres.issueReviews);
        const activity = yield* db
          .select({ kind: postgres.issueActivity.kind })
          .from(postgres.issueActivity)
          .where(eq(postgres.issueActivity.issueId, issueId));
        const audit = yield* db
          .select({ action: postgres.auditLogs.action })
          .from(postgres.auditLogs);
        const [issue] = yield* db
          .select({ lastActivityAt: postgres.issues.lastActivityAt })
          .from(postgres.issues)
          .where(eq(postgres.issues.id, issueId));
        const [project] = yield* db
          .select({ version: postgres.projects.version })
          .from(postgres.projects)
          .where(eq(postgres.projects.id, ids.project));
        return {
          reviews: reviews.length,
          activity: activity.map(({ kind }) => kind).sort(),
          audit: audit.map(({ action }) => action).sort(),
          lastActivityAt: issue!.lastActivityAt.valueOf(),
          projectVersion: project!.version,
        };
      }),
  };
}

function cases(run: Harness) {
  test("the project CAS keeps supplied versions, mixed-case UUIDs and tenant isolation", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        const before = yield* engine.state(ids.issue);
        expect(yield* engine.advanceProjectVersion(ids.foreignProject, 1, 7)).toBe(false);
        expect(yield* engine.advanceProjectVersion(ids.project, 0, 7)).toBe(false);
        expect(yield* engine.state(ids.issue)).toEqual(before);
        expect(yield* engine.advanceProjectVersion(ids.project.toUpperCase(), 1, 7)).toBe(true);
        const after = yield* engine.state(ids.issue);
        expect(after).toEqual({ ...before, projectVersion: 7 });
        expect(yield* engine.advanceProjectVersion(ids.project, 1, 8)).toBe(false);
        expect(yield* engine.state(ids.issue)).toEqual(after);
      }),
    ));

  test("requirements are set by the project lead or an administrator, against the current version", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        expect(yield* engine.requirements("NAV")).toEqual({
          project: "NAV",
          version: 1,
          kinds: noEmpty,
        });
        expect(
          yield* Effect.flip(
            engine.setRequirements("editor", "NAV", { version: 1, kinds: erSpec }),
          ),
        ).toMatchObject({ status: 403, detail: leadOnly });
        expect(
          yield* Effect.flip(engine.setRequirements("owner", "NAV", { version: 9, kinds: erSpec })),
        ).toMatchObject({ status: 409, detail: stale, currentVersion: 1 });

        expect(
          yield* engine.setRequirements("owner", "NAV", { version: 1, kinds: erSpec }),
        ).toEqual({
          project: "NAV",
          version: 2,
          kinds: { ...noEmpty, spec: [{ model: "Example Reviewer", reasoning: null }] },
        });
        expect(
          yield* Effect.flip(engine.setRequirements("owner", "NAV", { version: 1, kinds: erSpec })),
        ).toMatchObject({ status: 409, detail: stale, currentVersion: 2 });

        yield* engine.setProject({ archivedAt: new Date() });
        expect(
          yield* Effect.flip(engine.setRequirements("owner", "NAV", { version: 2, kinds: erSpec })),
        ).toMatchObject({ status: 409, detail: stale, currentVersion: 2 });
        yield* engine.setProject({ archivedAt: null });

        expect(yield* engine.requirements("NAV")).toMatchObject({
          version: 2,
          kinds: { spec: [{ model: "Example Reviewer", reasoning: null }] },
        });
      }),
    ));

  test("code reviews are read by a contributor and set by the lead, against the current version", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        const reviews = [{ name: "defect-review", models: ["opus", "sol"], instructions: null }];
        const set = (actor: Actor, version: number) =>
          engine.setCodeReviews(actor, "NAV", { version, reviews });
        expect(yield* Effect.flip(set("editor", 1))).toMatchObject({ status: 403 });
        expect(yield* Effect.flip(set("owner", 9))).toMatchObject({ status: 409 });
        expect(yield* engine.codeReviews("NAV")).toEqual({
          project: "NAV",
          version: 1,
          reviews: [],
        });
        const saved = { project: "NAV", version: 2, reviews };
        expect(yield* set("owner", 1)).toEqual(saved);
        expect(yield* engine.codeReviews("NAV")).toEqual(saved);
        expect((yield* engine.state(ids.issue)).audit).toEqual(["projectCodeReviewsUpdated"]);
        yield* engine.setProject({ archivedAt: new Date() });
        expect(yield* Effect.flip(set("owner", 2))).toMatchObject({ status: 409 });
      }),
    ));

  test("uses refreshed membership rather than a stale administrator role for requirements", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        const editor = yield* engine.member("editor");
        yield* engine.scope();
        const before = yield* engine.state(ids.issue);
        expect(
          yield* Effect.flip(
            engine.setRequirements({ ...editor, role: "admin" }, "NAV", {
              version: 1,
              kinds: erSpec,
            }),
          ),
        ).toMatchObject({ status: 403, detail: leadOnly });
        expect(yield* engine.requirements("NAV")).toEqual({
          project: "NAV",
          version: 1,
          kinds: noEmpty,
        });
        expect(yield* engine.state(ids.issue)).toEqual(before);
      }),
    ));

  test("an external target is met only by an approved review of its subject and revision on this issue", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        yield* engine.setRequirements("owner", ids.project.toUpperCase(), {
          version: 1,
          kinds: erSpec,
        });
        const approved = yield* engine.record(ids.issue.toUpperCase(), {
          kind: "spec",
          subject: "Login flow",
          revision: "r2",
          model: "Example Reviewer",
          verdict: "approved",
        });
        expect(approved).toMatchObject({
          kind: "spec",
          model: "Example Reviewer",
          reasoning: null,
          verdict: "approved",
          subject: "Login flow",
          revision: "r2",
          documentId: null,
          documentRevision: null,
          notes: null,
          recordedBy: { userId: ids.editor },
        });
        expect(
          yield* engine.issueStatus("nav-7", {
            kind: "spec",
            subject: "Login flow",
            revision: "r2",
          }),
        ).toEqual({
          kind: "spec",
          revision: "r2",
          subject: "Login flow",
          documentId: null,
          documentRevision: null,
          requirements: [
            { model: "Example Reviewer", reasoning: null, status: "met", reviewId: approved.id },
          ],
          allMet: true,
        });

        expect(
          yield* engine.issueStatus("NAV-7", {
            kind: "spec",
            subject: "Login flow",
            revision: "r3",
          }),
        ).toMatchObject({ allMet: false, requirements: [{ status: "missing", reviewId: null }] });
        expect(
          yield* engine.issueStatus("NAV-7", {
            kind: "spec",
            subject: "Other flow",
            revision: "r2",
          }),
        ).toMatchObject({ allMet: false, requirements: [{ status: "missing", reviewId: null }] });
        expect(
          yield* engine.issueStatus("NAV-7", {
            kind: "general",
            subject: "Login flow",
            revision: "r2",
          }),
        ).toMatchObject({ allMet: true, requirements: [] });

        for (const verdict of ["changesRequested", "commented"] as const)
          yield* engine.record("NAV-7", {
            kind: "spec",
            subject: "Login flow",
            revision: "r3",
            model: "Example Reviewer",
            verdict,
          });
        yield* engine.record("NAV-8", {
          kind: "spec",
          subject: "Login flow",
          revision: "r3",
          model: "Example Reviewer",
          verdict: "approved",
        });
        expect(
          yield* engine.issueStatus("NAV-7", {
            kind: "spec",
            subject: "Login flow",
            revision: "r3",
          }),
        ).toMatchObject({ allMet: false, requirements: [{ status: "missing" }] });
        expect(
          yield* engine.issueStatus("NAV-8", {
            kind: "spec",
            subject: "Login flow",
            revision: "r3",
          }),
        ).toMatchObject({ allMet: true });
      }),
    ));

  test("a document target is met only by a review of the revision it names", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        yield* engine.setRequirements("owner", "NAV", { version: 1, kinds: erSpec });
        const first = yield* engine.record("nav-7", {
          document: ids.spec.toUpperCase(),
          documentRevision: 1,
          model: "Example Reviewer",
          verdict: "approved",
        });
        expect(first).toMatchObject({
          kind: "spec",
          documentId: ids.spec,
          documentRevision: 1,
          subject: null,
          revision: null,
        });

        expect(yield* engine.documentStatus("NAV-DOC-1")).toMatchObject({
          kind: "spec",
          revision: "2",
          documentId: ids.spec,
          documentRevision: 2,
          allMet: false,
          requirements: [{ status: "missing", reviewId: null }],
        });
        expect(yield* engine.documentStatus("nav-doc-1", 1)).toMatchObject({
          revision: "1",
          documentRevision: 1,
          allMet: true,
          requirements: [{ status: "met", reviewId: first.id }],
        });
        expect(yield* Effect.flip(engine.documentStatus("NAV-DOC-1", 9))).toMatchObject({
          status: 404,
          detail: "Document revision not found.",
        });

        yield* engine.revise(ids.spec, 3);
        expect(yield* engine.documentStatus("NAV-DOC-1")).toMatchObject({
          revision: "3",
          allMet: false,
        });
        const current = yield* engine.record("NAV-7", {
          document: "NAV-DOC-1",
          model: "Example Reviewer",
          verdict: "approved",
        });
        expect(current).toMatchObject({ documentRevision: 3 });
        expect(yield* engine.documentStatus("NAV-DOC-1")).toMatchObject({
          allMet: true,
          requirements: [{ status: "met", reviewId: current.id }],
        });
      }),
    ));

  test("reasoning compares by level and models by their tokens, and each review meets one requirement", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        yield* engine.setRequirements("owner", "NAV", {
          version: 1,
          kinds: { spec: [{ model: "Example Reviewer", reasoning: "medium" }] },
        });
        yield* engine.insertReview(seedRows(0, ids.issue, { reasoning: null }));
        yield* engine.insertReview(seedRows(1, ids.issue, { reasoning: "low" }));
        yield* engine.insertReview(
          seedRows(2, ids.issue, { model: "Reviewer Example", reasoning: "high" }),
        );
        yield* engine.insertReview(
          seedRows(3, ids.issue, { model: "Other Example Reviewer 2", reasoning: "high" }),
        );
        yield* engine.insertReview(seedRows(4, ids.issue, { reasoning: "xhigh" }));
        yield* engine.insertReview(seedRows(5, ids.other, { reasoning: "max" }));

        const status = () =>
          engine.issueStatus("NAV-7", { kind: "spec", subject: "Login flow", revision: "r2" });
        expect(yield* status()).toMatchObject({
          allMet: true,
          requirements: [
            {
              model: "Example Reviewer",
              reasoning: "medium",
              status: "met",
              reviewId: reviewId(3),
            },
          ],
        });

        yield* engine.setRequirements("owner", "NAV", {
          version: 2,
          kinds: {
            spec: [
              { model: "Example Reviewer", reasoning: null },
              { model: "Example Reviewer", reasoning: "high" },
            ],
          },
        });
        expect(yield* status()).toMatchObject({
          allMet: true,
          requirements: [
            { reasoning: null, status: "met", reviewId: reviewId(0) },
            { reasoning: "high", status: "met", reviewId: reviewId(3) },
          ],
        });

        yield* engine.setRequirements("owner", "NAV", {
          version: 3,
          kinds: { spec: [{ model: "Example Reviewer", reasoning: "max" }] },
        });
        expect(yield* status()).toMatchObject({
          allMet: false,
          requirements: [{ status: "missing", reviewId: null }],
        });
      }),
    ));

  test("reviews list newest first within one issue, with filters, pages and refused cursors", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        yield* engine.insertReview(seedRows(10, ids.issue, { second: 1 }));
        yield* engine.insertReview(
          seedRows(11, ids.issue, {
            second: 2,
            documentId: ids.spec,
            documentRevision: 1,
            subject: null,
            revision: null,
          }),
        );
        yield* engine.insertReview(
          seedRows(12, ids.issue, {
            second: 3,
            kind: "general",
            verdict: "commented",
            subject: "Runbook",
            revision: "r1",
          }),
        );
        yield* engine.insertReview(
          seedRows(13, ids.other, { second: 4, revision: "r1", subject: "Login flow" }),
        );

        const listed = (query: ListInput) =>
          engine.list("NAV-7", query).pipe(Effect.map((page) => page.items.map((row) => row.id)));

        expect(yield* listed({})).toEqual([reviewId(12), reviewId(11), reviewId(10)]);
        const first = yield* engine.list("NAV-7", { limit: 2 });
        expect(first.items.map((row) => row.id)).toEqual([reviewId(12), reviewId(11)]);
        expect(first.nextCursor).not.toBeNull();
        expect(
          (yield* engine.list("NAV-7", { limit: 2, cursor: first.nextCursor! })).items.map(
            (row) => row.id,
          ),
        ).toEqual([reviewId(10)]);
        expect(yield* listed({ kind: "spec" })).toEqual([reviewId(11), reviewId(10)]);
        expect(yield* listed({ revision: "r1" })).toEqual([reviewId(12)]);
        expect(yield* listed({ revision: "r2" })).toEqual([reviewId(10)]);
        expect(yield* listed({ document: "NAV-DOC-1" })).toEqual([reviewId(11)]);
        expect(yield* listed({ document: "NAV-DOC-1", documentRevision: 1 })).toEqual([
          reviewId(11),
        ]);
        expect(yield* listed({ document: "NAV-DOC-1", documentRevision: 2 })).toEqual([]);

        expect(yield* Effect.flip(engine.list("NAV-7", { documentRevision: 1 }))).toMatchObject({
          status: 400,
          detail: "Supply a document for its revision.",
        });
        expect(yield* Effect.flip(engine.list("NAV-7", { document: "NAV-DOC-3" }))).toMatchObject({
          status: 404,
          detail: "Document not found for this issue.",
        });
        expect(yield* Effect.flip(engine.list("NAV-99", {}))).toMatchObject({
          status: 404,
          detail: "Issue not found.",
        });
        expect(
          yield* Effect.flip(engine.list("NAV-7", { kind: "general", cursor: first.nextCursor! })),
        ).toMatchObject({ status: 400, detail: "The cursor is invalid for these filters." });
      }),
    ));

  test("invalid review scope is refused and records nothing", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        const base = { model: "Example Reviewer", verdict: "approved" } as const;
        const refusals: readonly [string, RecordInput, number, string][] = [
          [
            "document on another issue",
            { ...base, document: "NAV-DOC-3" },
            404,
            "Document not found for this issue.",
          ],
          [
            "document of another organisation",
            { ...base, document: ids.foreignDoc },
            404,
            "Document not found.",
          ],
          ["unknown document", { ...base, document: "NAV-DOC-9" }, 404, "Document not found."],
          [
            "unknown document revision",
            { ...base, document: "NAV-DOC-1", documentRevision: 9 },
            404,
            "Document revision not found.",
          ],
          [
            "document with a subject",
            { ...base, document: "NAV-DOC-1", subject: "x" },
            400,
            scopeMessage,
          ],
          [
            "document with another kind",
            { ...base, document: "NAV-DOC-1", kind: "general" },
            400,
            scopeMessage,
          ],
          [
            "revision without a document",
            { ...base, documentRevision: 1, subject: "x", revision: "r1" },
            400,
            scopeMessage,
          ],
          [
            "subject without revision",
            { ...base, subject: "x" },
            400,
            "Provide both external review subject and revision.",
          ],
          [
            "revision without subject",
            { ...base, revision: "r1" },
            400,
            "Provide both external review subject and revision.",
          ],
          [
            "archived document",
            { ...base, document: "NAV-DOC-2" },
            409,
            "Unarchive the document before recording reviews.",
          ],
        ];
        const before = yield* engine.state(ids.issue);
        for (const [, input, status, detail] of refusals)
          expect(yield* Effect.flip(engine.record("NAV-7", input))).toMatchObject({
            status,
            detail,
          });
        expect(
          yield* Effect.flip(
            engine.record(ids.foreignIssue, { ...base, subject: "x", revision: "r1" }),
          ),
        ).toMatchObject({ status: 404, detail: "Issue not found." });

        yield* engine.setIssue(ids.issue, { archivedAt: new Date() });
        expect(
          yield* Effect.flip(engine.record("NAV-7", { ...base, subject: "x", revision: "r1" })),
        ).toMatchObject({
          status: 409,
          detail: "Unarchive the issue and project before recording reviews.",
        });
        yield* engine.setIssue(ids.issue, { archivedAt: null });
        yield* engine.setProject({ archivedAt: new Date() });
        expect(
          yield* Effect.flip(engine.record("NAV-7", { ...base, subject: "x", revision: "r1" })),
        ).toMatchObject({
          status: 409,
          detail: "Unarchive the issue and project before recording reviews.",
        });
        yield* engine.setProject({ archivedAt: null });

        expect(yield* engine.state(ids.issue)).toEqual(before);
      }),
    ));

  test("a recorded review is attributed, touches the issue and is audited, and a rollback leaves nothing", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        const past = new Date(Date.UTC(2000, 0, 1));
        yield* engine.setIssue(ids.issue, { lastActivityAt: past });
        const before = yield* engine.state(ids.issue);

        const recorded = yield* engine.record("NAV-7", {
          kind: "general",
          subject: "Runbook",
          revision: "r1",
          model: "Example Reviewer",
          verdict: "approved",
          notes: "Checked",
        });
        expect(recorded).toMatchObject({
          verdict: "approved",
          notes: "Checked",
          recordedBy: { userId: ids.editor, displayName: "Editor" },
        });
        const after = yield* engine.state(ids.issue);
        expect(after.reviews).toBe(before.reviews + 1);
        expect(after.activity.filter((kind) => kind === "review.recorded")).toHaveLength(1);
        expect(after.audit.filter((action) => action === "review.recorded")).toHaveLength(1);
        expect(after.lastActivityAt).toBeGreaterThan(past.valueOf());

        const future = new Date(Date.UTC(2100, 0, 1));
        yield* engine.setIssue(ids.issue, { lastActivityAt: future });
        yield* engine.record("NAV-7", {
          kind: "general",
          subject: "Runbook",
          revision: "r2",
          model: "Example Reviewer",
          verdict: "commented",
        });
        expect((yield* engine.state(ids.issue)).lastActivityAt).toBe(future.valueOf());

        const settled = yield* engine.state(ids.issue);
        expect(
          yield* Effect.flip(
            engine.record(
              "NAV-7",
              {
                kind: "general",
                subject: "Runbook",
                revision: "r3",
                model: "Example Reviewer",
                verdict: "approved",
              },
              true,
            ),
          ),
        ).toBeInstanceOf(Error);
        expect(yield* engine.state(ids.issue)).toEqual(settled);
      }),
    ));

  test("a rolled back requirement change restores the version, the settings and the audit", () =>
    run((engine) =>
      Effect.gen(function* () {
        yield* engine.seed();
        const before = yield* engine.state(ids.issue);
        expect(
          yield* Effect.flip(
            engine.setRequirements("owner", "NAV", { version: 1, kinds: erSpec }, true),
          ),
        ).toBeInstanceOf(Error);
        expect(yield* engine.requirements("NAV")).toEqual({
          project: "NAV",
          version: 1,
          kinds: noEmpty,
        });
        expect(yield* engine.state(ids.issue)).toEqual(before);

        expect(
          yield* engine.setRequirements("owner", "NAV", { version: 1, kinds: erSpec }),
        ).toMatchObject({ version: 2 });
      }),
    ));
}

describe("SQLite model reviews", () => {
  cases((use) => withSqlite((db) => use(sqliteEngine(db))));

  test("publishes a recorded review once, after its transaction commits, and nothing when it rolls back", async () => {
    const published: string[] = [];
    await withSqlite((db) =>
      Effect.gen(function* () {
        const engine = sqliteEngine(db, (payload) =>
          Effect.sync(() => {
            published.push(payload);
          }),
        );
        yield* engine.seed();
        yield* engine.record("NAV-7", {
          kind: "general",
          subject: "Runbook",
          revision: "r1",
          model: "Example Reviewer",
          verdict: "approved",
        });
        expect(
          yield* Effect.flip(
            engine.record(
              "NAV-7",
              {
                kind: "general",
                subject: "Runbook",
                revision: "r2",
                model: "Example Reviewer",
                verdict: "approved",
              },
              true,
            ),
          ),
        ).toBeInstanceOf(Error);
      }),
    );
    expect(published.map((payload) => JSON.parse(payload))).toMatchObject([
      { issueId: ids.issue, identifier: "NAV-7", action: "issueUpdated" },
    ]);
  });

  test("foreign keys hold after review writes and rollbacks", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const engine = sqliteEngine(db);
        yield* engine.seed();
        yield* engine.setRequirements("owner", "NAV", { version: 1, kinds: erSpec });
        yield* engine.record("NAV-7", {
          document: "NAV-DOC-1",
          documentRevision: 2,
          model: "Example Reviewer",
          verdict: "approved",
        });
        yield* Effect.flip(
          engine.record(
            "NAV-7",
            { document: "NAV-DOC-1", model: "Example Reviewer", verdict: "approved" },
            true,
          ),
        );
        expect(yield* engine.foreignKeyViolations!()).toEqual([]);
      }),
    );
  });
});

describe.skipIf(!testDatabase)("PostgreSQL model reviews", () => {
  cases(async (use) => {
    const database = await isolatedDatabase("model_reviews_store");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) => use(postgresEngine(db))).pipe(
          Effect.provide(databaseLayer(database.url)),
        ),
      );
    } finally {
      await database.drop();
    }
  });
});

describe("code review limits", () => {
  const review = { name: "defect-review", models: ["opus"], instructions: null };
  const accepts = (...reviews: unknown[]) =>
    Schema.decodeUnknownExit(CodeReviewsInput)({ version: 1, reviews })._tag === "Success";

  test("accepts ready-made reviews, own words and OpenCode models", () => {
    expect(
      accepts(review, {
        name: "../Our words",
        models: ["sol", "provider/model:32b"],
        instructions: "Look for jargon.",
      }),
    ).toBe(true);
  });

  test.each([
    ["a ready-made name that reads as a file", [{ ...review, name: ".env" }]],
    ["a ready-made name that reads as a path", [{ ...review, name: "../notes" }]],
    ["a model that nothing runs", [{ ...review, models: ["fable"] }]],
    ["a model that reads as an option", [{ ...review, models: ["--agent=build/x"] }]],
    ["two models in one", [{ ...review, models: ["a/b,c/d"] }]],
    ["no model", [{ ...review, models: [] }]],
    ["the same model twice", [{ ...review, models: ["sol", "sol"] }]],
    ["blank words", [{ ...review, instructions: " \n" }]],
    ["the same name twice", [review, review]],
  ])("refuses %s", (_why, reviews) => {
    expect(accepts(...reviews)).toBe(false);
  });
});
