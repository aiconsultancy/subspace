import type { UserQuery } from "./types.ts";

/** Query keys for people. */
export const peopleKeys = {
  all: ["people"] as const,
  pendingAccess: ["people", "pendingAccess"] as const,
  users: (query: UserQuery) => ["people", "users", query] as const,
};
