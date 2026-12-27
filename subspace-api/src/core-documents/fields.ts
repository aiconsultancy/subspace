import type { SchemaIssue } from "effect";
import { problem, validationProblem } from "../problems";

/** What to do about each field that a document request can get wrong. */
const messages = {
  documentId: "Use a document UUID.",
  title: "Use 1 to 200 characters on one line.",
  content: "Use at most 200,000 characters, without a NUL character.",
  body: "Use at most 200,000 characters, without a NUL character.",
  note: "Use at most 2,000 characters, without a NUL character.",
  subtype: "Use 1 to 120 characters on one line.",
  version: "Send the version from your last read.",
  templateId: "Choose an active template that applies to this home.",
  documentTypeId: "Choose an active document type in this organisation.",
  systemTypeId: "Use the ID of one of the four built-in types.",
  customSubtypeId: "Choose an active document type in this organisation, for a general document.",
  archived: "Use true or false.",
  home: "Choose a project or an initiative, or for a template the organisation or a project.",
  homeKind: "Use project or initiative.",
  homeId: "Send homeKind and homeId together, with a UUID.",
  referenceContext: "Name a project or issue by its UUID, with its version.",
  documentIds: "Choose 1 to 50 different documents.",
  updatedBy: "Use the person's UUID.",
  sort: "Use updatedAt or title. GET /documents also takes position.",
  parentId:
    "Use a document UUID. The top level is none in GET /documents and null in a parent change.",
  position: "Choose before or after a sibling by UUID, or at first or last.",
  children: "Use archive or moveUp.",
  direction: "Use asc or desc.",
  q: "Use 1 to 200 characters.",
} as const;
type DocumentField = keyof typeof messages;

const isDocumentField = (name: unknown): name is DocumentField =>
  typeof name === "string" && Object.hasOwn(messages, name);

export const documentFieldProblem = (field: DocumentField, message: string = messages[field]) =>
  validationProblem(field, message);

type Issues = ReturnType<ReturnType<typeof SchemaIssue.makeFormatterStandardSchemaV1>>["issues"];

/**
 * The refusal of a malformed request to a document's route, when it can name a field. The query is
 * there when it is the part that is malformed.
 */
export function malformedDocumentRequest(
  group: string,
  endpoint: string,
  issues: Issues,
  query?: URLSearchParams,
) {
  const [first, second] = issues.map((issue) => issue.path?.[0]);
  if (group === "issueDocuments") {
    const unknown = issues.some(({ message }) => message === "Expected no excess property");
    if (query && (unknown || query.getAll(String(first)).length > 1))
      return validationProblem(
        "query",
        "Use only the parameters of this route, each of them once.",
      );
    return isDocumentField(first) ? documentFieldProblem(first) : undefined;
  }
  if (group === "coreDocuments" && first === "targetKind")
    return problem(400, "Target kind must be project or issue.");
  if (group === "documents" && endpoint === "archive" && first === "children")
    return documentFieldProblem("children");
  let field = group === "coreDocuments" ? first : undefined;
  // A save shares its path with an issue document's edit, whose missing `baseRevision` comes first.
  // A body with neither `baseRevision` nor `version` could be meant for either, so it names nothing.
  if (group === "documents" && endpoint === "edit" && first === "baseRevision")
    field = second === "version" && issues[1]?.message === "Missing key" ? undefined : second;
  return isDocumentField(field) ? documentFieldProblem(field) : undefined;
}
