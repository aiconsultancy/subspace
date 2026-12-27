import { Effect } from "effect";
import { approvalType } from "../../document-approval-policy";
import type { Member } from "../../identity";
import { documentConflict, problem } from "../../problems";
import { readTypeWith } from "../../project-documents/types";
import type { DocumentRecord } from "../document-reads/contract";
import { docDto, requireDocument } from "../document-reads/policy";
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
    const updatedAt = yield* store.insertDocument({
      id,
      ...newDocumentHome({ kind: "issue", id: issue.id }),
      typeId: input.documentTypeId?.toLowerCase() ?? null,
    });
    yield* store.insertMetadata({
      id,
      organisationId: member.organisationId.toLowerCase(),
      originalProjectId: project.id,
      reference: `${project.key}-DOC-${number}`,
      type: input.type,
      subtype: input.subtype,
      updatedAt,
    });
    const { title, content, note } = input;
    yield* store.insertRevision({ documentId: id, number: 1, title, content, note });
    const row = yield* requireDocument(store.documents, id);
    yield* recordDocumentEvent(store, row.doc, "document.created");
    yield* submitForApproval(store, member, row.doc, project);
    return docDto(row);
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
      const saved = yield* saveDocument(store, doc, { archivedAt: change ? new Date() : null });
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
        saved.doc,
        change ? "document.archived" : "document.unarchived",
      );
      return docDto(saved);
    }
    if (doc.archivedAt) return yield* Effect.fail(documentConflict());
    if (doc.currentRevision !== change.baseRevision)
      return yield* Effect.fail(documentConflict(doc.currentRevision));
    const title = change.title ?? rev.title;
    const content = change.content ?? rev.content;
    if (title === rev.title && content === rev.content) return docDto({ doc, rev, author });
    yield* store.media(doc.issueId, content);
    const saved = yield* saveDocument(store, doc, { text: { title, content, note: change.note } });
    yield* recordDocumentEvent(store, saved.doc, "document.revised");
    yield* submitForApproval(store, member, saved.doc, project);
    return docDto(saved);
  });
}
