import { Effect, Schema } from "effect";
import { ReferenceQuery, SaveDocument } from "./core-documents/schemas";
import type { SelectedDatabase } from "./db/selected";
import {
  archiveAnyDocument,
  createDocument,
  CreateDocument,
  DocumentQuery,
  EditDocument,
  listAnyDocumentRevisions,
  listDocuments,
  readAnyDocument,
  readAnyDocumentRevision,
  saveAnyDocument,
} from "./documents";
import { Version } from "./initiative-contract";
import { tool } from "./mcp-tool";
import { withStore } from "./project-documents/records";
import { listTypes, TypeQuery } from "./project-documents/types";
import { readSelectedProject } from "./projects";
import { documentReferencesWith } from "./stores/project-document-references/documents";
import { createDocumentWith } from "./stores/project-document-references/edits";
import { PageQuery, Ref } from "./validation";

const issue = { issue: Ref };
const document = { document: Ref };
const project = { project: Ref };

export const documentTools = {
  subspace_list_documents: tool(
    "List documents attached to an issue.",
    true,
    Schema.Struct({ ...issue, ...DocumentQuery.fields }),
    (member, { issue, ...query }) => listDocuments(member, issue, query),
  ),
  subspace_get_document: tool(
    "Read an issue document by reference or UUID, or a project or initiative document by UUID. Pass a revision number for an earlier revision.",
    true,
    Schema.Struct({ ...document, revision: Schema.optional(Version) }),
    (member, { document, revision }): Effect.Effect<unknown, unknown, SelectedDatabase> =>
      revision === undefined
        ? readAnyDocument(member, document)
        : readAnyDocumentRevision(member, document, revision),
  ),
  subspace_create_document: tool(
    "Create a versioned document on an issue. For a custom type, set type to general and use documentTypeId from subspace_list_project_document_types. Agent revisions that require human approval are sent to Decisions automatically.",
    false,
    Schema.Struct({ ...issue, ...CreateDocument.fields }),
    (member, { issue, ...input }) => createDocument(member, issue, input),
  ),
  subspace_list_project_document_types: tool(
    "List organisation document types and their stable IDs. Retired types cannot be newly assigned.",
    true,
    TypeQuery,
    listTypes,
  ),
  subspace_update_document: tool(
    "Save a new revision of an issue document using the current baseRevision. With rear-admiral document writes enabled, captains ask their rear admiral and include the document reference, proposed change and original request reference. Rear admirals use their signed connection.",
    false,
    Schema.Struct({ ...document, ...EditDocument.fields }),
    (member, { document, ...input }) => saveAnyDocument(member, document, input),
  ),
  subspace_archive_document: tool(
    "Archive an issue, project or initiative document. When signed officer document writes are enabled, captains ask the rear admiral to archive an issue document. A person archives a document that requires human approval. An organisation administrator can archive any project or initiative document; otherwise it takes the lead of the project, or the owner of the initiative, that is its home.",
    false,
    Schema.Struct(document),
    (member, { document }) => archiveAnyDocument(member, document, true),
  ),
  subspace_unarchive_document: tool(
    "Restore an archived document. When signed officer document writes are enabled, captains ask the rear admiral to use their signed connection for an issue document. A project or initiative document needs the same rights as archiving it.",
    false,
    Schema.Struct(document),
    (member, { document }) => archiveAnyDocument(member, document, false),
  ),
  subspace_list_document_revisions: tool(
    "List revisions of an issue, project or initiative document, newest first. Read one with subspace_get_document.",
    true,
    Schema.Struct({ ...document, ...PageQuery }),
    (member, { document, ...query }) => listAnyDocumentRevisions(member, document, query),
  ),
  subspace_list_project_documents: tool(
    "List the documents linked to a project, by key or UUID, newest save first and archived ones included. Each item has the document's UUID and version. The version beside the items is the project's, for subspace_create_project_document. query searches titles.",
    true,
    Schema.Struct({ ...project, ...ReferenceQuery.fields }),
    (member, { project, ...query }) =>
      withStore((store) => documentReferencesWith(store, member, "project", project, query, false)),
  ),
  subspace_create_project_document: tool(
    "Create a Markdown document in a project, by key or UUID, without an issue. title is one line of at most 200 characters and content at most 200,000. version is the project's: read it first with subspace_list_project_documents or subspace_get_project, and again before the next document, as each one raises it. For a type, use documentTypeId from subspace_list_project_document_types. Requires the human project lead or an organisation administrator.",
    false,
    Schema.Struct({ ...project, ...SaveDocument.fields }),
    (member, { project, version, ...input }) =>
      Effect.flatMap(readSelectedProject(member, project), ({ project: { id } }) =>
        withStore((store) =>
          createDocumentWith(store, member, {
            ...input,
            referenceContext: { target: { kind: "project", id }, version },
          }),
        ),
      ),
  ),
  subspace_update_project_document: tool(
    "Save a new revision of a project or initiative document, by UUID. Read it first with subspace_get_document, then send its version with the whole title and content: they replace the current ones. Leave out documentTypeId to keep the type, or pass null to clear it. Requires Contributor access to its project or initiative.",
    false,
    Schema.Struct({ ...document, ...SaveDocument.fields }),
    (member, { document, ...input }) => saveAnyDocument(member, document, input),
  ),
};
