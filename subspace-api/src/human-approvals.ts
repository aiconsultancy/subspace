import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Database } from "./db";
import {
  approveDesign,
  approveDocument,
  approvalTarget,
  requestDesignChanges,
} from "./decision-choices";
import { approvalType } from "./document-approval-policy";
import { hasFrontendLabel, issueLabelIds, requireFrontendDesign } from "./frontend-design";
import type { Member } from "./identity";
import { Version } from "./initiative-contract";
import { addActivity, readIssue } from "./issues";
import { problem } from "./problems";
import { readProject } from "./projects";
import { decisions, documentRevisions, issueDocuments, issues, projects } from "./schema";
import { Line, Uuid } from "./validation";

type Db = (typeof Database)["Service"];
type Issue = { id: string; projectId: string };
type Project = Pick<
  typeof projects.$inferSelect,
  "requiredHumanApprovalTypes" | "requireFrontendDesignApproval"
>;

const ApprovalItem = Schema.Struct({
  documentId: Uuid,
  documentReference: Line(50),
  documentType: Line(50),
  title: Line(200),
  revision: Version,
  status: Schema.Literals(["missing", "proposed", "approved", "changesRequested"]),
  decisionReference: Schema.NullOr(Line(50)),
});
export const HumanApprovalStatus = Schema.Struct({
  items: Schema.Array(ApprovalItem),
  allMet: Schema.Boolean,
  frontendDesignRequired: Schema.Boolean,
});

export function appliesTo(
  document: { type: string; documentTypeId: string | null },
  project: Project,
) {
  return project.requiredHumanApprovalTypes.includes(approvalType(document));
}

function currentDocuments(
  db: Db,
  member: Member,
  issue: Issue,
  project: Project,
  frontend: boolean,
) {
  const builtIn = project.requiredHumanApprovalTypes.filter(
    (type): type is "spec" | "requirements" | "general" =>
      ["spec", "requirements", "general"].includes(type),
  );
  const custom = project.requiredHumanApprovalTypes.filter(
    (type) => !builtIn.some((kind) => kind === type),
  );
  return db
    .select({
      id: issueDocuments.id,
      reference: issueDocuments.reference,
      type: issueDocuments.type,
      documentTypeId: issueDocuments.documentTypeId,
      revision: issueDocuments.currentRevision,
      title: documentRevisions.title,
    })
    .from(issueDocuments)
    .innerJoin(
      documentRevisions,
      and(
        eq(issueDocuments.organisationId, documentRevisions.organisationId),
        eq(issueDocuments.id, documentRevisions.documentId),
        eq(issueDocuments.currentRevision, documentRevisions.number),
      ),
    )
    .where(
      and(
        eq(issueDocuments.organisationId, member.organisationId),
        eq(issueDocuments.issueId, issue.id),
        isNull(issueDocuments.archivedAt),
        or(
          and(isNull(issueDocuments.documentTypeId), inArray(issueDocuments.type, builtIn)),
          inArray(issueDocuments.documentTypeId, custom),
          frontend ? eq(issueDocuments.type, "design") : sql`false`,
        ),
      ),
    )
    .orderBy(issueDocuments.reference);
}

function issueDecisions(db: Db, member: Member, issue: Issue) {
  return db
    .select({
      reference: decisions.identifier,
      status: decisions.status,
      choices: decisions.choices,
      option: decisions.selectedOptionId,
    })
    .from(decisions)
    .where(
      and(
        eq(decisions.organisationId, member.organisationId),
        eq(decisions.projectId, issue.projectId),
        or(
          sql`${decisions.choices}->'documentApproval'->>'issueId' = ${issue.id}`,
          sql`${decisions.choices}->'designApproval'->>'issueId' = ${issue.id}`,
        ),
        inArray(decisions.status, ["accepted", "rejected", "proposed"]),
      ),
    )
    .orderBy(
      desc(sql`coalesce(${decisions.acceptedAt}, ${decisions.rejectedAt}, ${decisions.createdAt})`),
      desc(decisions.id),
    );
}

function approvalItems(db: Db, member: Member, issue: Issue, project: Project, frontend = false) {
  return Effect.gen(function* () {
    const docs = yield* currentDocuments(db, member, issue, project, frontend);
    if (!docs.length) return [];
    const candidates = yield* issueDecisions(db, member, issue);
    return docs.map((doc): typeof ApprovalItem.Type => {
      const approve = doc.type === "design" ? approveDesign : approveDocument;
      const relevant = candidates.filter((row) => {
        const approval = approvalTarget(row.choices);
        return (
          approval?.approve === approve &&
          approval.target.documentId === doc.id &&
          approval.target.documentRevision === doc.revision
        );
      });
      const outcome = relevant.find(
        (row) => row.option === approve || row.option === requestDesignChanges,
      );
      const decision = relevant.find((row) => row.status === "proposed");
      const approved = outcome?.status === "accepted" && outcome.option === approve;
      return {
        documentId: doc.id,
        documentReference: doc.reference,
        documentType: approvalType(doc),
        title: doc.title,
        revision: doc.revision,
        status: approved
          ? "approved"
          : decision
            ? "proposed"
            : outcome
              ? "changesRequested"
              : "missing",
        decisionReference: (approved ? outcome : (decision ?? outcome))?.reference ?? null,
      };
    });
  });
}

export function requireHumanApprovals(
  db: Db,
  member: Member,
  issue: Issue,
  project: Project,
  labels: readonly string[] = [],
) {
  return Effect.gen(function* () {
    if (project.requireFrontendDesignApproval)
      yield* requireFrontendDesign(db, member, issue, labels);
    if (project.requiredHumanApprovalTypes.length) {
      const items = yield* approvalItems(db, member, issue, project);
      const pending = items.find((item) => item.status !== "approved");
      if (pending) {
        const link = pending.decisionReference
          ? ` Open decision ${pending.decisionReference}.`
          : "";
        return yield* Effect.fail(
          problem(
            409,
            `${pending.documentReference} needs human approval of revision ${pending.revision}.${link}`,
          ),
        );
      }
    }
  });
}

const isApprovalConflict = (error: unknown) =>
  typeof error === "object" && error !== null && "status" in error && error.status === 409;

export function clearHumanApprovalReadiness(db: Db, member: Member, issueId: string) {
  return Effect.gen(function* () {
    const cleared = yield* db
      .update(issues)
      .set({
        readyForAgents: false,
        version: sql`${issues.version} + 1`,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(issues.organisationId, member.organisationId),
          eq(issues.id, issueId),
          eq(issues.readyForAgents, true),
        ),
      )
      .returning({ id: issues.id });
    if (cleared.length)
      yield* addActivity(db, member, issueId, "issue.changed", { fields: ["readyForAgents"] });
  });
}

export function reconcileHumanApprovalReadiness(
  db: Db,
  member: Member,
  project: Project & { id: string },
) {
  return Effect.gen(function* () {
    const ready = yield* db
      .select({ id: issues.id, projectId: issues.projectId })
      .from(issues)
      .where(
        and(
          eq(issues.organisationId, member.organisationId),
          eq(issues.projectId, project.id),
          eq(issues.readyForAgents, true),
          isNull(issues.archivedAt),
        ),
      );
    for (const issue of ready)
      yield* requireHumanApprovals(db, member, issue, project).pipe(
        Effect.catchIf(isApprovalConflict, () => clearHumanApprovalReadiness(db, member, issue.id)),
      );
  });
}

export function humanApprovalStatus(member: Member, reference: string) {
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.transaction(
      (tx) =>
        Effect.flatMap(readIssue(tx, member, reference), (issue) =>
          readHumanApprovalStatus(tx, member, issue),
        ),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  });
}

export function readHumanApprovalStatus(db: Db, member: Member, issue: Issue) {
  return Effect.gen(function* () {
    const { project } = yield* readProject(db, member, issue.projectId);
    const frontend =
      project.requireFrontendDesignApproval &&
      (yield* hasFrontendLabel(db, member, yield* issueLabelIds(db, member, issue.id)));
    const items =
      frontend || project.requiredHumanApprovalTypes.length
        ? yield* approvalItems(db, member, issue, project, frontend)
        : [];
    const frontendMet = frontend
      ? yield* requireFrontendDesign(db, member, issue, [], false).pipe(
          Effect.as(true),
          Effect.catchIf(isApprovalConflict, () => Effect.succeed(false)),
        )
      : true;
    return {
      items,
      frontendDesignRequired: frontend,
      allMet:
        frontendMet &&
        items.every((item) => item.documentType === "design" || item.status === "approved"),
    };
  });
}
