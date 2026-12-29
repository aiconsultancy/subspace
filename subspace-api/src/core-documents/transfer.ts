import { Schema } from "effect";
import { Version } from "../initiative-contract";
import { Line, Uuid } from "../validation";
import {
  CoreDocument,
  DocumentText,
  DocumentTitle,
  MoveDocument,
  NewCoreDocument,
} from "./schemas";

const SourcePath = Line(320).check(
  Schema.makeFilter(
    (path) =>
      !/[\\:]/u.test(path) &&
      path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    { expected: "a relative path with slash-separated file names" },
  ),
);
const Source = Schema.Struct({ system: Line(100), path: SourcePath, revision: Line(128) });
export type DocumentSource = typeof Source.Type;
const metadata = {
  format: Schema.Literal("markdown-v1"),
  documentId: Uuid,
  revisionNumber: Version,
  documentType: CoreDocument.fields.documentType,
  home: CoreDocument.fields.home,
};
const markdown = { title: DocumentTitle, content: DocumentText, source: Source };
export const ExportQuery = Schema.Struct({ revisionNumber: Schema.optional(Version) });
export const ExportedDocument = Schema.Struct({ ...metadata, ...markdown });

// Export metadata travels with the file. Only the enclosing home and an explicit local type ID
// can name resources at the destination.
const ImportFile = Schema.Struct({
  ...markdown,
  format: Schema.optionalKey(metadata.format),
  documentId: Schema.optionalKey(metadata.documentId),
  revisionNumber: Schema.optionalKey(metadata.revisionNumber),
  documentType: Schema.optionalKey(metadata.documentType),
  home: Schema.optionalKey(metadata.home),
  documentTypeId: NewCoreDocument.fields.documentTypeId,
});
export const ImportDocuments = Schema.Struct({
  home: MoveDocument.fields.home,
  files: Schema.Array(ImportFile).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
});
export const ImportedDocuments = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      documentId: Uuid,
      path: SourcePath,
      revisionNumber: Version,
      draftNumber: Schema.NullOr(Version),
      outcome: Schema.Literals(["created", "updated", "unchanged", "drafted"]),
    }),
  ),
});
