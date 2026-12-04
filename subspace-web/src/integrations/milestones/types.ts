/** Milestone types, picked from the generated API schema. */
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

export type Milestone = components["schemas"]["Milestone"];

/** The query of `GET /projects/{reference}/milestones`, writable for building. */
export type MilestoneQuery = NonNullable<
  operations["projects.milestones"]["parameters"]["query"]
>;
