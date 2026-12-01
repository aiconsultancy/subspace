import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { marked } from "marked";
import { type Database } from "./db";
import { approveDesign, requestDesignChanges } from "./decision-choices";
import { type Member } from "./identity";
import { problem } from "./problems";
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
} from "./schema";
import { isUuid } from "./validation";

type Db = (typeof Database)["Service"];
type Issue = Pick<typeof issues.$inferSelect, "id" | "projectId">;

export const frontendDesignApprovalRequired =
  "Frontend work needs screenshots embedded in a current design document and a linked human approval of that exact revision. Keep design-only work in an unstarted state.";

export function hasFrontendLabel(db: Db, member: Member, labelIds: readonly string[]) {
  return Effect.gen(function* () {
    if (!labelIds.length) return false;
    const [label] = yield* db
      .select({ id: labels.id })
      .from(labels)
      .where(
        and(
          eq(labels.organisationId, member.organisationId),
          inArray(labels.id, labelIds),
          sql`lower(${labels.name}) = 'frontend'`,
        ),
      )
      .limit(1);
    return label !== undefined;
  });
}

export function issueLabelIds(db: Db, member: Member, issueId: string) {
  return Effect.gen(function* () {
    const rows = yield* db
      .select({ id: issueLabels.labelId })
      .from(issueLabels)
      .where(
        and(
          eq(issueLabels.organisationId, member.organisationId),
          eq(issueLabels.issueId, issueId),
        ),
      );
    return rows.map(({ id }) => id);
  });
}

function screenshotIds(content: string) {
  const ids = new Set<string>();
  marked.walkTokens(marked.lexer(content), (token) => {
    if (token.type !== "image" || !token.href.startsWith("nett-media:")) return;
    const id = token.href.slice("nett-media:".length);
    if (isUuid(id) && id === id.toLowerCase()) ids.add(id);
  });
  return [...ids];
}

export function requireFrontendDesign(
  db: Db,
  member: Member,
  issue: Issue,
  nextLabels: readonly string[],
  lockEvidence = true,
) {
  return Effect.gen(function* () {
    const currentLabels = yield* issueLabelIds(db, member, issue.id);
    if (!(yield* hasFrontendLabel(db, member, [...nextLabels, ...currentLabels]))) return;

    const designRows = db
      .select({
        documentId: issueDocuments.id,
        revision: documentRevisions.number,
        content: documentRevisions.content,
      })
      .from(issueDocuments)
      .innerJoin(
        documentRevisions,
        and(
          eq(documentRevisions.organisationId, issueDocuments.organisationId),
          eq(documentRevisions.documentId, issueDocuments.id),
          eq(documentRevisions.number, issueDocuments.currentRevision),
        ),
      )
      .where(
        and(
          eq(issueDocuments.organisationId, member.organisationId),
          eq(issueDocuments.issueId, issue.id),
          eq(issueDocuments.type, "design"),
          isNull(issueDocuments.archivedAt),
        ),
      );
    const currentDesigns = yield* lockEvidence
      ? designRows.for("share", { of: issueDocuments })
      : designRows;
    const outcomes = yield* db
      .select({ choices: decisions.choices, status: decisions.status })
      .from(decisionIssues)
      .innerJoin(
        decisions,
        and(
          eq(decisions.organisationId, decisionIssues.organisationId),
          eq(decisions.id, decisionIssues.decisionId),
        ),
      )
      .innerJoin(
        users,
        and(
          eq(users.organisationId, decisions.organisationId),
          eq(users.id, sql`coalesce(${decisions.acceptedByUserId}, ${decisions.rejectedByUserId})`),
        ),
      )
      .where(
        and(
          eq(decisionIssues.organisationId, member.organisationId),
          eq(decisionIssues.issueId, issue.id),
          eq(decisions.projectId, issue.projectId),
          or(
            and(eq(decisions.status, "accepted"), eq(decisions.selectedOptionId, approveDesign)),
            and(
              eq(decisions.status, "rejected"),
              eq(decisions.selectedOptionId, requestDesignChanges),
            ),
          ),
          isNull(users.agentRank),
        ),
      )
      .orderBy(
        sql`coalesce(${decisions.acceptedAt}, ${decisions.rejectedAt}) desc`,
        desc(decisions.id),
      );
    for (const design of currentDesigns) {
      const outcome = outcomes.find(
        ({ choices }) =>
          choices?.designApproval?.issueId === issue.id &&
          choices.designApproval.documentId === design.documentId &&
          choices.designApproval.documentRevision === design.revision,
      );
      if (outcome?.status !== "accepted") continue;
      const ids = screenshotIds(design.content);
      if (!ids.length) continue;
      const imageRows = db
        .select({ id: uploads.id })
        .from(uploads)
        .where(
          and(
            eq(uploads.organisationId, member.organisationId),
            eq(uploads.issueId, issue.id),
            eq(uploads.kind, "image"),
            eq(uploads.state, "ready"),
            inArray(uploads.id, ids),
          ),
        )
        .limit(1);
      const [image] = yield* lockEvidence ? imageRows.for("share") : imageRows;
      if (image) return;
    }
    return yield* Effect.fail(problem(409, frontendDesignApprovalRequired));
  });
}
