import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { apiErrorFor, isApiError, toApiError } from "@/lib/api/errors.ts";

import { crewReads } from "./read-keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { ApiError } from "@/lib/api/errors.ts";
import type { CrewCheckout, CrewCheckouts, CrewDiffMode } from "./types.ts";

interface ShipContext {
  readonly userId: string;
  readonly fleetId: string;
  readonly shipId: string;
}

interface ShipScope extends ShipContext {
  readonly captain: string;
}

export interface CrewShip extends ShipContext {
  readonly captainIds: readonly string[];
}

export const crewCheckoutId = ({ member, project }: CrewCheckout) =>
  JSON.stringify([member, project]);

interface CrewRoster {
  readonly captain: string;
  readonly checkouts: CrewCheckouts;
  readonly omitted: readonly CrewCheckout[];
}

type CrewRosterRead =
  | { readonly roster: CrewRoster; readonly refusal: null }
  | { readonly roster: null; readonly refusal: ApiError };

function missingShip(error: unknown) {
  return (
    isApiError(error, "notFound") &&
    error.problem?.detail === "Crew changes are unavailable for this checkout."
  );
}

async function readRoster(
  api: ApiClient,
  ship: CrewShip,
  signal: AbortSignal,
  resolved?: string,
) {
  const candidates = resolved === undefined ? ship.captainIds : [resolved];

  for (const [index, captain] of candidates.entries()) {
    try {
      // Try the alternate only if Stargate has no ship with the first ID.
      // oxlint-disable-next-line eslint/no-await-in-loop
      const checkouts = await api.unwrap(
        api.client.GET("/api/v1/fleets/{fleetId}/ships/{captain}/checkouts", {
          params: { path: { fleetId: ship.fleetId, captain } },
          signal,
        }),
      );

      return { captain, checkouts };
    } catch (error) {
      if (!missingShip(error) || index === candidates.length - 1) throw error;
    }
  }

  throw apiErrorFor(404, null);
}

export const crewCheckoutsQuery = (api: ApiClient, scope: CrewShip) =>
  queryOptions({
    queryKey: [...crewReads, scope, "checkouts"],
    gcTime: 0,
    refetchInterval: 30_000,
    queryFn: async ({ signal, client, queryKey }): Promise<CrewRosterRead> => {
      const prior = client.getQueryData<CrewRosterRead>(queryKey)?.roster;

      try {
        const { captain, checkouts } = await readRoster(
          api,
          scope,
          signal,
          prior?.captain,
        );

        const current = new Set(checkouts.items.map(crewCheckoutId));

        const omitted =
          checkouts.partial && prior?.captain === captain
            ? [...prior.checkouts.items, ...prior.omitted].filter(
                (item) => !current.has(crewCheckoutId(item)),
              )
            : [];

        return { roster: { captain, checkouts, omitted }, refusal: null };
      } catch (error) {
        signal.throwIfAborted();

        // A refusal replaces the roster even if the next read fails.
        if (crewUnavailable(error))
          return { roster: null, refusal: toApiError(error) };

        throw error;
      }
    },
  });

/** Confirm capability from the first readable ship on an observed fleet. */
export const crewFleetQuery = (api: ApiClient, ships: readonly CrewShip[]) =>
  queryOptions({
    queryKey: [...crewReads, "fleet", ships],
    staleTime: 30_000,
    refetchInterval: 60_000,
    queryFn: async ({ signal }) => {
      let failure: Error | undefined;

      for (const ship of ships) {
        try {
          // A single ship normally establishes capability for the fleet.
          // oxlint-disable-next-line eslint/no-await-in-loop
          await readRoster(api, ship, signal);

          return true;
        } catch (error) {
          signal.throwIfAborted();

          if (missingShip(error)) continue;

          // A refusal replaces any earlier confirmation of capability.
          if (crewUnavailable(error)) return false;

          failure ??= toApiError(error);
        }
      }

      if (failure !== undefined) throw failure;

      return false;
    },
  });

export interface CrewTarget {
  readonly ship: ShipScope;
  readonly checkout: CrewCheckout;
  readonly mode: CrewDiffMode;
}

function targetParams({ ship, checkout, mode }: CrewTarget, page?: string) {
  const query: { mode: CrewDiffMode; project?: string; page?: string } = {
    mode,
  };

  if (checkout.project !== null) query.project = checkout.project;

  if (page !== undefined) query.page = page;

  return {
    path: {
      fleetId: ship.fleetId,
      captain: ship.captain,
      member: checkout.member,
    },
    query,
  };
}

function targetKey({ ship, checkout, mode }: CrewTarget) {
  const { member, project, branch, head } = checkout;

  return [...crewReads, ship, { member, project, branch, head, mode }] as const;
}

/** A cancelled or expired page cannot contribute to the displayed snapshot. */
const changed = () => apiErrorFor(409, null);

export const checkoutChanged = (error: unknown) =>
  isApiError(error, "refused") || isApiError(error, "versionConflict");

export const crewUnavailable = (error: unknown) =>
  isApiError(error) &&
  ["notFound", "forbidden", "unauthorised", "accessRequired", "gone"].includes(
    error.kind,
  );

interface Cursor {
  readonly page: string;
  readonly at: string;
}

export const crewDiffQuery = (api: ApiClient, target: CrewTarget) =>
  infiniteQueryOptions({
    queryKey: [...targetKey(target), "diff"],
    initialPageParam: null as (Cursor & { readonly total: number }) | null,
    staleTime: Infinity,
    gcTime: 0,
    queryFn: async ({ pageParam, signal }) => {
      const { path, query } = targetParams(target, pageParam?.page);

      const page = await api.unwrap(
        api.client.GET(
          "/api/v1/fleets/{fleetId}/ships/{captain}/crew/{member}/diff",
          {
            signal,
            params: {
              path,
              query,
            },
          },
        ),
      );

      if (
        page.unstable ||
        (pageParam !== null &&
          (page.fingerprint !== pageParam.at || page.total !== pageParam.total))
      )
        throw changed();

      return page;
    },
    getNextPageParam: (
      { nextPage, fingerprint, total },
      _pages,
      _last,
      cursors,
    ) =>
      nextPage && !cursors.some((cursor) => cursor?.page === nextPage)
        ? { page: nextPage, at: fingerprint, total }
        : undefined,
  });

interface PatchCursor extends Cursor {
  readonly path: string;
}

export const crewPatchQuery = (
  api: ApiClient,
  target: CrewTarget,
  first: PatchCursor | null,
) =>
  infiniteQueryOptions({
    queryKey: [...targetKey(target), "patch", first],
    initialPageParam: first,
    enabled: false,
    staleTime: Infinity,
    gcTime: 0,
    queryFn: async ({ pageParam, signal }) => {
      if (pageParam === null) throw changed();

      const { path, query } = targetParams(target);

      const patch = await api.unwrap(
        api.client.GET(
          "/api/v1/fleets/{fleetId}/ships/{captain}/crew/{member}/diff/file",
          {
            signal,
            params: { path, query: { ...query, ...pageParam } },
          },
        ),
      );

      if (
        patch.fingerprint !== pageParam.at ||
        patch.file.path !== pageParam.path
      )
        throw changed();

      return patch;
    },
    getNextPageParam: ({ file }, _pages, last, cursors) =>
      last !== null &&
      file.patchNextPage &&
      !cursors.some((cursor) => cursor?.page === file.patchNextPage)
        ? { ...last, page: file.patchNextPage }
        : undefined,
  });
