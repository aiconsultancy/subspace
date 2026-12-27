import { Schema } from "effect";
import {
  changeDocument,
  createDocument,
  CreateDocument,
  DocumentQuery,
  EditDocument,
  getDocument,
  listDocumentRevisions,
  listDocuments,
} from "./documents";
import { tool } from "./mcp-tool";
import { listTypes, TypeQuery } from "./project-documents/types";
import { PageQuery, Ref } from "./validation";

const issue = { issue: Ref };
const document = { document: Ref };

export const documentTools = {
  subspace_list_documents: tool(
    "List documents attached to an issue.",
    true,
    Schema.Struct({ ...issue, ...DocumentQuery.fields }),
    (member, { issue, ...query }) => listDocuments(member, issue, query),
  ),
  subspace_get_document: tool(
    "Get a document by reference or UUID.",
    true,
    Schema.Struct(document),
    (member, { document }) => getDocument(member, document),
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
    "Save a new revision using the current baseRevision. With rear-admiral document writes enabled, captains ask their rear admiral and include the document reference, proposed change and original request reference. Rear admirals use their signed connection.",
    false,
    Schema.Struct({ ...document, ...EditDocument.fields }),
    (member, { document, ...input }) => changeDocument(member, document, input),
  ),
  subspace_archive_document: tool(
    "Archive a document. When signed officer document writes are enabled, captains ask the rear admiral. A person archives a document that requires human approval.",
    false,
    Schema.Struct(document),
    (member, { document }) => changeDocument(member, document, true),
  ),
  subspace_unarchive_document: tool(
    "Restore a document. When signed officer document writes are enabled, captains ask the rear admiral to use their signed connection.",
    false,
    Schema.Struct(document),
    (member, { document }) => changeDocument(member, document, false),
  ),
  subspace_list_document_revisions: tool(
    "List revisions of a document.",
    true,
    Schema.Struct({ ...document, ...PageQuery }),
    (member, { document, ...query }) => listDocumentRevisions(member, document, query),
  ),
};
