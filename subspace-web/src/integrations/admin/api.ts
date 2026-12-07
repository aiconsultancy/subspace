/**
 * The administration pages' own API calls: initiative rosters and the two
 * roster writes. Initiatives and people come from their own areas.
 */
import { isApiError } from "@/lib/api/errors.ts";
import { collectPages } from "@/lib/api/pages.ts";

import type { MembershipRole, Roster } from "./types.ts";
import type { ApiClient } from "@/lib/api/client.ts";

/** Times a roster read starts again after the roster changed under it. */
const rosterRestarts = 2;

async function readRoster(api: ApiClient, initiativeId: string) {
  const { items, last } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/initiatives/{id}/members", {
        params: {
          path: { id: initiativeId },
          query: page,
        },
      }),
    ),
  );

  return {
    initiativeId,
    ownerId: last.ownerId,
    version: last.version,
    members: items,
  } satisfies Roster;
}

/**
 * The API's answer to a cursor from another roster version: the version is
 * part of the cursor's filters, so a change between pages makes it invalid.
 */
const staleCursor = "The cursor is invalid for these filters.";

/** The roster changed between pages: its cursor no longer holds. */
function rosterMoved(error: unknown) {
  return (
    isApiError(error, "versionConflict") ||
    (isApiError(error, "invalid") &&
      (error.fieldErrors["cursor"] !== undefined ||
        error.problem?.detail === staleCursor))
  );
}

/**
 * An initiative's whole roster at one version. A cursor belongs to the
 * version that issued it, so when the roster changes between pages the
 * read starts again, at most twice.
 */
export async function fetchRoster(
  api: ApiClient,
  initiativeId: string,
  restarts = rosterRestarts,
): Promise<Roster> {
  try {
    return await readRoster(api, initiativeId);
  } catch (error) {
    if (restarts <= 0 || !rosterMoved(error)) throw error;

    return fetchRoster(api, initiativeId, restarts - 1);
  }
}

export interface MemberChange {
  readonly initiativeId: string;
  readonly userId: string;
  /** Null removes the role set on the initiative. */
  readonly role: MembershipRole | null;
  /** The roster version the change was decided on. */
  readonly version: number;
}

/** Sets or removes one person's role on one initiative. */
export async function changeMember(api: ApiClient, change: MemberChange) {
  const path = { id: change.initiativeId, userId: change.userId };

  if (change.role === null)
    return api.unwrap(
      api.client.DELETE("/api/v1/initiatives/{id}/members/{userId}", {
        params: { path, query: { version: String(change.version) } },
      }),
    );

  return api.unwrap(
    api.client.PUT("/api/v1/initiatives/{id}/members/{userId}", {
      params: { path },
      body: { role: change.role, version: change.version },
    }),
  );
}

async function readProjectRoster(api: ApiClient, id: string) {
  const { items, last, more } = await collectPages(
    async (page) =>
      api.unwrap(
        api.client.GET("/api/v1/projects/{id}/members", {
          params: { path: { id }, query: page },
        }),
      ),
    { limit: 100 },
  );

  if (more) throw new Error("The project roster is too large to edit here.");

  return { members: items, version: last.version };
}

export async function fetchProjectRoster(
  api: ApiClient,
  id: string,
  restarts = rosterRestarts,
): ReturnType<typeof readProjectRoster> {
  try {
    return await readProjectRoster(api, id);
  } catch (error) {
    if (restarts <= 0 || !rosterMoved(error)) throw error;

    return fetchProjectRoster(api, id, restarts - 1);
  }
}

export interface ProjectMemberChange {
  readonly projectId: string;
  readonly userId: string;
  readonly role: MembershipRole | null;
  readonly version: number;
}

export async function changeProjectMember(
  api: ApiClient,
  change: ProjectMemberChange,
) {
  const path = { id: change.projectId, userId: change.userId };

  return change.role === null
    ? api.unwrap(
        api.client.DELETE("/api/v1/projects/{id}/members/{userId}", {
          params: { path, query: { version: String(change.version) } },
        }),
      )
    : api.unwrap(
        api.client.PUT("/api/v1/projects/{id}/members/{userId}", {
          params: { path },
          body: { role: change.role, version: change.version },
        }),
      );
}
