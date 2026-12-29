import { Schema } from "effect";
import { ExportQuery, ImportDocuments } from "./core-documents/transfer";
import { tool } from "./mcp-tool";
import { withStore } from "./project-documents/records";
import { exportDocumentWith, importDocumentsWith } from "./stores/documents/transfer";
import { Uuid } from "./validation";

export const documentTransferTools = {
  subspace_import_documents: tool(
    "Import up to 50 Markdown files into a project or initiative you manage. Give each a title, content and source (system, relative path, revision), or pass exported bundles as files. Reusing the same source revision is idempotent. Include linked files together. Use REST for requests over 256,000 bytes including the MCP envelope. Changed text in a home requiring review becomes a draft.",
    false,
    ImportDocuments,
    (member, input) => withStore((store) => importDocumentsWith(store, member, input)),
  ),
  subspace_export_document: tool(
    "Export a project or initiative document by UUID, optionally at a published revision. The result is a Markdown bundle suitable for subspace_import_documents.",
    true,
    Schema.Struct({ document: Uuid, ...ExportQuery.fields }),
    (member, { document, revisionNumber }) =>
      withStore((store) => exportDocumentWith(store, member, document, revisionNumber)),
  ),
};
