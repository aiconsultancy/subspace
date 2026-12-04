/** Project update types, picked from the generated API schema. */
import type { operations } from "@/lib/api/generated/schema.d.ts";

export type ProjectUpdatePage =
  operations["planning.updates"]["responses"][200]["content"]["application/json"];

export type ProjectUpdate = ProjectUpdatePage["items"][number];
