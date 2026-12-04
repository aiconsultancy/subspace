/** Types for one project's pages, picked from the generated API schema. */
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

type IssueFields = components["schemas"]["IssueFields"];

/** The parts of a tracker its card shows. */
export type Tracker = Pick<
  IssueFields,
  "id" | "identifier" | "projectKey" | "title" | "state" | "progress"
>;

/** The query of `GET /issues`, writable for building. */
export type IssueListQuery = NonNullable<
  operations["issues.issues"]["parameters"]["query"]
>;

/** The counts of `GET /issues/groups`. */
export interface IssueCounts {
  readonly groups: readonly Pick<
    components["schemas"]["IssueGroups"]["groups"][number],
    "stateType" | "count"
  >[];
}

/** Issues done out of everything that is not cancelled or a duplicate. */
export interface ProjectProgress {
  readonly done: number;
  readonly total: number;
}
