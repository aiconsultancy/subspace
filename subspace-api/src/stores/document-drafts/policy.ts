import { Effect } from "effect";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import { isUuid } from "../../validation";
import { requireDocument } from "../document-reads/policy";
import type { DocumentWriteStore } from "../issue-document-writes/contract";
import { changeDocumentWith, issueDocumentEditRefusal } from "../issue-document-writes/policy";
import type { ProjectDocumentReads } from "../project-document-references/contract";
import type { Draft, DraftAction, DraftStore, DraftTarget } from "./contract";

type Store = {
  drafts: DraftStore;
  issues: DocumentWriteStore;
  projects: ProjectDocumentReads;
};

type Current = { latestRevision: number; title: string; content: string } & (
  | { kind: "issue" }
  | { kind: "project"; version: number }
);

const unavailable = () => problem(404, "Document unavailable for editing.");
const stale = (latest: number) =>
  problem(409, "The draft no longer matches the current revision.", latest);
const limit = () => problem(409, "The document revision limit has been reached.");

function editableProject(store: DocumentWriteStore, reference: string) {
  return store.writableProject(reference).pipe(
    Effect.mapError((error) =>
      "status" in error && [403, 404, 409].includes(error.status) ? unavailable() : error,
    ),
    Effect.flatMap((project) =>
      project.archivedAt ? Effect.fail(unavailable()) : Effect.succeed(project),
    ),
  );
}

function editableIssueDocument(
  store: DocumentWriteStore,
  member: Member,
  id: string,
  hostId: string,
) {
  return Effect.gen(function* () {
    const refusal = issueDocumentEditRefusal(member);
    if (refusal) return yield* Effect.fail(refusal);
    const { doc, rev } = yield* requireDocument(store.documents, id);
    const issue = yield* store.issue(doc.issueId);
    if (doc.archivedAt || !issue || issue.archivedAt || issue.projectId !== hostId)
      return yield* Effect.fail(unavailable());
    return {
      kind: "issue",
      latestRevision: doc.currentRevision,
      title: rev.title,
      content: rev.content,
    } satisfies Current;
  });
}

function editableProjectDocument(store: Store, id: string, hostId: string) {
  return Effect.gen(function* () {
    const policy = yield* store.projects.scope();
    const row = yield* store.projects.read(hostId, id, policy);
    if (!row || row.document.archivedAt || !row.document.sourceProjectIds.length)
      return yield* Effect.fail(unavailable());
    for (const id of row.document.sourceProjectIds) {
      if (!isUuid(id)) return yield* Effect.fail(unavailable());
      if (id !== hostId) yield* editableProject(store.issues, id);
    }
    return {
      kind: "project",
      latestRevision: row.document.revisionNumber,
      title: row.title,
      content: row.content,
      version: row.document.version,
    } satisfies Current;
  });
}

function publishDraft(store: Store, member: Member, id: string, document: Current, draft: Draft) {
  return Effect.gen(function* () {
    const { latestRevision } = document;
    if (draft.baseRevision !== latestRevision) return yield* Effect.fail(stale(latestRevision));
    if (document.title === draft.title && document.content === draft.content) return latestRevision;
    if (
      latestRevision === 2147483647 ||
      (document.kind === "project" && document.version === 2147483647)
    )
      return yield* Effect.fail(limit());
    if (document.kind === "issue") {
      const published = yield* changeDocumentWith(store.issues, member, id, draft);
      return published.revision;
    }
    const next = yield* store.drafts.advanceProjectDocument(latestRevision, document.version);
    if (next === undefined) return yield* Effect.fail(stale(latestRevision));
    yield* store.drafts.appendProjectRevision(next, draft);
    return next;
  });
}

export function useDraft(store: Store, member: Member, target: DraftTarget, action: DraftAction) {
  return Effect.gen(function* () {
    const host = yield* editableProject(store.issues, target.project);
    const document = yield* target.kind === "issue"
      ? editableIssueDocument(store.issues, member, target.documentId, host.id)
      : editableProjectDocument(store, target.documentId, host.id);
    const { latestRevision } = document;
    const draft = yield* store.drafts.read();
    if (action.kind === "read") return { latestRevision, draft: draft ?? null };
    const token = action.kind === "save" ? action.input.token : action.token;
    if (draft?.token !== token?.toLowerCase())
      return yield* Effect.fail(
        problem(409, "The draft changed. Reload it before editing again.", latestRevision),
      );
    if (action.kind === "save") {
      if (action.input.baseRevision !== (draft?.baseRevision ?? latestRevision))
        return yield* Effect.fail(stale(latestRevision));
      const saved = { ...action.input, token: crypto.randomUUID() };
      yield* store.drafts.save(saved);
      return { latestRevision, draft: saved };
    }
    if (!draft) return yield* Effect.fail(problem(409, "The draft was removed.", latestRevision));
    const publishedRevision =
      action.kind === "publish"
        ? yield* publishDraft(store, member, target.documentId, document, draft)
        : latestRevision;
    yield* store.drafts.discard();
    return { latestRevision: publishedRevision, draft: null };
  });
}
