import { Effect } from "effect";
import type { Member } from "../../identity";
import { isProblem, problem } from "../../problems";
import { requireDocument } from "../document-reads/policy";
import type { DocumentWriteStore } from "../issue-document-writes/contract";
import { changeDocumentWith, issueDocumentEditRefusal } from "../issue-document-writes/policy";
import { requireVersion, saveStoredDocument } from "../documents/changes";
import type { DocumentRow, ProjectDocumentEdits } from "../documents/contract";
import { requireDocumentEditor } from "../documents/rights";
import { requireRevision } from "../documents/summaries";
import type { Draft, DraftAction, DraftStore, DraftTarget } from "./contract";

type Store = {
  drafts: DraftStore;
  issues: DocumentWriteStore;
  projects: ProjectDocumentEdits;
};

type Current = { latestRevision: number; title: string; content: string } & (
  | { kind: "issue" }
  | { kind: "project"; stored: DocumentRow }
);

const unavailable = () => problem(404, "Document unavailable for editing.");
const stale = (latest: number) =>
  problem(409, "The draft no longer matches the current revision.", latest);
const draftChanged = (latest: number) =>
  problem(409, "The draft changed. Reload it before editing again.", latest);

const hideRefusal = <A, E, R>(check: Effect.Effect<A, E, R>) =>
  check.pipe(
    Effect.mapError((error) =>
      isProblem(error) && [403, 404, 409].includes(error.status) ? unavailable() : error,
    ),
  );

function editableProject(store: DocumentWriteStore, reference: string) {
  return hideRefusal(store.writableProject(reference)).pipe(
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
    const issue = yield* store.documents.issue(doc.issueId);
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

function editableProjectDocument({ projects }: Store, id: string, hostId: string) {
  return Effect.gen(function* () {
    const [row] = yield* projects.documents({
      ids: [id],
      activeOnly: true,
      host: { kind: "project", id: hostId, linked: true },
    });
    if (!row) return yield* Effect.fail(unavailable());
    const stored = row.document;
    yield* hideRefusal(requireDocumentEditor(projects, stored));
    const { title, content } = yield* requireRevision(
      projects.revision(stored.id, { number: stored.revisionNumber }),
      unavailable,
    );
    return {
      kind: "project",
      latestRevision: stored.revisionNumber,
      title,
      content,
      stored,
    } satisfies Current;
  });
}

function publishDraft(store: Store, member: Member, id: string, document: Current, draft: Draft) {
  return Effect.gen(function* () {
    const { latestRevision } = document;
    if (draft.baseRevision !== latestRevision) return yield* Effect.fail(stale(latestRevision));
    if (document.title === draft.title && document.content === draft.content) return latestRevision;
    if (document.kind === "issue") {
      const published = yield* changeDocumentWith(store.issues, member, id, draft);
      return published.revision;
    }
    const { title, content } = draft;
    yield* saveStoredDocument(store.projects, document.stored, { text: { title, content } });
    return latestRevision + 1;
  });
}

export function runDraftAction(
  store: Store,
  member: Member,
  target: DraftTarget,
  action: DraftAction,
) {
  return Effect.gen(function* () {
    const host = yield* editableProject(store.issues, target.project);
    const document = yield* target.kind === "issue"
      ? editableIssueDocument(store.issues, member, target.documentId, host.id)
      : editableProjectDocument(store, target.documentId, host.id);
    const { latestRevision } = document;
    const draft = yield* store.drafts.read();
    if (action.kind === "read") return { latestRevision, draft: draft ?? null };
    if (action.kind === "save") {
      if (draft?.token !== action.input.token?.toLowerCase())
        return yield* Effect.fail(draftChanged(latestRevision));
      if (action.input.baseRevision !== (draft?.baseRevision ?? latestRevision))
        return yield* Effect.fail(stale(latestRevision));
      const saved = { ...action.input, token: crypto.randomUUID() };
      yield* store.drafts.save(saved);
      return { latestRevision, draft: saved };
    }
    if (!draft || draft.token !== action.token.toLowerCase())
      return yield* Effect.fail(draftChanged(latestRevision));
    // A home move changes the document version without changing its published revision.
    if (
      action.kind === "publish" &&
      document.kind === "project" &&
      action.documentVersion !== undefined
    )
      yield* requireVersion(document.stored, action.documentVersion);
    const publishedRevision =
      action.kind === "publish"
        ? yield* publishDraft(store, member, target.documentId, document, draft)
        : latestRevision;
    yield* store.drafts.discard();
    return { latestRevision: publishedRevision, draft: null };
  });
}
