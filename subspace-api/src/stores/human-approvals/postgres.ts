import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import type { Member } from "../../identity";
import {
  decisionIssues,
  decisions,
  documentRevisions,
  issueDocuments,
  issueLabels,
  issues,
  labels,
  uploads,
  users,
} from "../../schema";
import { issueActivityInput } from "../issue-activity/activity";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import type { HumanApprovalStore } from "./contract";
import { humanApprovalDesignOutcomeQuery } from "./design-outcome-query";
import { humanApprovalEvidenceQueries } from "./queries";

type Db = (typeof Database)["Service"];
type Writer = Pick<Member, "organisationId" | "source" | "relayedCrew"> & {
  readonly id: string | null;
};

/** The PostgreSQL approval statements. The caller's transaction supplies the locks and snapshot. */
export function humanApprovalStorePostgres(db: Db, member: Writer): HumanApprovalStore {
  const org = member.organisationId;
  const evidence = humanApprovalEvidenceQueries({ issueDocuments, documentRevisions }, org);
  const outcomes = humanApprovalDesignOutcomeQuery({ decisionIssues, decisions, users }, org);
  return {
    documents: (issueId, scope) =>
      db
        .select({
          id: issueDocuments.id,
          reference: issueDocuments.reference,
          type: issueDocuments.type,
          documentTypeId: issueDocuments.documentTypeId,
          revision: issueDocuments.currentRevision,
          title: documentRevisions.title,
        })
        .from(issueDocuments)
        .innerJoin(documentRevisions, evidence.currentRevisionJoin)
        .where(evidence.documents(issueId, scope))
        .orderBy(issueDocuments.reference),
    decisions: (issue) =>
      db
        .select({
          reference: decisions.identifier,
          status: decisions.status,
          choices: decisions.choices,
          option: decisions.selectedOptionId,
        })
        .from(decisions)
        .where(
          and(
            eq(decisions.organisationId, org),
            eq(decisions.projectId, issue.projectId),
            or(
              sql`${decisions.choices}->'documentApproval'->>'issueId' = ${issue.id}`,
              sql`${decisions.choices}->'designApproval'->>'issueId' = ${issue.id}`,
            ),
            inArray(decisions.status, ["accepted", "rejected", "proposed"]),
          ),
        )
        .orderBy(
          desc(
            sql`coalesce(${decisions.acceptedAt}, ${decisions.rejectedAt}, ${decisions.createdAt})`,
          ),
          desc(decisions.id),
        ),
    issueLabelIds: (issueId) =>
      db
        .select({ id: issueLabels.labelId })
        .from(issueLabels)
        .where(and(eq(issueLabels.organisationId, org), eq(issueLabels.issueId, issueId)))
        .pipe(Effect.map((rows) => rows.map(({ id }) => id))),
    frontendLabel: (labelIds) =>
      db
        .select({ id: labels.id })
        .from(labels)
        .where(
          and(
            eq(labels.organisationId, org),
            inArray(labels.id, labelIds),
            sql`lower(${labels.name}) = 'frontend'`,
          ),
        )
        .limit(1)
        .pipe(Effect.map(([label]) => label !== undefined)),
    designs: (issueId, lockEvidence) => {
      const designRows = db
        .select({
          documentId: issueDocuments.id,
          revision: documentRevisions.number,
          content: documentRevisions.content,
        })
        .from(issueDocuments)
        .innerJoin(documentRevisions, evidence.currentRevisionJoin)
        .where(evidence.designs(issueId));
      return lockEvidence ? designRows.for("share", { of: issueDocuments }) : designRows;
    },
    designOutcomes: (issue) =>
      db
        .select({ choices: decisions.choices, status: decisions.status })
        .from(decisionIssues)
        .innerJoin(decisions, outcomes.decisionJoin)
        .innerJoin(users, outcomes.answererJoin)
        .where(outcomes.eligible(issue))
        .orderBy(...outcomes.order),
    readyImage: (issueId, imageIds, lockEvidence) => {
      const imageRows = db
        .select({ id: uploads.id })
        .from(uploads)
        .where(
          and(
            eq(uploads.organisationId, org),
            eq(uploads.issueId, issueId),
            eq(uploads.kind, "image"),
            eq(uploads.state, "ready"),
            inArray(uploads.id, imageIds),
          ),
        )
        .limit(1);
      return (lockEvidence ? imageRows.for("share") : imageRows).pipe(
        Effect.map(([image]) => image !== undefined),
      );
    },
    readyIssues: (projectId) =>
      db
        .select({ id: issues.id, projectId: issues.projectId })
        .from(issues)
        .where(
          and(
            eq(issues.organisationId, org),
            eq(issues.projectId, projectId),
            eq(issues.readyForAgents, true),
            isNull(issues.archivedAt),
          ),
        ),
    clearReadiness: (issueId) =>
      db
        .update(issues)
        .set({
          readyForAgents: false,
          version: sql`${issues.version} + 1`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(issues.organisationId, org),
            eq(issues.id, issueId),
            eq(issues.readyForAgents, true),
          ),
        )
        .returning({ id: issues.id })
        .pipe(Effect.map((rows) => rows.length > 0)),
    recordActivity: (issueId, kind, data) =>
      appendPostgresIssueActivity(db, issueActivityInput(member, issueId, kind, data)).pipe(
        Effect.asVoid,
      ),
  };
}
