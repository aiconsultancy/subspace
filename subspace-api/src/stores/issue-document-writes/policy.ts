import { Effect } from "effect";
import { approvalType } from "../../document-approval-policy";
import type { Member } from "../../identity";
import { documentConflict, problem } from "../../problems";
import { readTypeWith } from "../../project-documents/types";
import type { DocumentRecord, DocumentRow, IssueRow } from "../document-reads/contract";
import { docDto, requireDocument, requireIssue } from "../document-reads/policy";
import { newDocumentHome } from "../documents/access";
import { changeStoredDocument, type DocumentChange } from "../documents/changes";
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

function requireProject(store: DocumentWriteStore, projectId: string) {
  return Effect.gen(function* () {
    const project = yield* store.project(projectId);
    if (!project) return yield* Effect.fail(problem(404, "Project not found."));
    return project;
  });
}

/** The issue that a write belongs to, and its project, which the caller may write. */
export type WritableIssue = { readonly issue: IssueRow; readonly project: ProjectRow };

/** The issue and its project may be archived. */
export function writableIssue(store: DocumentWriteStore, issue: IssueRow) {
  return Effect.map(store.writableProject(issue.projectId), (project): WritableIssue => ({
    issue,
    project,
  }));
}

export const requireActiveIssue = ({ issue, project }: WritableIssue) =>
  issue.archivedAt || project.archivedAt
    ? Effect.fail(problem(409, "Unarchive the issue and project before changing documents."))
    : Effect.void;

export const activeIssue = (store: DocumentWriteStore, reference: string) =>
  requireIssue(store, reference).pipe(
    Effect.flatMap((issue) => writableIssue(store, issue)),
    Effect.tap(requireActiveIssue),
  );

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

/** Saves through the shared step, stamps the issue's own row and reads the document back. */
const saveDocument = (
  store: DocumentWriteStore,
  { id, version, currentRevision }: DocumentRecord,
  change: DocumentChange,
) =>
  Effect.gen(function* () {
    yield* changeStoredDocument(store, { id, version, revisionNumber: currentRevision }, change);
    yield* store.touchDocument(id);
    return yield* requireDocument(store.documents, id);
  });

/**
 * Stores a new document with its number, first revision, activity and any approval it needs, in the
 * caller's write transaction. The caller holds the write lock and has checked the document's type.
 */
export function storeNewDocument(
  store: DocumentWriteStore,
  member: Member,
  { issue, project }: WritableIssue,
  { type, subtype, documentTypeId, title, content, note }: NewDocumentInput,
) {
  return Effect.gen(function* () {
    yield* store.media(issue.id, content);
    const number = yield* store.nextDocumentNumber(project.id);
    if (number === undefined)
      return yield* Effect.fail(problem(409, "The project has reached its document number limit."));
    const id = crypto.randomUUID();
    const updatedAt = yield* store.insertDocument({
      id,
      ...newDocumentHome({ kind: "issue", id: issue.id }),
      typeId: documentTypeId?.toLowerCase() ?? null,
    });
    yield* store.insertMetadata({
      id,
      organisationId: member.organisationId.toLowerCase(),
      originalProjectId: project.id,
      reference: `${project.key}-DOC-${number}`,
      type,
      subtype,
      updatedAt,
    });
    yield* store.insertRevision({ documentId: id, number: 1, title, content, note });
    const row = yield* requireDocument(store.documents, id);
    yield* recordDocumentEvent(store, row.doc, "document.created");
    yield* submitForApproval(store, member, row.doc, project);
    return row;
  });
}

/** Archives or unarchives a document. Returns the stored document, or undefined with no change. */
export function setArchived(
  store: DocumentWriteStore,
  member: Member,
  { issue, project }: WritableIssue,
  { doc }: DocumentRow,
  archive: boolean,
) {
  return Effect.gen(function* () {
    if (archive === Boolean(doc.archivedAt)) return undefined;
    if (archive && member.agentRank && appliesTo(doc, project))
      return yield* Effect.fail(
        problem(403, "Ask a person to archive a document that requires human approval."),
      );
    const saved = yield* saveDocument(store, doc, { archivedAt: archive ? new Date() : null });
    if (
      !archive &&
      issue.readyForAgents &&
      (project.requireFrontendDesignApproval || project.requiredHumanApprovalTypes.length)
    ) {
      const currentProject = yield* requireProject(store, issue.projectId);
      const approval = yield* readHumanApprovalStatusWith(store.approvals, issue, currentProject);
      if (!approval.allMet) yield* clearHumanApprovalReadinessWith(store.approvals, issue.id);
    }
    yield* recordDocumentEvent(
      store,
      saved.doc,
      archive ? "document.archived" : "document.unarchived",
    );
    return saved;
  });
}

/**
 * Adds a revision to an active document. An absent title or content keeps its current value.
 * Returns the stored document, or undefined when the text is the same.
 */
export function reviseDocument(
  store: DocumentWriteStore,
  member: Member,
  { project }: WritableIssue,
  { doc, rev }: DocumentRow,
  { title = rev.title, content = rev.content, note }: Omit<DocumentEditInput, "baseRevision">,
) {
  return Effect.gen(function* () {
    if (title === rev.title && content === rev.content) return undefined;
    yield* store.media(doc.issueId, content);
    const saved = yield* saveDocument(store, doc, { text: { title, content, note } });
    yield* recordDocumentEvent(store, saved.doc, "document.revised");
    yield* submitForApproval(store, member, saved.doc, project);
    return saved;
  });
}

/** Creates a document in the caller's write transaction, which holds the write lock. */
export function createDocumentWith(
  store: DocumentWriteStore,
  member: Member,
  reference: string,
  input: NewDocumentInput,
) {
  return Effect.gen(function* () {
    const home = yield* activeIssue(store, reference);
    if (input.documentTypeId !== undefined) {
      if (input.type !== "general")
        return yield* Effect.fail(
          problem(400, "Use the general review kind with a custom document type."),
        );
      yield* readTypeWith(store.documentType, member, input.documentTypeId);
    }
    return docDto(yield* storeNewDocument(store, member, home, input));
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
    const row = yield* requireDocument(store.documents, reference);
    const home = yield* activeIssue(store, row.doc.issueId);
    if (typeof change === "boolean")
      return docDto((yield* setArchived(store, member, home, row, change)) ?? row);
    if (row.doc.archivedAt) return yield* Effect.fail(documentConflict());
    if (row.doc.currentRevision !== change.baseRevision)
      return yield* Effect.fail(documentConflict(row.doc.currentRevision));
    return docDto((yield* reviseDocument(store, member, home, row, change)) ?? row);
  });
}
