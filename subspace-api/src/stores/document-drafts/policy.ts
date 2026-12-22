import { Effect } from "effect";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import { isUuid } from "../../validation";
import { requireDocument } from "../document-reads/policy";
import type { DocumentWriteStore } from "../issue-document-writes/contract";
import { changeDocumentWith, issueDocumentEditRefusal } from "../issue-document-writes/policy";
import type { ProjectDocumentReads } from "../project-document-references/contract";
import type { draftQueries } from "./queries";

export type DraftTarget = { project: string; kind: "issue" | "project"; documentId: string };
export type Draft = { token: string; baseRevision: number; title: string; content: string };
export type DraftAction =
  | { kind: "read" }
  | { kind: "save"; input: Omit<Draft, "token"> & { token?: string } }
  | { kind: "discard" | "publish"; token: string };

type Store = {
  drafts: ReturnType<typeof draftQueries>;
  issues: DocumentWriteStore;
  projects: ProjectDocumentReads;
};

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

function editableDocument(store: Store, member: Member, target: DraftTarget) {
  return Effect.gen(function* () {
    const host = yield* editableProject(store.issues, target.project);
    if (target.kind === "issue") {
      const refusal = issueDocumentEditRefusal(member);
      if (refusal) return yield* Effect.fail(refusal);
      const { doc, rev } = yield* requireDocument(store.issues.documents, target.documentId);
      const issue = yield* store.issues.issue(doc.issueId);
      if (doc.archivedAt || !issue || issue.archivedAt || issue.projectId !== host.id)
        return yield* Effect.fail(unavailable());
      return {
        latest: doc.currentRevision,
        title: rev.title,
        content: rev.content,
        version: doc.currentRevision,
      };
    }
    const policy = yield* store.projects.scope();
    const row = yield* store.projects.read(host.id, target.documentId, policy);
    if (!row || row.document.archivedAt || !row.document.sourceProjectIds.length)
      return yield* Effect.fail(unavailable());
    for (const id of row.document.sourceProjectIds) {
      if (!isUuid(id)) return yield* Effect.fail(unavailable());
      if (id !== host.id) yield* editableProject(store.issues, id);
    }
    return {
      latest: row.document.revisionNumber,
      title: row.title,
      content: row.content,
      version: row.document.version,
    };
  });
}

export function useDraft(store: Store, member: Member, target: DraftTarget, action: DraftAction) {
  return Effect.gen(function* () {
    const document = yield* editableDocument(store, member, target);
    const latestRevision = document.latest;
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
    let publishedRevision = latestRevision;
    if (action.kind === "publish") {
      if (draft.baseRevision !== latestRevision) return yield* Effect.fail(stale(latestRevision));
      if (document.title !== draft.title || document.content !== draft.content) {
        if (latestRevision === 2147483647 || document.version === 2147483647)
          return yield* Effect.fail(limit());
        if (target.kind === "issue") {
          const published = yield* changeDocumentWith(
            store.issues,
            member,
            target.documentId,
            draft,
          );
          publishedRevision = published.revision;
        } else {
          const next = yield* store.drafts.advanceProjectDocument(latestRevision, document.version);
          if (next === undefined) return yield* Effect.fail(stale(latestRevision));
          yield* store.drafts.appendProjectRevision(next, draft);
          publishedRevision = next;
        }
      }
    }
    yield* store.drafts.discard();
    return { latestRevision: publishedRevision, draft: null };
  });
}
