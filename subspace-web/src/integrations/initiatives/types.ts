/** Initiative types, picked from the generated API schema. */
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

/** One initiative as `GET /initiatives` lists it. */
export type Initiative = components["schemas"]["Initiative"];

export type InitiativeDetail = components["schemas"]["InitiativeDetail"];

export type InitiativeUpdate =
  operations["initiatives.updateInitiative"]["requestBody"]["content"]["application/json"];

export type ChannelUpdate =
  operations["initiatives.configureChannels"]["requestBody"]["content"]["application/json"];

/** `GET /initiatives/{id}/daily-updates`. */
export type DailyUpdatePage =
  operations["planning.listInitiativeDailyUpdates"]["responses"][200]["content"]["application/json"];

/** One morning briefing. */
export type DailyUpdate = DailyUpdatePage["items"][number];

/** The query of `GET /initiatives/{id}/daily-updates`, writable for building. */
export type DailyUpdateQuery = NonNullable<
  operations["planning.listInitiativeDailyUpdates"]["parameters"]["query"]
>;

export type Stakeholder = components["schemas"]["InitiativeStakeholder"];

export type NewStakeholder =
  operations["stakeholders.create"]["requestBody"]["content"]["application/json"];

export type EditStakeholder =
  operations["stakeholders.edit"]["requestBody"]["content"]["application/json"];

export type InitiativeRepository =
  operations["initiatives.initiativeRepositories"]["responses"][200]["content"]["application/json"]["items"][number];
