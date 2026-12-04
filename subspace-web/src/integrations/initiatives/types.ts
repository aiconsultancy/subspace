/** Initiative types, picked from the generated API schema. */
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

/** One initiative as `GET /initiatives` lists it. */
export type Initiative = components["schemas"]["Initiative"];

/** The query of `GET /initiatives`, writable for building. */
export type InitiativeQuery = NonNullable<
  operations["initiatives.initiatives"]["parameters"]["query"]
>;

/** `GET /initiatives/{id}/daily-updates`. */
export type DailyUpdatePage =
  operations["planning.listInitiativeDailyUpdates"]["responses"][200]["content"]["application/json"];

/** One morning briefing. */
export type DailyUpdate = DailyUpdatePage["items"][number];

/** The query of `GET /initiatives/{id}/daily-updates`, writable for building. */
export type DailyUpdateQuery = NonNullable<
  operations["planning.listInitiativeDailyUpdates"]["parameters"]["query"]
>;
