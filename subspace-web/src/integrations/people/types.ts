/** People types, picked from the generated API schema. */
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

/** A person or agent as `GET /api/v1/users` lists them. */
export type UserChoice = components["schemas"]["UserChoice"];

export type UserPage =
  operations["projects.users"]["responses"][200]["content"]["application/json"];

export type UserQuery = NonNullable<
  operations["projects.users"]["parameters"]["query"]
>;
