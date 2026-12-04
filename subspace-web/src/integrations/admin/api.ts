/**
 * The administration pages' API calls: every initiative, the people view
 * and initiative rosters, and the two roster writes.
 */
import { isApiError } from "@/lib/api/errors.ts";

import type { InitiativeName, Roster } from "./roster.ts";
import type { Initiative, InitiativeQuery, MembershipRole } from "./types.ts";
import type { UserQuery } from "@/integrations/people/types.ts";
import type { ApiClient } from "@/lib/api/client.ts";

/** The largest page the lists accept. */
const listPage = 200;

/** Pages read before stopping: 2,000 initiatives or people. */
const maxListPages = 10;

/** The largest roster page the API accepts. */
export const rosterPage = 100;

/** Roster pages read before stopping: also 2,000 members. */
const maxRosterPages = 20;

/** Times a roster read starts again after the roster changed under it. */
const rosterRestarts = 2;

/** An initiative as the administration pages use it. */
export interface AdminInitiative extends InitiativeName {
  readonly ownerId: string;
  readonly ownerName: string | null;
}

function adminInitiative(item: Initiative): AdminInitiative {
  return {
    id: item.id,
    name: item.name,
    parentId: item.parentId,
    ownerId: item.ownerId,
    ownerName: item.ownerName,
  };
}

interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

/**
 * Reads page after page from `read` until there is no next cursor or
 * `pages` pages are read, and returns them in order.
 */
async function allPages<T, P extends Page<T>>(
  read: (cursor: string | undefined) => Promise<P>,
  pages: number,
  cursor?: string,
): Promise<P[]> {
  const page = await read(cursor);

  if (page.nextCursor === null || pages <= 1) return [page];

  return [page, ...(await allPages<T, P>(read, pages - 1, page.nextCursor))];
}

/** Every initiative that is not archived, sub-initiatives included. */
export async function fetchInitiatives(api: ApiClient) {
  const pages = await allPages(async (cursor) => {
    const query: InitiativeQuery = { limit: String(listPage) };

    if (cursor !== undefined) query.cursor = cursor;

    return api.unwrap(
      api.client.GET("/api/v1/initiatives", { params: { query } }),
    );
  }, maxListPages);

  return pages.flatMap((page) =>
    page.items.map((item) => adminInitiative(item)),
  );
}

/**
 * Everyone who has signed in. With the access contract, the people view
 * adds each person's memberships and owned initiatives; without it, the
 * plain list. Agents are left out either way.
 */
export async function fetchPeople(api: ApiClient, withAccess: boolean) {
  const pages = await allPages(async (cursor) => {
    const query: UserQuery = { limit: String(listPage) };

    if (withAccess) query.view = "initiativeAccess";

    if (cursor !== undefined) query.cursor = cursor;

    return api.unwrap(api.client.GET("/api/v1/users", { params: { query } }));
  }, maxListPages);

  return pages.flatMap((page) =>
    page.items.filter((person) => person.kind === "human"),
  );
}

async function readRoster(api: ApiClient, initiativeId: string) {
  const pages = await allPages(async (cursor) => {
    const query: { limit: string; cursor?: string } = {
      limit: String(rosterPage),
    };

    if (cursor !== undefined) query.cursor = cursor;

    return api.unwrap(
      api.client.GET("/api/v1/initiatives/{id}/members", {
        params: { path: { id: initiativeId }, query },
      }),
    );
  }, maxRosterPages);

  const last = pages.at(-1);

  return {
    initiativeId,
    ownerId: last?.ownerId ?? "",
    version: last?.version ?? 0,
    members: pages.flatMap((page) => page.items),
  } satisfies Roster;
}

/** The roster changed between pages: its cursor no longer holds. */
function rosterMoved(error: unknown) {
  return (
    isApiError(error, "versionConflict") ||
    (isApiError(error, "invalid") && error.fieldErrors["cursor"] !== undefined)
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
