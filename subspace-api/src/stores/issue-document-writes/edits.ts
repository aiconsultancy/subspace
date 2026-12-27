import { Effect } from "effect";
import { documentFieldProblem } from "../../core-documents/fields";
import type { NewIssueDocument, UpdateIssueDocument } from "../../issue-documents/schemas";
import type { Member } from "../../identity";
import { readTypeWith } from "../../project-documents/types";
import { unixLines } from "../../validation";
import type { DocumentRow } from "../document-reads/contract";
import { issueDocumentDetail, requireIssueDocument } from "../document-reads/documents";
import { requireActive, requireVersion } from "../documents/changes";
import type { DocumentWriteStore } from "./contract";
import {
  activeIssue,
  issueDocumentEditRefusal,
  requireActiveIssue,
  reviseDocument,
  setArchived,
  storeNewDocument,
  writableIssue,
} from "./policy";

const answer = (
  store: DocumentWriteStore,
  row: DocumentRow,
  outcome: "created" | "updated" | "unchanged",
) => Effect.map(issueDocumentDetail(store.documents, row), (document) => ({ document, outcome }));

/** Creates a document. The organisation's own types are for general documents only. */
export function createIssueDocumentWith(
  store: DocumentWriteStore,
  member: Member,
  reference: string,
  { systemTypeId: type, customSubtypeId, body, ...input }: typeof NewIssueDocument.Type,
) {
  return Effect.gen(function* () {
    const home = yield* activeIssue(store, reference);
    const refuseType = () => documentFieldProblem("customSubtypeId");
    if (customSubtypeId) {
      if (type !== "general") return yield* Effect.fail(refuseType());
      yield* readTypeWith(store.documentType, member, customSubtypeId, refuseType);
    }
    const row = yield* storeNewDocument(store, member, home, {
      ...input,
      type,
      documentTypeId: customSubtypeId ?? undefined,
      content: body,
    });
    return yield* answer(store, row, "created");
  });
}

/** Refuses a request that does not name exactly one kind of change, before anything is read. */
function requireOneChange(input: typeof UpdateIssueDocument.Type) {
  const { title, body, note, systemTypeId, customSubtypeId, archived } = input;
  const text = title !== undefined || body !== undefined;
  const type = systemTypeId !== undefined || customSubtypeId !== undefined;
  const changes = [text, type, archived !== undefined].filter(Boolean).length;
  if (changes !== 1 || (note !== undefined && !text))
    return Effect.fail(
      documentFieldProblem(
        "version",
        "With the version, send new text, a type or archived, and only one of them.",
      ),
    );
  if (type && systemTypeId === undefined) return Effect.fail(documentFieldProblem("systemTypeId"));
  if (type && customSubtypeId === undefined)
    return Effect.fail(
      documentFieldProblem("customSubtypeId", "Send null for a built-in type on its own."),
    );
  return Effect.void;
}

/** Makes one change to the version that the caller read. */
export function updateIssueDocumentWith(
  store: DocumentWriteStore,
  member: Member,
  reference: string,
  documentId: string,
  input: typeof UpdateIssueDocument.Type,
) {
  const { version, title, body, note, systemTypeId: type, customSubtypeId, archived } = input;
  return Effect.gen(function* () {
    yield* requireOneChange(input);
    const refusal = issueDocumentEditRefusal(member);
    if (refusal) return yield* Effect.fail(refusal);
    const { issue, row } = yield* requireIssueDocument(store.documents, reference, documentId);
    const { doc, rev } = row;
    const home = yield* writableIssue(store, issue);
    yield* requireVersion(doc, version);
    yield* requireActiveIssue(home);
    if (archived === undefined) yield* requireActive(doc);
    if (
      type !== undefined &&
      (type !== doc.type || (customSubtypeId?.toLowerCase() ?? null) !== doc.documentTypeId)
    )
      return yield* Effect.fail(
        documentFieldProblem("systemTypeId", "A document keeps the type it was created with."),
      );
    let saved: DocumentRow | undefined;
    if (archived !== undefined) saved = yield* setArchived(store, member, home, row, archived);
    else if (type === undefined)
      saved = yield* reviseDocument(store, member, home, row, {
        title,
        // Text that differs only in its line endings is the same text.
        content: body === unixLines(rev.content) ? undefined : body,
        note,
      });
    return yield* answer(store, saved ?? row, saved ? "updated" : "unchanged");
  });
}
