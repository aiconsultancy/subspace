import { Effect, Schema, Struct } from "effect";
import {
  ArchiveDocumentQuery,
  CoreDocumentQuery,
  CoreDocument,
  NewCoreDocument,
  ReferenceQuery,
  SaveDocument,
  SavedDocument,
  SetDocumentParent,
} from "./core-documents/schemas";
import { TemplateQuery } from "./core-documents/template-schemas";
import type { SelectedDatabase } from "./db/selected";
import {
  archiveAnyDocument,
  createDocument,
  CreateDocument,
  DocumentQuery,
  EditDocument,
  IssueDocumentMetadata,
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
import { documentReferencesWith, listDocumentsWith } from "./stores/documents/documents";
import { createDocumentWith, setDocumentParentWith } from "./stores/documents/edits";
import { listTemplatesWith } from "./stores/documents/templates";
import { PageQuery, Ref, Uuid } from "./validation";

const issue = { issue: Ref };
const document = { document: Ref };
const project = { project: Ref };
const { title, content, documentTypeId, templateId } = NewCoreDocument.fields;
const text = { title, content, documentTypeId, templateId };
const ChildDocument = Schema.Struct({ ...text, parentId: Uuid });
const legacyDocumentReceipt = Schema.Struct(
  Struct.pick(IssueDocumentMetadata.fields, [
    "id",
    "issueId",
    "reference",
    "title",
    "revision",
    "archived",
    "archivedAt",
  ]),
);
const coreDocumentReceipt = Schema.Struct(
  Struct.pick(CoreDocument.fields, [
    "id",
    "title",
    "version",
    "revisionNumber",
    "home",
    "parentId",
    "archivedAt",
  ]),
);
const savedCoreReceipt = Schema.Struct({
  document: coreDocumentReceipt,
  outcome: SavedDocument.fields.outcome,
});
const archiveReceipt = Schema.Struct({
  ...Struct.pick(coreDocumentReceipt.fields, ["id", "title", "archivedAt"]),
  issueId: Schema.optionalKey(legacyDocumentReceipt.fields.issueId),
  reference: Schema.optionalKey(legacyDocumentReceipt.fields.reference),
  revision: Schema.optionalKey(legacyDocumentReceipt.fields.revision),
  archived: Schema.optionalKey(legacyDocumentReceipt.fields.archived),
  version: Schema.optionalKey(coreDocumentReceipt.fields.version),
  revisionNumber: Schema.optionalKey(coreDocumentReceipt.fields.revisionNumber),
  home: Schema.optionalKey(coreDocumentReceipt.fields.home),
  parentId: Schema.optionalKey(coreDocumentReceipt.fields.parentId),
});

export const documentTools = {
  subspace_list_documents: tool(
    "List documents attached to an issue when issue is provided. Otherwise list project and initiative documents. In that list, use parentId (a UUID or none) and sort=position to browse sibling pages, or q to search titles and text: each item's snippet then has the text around the first match, or null. An issue's list has no q or snippet.",
    true,
    Schema.Union([Schema.Struct({ ...issue, ...DocumentQuery.fields }), CoreDocumentQuery]),
    (member, args): Effect.Effect<unknown, unknown, SelectedDatabase> => {
      if ("issue" in args) {
        const { issue, ...query } = args;
        return listDocuments(member, issue, query);
      }
      return withStore((store) => listDocumentsWith(store, member, args));
    },
    {
      advertisedSchema: Schema.Struct({
        ...CoreDocumentQuery.fields,
        issue: Schema.optionalKey(Ref),
        type: DocumentQuery.fields.type,
      }),
    },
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
    { receipt: legacyDocumentReceipt },
  ),
  subspace_list_document_templates: tool(
    "List document templates you can read. Send homeKind and a project or initiative UUID as homeId to find the templates for a new document there.",
    true,
    TemplateQuery,
    (member, query) => withStore((store) => listTemplatesWith(store, member, query)),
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
    { receipt: legacyDocumentReceipt },
  ),
  subspace_archive_document: tool(
    "Archive an issue, project or initiative document. When signed officer document writes are enabled, captains ask the rear admiral to archive an issue document. A person archives a document that requires human approval. An organisation administrator can archive any project or initiative document; otherwise it takes the lead of the project, or the owner of the initiative, that is its home. For a page with active children, send children=archive or children=moveUp.",
    false,
    Schema.Struct({ ...document, ...ArchiveDocumentQuery.fields }),
    (member, { document, children }) => archiveAnyDocument(member, document, true, children),
    { receipt: archiveReceipt },
  ),
  subspace_unarchive_document: tool(
    "Restore an archived document. When signed officer document writes are enabled, captains ask the rear admiral to use their signed connection for an issue document. A project or initiative document needs the same rights as archiving it.",
    false,
    Schema.Struct(document),
    (member, { document }) => archiveAnyDocument(member, document, false),
    { receipt: archiveReceipt },
  ),
  subspace_list_document_revisions: tool(
    "List revisions of an issue, project or initiative document, newest first. Read one with subspace_get_document.",
    true,
    Schema.Struct({ ...document, ...PageQuery }),
    (member, { document, ...query }) => listAnyDocumentRevisions(member, document, query),
  ),
  subspace_list_project_documents: tool(
    "List the documents linked to a project, by key or UUID, newest save first and archived ones included. Each item has the document's UUID and version. The version beside the items is the project's, for subspace_create_project_document. q searches titles and text, and query only titles.",
    true,
    Schema.Struct({ ...project, ...ReferenceQuery.fields }),
    (member, { project, ...query }) =>
      withStore((store) => documentReferencesWith(store, member, "project", project, query, false)),
  ),
  subspace_create_project_document: tool(
    "Create a Markdown document in a project, by key or UUID, without an issue. title is one line of at most 200 characters and content at most 200,000. version is the project's: read it first with subspace_list_project_documents or subspace_get_project, and again before the next document, as each one raises it. For a type, use documentTypeId from subspace_list_project_document_types. Requires the project's lead, the initiative's owner or an organisation administrator. To create a child page, send parentId instead of project and version: the page takes its parent's project or initiative home. Send templateId from subspace_list_document_templates to start from its text and type.",
    false,
    Schema.Union([Schema.Struct({ ...project, version: Version, ...text }), ChildDocument]),
    (member, args) => {
      if ("parentId" in args) return withStore((store) => createDocumentWith(store, member, args));
      const { project, version, ...input } = args;
      return Effect.flatMap(readSelectedProject(member, project), ({ project: { id } }) =>
        withStore((store) =>
          createDocumentWith(store, member, {
            ...input,
            referenceContext: { target: { kind: "project", id }, version },
          }),
        ),
      );
    },
    {
      receipt: savedCoreReceipt,
      advertisedSchema: Schema.Struct({
        ...ChildDocument.fields,
        parentId: Schema.optionalKey(Uuid),
        project: Schema.optionalKey(Ref),
        version: Schema.optionalKey(Version),
      }),
    },
  ),
  subspace_set_document_parent: tool(
    "Move or reorder a project or initiative document within its home. Send its current version and a parent UUID, or null for a top-level page. Position is optional, with before or after a sibling UUID, or at first or last.",
    false,
    Schema.Struct({ ...document, ...SetDocumentParent.fields }),
    (member, { document, ...input }) =>
      withStore((store) => setDocumentParentWith(store, member, document, input)),
    { receipt: savedCoreReceipt },
  ),
  subspace_update_project_document: tool(
    "Save a new revision of a project or initiative document, by UUID. Read it first with subspace_get_document, then send its version with the whole title and content: they replace the current ones. Leave out documentTypeId to keep the type, or pass null to clear it. Requires Contributor access to its project or initiative.",
    false,
    Schema.Struct({ ...document, ...SaveDocument.fields }),
    (member, { document, ...input }) => saveAnyDocument(member, document, input),
    { receipt: savedCoreReceipt },
  ),
};
