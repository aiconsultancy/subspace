/** People types, picked from the generated API schema. */
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

/** A person or agent as `GET /api/v1/users` lists them. */
export type UserChoice = components["schemas"]["UserChoice"];

export type UserQuery = NonNullable<
  operations["projects.users"]["parameters"]["query"]
>;
