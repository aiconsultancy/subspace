import { Effect } from "effect";
import { approvalType } from "../../document-approval-policy";
import type { Member } from "../../identity";
import { documentConflict, problem } from "../../problems";
import { readTypeWith } from "../../project-documents/types";
import type { DocumentRecord } from "../document-reads/contract";
import { docDto, requireDocument } from "../document-reads/policy";
import {
  clearHumanApprovalReadinessWith,
  hasFrontendLabelWith,
  readHumanApprovalStatusWith,
} from "../human-approvals/policy";
import type {
  DocumentEditInput,
  DocumentWriteStore,
  NewDocumentInput,
  ProjectRow,
} from "./contract";

export function issueDocumentEditRefusal(member: Member) {
  if (
    member.rearAdmiralDocumentWrites &&
    member.agentRank &&
    (member.agentRank !== "rearAdmiral" || !member.keyCredential)
  ) {
    return problem(
      403,
      "Ask your rear admiral to make this change through their signed Subspace connection.",
    );
  }
  return undefined;
}

type Store = Pick<DocumentWriteStore, "issue" | "writableProject" | "project">;

function requireIssue(store: Store, reference: string) {
  return Effect.gen(function* () {
    const issue = yield* store.issue(reference);
    if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
    return issue;
  });
}

function requireProject(store: Store, projectId: string) {
  return Effect.gen(function* () {
    const project = yield* store.project(projectId);
    if (!project) return yield* Effect.fail(problem(404, "Project not found."));
    return project;
  });
}

function writableIssue(store: Store, reference: string) {
  return Effect.gen(function* () {
    const issue = yield* requireIssue(store, reference);
    const project = yield* store.writableProject(issue.projectId);
    if (issue.archivedAt || project.archivedAt)
      return yield* Effect.fail(
        problem(409, "Unarchive the issue and project before changing documents."),
      );
    return { issue, project };
  });
}

const appliesTo = (
  document: Pick<DocumentRecord, "type" | "documentTypeId">,
  project: Pick<ProjectRow, "requiredHumanApprovalTypes">,
) => project.requiredHumanApprovalTypes.includes(approvalType(document));

function recordDocumentEvent(store: DocumentWriteStore, doc: DocumentRecord, kind: string) {
  return Effect.gen(function* () {
    yield* store.touchIssue(doc.issueId);
    yield* store.recordActivity(doc.issueId, kind, {
      documentId: doc.id,
      reference: doc.reference,
      revision: doc.currentRevision,
    });
  });
}

function submitForApproval(
  store: DocumentWriteStore,
  member: Member,
  document: DocumentRecord,
  project: ProjectRow,
) {
  return Effect.gen(function* () {
    const design =
      document.type === "design" &&
      project.requireFrontendDesignApproval &&
      (yield* hasFrontendLabelWith(
        store.approvals,
        yield* store.approvals.issueLabelIds(document.issueId),
      ));
    const required = design || appliesTo(document, project);
    if (required && member.agentRank) {
      yield* store.queueApproval(project.id, document);
    } else if (document.currentRevision > 1) {
      yield* store.supersedeApprovals(project.id, [document.issueId], {
        field: document.type === "design" ? "designApproval" : "documentApproval",
        documentId: document.id,
        documentRevision: document.currentRevision,
      });
    }
    if (required) yield* clearHumanApprovalReadinessWith(store.approvals, document.issueId);
  });
}

/**
 * Creates a document with its number, first revision, activity and any approval it needs, in the
 * caller's write transaction. The caller holds the write lock and the snapshot its reads see.
 */
export function createDocumentWith(
  store: DocumentWriteStore,
  member: Member,
  reference: string,
  input: NewDocumentInput,
) {
  return Effect.gen(function* () {
    const { issue, project } = yield* writableIssue(store, reference);
    if (input.documentTypeId !== undefined) {
      if (input.type !== "general")
        return yield* Effect.fail(
          problem(400, "Use the general review kind with a custom document type."),
        );
      yield* readTypeWith(store.documentType, member, input.documentTypeId);
    }
    yield* store.media(issue.id, input.content);
    const number = yield* store.nextDocumentNumber(project.id);
    if (number === undefined)
      return yield* Effect.fail(problem(409, "The project has reached its document number limit."));
    const id = crypto.randomUUID();
    const issueId = issue.id;
    const documentTypeId = input.documentTypeId?.toLowerCase() ?? null;
    const createdAt = yield* store.insertDocument({
      id,
      homeIssueId: issueId,
      typeId: documentTypeId,
    });
    const metadata = yield* store.insertMetadata(
      {
        id,
        organisationId: member.organisationId.toLowerCase(),
        originalProjectId: project.id,
        reference: `${project.key}-DOC-${number}`,
        type: input.type,
        subtype: input.subtype,
      },
      createdAt,
    );
    const doc: DocumentRecord = {
      ...metadata,
      issueId,
      documentTypeId,
      authorId: member.id,
      currentRevision: 1,
      archivedAt: null,
      createdAt,
    };
    const { title, content, note } = input;
    yield* store.insertRevision({ documentId: id, number: 1, title, content, note });
    yield* recordDocumentEvent(store, doc, "document.created");
    yield* submitForApproval(store, member, doc, project);
    return docDto({ doc, rev: { title, content }, author: member });
  });
}

/**
 * Archives, restores or revises a document in the caller's write transaction. A no-op change
 * returns the stored document without writing anything.
 */
export function changeDocumentWith(
  store: DocumentWriteStore,
  member: Member,
  reference: string,
  change: DocumentEditInput | boolean,
) {
  return Effect.gen(function* () {
    const { doc, rev, author } = yield* requireDocument(store.documents, reference);
    const { issue, project } = yield* writableIssue(store, doc.issueId);
    if (typeof change === "boolean") {
      if (change === Boolean(doc.archivedAt)) return docDto({ doc, rev, author });
      if (change && member.agentRank && appliesTo(doc, project))
        return yield* Effect.fail(
          problem(403, "Ask a person to archive a document that requires human approval."),
        );
      const archivedAt = change ? new Date() : null;
      const updatedAt = yield* store.updateDocument(doc.id, { archivedAt });
      const saved = { ...doc, archivedAt, updatedAt };
      if (
        !change &&
        issue.readyForAgents &&
        (project.requireFrontendDesignApproval || project.requiredHumanApprovalTypes.length)
      ) {
        const currentProject = yield* requireProject(store, issue.projectId);
        const approval = yield* readHumanApprovalStatusWith(store.approvals, issue, currentProject);
        if (!approval.allMet) yield* clearHumanApprovalReadinessWith(store.approvals, issue.id);
      }
      yield* recordDocumentEvent(
        store,
        saved,
        change ? "document.archived" : "document.unarchived",
      );
      return docDto({ doc: saved, rev, author });
    }
    if (doc.archivedAt) return yield* Effect.fail(documentConflict());
    if (doc.currentRevision !== change.baseRevision)
      return yield* Effect.fail(documentConflict(doc.currentRevision));
    const title = change.title ?? rev.title;
    const content = change.content ?? rev.content;
    if (title === rev.title && content === rev.content) return docDto({ doc, rev, author });
    yield* store.media(doc.issueId, content);
    const number = doc.currentRevision + 1;
    const updatedAt = yield* store.updateDocument(doc.id, { currentRevision: number });
    const saved = { ...doc, currentRevision: number, updatedAt };
    yield* store.insertRevision({ documentId: doc.id, number, title, content, note: change.note });
    yield* recordDocumentEvent(store, saved, "document.revised");
    yield* submitForApproval(store, member, saved, project);
    return docDto({ doc: saved, rev: { title, content }, author });
  });
}
