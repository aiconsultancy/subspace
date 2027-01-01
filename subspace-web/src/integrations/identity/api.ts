import { isApiError } from "@/lib/api/errors.ts";

import { identityFrom } from "./identity.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { Identity } from "./identity.ts";
import type { Me } from "./types.ts";

/** `GET /api/v1/me`: who the token signs in as. */
export async function fetchMe(api: ApiClient): Promise<Me> {
  return api.unwrap(api.client.GET("/api/v1/me"));
}

/**
 * Uses the shell directory when available, otherwise loads membership separately. The person waits for access when
 * `/me` says so or the list answers "initiative access required".
 * Administrators never wait. In organisation mode the API never refuses:
 * someone in no initiative gets an empty list and reaches every project.
 */
export async function fetchIdentity(
  api: ApiClient,
  signal: AbortSignal | null = null,
  prime?: (
    directory: NonNullable<Me["directory"]>["items"] | undefined,
  ) => void,
): Promise<Identity> {
  const { directory, ...me } = await api.unwrap(
    api.client.GET("/api/v1/me", {
      params: { query: { includeDirectory: "true" } },
      signal,
    }),
  );

  if (me.accessStatus === "waitingForInitiative" && !me.isAdmin)
    return identityFrom(me, null);

  prime?.(directory?.items);

  if (directory) {
    const members = new Set(directory.memberIds);

    return identityFrom(
      me,
      directory.items.filter((item) => members.has(item.id)),
    );
  }

  try {
    const { items } = await api.unwrap(
      api.client.GET("/api/v1/me/initiatives"),
    );

    return identityFrom(me, items);
  } catch (error) {
    if (isApiError(error, "accessRequired") && !me.isAdmin)
      return identityFrom(me, null);

    throw error;
  }
}
