import type { SchemaIssue } from "effect";
import { problem, validationProblem } from "../problems";

/** What to do about each field that a document request can get wrong. */
const messages = {
  title: "Use 1 to 200 characters on one line.",
  content: "Use at most 200,000 characters, without a NUL character.",
  version: "Send the version from your last read.",
  documentTypeId: "Choose an active document type in this organisation.",
  home: "Choose a project or an initiative.",
  homeKind: "Use project or initiative.",
  homeId: "Send homeKind and homeId together, with a UUID.",
  referenceContext: "Name a project or issue by its UUID, with its version.",
  documentIds: "Choose 1 to 50 different documents.",
  updatedBy: "Use the person's UUID.",
  sort: "Use updatedAt or title.",
  direction: "Use asc or desc.",
  q: "Use 1 to 200 characters.",
} as const;
type DocumentField = keyof typeof messages;

const isDocumentField = (name: unknown): name is DocumentField =>
  typeof name === "string" && Object.hasOwn(messages, name);

export const documentFieldProblem = (field: DocumentField, message: string = messages[field]) =>
  validationProblem(field, message);

type Issues = ReturnType<ReturnType<typeof SchemaIssue.makeFormatterStandardSchemaV1>>["issues"];

/** The refusal of a malformed request to a core document's route, when it can name a field. */
export function malformedDocumentRequest(group: string, endpoint: string, issues: Issues) {
  const [first, second] = issues.map((issue) => issue.path?.[0]);
  if (group === "coreDocuments" && first === "targetKind")
    return problem(400, "Target kind must be project or issue.");
  let field = group === "coreDocuments" ? first : undefined;
  // A save shares its path with an issue document's edit, whose missing `baseRevision` comes first.
  // A body with neither `baseRevision` nor `version` could be meant for either, so it names nothing.
  if (group === "documents" && endpoint === "edit" && first === "baseRevision")
    field = second === "version" && issues[1]?.message === "Missing key" ? undefined : second;
  return isDocumentField(field) ? documentFieldProblem(field) : undefined;
}
