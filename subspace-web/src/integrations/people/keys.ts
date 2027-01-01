import type { UserQuery } from "./types.ts";

/** Query keys for people. */
export const peopleKeys = {
  all: ["people"] as const,
  access: ["people", "access"] as const,
  pendingAccess: ["people", "pendingAccess"] as const,
  lists: ["people", "users"] as const,
  users: (query: UserQuery) => [...peopleKeys.lists, query] as const,
};
