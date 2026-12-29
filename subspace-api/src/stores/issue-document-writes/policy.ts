import { Effect } from "effect";
import { approvalType } from "../../document-approval-policy";
import type { Member } from "../../identity";
import { documentConflict, problem } from "../../problems";
import { readTypeWith } from "../../project-documents/types";
import type { DocumentRecord, DocumentRow, IssueRow } from "../document-reads/contract";
import { docDto, requireDocument, requireIssue } from "../document-reads/policy";
import { newDocumentHome } from "../documents/access";
import {
  changeStoredDocument,
  type DocumentChange,
  requireActive,
  requireVersion,
} from "../documents/changes";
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

/**
 * The issue's project, when the caller may write it and both are active. `current` checks the
 * version that a client read, which it learns about before an archived issue.
 */
function activeProject(
  store: DocumentWriteStore,
  issue: IssueRow,
  current: ReturnType<typeof requireVersion> = Effect.void,
) {
  return Effect.gen(function* () {
    const project = yield* store.writableProject(issue.projectId);
    yield* current;
    if (issue.archivedAt || project.archivedAt)
      return yield* Effect.fail(
        problem(409, "Unarchive the issue and project before changing documents."),
      );
    return project;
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
 * Creates a document on an active issue, with its number, first revision, activity and any approval
 * it needs, in the caller's write transaction, which holds the write lock. Only a general document
 * takes one of the organisation's own types; `refuseType` words that refusal for a client.
 */
export function addDocument(
  store: DocumentWriteStore,
  member: Member,
  reference: string,
  { type, subtype, documentTypeId, title, content, note }: NewDocumentInput,
  refuseType?: Parameters<typeof readTypeWith>[3],
) {
  return Effect.gen(function* () {
    const issue = yield* requireIssue(store.documents, reference);
    const project = yield* activeProject(store, issue);
    if (documentTypeId !== undefined) {
      if (type !== "general")
        return yield* Effect.fail(
          refuseType?.() ??
            problem(400, "Use the general review kind with a custom document type."),
        );
      yield* readTypeWith(store.documentType, member, documentTypeId, refuseType);
    }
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

function setArchived(
  store: DocumentWriteStore,
  member: Member,
  issue: IssueRow,
  project: ProjectRow,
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
 * Archives, unarchives or revises one of the issue's documents, in the caller's write transaction.
 * Returns the stored document, or undefined when it already is as the change asks. A client that
 * read the document's `version` sends it, and an old one is refused before any other conflict.
 */
export function updateDocument(
  store: DocumentWriteStore,
  member: Member,
  issue: IssueRow,
  row: DocumentRow,
  change: DocumentEditInput | boolean,
  version = row.doc.version,
) {
  return Effect.gen(function* () {
    const { doc, rev } = row;
    const project = yield* activeProject(store, issue, requireVersion(doc, version));
    if (typeof change === "boolean")
      return yield* setArchived(store, member, issue, project, row, change);
    yield* requireActive(doc);
    if (doc.currentRevision !== change.baseRevision)
      return yield* Effect.fail(documentConflict(doc.currentRevision));
    const { title = rev.title, content = rev.content, note } = change;
    if (title === rev.title && content === rev.content) return undefined;
    yield* store.media(doc.issueId, content);
    const saved = yield* saveDocument(store, doc, { text: { title, content, note } });
    yield* recordDocumentEvent(store, saved.doc, "document.revised");
    yield* submitForApproval(store, member, saved.doc, project);
    return saved;
  });
}

/** Creates a document for the older routes, MCP and chat. */
export const createDocumentWith = (
  store: DocumentWriteStore,
  member: Member,
  reference: string,
  input: NewDocumentInput,
) => Effect.map(addDocument(store, member, reference, input), docDto);

/** Changes a document for the older routes, MCP and drafts, whose edits name the revision they read. */
export function changeDocumentWith(
  store: DocumentWriteStore,
  member: Member,
  reference: string,
  change: DocumentEditInput | boolean,
  version?: number,
) {
  return Effect.gen(function* () {
    const row = yield* requireDocument(store.documents, reference);
    const issue = yield* requireIssue(store.documents, row.doc.issueId);
    return docDto((yield* updateDocument(store, member, issue, row, change, version)) ?? row);
  });
}
