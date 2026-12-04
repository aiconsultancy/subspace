/** File and document types for the viewer, picked from the generated API schema. */
import type { operations } from "@/lib/api/generated/schema.d.ts";

/** `GET /api/v1/projects/{project}/documents/{documentId}`. */
export type ProjectDocument =
  operations["projectDocuments.read"]["responses"][200]["content"]["application/json"];
