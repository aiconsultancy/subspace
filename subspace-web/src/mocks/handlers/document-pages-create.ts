/** Creating an empty page: `POST /documents`, below a parent or at the top of a project. */
import { isRecord } from "@/lib/is-record.ts";
import { savedOnce } from "@/mocks/fixtures/document-seeds.ts";
import { personOf } from "@/mocks/fixtures/people.ts";
import { problem } from "@/mocks/http.ts";
import { readableProject, signedInPerson } from "@/mocks/scope.ts";

import {
  fieldProblem,
  missing,
  refuseManaging,
  refuseParent,
  saved,
} from "./document-pages-store.ts";
import { documentTypeById } from "./document-types.ts";
import {
  projectDocuments,
  readableProjectDocument,
} from "./documents-store.ts";
import { nextId } from "./issues-store.ts";

export function createPage(input: Record<string, unknown>) {
  const { title, home, parentId, documentTypeId } = input;

  if (
    typeof title !== "string" ||
    !title.trim() ||
    title.trim().length > 200 ||
    /\p{Cc}/u.test(title.trim())
  )
    return fieldProblem("title", "Use 1 to 200 characters on one line.");

  const parent =
    typeof parentId === "string"
      ? readableProjectDocument(parentId)
      : undefined;

  if (parentId !== undefined && !parent) return missing("parentId");

  const projectId = isRecord(home) ? home["projectId"] : undefined;

  const project =
    parent?.project ??
    (typeof projectId === "string" ? readableProject(projectId) : undefined);

  if (!project)
    return home === undefined
      ? fieldProblem("home", "Choose a project or an initiative.")
      : problem(404, "Project not found.");

  const refusal =
    (parent && refuseParent(parent.document.id, project.key)) ??
    refuseManaging(project);

  if (refusal) return refusal;

  const type =
    typeof documentTypeId === "string"
      ? documentTypeById(documentTypeId)
      : null;

  if (type === undefined || type?.isActive === false)
    return fieldProblem(
      "documentTypeId",
      "Choose an active document type in this organisation.",
    );

  const author = personOf(signedInPerson());
  const now = new Date().toISOString();
  const id = nextId();

  projectDocuments.push({
    ...savedOnce,
    projectKey: project.key,
    id,
    title: title.trim(),
    content: "",
    parentId: parent?.document.id ?? null,
    documentType: type && {
      id: type.id,
      name: type.name,
      isActive: type.isActive,
    },
    createdAt: now,
    createdBy: author,
    lastSavedAt: now,
    lastSavedBy: author,
  });

  return saved(id, "created");
}
