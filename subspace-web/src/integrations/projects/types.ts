/** Project types, picked from the generated API schema. */
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

export type Project = components["schemas"]["Project"];

export type ProjectPage =
  operations["projects.projects"]["responses"][200]["content"]["application/json"];

export type ProjectStatus = Project["status"];

export type ProjectHealth = NonNullable<Project["health"]>;

/** The query of `GET /projects`, writable for building. */
export type ProjectQuery = NonNullable<
  operations["projects.projects"]["parameters"]["query"]
>;
