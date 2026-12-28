import { Schema } from "effect";
import { Version } from "../initiative-contract";
import { pageOf, Timestamp, Uuid } from "../validation";
import { CoreDocumentQuery, SaveDocument } from "./schemas";

const TemplateHome = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("organisation") }),
  Schema.Struct({ kind: Schema.Literal("project"), projectId: Uuid }),
]);
const { version: _version, ...text } = SaveDocument.fields;

/** Saving a template replaces its text as saving a document does. */
export const NewTemplate = Schema.Struct({ home: TemplateHome, ...text });
const Summary = Schema.Struct({
  id: Uuid,
  home: TemplateHome,
  title: Schema.String,
  documentTypeId: Schema.NullOr(Uuid),
  version: Version,
  updatedAt: Timestamp,
  archivedAt: Schema.NullOr(Timestamp),
  canManage: Schema.Boolean,
}).annotate({ identifier: "DocumentTemplateSummary" });
export const Template = Schema.Struct({ ...Summary.fields, content: Schema.String }).annotate({
  identifier: "DocumentTemplate",
});
export const TemplateList = Schema.Struct({
  ...pageOf(Summary).fields,
  canManage: Schema.Boolean,
});
const { limit, cursor, homeKind, homeId, includeArchived } = CoreDocumentQuery.fields;
export const TemplateQuery = Schema.Struct({ limit, cursor, homeKind, homeId, includeArchived });
